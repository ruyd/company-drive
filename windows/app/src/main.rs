//! Company Drive for Windows: the company's drive in File Explorer, with a tray icon.
//!
//!   company-drive connect <drive address> <setup code>   connect this PC (trades the code for its own key)
//!   company-drive                                         run: the drive in Explorer and the tray icon
//!   company-drive disconnect                              remove the drive from Explorer and forget the key
#![windows_subsystem = "windows"]

mod api;
mod config;
mod log;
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
        Some("connect") if args.len() == 3 => connect(&args[1], &args[2]),
        Some("disconnect") => sync::disconnect(),
        Some("inspect") if args.len() == 2 => sync::inspect(std::path::Path::new(&args[1])),
        None | Some("run") => run(),
        _ => Err("usage: company-drive [run | connect <drive address> <setup code> | disconnect]".into()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            log::line(&format!("error: {e}"));
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    // one copy per Windows user
    let _guard = unsafe { CreateMutexW(None, true, &HSTRING::from("Local\\CompanyDrive")) };
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        return Err("Company Drive is already running".into());
    }
    config::Config::load()?; // not connected: say so before showing anything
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

fn connect(address: &str, code: &str) -> Result<(), String> {
    let base = api::normalize_base(address)?;
    let device = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "PC".into());
    let setup = api::redeem(&base, code, &device)?;
    let mut cfg = config::Config::load().unwrap_or_default();
    cfg.api_base = base;
    cfg.set_token(&setup.token)?;
    cfg.latest_change = 0;
    cfg.save()?;
    log::line(&format!("connected as {}", setup.email));
    Ok(())
}
