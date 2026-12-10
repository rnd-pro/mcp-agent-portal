//! Supervises the Agent Portal backend as a child process: starts it on a
//! local port, waits until its health endpoint answers, restarts it with
//! backoff when it exits or stops answering, gives up after too many crashes
//! in a short window, and stops its whole process group on exit.
//! No Tauri types here, so the lifecycle is testable on its own.

use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub struct HarnessConfig {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub port: u16,
    pub health_path: String,
    pub log_file: PathBuf,
    /// Crashes allowed inside `restart_window` before the harness stops trying.
    pub max_restarts: usize,
    pub restart_window: Duration,
    pub startup_timeout: Duration,
    /// Consecutive failed health checks of a running backend before it is restarted.
    pub max_health_failures: u32,
    pub tick: Duration,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum State {
    Starting,
    Ready,
    Restarting,
    Failed,
    Stopped,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: State,
    pub port: u16,
    pub url: String,
    pub pid: Option<u32>,
    pub restarts: u32,
    pub last_error: Option<String>,
    pub log_file: String,
}

struct Inner {
    child: Option<Child>,
    state: State,
    started_at: Instant,
    next_start: Option<Instant>,
    crashes: Vec<Instant>,
    restarts: u32,
    health_failures: u32,
    last_health: Instant,
    last_error: Option<String>,
}

pub struct Harness {
    config: HarnessConfig,
    inner: Mutex<Inner>,
    stopping: AtomicBool,
}

/// A free local TCP port.
pub fn free_port() -> std::io::Result<u16> {
    Ok(TcpListener::bind("127.0.0.1:0")?.local_addr()?.port())
}

/// Whether `GET <path>` on the local port answers 200.
pub fn healthy(port: u16, path: &str) -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(500)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let request = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut head = [0u8; 16];
    match stream.read(&mut head) {
        Ok(n) if n >= 12 => head[..n].starts_with(b"HTTP/1.") && &head[9..12] == b"200",
        _ => false,
    }
}

impl Harness {
    pub fn new(config: HarnessConfig) -> Arc<Self> {
        Arc::new(Self {
            config,
            inner: Mutex::new(Inner {
                child: None,
                state: State::Stopped,
                started_at: Instant::now(),
                next_start: None,
                crashes: Vec::new(),
                restarts: 0,
                health_failures: 0,
                last_health: Instant::now(),
                last_error: None,
            }),
            stopping: AtomicBool::new(false),
        })
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/", self.config.port)
    }

    pub fn status(&self) -> Status {
        let inner = self.inner.lock().unwrap();
        Status {
            state: inner.state,
            port: self.config.port,
            url: self.url(),
            pid: inner.child.as_ref().map(|child| child.id()),
            restarts: inner.restarts,
            last_error: inner.last_error.clone(),
            log_file: self.config.log_file.display().to_string(),
        }
    }

    /// Starts the backend and a supervisor thread that keeps it running.
    pub fn start(self: &Arc<Self>) {
        {
            let mut inner = self.inner.lock().unwrap();
            inner.next_start = Some(Instant::now());
            inner.state = State::Starting;
        }
        let harness = Arc::clone(self);
        thread::spawn(move || {
            while !harness.stopping.load(Ordering::SeqCst) {
                harness.tick();
                thread::sleep(harness.config.tick);
            }
        });
    }

    /// A restart the person asked for: clears the crash history and starts again.
    pub fn restart(&self) {
        let mut inner = self.inner.lock().unwrap();
        self.kill(&mut inner);
        inner.crashes.clear();
        inner.last_error = None;
        inner.state = State::Restarting;
        inner.next_start = Some(Instant::now());
    }

