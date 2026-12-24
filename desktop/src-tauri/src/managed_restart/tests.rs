use super::{asks_for_stop, request, start_with_retries, started_at, Restarts};
use std::cell::Cell;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use symbiote_desktop::supervisor::{ServiceConfig, Supervisor};

struct State(PathBuf);

impl State {
    fn new(name: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("portal-restart-{name}-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("runtime-continuity")).unwrap();
        Self(dir)
    }

    fn record(&self, text: &str) {
        std::fs::write(self.0.join("runtime-continuity/managed-restart.json"), text).unwrap();
    }

    fn asks(&self, phase: &str, pid: u32) {
        self.asks_since(phase, pid, 1);
    }

    fn asks_since(&self, phase: &str, pid: u32, at: u128) {
        self.record(&format!(
            r#"{{"id":"r1","phase":"{phase}","backend":{{"pid":{pid},"startedAt":{at},"name":"node"}},"result":null}}"#
        ));
    }
}

impl Drop for State {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A backend stand-in in Python: reports its address, answers every request with 200 and stops on SIGTERM.
/// Each one leaves its PID in the file `pids`.
fn stand_in(state: &Path, max_restarts: usize) -> Arc<Supervisor> {
    let script = "import http.server,json,os\n\
open('pids','a').write('%d\\n'%os.getpid())\n\
class H(http.server.BaseHTTPRequestHandler):\n\
\x20protocol_version='HTTP/1.1'\n\
\x20def do_GET(self):\n\
\x20\x20self.send_response(200);self.send_header('Content-Length','0');self.end_headers()\n\
\x20def log_message(self,*a):pass\n\
s=http.server.HTTPServer(('127.0.0.1',0),H)\n\
print(json.dumps({'url':'http://127.0.0.1:%d/'%s.server_port}),flush=True)\n\
s.serve_forever()";
    Supervisor::new(ServiceConfig {
        id: "stand-in".into(),
        program: "/usr/bin/python3".into(),
        args: vec!["-c".into(), script.into()],
        cwd: Some(state.to_path_buf()),
        env: vec![],
        parent_pid_env: None,
        health_path: "/".into(),
        startup_timeout: Duration::from_secs(20),
        max_restarts,
        restart_window: Duration::from_secs(60),
    })
}

#[test]
fn only_the_running_backend_can_ask_for_its_stop() {
    let state = State::new("asks");
    assert!(!asks_for_stop(&state.0, Some(41), |_| true), "no record");
    state.record("{");
    assert!(
        !asks_for_stop(&state.0, Some(41), |_| true),
        "damaged record"
    );
    state.asks("draining", 41);
    assert!(
        !asks_for_stop(&state.0, Some(41), |_| true),
        "still draining"
    );
    state.asks("stop_backend", 41);
    assert!(asks_for_stop(&state.0, Some(41), |_| true));
    assert!(
        !asks_for_stop(&state.0, Some(42), |_| true),
        "the record of a former backend"
    );
    assert!(
        !asks_for_stop(&state.0, Some(41), |_| false),
        "a former backend with the same PID"
    );
    assert!(!asks_for_stop(&state.0, None, |_| true), "no backend runs");
}

#[test]
fn replaces_the_backend_once_per_request() {
    let state = State::new("serve");
    let supervisor = stand_in(&state.0, 0);
    let at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis();
    supervisor.start().unwrap();
    let first = supervisor.status().pid.unwrap();
    let restarts = Restarts::default();

    restarts.serve(&state.0, &supervisor);
    assert_eq!(
        supervisor.status().pid,
        Some(first),
        "nothing asked for a restart"
    );

    state.asks("stop_backend", first);
    restarts.serve(&state.0, &supervisor);
    assert_eq!(
        supervisor.status().pid,
        Some(first),
        "a former process had this PID"
    );

    state.asks_since("stop_backend", first, at);
    restarts.serve(&state.0, &supervisor);
    let second = supervisor.status().pid.unwrap();
    assert_ne!(first, second);
    assert_eq!(supervisor.status().state, "running");

    // The new backend has not completed the record yet.
    restarts.serve(&state.0, &supervisor);
    assert_eq!(supervisor.status().pid, Some(second));

    state.asks("cancelled", second);
    restarts.force(&supervisor).unwrap();
    assert_ne!(
        supervisor.status().pid,
        Some(second),
        "the forced restart needs no request"
    );
    supervisor.stop();
}

#[test]
fn compares_the_start_time_that_ps_prints() {
    let text = "Wed Dec 16 11:08:27 2026\n";
    assert!(started_at(text, 1_797_419_307_000.0));
    assert!(started_at(text, 1_797_419_310_400.0));
    assert!(!started_at(text, 1_797_419_312_000.0));
    assert!(!started_at("", 1_797_419_307_000.0));
    assert!(started_at("Fri Jan  1 00:00:01 2027", 1_798_761_599_000.0));
}

#[test]
fn a_forced_restart_waits_for_the_start_after_a_crash() {
    let state = State::new("force");
    let supervisor = stand_in(&state.0, 5);
    supervisor.start().unwrap();
    let signal = |name: &str, pid: &str| {
        Command::new("/bin/kill")
            .args([name, pid])
            .output()
            .unwrap()
            .status
            .success()
    };
    signal("-KILL", &supervisor.status().pid.unwrap().to_string());
    while supervisor.status().state != "restarting" {
        std::thread::sleep(Duration::from_millis(20));
    }
    Restarts::default().force(&supervisor).unwrap();
    // Longer than the wait of the supervisor before its own start.
    std::thread::sleep(Duration::from_millis(2500));
    let pids = std::fs::read_to_string(state.0.join("pids")).unwrap();
    let running: Vec<_> = pids.lines().filter(|pid| signal("-0", pid)).collect();
    let expected = supervisor.status().pid.unwrap().to_string();
    supervisor.stop();
    for pid in &running {
        signal("-KILL", pid);
    }
    assert_eq!(running, [expected]);
}

#[test]
fn starts_at_most_three_times_and_not_after_a_stop() {
    let calls = Cell::new(0);
    let failing = || {
        calls.set(calls.get() + 1);
        Err("no answer".to_string())
    };
    assert!(start_with_retries(failing, || true).is_err());
    assert_eq!(calls.get(), 3);
    calls.set(0);
    assert!(start_with_retries(failing, || false).is_err());
    assert_eq!(calls.get(), 1);
    calls.set(0);
    let second_time = || {
        calls.set(calls.get() + 1);
        if calls.get() == 2 {
            Ok(())
        } else {
            Err("no answer".to_string())
        }
    };
    assert!(start_with_retries(second_time, || true).is_ok());
    assert_eq!(calls.get(), 2);
}

#[test]
fn reports_the_refusal_of_the_backend() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        for answer in [
            "200 OK\r\n\r\n{}",
            "409 Conflict\r\n\r\n{\"error\":\"in progress\"}",
        ] {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 1024];
            let read = stream.read(&mut request).unwrap();
            assert!(request[..read].starts_with(b"POST /api/restart HTTP/1.1\r\n"));
            write!(stream, "HTTP/1.1 {answer}").unwrap();
        }
    });
    assert!(request(&url).is_ok());
    assert!(request(&url).unwrap_err().contains("in progress"));
    server.join().unwrap();
    assert!(request(&url).unwrap_err().contains("did not answer"));
}
