//! Company Drive for Windows: the company's drive in File Explorer, with a tray icon.
//!
//!   company-drive                       run (first launch from a download: connect, install, open from there)
//!   company-drive companydrive://setup?api=…&code=…   connect from the web page's "Connect this PC"
//!   company-drive connect <drive> <setup code>        connect by hand
//!   company-drive uninstall | disconnect | inspect <folder>
#![windows_subsystem = "windows"]

mod api;
mod config;
mod log;
mod setup;
mod sync;
mod tray;

use std::process::ExitCode;
use windows::{
    core::HSTRING,
    Win32::{
        Foundation::{GetLastError, ERROR_ALREADY_EXISTS},
        System::{Console::{AttachConsole, ATTACH_PARENT_PROCESS}, Threading::CreateMutexW},
    },
};

fn main() -> ExitCode {
    // started from a terminal: show the output there (a windows-subsystem app has no console of its own)
    unsafe { let _ = AttachConsole(ATTACH_PARENT_PROCESS); }
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("connect") if args.len() == 3 => setup::connect(&args[1], &args[2]).map(|_| ()),
        Some("disconnect") => sync::disconnect(),
        Some("uninstall") => setup::uninstall(),
        Some("inspect") if args.len() == 2 => sync::inspect(std::path::Path::new(&args[1])),
        _ => run(&args),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            log::line(&format!("error: {e}"));
            ExitCode::FAILURE
        }
    }
}

fn run(args: &[String]) -> Result<(), String> {
    setup::wait_for_previous(args);

    // "Connect this PC" on the web page
    if let Some(link) = args.iter().find(|a| a.to_lowercase().starts_with("companydrive:")) {
        if let Err(e) = setup::connect_from_link(link) {
            if e != "not connected" { setup::warn("Couldn't connect", &e); }
        }
    }
    // a download from the drive: "Connect this PC to …?"
    let from_download = setup::connect_from_download();

    let cfg = match config::Config::load() {
        Ok(c) => c,
        Err(_) => {
            setup::tell("Company Drive", "This PC isn't connected to a drive yet.\n\nOn your company's drive page, choose Get the Windows app and open the download from there.");
            return Ok(());
        }
    };

    // run from the download: install, then open the installed copy
    if !setup::is_installed_copy() {
        let name = cfg.drive_name.clone().or(from_download).unwrap_or_else(|| {
            api::Api::new(&cfg.api_base, &cfg.token().unwrap_or_default()).branding().map(|b| b.name).unwrap_or_else(|_| "Company Drive".into())
        });
        // a copy already running from there (an older version) makes way first
        if let Some(target) = setup::install_path(&name) { stop_running(&target); }
        let installed = setup::install(&name)?;
        setup::reopen(&installed)?;
        return Ok(());
    }

    setup::refresh_registration(cfg.drive_name.as_deref().unwrap_or("Company Drive"));

    // one copy per Windows user
    let _guard = unsafe { CreateMutexW(None, true, &HSTRING::from("Local\\CompanyDrive")) };
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        return Err("Company Drive is already running".into());
    }
    let shared = sync::Shared::new();
    let engine = shared.clone();
    std::thread::spawn(move || {
        if let Err(e) = sync::run(engine.clone()) {
            log::line(&format!("error: {e}"));
            engine.status.lock().unwrap().problem = Some(e);
        }
    });
    tray::run(shared);
    Ok(())
}

// Ends a running copy of the installed app (not this process): taskkill by its file name.
pub fn stop_running(installed: &std::path::Path) {
    let Some(name) = installed.file_name() else { return };
    let me = std::process::id();
    let _ = std::process::Command::new("taskkill")
        .args(["/f", "/fi"])
        .arg(format!("IMAGENAME eq {}", name.to_string_lossy()))
        .args(["/fi"])
        .arg(format!("PID ne {me}"))
        .output();
    // give Windows a moment to release the file
    std::thread::sleep(std::time::Duration::from_millis(800));
}
