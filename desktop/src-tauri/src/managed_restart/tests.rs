use super::{asks_for_stop, request, start_with_retries, Restarts};
use std::cell::Cell;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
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
        self.record(&format!(
            r#"{{"id":"r1","phase":"{phase}","backend":{{"pid":{pid},"startedAt":1,"name":"node"}},"result":null}}"#
        ));
    }
}

impl Drop for State {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A backend stand-in in Python: reports its address, answers every request with 200 and stops on SIGTERM.
fn stand_in(state: &Path) -> Arc<Supervisor> {
    let script = "import http.server,json\n\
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
        max_restarts: 0,
        restart_window: Duration::from_secs(60),
    })
}

#[test]
fn only_the_running_backend_can_ask_for_its_stop() {
    let state = State::new("asks");
    assert!(!asks_for_stop(&state.0, Some(41)), "no record");
    state.record("{");
    assert!(!asks_for_stop(&state.0, Some(41)), "damaged record");
    state.asks("draining", 41);
    assert!(!asks_for_stop(&state.0, Some(41)), "still draining");
    state.asks("stop_backend", 41);
    assert!(asks_for_stop(&state.0, Some(41)));
    assert!(
        !asks_for_stop(&state.0, Some(42)),
        "the record of a former backend"
    );
    assert!(!asks_for_stop(&state.0, None), "no backend runs");
}

#[test]
fn replaces_the_backend_once_per_request() {
    let state = State::new("serve");
    let supervisor = stand_in(&state.0);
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
