//! One supervisor per managed state directory. The offline helper owns the switch.
use serde::Deserialize;
use std::fs::{self, File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Handover {
    pub id: String,
    pub phase: String,
    pub bundle: PathBuf,
    pub port: u16,
    pub generation: Option<u64>,
    pub project_root: PathBuf,
}

pub fn read(state: &Path) -> Result<Option<Handover>, String> {
    match fs::read(state.join("runtime-continuity/desktop-handover.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

pub fn terminal(record: &Handover) -> bool {
    matches!(record.phase.as_str(), "committed" | "rolled_back" | "cancelled")
}

/// Whether the update helper acts on this record. During the drain it does not run yet.
pub fn helper_acts(record: &Handover) -> bool {
    !terminal(record) && record.phase != "draining"
}

pub fn app_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let app = exe.parent()?.parent()?.parent()?;
    (app.extension()?.to_str()? == "app").then(|| app.to_path_buf())
}

pub fn state_arg() -> Option<PathBuf> {
    let mut args = std::env::args_os().skip(1);
    match (args.next(), args.next()) {
        (Some(flag), Some(value)) if flag == "--portal-handover-state-dir" => Some(PathBuf::from(value)),
        _ => None,
    }
}

pub fn startup(state: &Path, bundle: &Path) -> Result<Option<Handover>, String> {
    let Some(record) = read(state)? else { return Ok(None) };
    if record.bundle != bundle {
        return Err("Another bundle owns this desktop state.".into());
    }
    // During the drain nothing has been replaced: the backend this app starts ends that handover.
    if terminal(&record) || matches!(record.phase.as_str(), "draining" | "candidate_starting" | "restoring") {
        return Ok(Some(record));
    }
    Err("Desktop handover is in progress. See the offline recovery procedure.".into())
}

/// Keep the lock inode open for the lifetime of the desktop.
pub struct SupervisorLease {
    _file: File,
}

impl SupervisorLease {
    pub fn acquire(state: &Path) -> Result<Self, String> {
        let dir = state.join("runtime-continuity");
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        let mut file = OpenOptions::new().read(true).write(true).create(true)
            .open(dir.join("desktop-supervisor.lock")).map_err(|error| error.to_string())?;
        #[cfg(target_os = "macos")]
        {
            use std::os::fd::AsRawFd;
            extern "C" {
                fn flock(fd: i32, operation: i32) -> i32;
            }
            // LOCK_EX | LOCK_NB
            if unsafe { flock(file.as_raw_fd(), 2 | 4) } != 0 {
                return Err("Another desktop supervisor owns this state.".into());
            }
        }
        #[cfg(not(target_os = "macos"))]
        return Err("Managed desktop handover requires macOS.".into());
        file.set_len(0).map_err(|error| error.to_string())?;
        file.seek(SeekFrom::Start(0)).map_err(|error| error.to_string())?;
        write!(file, "{}", std::process::id()).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
        Ok(Self { _file: file })
    }
}

#[cfg(test)]
mod tests {
    use super::{helper_acts, startup};
    use std::path::Path;

    #[test]
    fn starts_after_an_interrupted_drain_but_not_during_the_switch() {
        let state = std::env::temp_dir().join(format!("portal-handover-{}", std::process::id()));
        std::fs::create_dir_all(state.join("runtime-continuity")).unwrap();
        let bundle = Path::new("/synthetic/Agent Portal.app");
        let start = |phase: &str| {
            let record = format!(
                r#"{{"id":"h1","phase":"{phase}","bundle":"{}","port":49300,"projectRoot":"/synthetic"}}"#,
                bundle.display()
            );
            std::fs::write(state.join("runtime-continuity/desktop-handover.json"), record).unwrap();
            startup(&state, bundle)
        };
        let drained = start("draining").unwrap().unwrap();
        assert!(!helper_acts(&drained), "a failing backend is reported");
        for phase in ["stop_desktop", "snapshotting", "replacing", "stop_for_restore", "restoring_state"] {
            assert!(start(phase).is_err(), "{phase}");
        }
        assert!(helper_acts(&start("candidate_starting").unwrap().unwrap()));
        assert!(!helper_acts(&start("cancelled").unwrap().unwrap()));
        std::fs::remove_dir_all(&state).unwrap();
    }
}