    /// Stops the backend for good (app exit).
    pub fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        let mut inner = self.inner.lock().unwrap();
        self.kill(&mut inner);
        inner.state = State::Stopped;
        inner.next_start = None;
    }

    fn tick(&self) {
        let mut inner = self.inner.lock().unwrap();
        if self.stopping.load(Ordering::SeqCst) {
            return;
        }
        let exited = match inner.child.as_mut().map(|child| child.try_wait()) {
            Some(Ok(Some(status))) => Some(format!("backend exited ({status})")),
            Some(Err(error)) => Some(format!("backend wait failed: {error}")),
            _ => None,
        };
        if let Some(reason) = exited {
            inner.child = None;
            self.crashed(&mut inner, reason);
        }
        if inner.child.is_none() {
            if let Some(at) = inner.next_start {
                if Instant::now() >= at {
                    self.spawn(&mut inner);
                }
            }
            return;
        }
        match inner.state {
            State::Starting | State::Restarting => {
                if healthy(self.config.port, &self.config.health_path) {
                    inner.state = State::Ready;
                    inner.health_failures = 0;
                    inner.last_health = Instant::now();
                } else if inner.started_at.elapsed() > self.config.startup_timeout {
                    self.kill(&mut inner);
                    self.crashed(&mut inner, "backend did not answer its health check in time".into());
                }
            }
            State::Ready => {
                if inner.last_health.elapsed() < Duration::from_secs(2) {
                    return;
                }
                inner.last_health = Instant::now();
                if healthy(self.config.port, &self.config.health_path) {
                    inner.health_failures = 0;
                } else {
                    inner.health_failures += 1;
                    if inner.health_failures >= self.config.max_health_failures {
                        self.kill(&mut inner);
                        self.crashed(&mut inner, "backend stopped answering its health check".into());
                    }
                }
            }
            State::Failed | State::Stopped => {}
        }
    }

    fn crashed(&self, inner: &mut Inner, reason: String) {
        let now = Instant::now();
        let window = self.config.restart_window;
        inner.crashes.retain(|at| now.duration_since(*at) < window);
        inner.crashes.push(now);
        inner.last_error = Some(reason);
        if inner.crashes.len() > self.config.max_restarts {
            inner.state = State::Failed;
            inner.next_start = None;
            return;
        }
        let backoff = Duration::from_millis(500 * (1u64 << inner.crashes.len().min(5)));
        inner.state = State::Restarting;
        inner.next_start = Some(now + backoff.min(Duration::from_secs(10)));
    }

    fn spawn(&self, inner: &mut Inner) {
        inner.next_start = None;
        inner.started_at = Instant::now();
        inner.health_failures = 0;
        if inner.state != State::Starting {
            inner.restarts += 1;
        }
        let log = self.config.log_file.parent().map(fs::create_dir_all);
        let _ = log;
        let output = OpenOptions::new().create(true).append(true).open(&self.config.log_file);
        let (stdout, stderr) = match output.and_then(|file| Ok((file.try_clone()?, file))) {
            Ok((out, err)) => (Stdio::from(out), Stdio::from(err)),
            Err(_) => (Stdio::null(), Stdio::null()),
        };
        let mut command = Command::new(&self.config.program);
        command
            .args(&self.config.args)
            .current_dir(&self.config.cwd)
            .envs(self.config.env.iter().cloned())
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(stderr);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Own process group, so stopping it also stops the agents it spawned.
            command.process_group(0);
        }
        match command.spawn() {
            Ok(child) => {
                inner.child = Some(child);
                if inner.state != State::Starting {
                    inner.state = State::Restarting;
                }
            }
            Err(error) => {
                let program = self.config.program.display();
                self.crashed(inner, format!("could not start {program}: {error}"));
            }
        }
    }

    fn kill(&self, inner: &mut Inner) {
        let Some(mut child) = inner.child.take() else {
            return;
        };
        #[cfg(unix)]
        {
            let group = format!("-{}", child.id());
            let _ = Command::new("kill").args(["-TERM", "--", &group]).status();
            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline {
                if let Ok(Some(_)) = child.try_wait() {
                    return;
                }
                thread::sleep(Duration::from_millis(50));
            }
            let _ = Command::new("kill").args(["-KILL", "--", &group]).status();
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A backend stand-in: a tiny node HTTP server answering /api/health, that exits after `life_ms`.
    fn fake_backend(dir: &std::path::Path, port: u16, life_ms: u64, extra_env: Vec<(String, String)>) -> HarnessConfig {
        let script = dir.join("backend.js");
        fs::write(
            &script,
            "const http = require('http');\n\
             const port = Number(process.env.PORT);\n\
             const fs = require('fs');\n\
             fs.appendFileSync(process.env.STARTS, 'start\\n');\n\
             http.createServer((req, res) => { res.writeHead(req.url === '/api/health' ? 200 : 404); res.end('ok'); }).listen(port, '127.0.0.1');\n\
             const life = Number(process.env.LIFE_MS);\n\
             if (life > 0) setTimeout(() => process.exit(3), life);\n",
        )
        .unwrap();
        let mut env = vec![
            ("PORT".to_string(), port.to_string()),
            ("LIFE_MS".to_string(), life_ms.to_string()),
            ("STARTS".to_string(), dir.join("starts.log").display().to_string()),
        ];
        env.extend(extra_env);
        HarnessConfig {
            program: "node".into(),
            args: vec![script.display().to_string()],
            cwd: dir.to_path_buf(),
            env,
            port,
            health_path: "/api/health".into(),
            log_file: dir.join("backend.log"),
            max_restarts: 2,
            restart_window: Duration::from_secs(30),
            startup_timeout: Duration::from_secs(10),
            max_health_failures: 2,
            tick: Duration::from_millis(50),
        }
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("harness-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn wait_for(harness: &Harness, state: State, seconds: u64) -> bool {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        while Instant::now() < deadline {
            if harness.status().state == state {
                return true;
            }
            thread::sleep(Duration::from_millis(50));
        }
        false
    }

    fn starts(dir: &std::path::Path) -> usize {
        fs::read_to_string(dir.join("starts.log")).map(|text| text.lines().count()).unwrap_or(0)
    }

    #[test]
    fn starts_and_reports_ready_then_stops_the_process() {
        let dir = scratch("ready");
        let harness = Harness::new(fake_backend(&dir, free_port().unwrap(), 0, vec![]));
        harness.start();
        assert!(wait_for(&harness, State::Ready, 10), "{:?}", harness.status());
        let pid = harness.status().pid.unwrap();
        harness.stop();
        assert_eq!(harness.status().state, State::Stopped);
        assert!(!healthy(harness.config.port, "/api/health"));
        let alive = Command::new("kill").args(["-0", &pid.to_string()]).status().unwrap().success();
        assert!(!alive, "the backend process is gone");
    }

    #[test]
    fn restarts_a_crashed_backend_then_gives_up() {
        let dir = scratch("crash");
        let harness = Harness::new(fake_backend(&dir, free_port().unwrap(), 300, vec![]));
        harness.start();
        assert!(wait_for(&harness, State::Failed, 30), "{:?}", harness.status());
        assert_eq!(starts(&dir), 3, "first start plus two restarts");
        assert!(harness.status().last_error.unwrap().contains("exited"));
        harness.restart();
        assert!(wait_for(&harness, State::Ready, 10) || starts(&dir) > 3, "a manual restart starts again");
        harness.stop();
    }

    #[test]
    fn a_missing_program_fails_without_hanging() {
        let dir = scratch("missing");
        let mut config = fake_backend(&dir, free_port().unwrap(), 0, vec![]);
        config.program = "/nonexistent/node".into();
        let harness = Harness::new(config);
        harness.start();
        assert!(wait_for(&harness, State::Failed, 30));
        assert!(harness.status().last_error.unwrap().contains("could not start"));
        harness.stop();
    }
}
