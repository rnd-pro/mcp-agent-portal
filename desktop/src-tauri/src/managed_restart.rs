//! One managed restart of the backend. The backend drains its work and records that it wants to be stopped; this app
//! is the only one that stops and starts it. The record names the process to stop, so it is carried out once.
use serde::Deserialize;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use symbiote_desktop::supervisor::Supervisor;

/// Tells the backend that this app reads the restart record.
pub const SUPPORT_ENV: &str = "PORTAL_DESKTOP_RESTART";
const START_ATTEMPTS: usize = 3;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Deserialize)]
struct Record {
    phase: String,
    backend: Process,
}

#[derive(Deserialize)]
struct Process {
    pid: u32,
}

/// The backend that runs now. While the supervisor starts one itself there is none to stop.
fn running_backend(supervisor: &Supervisor) -> Option<u32> {
    let status = supervisor.status();
    status.pid.filter(|_| status.state == "running")
}

/// Whether the backend that runs as `pid` asks to be stopped. A missing or damaged record asks for nothing.
fn asks_for_stop(state: &Path, pid: Option<u32>) -> bool {
    let Some(pid) = pid else { return false };
    std::fs::read(state.join("runtime-continuity/managed-restart.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Record>(&bytes).ok())
        .is_some_and(|record| record.phase == "stop_backend" && record.backend.pid == pid)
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
        if !asks_for_stop(state, running_backend(supervisor)) {
            return;
        }
        let _one = self.0.lock().unwrap();
        // The backend may have been replaced, or have withdrawn its request, while another restart ran.
        if !asks_for_stop(state, running_backend(supervisor)) {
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

    /// Stops the backend without a drain and starts it again, also when it does not answer.
    pub fn force(&self, supervisor: &Arc<Supervisor>) -> Result<(), String> {
        let _one = self.0.lock().unwrap();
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
