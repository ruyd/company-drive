//! Windows client spike in Rust: register a drive in Explorer and serve files on demand, as a plain exe.
//!   drive-spike.exe            register, connect, create placeholders, serve until killed
//!   drive-spike.exe unregister remove the registration
use std::{collections::HashMap, fs::OpenOptions, io::Write, path::PathBuf, thread, time::Duration};

use cloud_filter::{
    error::CResult,
    filter::{info, ticket, Request, SyncFilter},
    metadata::Metadata,
    placeholder_create_info::PlaceholderCreateInfo,
    root::{HydrationType, PopulationType, SecurityId, Session, SyncRootIdBuilder, SyncRootInfo},
    utility::WriteAt,
};

fn files() -> HashMap<&'static str, Vec<u8>> {
    HashMap::from([
        ("Welcome.txt", b"Welcome to SodaPop Drive.\r\nThis file came from the Rust spike, on demand.\r\n".to_vec()),
        ("Notes.txt", "Placeholder hydrated by the Cloud Files API. ".repeat(200).into_bytes()),
    ])
}

fn log(line: &str) {
    let text = format!("{} {line}\r\n", chrono_less_time());
    print!("{text}");
    let path = std::env::current_exe().unwrap().with_file_name("spike-rs.log");
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = f.write_all(text.as_bytes());
    }
}

fn chrono_less_time() -> String {
    let s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
    format!("{:02}:{:02}:{:02}Z", (s / 3600) % 24, (s / 60) % 60, s % 60)
}

struct Filter {
    files: HashMap<&'static str, Vec<u8>>,
}

impl SyncFilter for Filter {
    fn fetch_data(&self, request: Request, ticket: ticket::FetchData, info: info::FetchData) -> CResult<()> {
        // the identity (blob) given to the placeholder: its name
        let name = String::from_utf8_lossy(request.file_blob()).to_string();
        let range = info.required_file_range();
        log(&format!("fetch {name} {range:?}"));
        let data = self.files.get(name.as_str()).cloned().unwrap_or_default();
        let end = (range.end as usize).min(data.len());
        let start = (range.start as usize).min(end);
        match ticket.write_at(&data[start..end], range.start) {
            Ok(()) => log("  transfer ok"),
            Err(e) => log(&format!("  transfer failed: {e}")),
        }
        Ok(())
    }
}

fn main() {
    if let Err(e) = run() {
        log(&format!("ERROR {e:?}"));
        std::process::exit(1);
    }
}

fn run() -> windows::core::Result<()> {
    let root = PathBuf::from(std::env::var("USERPROFILE").unwrap()).join("SodaPop Drive (rust spike)");
    let id = SyncRootIdBuilder::new("CompanyDriveSpikeRs")
        .user_security_id(SecurityId::current_user()?)
        .account_name("spike")
        .build();
    if std::env::args().nth(1).as_deref() == Some("unregister") {
        id.unregister()?;
        log("unregistered");
        return Ok(());
    }
    std::fs::create_dir_all(&root).unwrap();
    if !id.is_registered()? {
        id.register(
            SyncRootInfo::default()
                .with_display_name("SodaPop Drive (rust spike)")
                .with_icon(r"%SystemRoot%\system32\imageres.dll,-1043")
                .with_version("1")
                .with_hydration_type(HydrationType::Full)
                .with_population_type(PopulationType::AlwaysFull)
                .with_path(&root)?,
        )?;
    }
    log(&format!("registered at {}", root.display()));

    let files = files();
    let _connection = Session::new().connect(&root, Filter { files: files.clone() })?;
    log("connected");

    for (name, data) in &files {
        if root.join(name).exists() {
            continue;
        }
        let usn = PlaceholderCreateInfo::new(name)
            .metadata(Metadata::file().size(data.len() as u64))
            .blob(name.as_bytes().to_vec())
            .mark_in_sync()
            .create(&root)?;
        log(&format!("placeholder {name} ({} bytes), usn {usn:?}", data.len()));
    }
    log("serving");
    loop {
        thread::sleep(Duration::from_secs(3600));
    }
}
