//! The supervisor gave up on the backend: tell the person, and leave a record for the next healthy backend, which tells
//! MAIN. The backend cannot report this itself.
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

const NOTIFIER: &str = "/usr/bin/osascript";
/// Fixed text only: nothing from the failure is put into a script.
const SCRIPT: &str = "display notification \"The backend stopped and is not started again. Open the app to see its status. If an update was interrupted, follow desktop/RECOVERY.md.\" with title \"Agent Portal\"";

pub struct FailureReport {
    file: PathBuf,
    notifier: PathBuf,
    reported: bool,
}

impl FailureReport {
    pub fn new(state: &Path) -> Self {
        Self::with_notifier(state, Path::new(NOTIFIER))
    }

    fn with_notifier(state: &Path, notifier: &Path) -> Self {
        Self {
            file: state.join("runtime-continuity/supervisor-failure.json"),
            notifier: notifier.to_path_buf(),
            reported: false,
        }
    }

    /// Follows the state of the supervisor and reports each failure once. True when this call reported one.
    /// During a desktop handover the update helper acts on the failure instead.
    pub fn observe(&mut self, state: &str, handover: bool) -> bool {
        if state == "running" {
            self.reported = false;
        }
        if state != "failed" || handover || self.reported {
            return false;
        }
        self.reported = true;
        if let Err(error) = self.write() {
            eprintln!("agent portal: cannot record the backend failure: {error}");
        }
        let shown = Command::new(&self.notifier)
            .args(["-e", SCRIPT])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        match shown {
            // Waited for in the background, so that it leaves no ended process behind.
            Ok(mut child) => {
                std::thread::spawn(move || child.wait());
            }
            Err(error) => eprintln!("agent portal: cannot show a system message: {error}"),
        }
        true
    }

    fn write(&self) -> std::io::Result<()> {
        let at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |time| time.as_millis());
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let temporary = self.file.with_extension("tmp");
        let id = format!("supervisor-{at}-{}", std::process::id());
        std::fs::write(&temporary, format!(r#"{{"id":"{id}","at":{at}}}"#))?;
        std::fs::rename(temporary, &self.file)
    }
}

#[cfg(test)]
mod tests {
    use super::FailureReport;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::time::Duration;

    struct Dir(PathBuf);

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn dir(name: &str) -> Dir {
        let dir =
            std::env::temp_dir().join(format!("portal-failure-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Dir(dir)
    }

    fn lines(file: &Path, wanted: usize) -> Vec<String> {
        for _ in 0..100 {
            let text = std::fs::read_to_string(file).unwrap_or_default();
            if text.lines().count() >= wanted {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let text = std::fs::read_to_string(file).unwrap_or_default();
        text.lines().map(String::from).collect()
    }

    #[test]
    fn tells_once_for_each_failure() {
        let dir = dir("once");
        let calls = dir.0.join("calls");
        let stub = dir.0.join("notifier");
        std::fs::write(
            &stub,
            format!("#!/bin/sh\necho \"$1 $2\" >> '{}'\n", calls.display()),
        )
        .unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut report = FailureReport::with_notifier(&dir.0, &stub);
        assert!(!report.observe("running", false));
        assert!(!report.observe("restarting", false));
        assert!(!report.observe("failed", true), "the update helper acts");
        assert!(report.observe("failed", false));
        assert!(!report.observe("failed", false));
        assert!(!report.observe("starting", false));
        assert_eq!(lines(&calls, 1).len(), 1);
        let file = dir.0.join("runtime-continuity/supervisor-failure.json");
        let record: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert!(record["id"].as_str().unwrap().starts_with("supervisor-"));
        assert!(record["at"].as_u64().unwrap() > 0);
        assert!(!report.observe("running", false));
        assert!(report.observe("failed", false));
        let shown = lines(&calls, 2);
        assert_eq!(shown.len(), 2);
        assert!(shown[0].starts_with("-e display notification"));
    }

    #[test]
    fn records_the_failure_when_no_message_can_be_shown() {
        let dir = dir("missing");
        let mut report = FailureReport::with_notifier(&dir.0, &dir.0.join("nowhere"));
        assert!(report.observe("failed", false));
        assert!(dir
            .0
            .join("runtime-continuity/supervisor-failure.json")
            .exists());
    }
}
