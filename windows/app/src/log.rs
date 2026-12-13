//! One log file next to the config (%LOCALAPPDATA%\CompanyDrive\company-drive.log), plus the console.
use std::io::Write;

pub fn line(text: &str) {
    let s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let stamped = format!("{:02}:{:02}:{:02}Z {text}", (s / 3600) % 24, (s / 60) % 60, s % 60);
    println!("{stamped}");
    if let Ok(dir) = crate::config::dir() {
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("company-drive.log")) {
            let _ = writeln!(f, "{stamped}");
        }
    }
}
