//! Company Drive for Windows: the company's drive in File Explorer (phase 2: reads and writes).
//!
//!   company-drive connect <drive address> <setup code>   connect this PC (trades the code for its own key)
//!   company-drive                                         run: the drive in Explorer, files on demand, web changes
//!   company-drive disconnect                              remove the drive from Explorer and forget the key
mod api;
mod config;
mod log;
mod sync;

use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("connect") if args.len() == 3 => connect(&args[1], &args[2]),
        Some("disconnect") => sync::disconnect(),
        None | Some("run") => sync::run(),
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
