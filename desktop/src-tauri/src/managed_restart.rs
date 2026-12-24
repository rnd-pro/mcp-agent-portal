//! One managed restart of the backend. The backend drains its work and records that it wants to be stopped; this app
//! is the only one that stops and starts it. The record names the process to stop, so it is carried out once.
use crate::restart_log;
use serde::Deserialize;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use symbiote_desktop::supervisor::Supervisor;

/// Tells the backend that this app reads the restart record.
pub const SUPPORT_ENV: &str = "PORTAL_DESKTOP_RESTART";
const START_ATTEMPTS: usize = 3;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);
const PS_TIMEOUT: Duration = Duration::from_secs(2);
/// `ps` gives whole seconds; the same tolerance as in the backend.
const START_TOLERANCE_SECONDS: u64 = 3;
/// The supervisor waits 1 s before it starts a backend that ended by itself.
const OWN_START_LIMIT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
struct Record {
    phase: String,
    backend: Process,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Process {
    pid: u32,
    /// Milliseconds since 1970.
    started_at: f64,
}

/// The backend that runs now. While the supervisor starts one itself there is none to stop.
fn running_backend(supervisor: &Supervisor) -> Option<u32> {
    let status = supervisor.status();
    status.pid.filter(|_| status.state == "running")
}

/// The start of a process in the words of `ps`, as `Wed Dec 16 11:08:27 2026` in UTC. None when it cannot be read in time.
fn start_text(pid: u32) -> Option<String> {
    let mut child = Command::new("/bin/ps")
        .args(["-o", "lstart=", "-p", &pid.to_string()])
        .env("LC_ALL", "C")
        .env("TZ", "UTC0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + PS_TIMEOUT;
    while child.try_wait().ok()?.is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let mut text = String::new();
    child.stdout.take()?.read_to_string(&mut text).ok()?;
    Some(text)
}

/// `Wed Dec 16 11:08:27 2026` as `2026-12-16T11:08:27Z`.
fn utc_of(text: &str) -> Option<String> {
    let parts: Vec<_> = text.split_whitespace().collect();
    let [_, month, day, time, year] = parts[..] else {
        return None;
    };
    let month = "JanFebMarAprMayJunJulAugSepOctNovDec".find(month)? / 3 + 1;
    Some(format!("{year}-{month:02}-{day:0>2}T{time}Z"))
}

/// Whether `text` of `ps` names the start time `at` in milliseconds.
fn started_at(text: &str, at: f64) -> bool {
    let first = (at / 1000.0) as u64;
    utc_of(text).is_some_and(|started| {
        (first.saturating_sub(START_TOLERANCE_SECONDS)..=first + START_TOLERANCE_SECONDS)
            .any(|second| restart_log::utc(second) == started)
    })
}

/// Whether the record names this process, not a former one with the same PID.
fn is_process(process: &Process) -> bool {
    start_text(process.pid).is_some_and(|text| started_at(&text, process.started_at))
}

/// Whether the backend that runs as `pid` asks to be stopped. A missing or damaged record asks for nothing.
fn asks_for_stop(state: &Path, pid: Option<u32>, same: impl Fn(&Process) -> bool) -> bool {
    let Some(pid) = pid else { return false };
    std::fs::read(state.join("runtime-continuity/managed-restart.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Record>(&bytes).ok())
        .is_some_and(|record| {
            record.phase == "stop_backend" && record.backend.pid == pid && same(&record.backend)
        })
}

/// Starts again after a failed start, while `may_retry` allows it.
fn start_with_retries(
    mut start: impl FnMut() -> Result<(), String>,
    may_retry: impl Fn() -> bool,
) -> Result<(), String> {
    let mut result = start();
    for _ in 1..START_ATTEMPTS {
        if result.is_ok() || !may_retry() {
            break;
        }
        result = start();
    }
    result
}

/// Lets one restart run at a time: two starts at once would leave a backend without a supervisor.
#[derive(Default)]
pub struct Restarts(Mutex<()>);

impl Restarts {
    /// Carries out the restart the running backend asks for, if any.
    pub fn serve(&self, state: &Path, supervisor: &Arc<Supervisor>) {
        if !asks_for_stop(state, running_backend(supervisor), is_process) {
            return;
        }
        let _one = self.0.lock().unwrap();
        // The backend may have been replaced, or have withdrawn its request, while another restart ran.
        if !asks_for_stop(state, running_backend(supervisor), is_process) {
            return;
        }
        let result = start_with_retries(
            || supervisor.restart().map(|_| ()),
            || supervisor.status().state == "failed",
        );
        if let Err(error) = result {
            eprintln!("agent portal: managed restart failed: {error}");
        }
    }

    /// Stops the backend without a drain and starts it again, also when it does not answer. A start the supervisor
    /// is about to make itself comes first: a second one beside it would leave two backends.
    pub fn force(&self, supervisor: &Arc<Supervisor>) -> Result<(), String> {
        let _one = self.0.lock().unwrap();
        let deadline = Instant::now() + OWN_START_LIMIT;
        while supervisor.status().state == "restarting" && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        supervisor.restart().map(|_| ())
    }
}

/// Asks the backend at `url` to restart itself. The error is its refusal, or why it did not answer.
pub fn request(url: &str) -> Result<(), String> {
    let host = url.trim_start_matches("http://").trim_end_matches('/');
    let address = host
        .parse()
        .map_err(|_| format!("invalid backend address {host}"))?;
    let send = || -> std::io::Result<String> {
        let mut stream = TcpStream::connect_timeout(&address, REQUEST_TIMEOUT)?;
        stream.set_read_timeout(Some(REQUEST_TIMEOUT))?;
        stream.set_write_timeout(Some(REQUEST_TIMEOUT))?;
        let request = format!(
            "POST /api/restart HTTP/1.1\r\nHost: {host}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(request.as_bytes())?;
        let mut answer = String::new();
        stream.read_to_string(&mut answer)?;
        Ok(answer)
    };
    let answer = send().map_err(|error| format!("the backend did not answer: {error}"))?;
    if answer.starts_with("HTTP/1.1 200") {
        return Ok(());
    }
    let body = answer.split_once("\r\n\r\n").map_or("", |(_, body)| body);
    Err(format!("the backend refused: {}", body.trim()))
}

#[cfg(test)]
mod tests;
