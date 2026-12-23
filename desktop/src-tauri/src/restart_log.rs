//! One line in the backend log for each backend the supervisor replaces. A replaced backend cannot report it itself.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

/// The time in UTC, as `2026-01-31T23:59:58Z`.
fn utc(seconds: u64) -> String {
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

/// Appends the reason; a log that cannot be written never stops the restart.
pub fn record(log_file: &Path, reason: Option<&str>) {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs());
    let line = format!(
        "[desktop] {} backend replaced: {}\n",
        utc(seconds),
        reason.unwrap_or("unknown reason")
    );
    let written = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_file)
        .and_then(|mut file| file.write_all(line.as_bytes()));
    if let Err(error) = written {
        eprintln!("agent portal: cannot log the restart: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::{record, utc};

    #[test]
    fn formats_utc_across_leap_days_and_year_ends() {
        assert_eq!(utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(utc(951_827_696), "2000-02-29T12:34:56Z");
        assert_eq!(utc(1_709_251_199), "2024-02-29T23:59:59Z");
        assert_eq!(utc(1_767_225_599), "2025-12-31T23:59:59Z");
    }

    #[test]
    fn appends_one_line_with_the_reason() {
        let file = std::env::temp_dir().join(format!("restart-log-{}.log", std::process::id()));
        std::fs::write(&file, "earlier\n").unwrap();
        record(&file, Some("agent-portal stopped answering /api/health"));
        let text = std::fs::read_to_string(&file).unwrap();
        std::fs::remove_file(&file).unwrap();
        let lines: Vec<_> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0], "earlier");
        assert!(lines[1].starts_with("[desktop] 20"));
        assert!(
            lines[1].ends_with("Z backend replaced: agent-portal stopped answering /api/health")
        );
    }
}
