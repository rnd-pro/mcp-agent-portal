//! Lines in the backend log for a backend that stopped and what the supervisor did. The backend cannot report it itself.

use std::cell::Cell;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// The time in UTC, as `2026-01-31T23:59:58Z`.
pub fn utc(seconds: u64) -> String {
    let (days, rest) = ((seconds / 86_400) as i64, seconds % 86_400);
    // The civil date of a day count, with years that start in March so that a leap day ends its year.
    let shifted = days + 719_468;
    let era = shifted / 146_097;
    let day_of_era = shifted % 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    };
    let year = era * 400 + year_of_era + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rest / 3_600,
        rest / 60 % 60,
        rest % 60
    )
}

/// The line for a status of the supervisor, or none. `restarts` rises with each backend that stopped and is started
/// again; the same number with a new error means that this start failed.
fn message(state: &str, restarts: usize, logged: usize, error: Option<&str>) -> Option<String> {
    let event = match state {
        "restarting" if restarts > logged => "backend stopped, starting a new one",
        "restarting" => "backend start failed",
        "failed" => "backend failed, no further start",
        _ => return None,
    };
    Some(format!("{event}: {}", error.unwrap_or("unknown reason")))
}

/// Writes the lines of one supervisor.
pub struct RestartLog {
    file: PathBuf,
    logged: Cell<usize>,
}

impl RestartLog {
    pub fn new(file: PathBuf) -> Self {
        Self {
            file,
            logged: Cell::new(0),
        }
    }

    /// Appends the line, if the status needs one.
    pub fn record(&self, state: &str, restarts: usize, error: Option<&str>) {
        let logged = self.logged.replace(restarts);
        let Some(message) = message(state, restarts, logged, error) else {
            return;
        };
        append(&self.file, &message);
    }
}

/// Appends one line with the time. A log that cannot be written never stops the app.
pub fn append(file: &Path, message: &str) {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs());
    let line = format!("[desktop] {} {message}\n", utc(seconds));
    let written = OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
        .and_then(|mut file| file.write_all(line.as_bytes()));
    if let Err(error) = written {
        // Not eprintln!: it panics when stderr is closed.
        let _ = writeln!(
            std::io::stderr(),
            "agent portal: cannot write the backend log: {error}"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::{utc, RestartLog};

    #[test]
    fn formats_utc_across_leap_days_and_year_ends() {
        assert_eq!(utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(utc(951_827_696), "2000-02-29T12:34:56Z");
        assert_eq!(utc(1_709_251_199), "2024-02-29T23:59:59Z");
        assert_eq!(utc(1_767_225_599), "2025-12-31T23:59:59Z");
    }

    #[test]
    fn names_a_stop_a_failed_start_and_the_end_apart() {
        let file = std::env::temp_dir().join(format!("restart-log-{}.log", std::process::id()));
        std::fs::write(&file, "earlier\n").unwrap();
        let log = RestartLog::new(file.clone());
        log.record("running", 0, None);
        log.record("restarting", 1, Some("no answer"));
        log.record("restarting", 1, Some("cannot start"));
        log.record("restarting", 2, Some("exit status: 1"));
        log.record("running", 2, None);
        log.record("failed", 2, Some("keeps stopping"));
        log.record("stopped", 2, None);
        let text = std::fs::read_to_string(&file).unwrap();
        std::fs::remove_file(&file).unwrap();
        let mut lines = text.lines();
        assert_eq!(lines.next(), Some("earlier"));
        let messages: Vec<_> = lines
            .map(|line| line.split_once("Z ").expect("a time in UTC").1)
            .collect();
        assert_eq!(
            messages,
            [
                "backend stopped, starting a new one: no answer",
                "backend start failed: cannot start",
                "backend stopped, starting a new one: exit status: 1",
                "backend failed, no further start: keeps stopping",
            ]
        );
    }

    #[test]
    fn an_unwritable_log_is_no_panic() {
        RestartLog::new(std::env::temp_dir()).record("failed", 0, None);
    }
}
