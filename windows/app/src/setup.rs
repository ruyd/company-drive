//! Installing and connecting, the Windows counterpart of the Mac's Connect Drive.app:
//!
//! - The download is this exe with a 4 KB setup slot the drive fills in per download (api/src/winconfig.ts):
//!   the drive's address, name and a one-time setup code, as JSON padded with spaces. An unfilled slot keeps
//!   its marker. The exe is not signed (yet), so changing those bytes needs nothing else.
//! - First launch from the download: "Connect this PC to <drive>?", then the app copies itself to
//!   %LOCALAPPDATA%\Programs\<drive>\<drive>.exe, adds a Start menu shortcut, an entry in Settings > Apps,
//!   the companydrive:// link and start at sign-in, and opens from there.
//! - Update: the newer exe from the drive replaces this one (renamed aside while it runs) and opens.
use std::path::{Path, PathBuf};

use serde::Deserialize;
use windows::{
    core::{HSTRING, PCWSTR},
    Win32::{
        System::{
            Com::{CoCreateInstance, CoInitializeEx, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED},
            Registry::{RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_DWORD, REG_OPTION_NON_VOLATILE, REG_SZ},
        },
        UI::{
            Shell::{IShellLinkW, ShellLink},
            WindowsAndMessaging::{MessageBoxW, IDYES, MB_ICONINFORMATION, MB_ICONQUESTION, MB_ICONWARNING, MB_OK, MB_YESNO, MESSAGEBOX_STYLE},
        },
    },
};
use windows::core::Interface;

use crate::{api, config, log};

/// The setup slot: 4096 bytes starting and ending with the marker, spaces in between. The drive overwrites
/// all of it with JSON padded with spaces. Read with read_volatile: the bytes change after the build.
#[used]
#[unsafe(no_mangle)]
static COMPANY_DRIVE_SETUP: [u8; 4096] = {
    let mut slot = [b' '; 4096];
    let marker = *b"#CDWIN1#";
    let mut i = 0;
    while i < 8 {
        slot[i] = marker[i];
        slot[4096 - 8 + i] = marker[i];
        i += 1;
    }
    slot
};

#[derive(Deserialize, Clone)]
pub struct Download {
    pub drive: String,
    pub name: String,
    pub code: String,
}

/// What the drive wrote into this download, if anything.
pub fn download_config() -> Option<Download> {
    let bytes = unsafe { std::ptr::read_volatile(&COMPANY_DRIVE_SETUP) };
    let text = std::str::from_utf8(&bytes).ok()?.trim();
    if !text.starts_with('{') { return None }
    #[derive(Deserialize)]
    struct Raw { v: String, drive: String, #[serde(default)] name: String, code: String }
    let raw: Raw = serde_json::from_str(text).ok()?;
    if raw.v != "1" || !raw.drive.starts_with("https://") || raw.code.is_empty() { return None }
    let name = if raw.name.is_empty() { "your company's drive".into() } else { raw.name };
    Some(Download { drive: raw.drive, name, code: raw.code })
}

pub fn message(title: &str, text: &str, style: MESSAGEBOX_STYLE) -> i32 {
    unsafe { MessageBoxW(None, &HSTRING::from(text), &HSTRING::from(title), style).0 }
}

pub fn ask(title: &str, text: &str) -> bool {
    message(title, text, MB_YESNO | MB_ICONQUESTION) == IDYES.0
}

pub fn tell(title: &str, text: &str) {
    message(title, text, MB_OK | MB_ICONINFORMATION);
}

pub fn warn(title: &str, text: &str) {
    message(title, text, MB_OK | MB_ICONWARNING);
}

/// Trades a setup code for this PC's own key and saves the connection.
pub fn connect(drive: &str, code: &str) -> Result<String, String> {
    let base = api::normalize_base(drive)?;
    let device = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "PC".into());
    let setup = api::redeem(&base, code, &device)?;
    let mut cfg = config::Config::load().unwrap_or_default();
    let switching = !cfg.api_base.is_empty() && cfg.api_base != base;
    if switching { let _ = crate::sync::disconnect_quietly(&cfg); }
    cfg.api_base = base;
    cfg.set_token(&setup.token)?;
    cfg.latest_change = 0;
    cfg.save()?;
    log::line(&format!("connected as {}", setup.email));
    Ok(setup.email)
}

/// On first launch from a download that carries a setup code: ask, connect. Returns the drive's name when
/// this PC is now connected through it.
pub fn connect_from_download() -> Option<String> {
    let d = download_config()?;
    let cfg = config::Config::load().ok();
    if let Some(cfg) = &cfg {
        if cfg.api_base == api::normalize_base(&d.drive).unwrap_or_default() { return Some(d.name) } // already
    }
    let host = d.drive.trim_start_matches("https://");
    let mut text = format!("This app was downloaded from {host}. Files you put in this drive will be stored there.");
    if cfg.is_some() {
        text += "\n\nThis PC is connected to another drive now. It will switch drives; files not yet uploaded are kept.";
    }
    if !ask(&format!("Connect this PC to {}?", d.name), &text) { return None }
    match connect(&d.drive, &d.code) {
        Ok(_) => Some(d.name),
        Err(e) => {
            warn(&format!("Couldn't connect to {}", d.name), &format!(
                "{e}\n\nOn the drive's web page, choose Get the Windows app to download it again (its code works once, for 15 minutes)."));
            None
        }
    }
}

/// companydrive://setup?api=<drive>&code=<code> (the web page's "Connect this PC").
pub fn connect_from_link(link: &str) -> Result<String, String> {
    let query = link.split_once('?').map(|(_, q)| q).ok_or("that link isn't a setup link")?;
    let mut drive = None;
    let mut code = None;
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let v = percent_decode(v);
        match k { "api" => drive = Some(v), "code" => code = Some(v), _ => {} }
    }
    let (drive, code) = (drive.ok_or("no drive in the link")?, code.ok_or("no code in the link")?);
    let host = drive.trim_start_matches("https://").to_string();
    if !ask(&format!("Connect this PC to the drive at {host}?"),
        "Only connect if you just clicked \u{201c}Connect this PC\u{201d} on your company's drive page. Files you put in this drive will be stored there.") {
        return Err("not connected".into());
    }
    connect(&drive, &code)
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 3 <= b.len() {
            if let Ok(x) = u8::from_str_radix(&s[i + 1..i + 3], 16) { out.push(x); i += 3; continue; }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

// ---- installing ----

pub fn safe_name(name: &str) -> String {
    let s: String = name.chars().map(|c| if "<>:\"/\\|?*".contains(c) || c.is_control() { ' ' } else { c }).collect();
    let s = s.trim().trim_end_matches('.').trim().to_string();
    if s.is_empty() { "Company Drive".into() } else { s }
}

fn programs_dir() -> Option<PathBuf> {
    std::env::var("LOCALAPPDATA").ok().map(|d| PathBuf::from(d).join("Programs"))
}

/// Where this drive's app lives: %LOCALAPPDATA%\Programs\<drive>\<drive>.exe
pub fn install_path(drive_name: &str) -> Option<PathBuf> {
    let n = safe_name(drive_name);
    programs_dir().map(|p| p.join(&n).join(format!("{n}.exe")))
}

pub fn is_installed_copy() -> bool {
    let (Ok(exe), Some(programs)) = (std::env::current_exe(), programs_dir()) else { return false };
    exe.to_string_lossy().to_lowercase().starts_with(&programs.to_string_lossy().to_lowercase())
}

/// Copies this exe into place (or updates the copy there), registers it, and returns its path.
pub fn install(drive_name: &str) -> Result<PathBuf, String> {
    let target = install_path(drive_name).ok_or("no LOCALAPPDATA")?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(target.parent().unwrap()).map_err(|e| e.to_string())?;
    if exe != target {
        // a running older copy is renamed aside (Windows lets a running exe be renamed, not replaced)
        if target.exists() {
            let old = target.with_extension("old.exe");
            let _ = std::fs::remove_file(&old);
            std::fs::rename(&target, &old).map_err(|e| format!("couldn't replace the installed app: {e}"))?;
        }
        std::fs::copy(&exe, &target).map_err(|e| format!("couldn't install the app: {e}"))?;
    }
    register(drive_name, &target, true);
    log::line(&format!("installed at {}", target.display()));
    Ok(target)
}

fn reg_set(key: HKEY, name: &str, value: &str) {
    let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = unsafe { std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2) };
    unsafe { let _ = RegSetValueExW(key, &HSTRING::from(name), None, REG_SZ, Some(bytes)); }
}

fn reg_dword(key: HKEY, name: &str, value: u32) {
    unsafe { let _ = RegSetValueExW(key, &HSTRING::from(name), None, REG_DWORD, Some(&value.to_le_bytes())); }
}

fn with_key(path: &str, f: impl FnOnce(HKEY)) {
    unsafe {
        let mut key = HKEY::default();
        if RegCreateKeyExW(HKEY_CURRENT_USER, &HSTRING::from(path), None, PCWSTR::null(), REG_OPTION_NON_VOLATILE, KEY_WRITE, None, &mut key, None).is_ok() {
            f(key);
            let _ = RegCloseKey(key);
        }
    }
}

const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\CompanyDrive";
const LINK_KEY: &str = r"Software\Classes\companydrive";
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

/// The installed copy, at each start: its entries (version in Settings > Apps, shortcut, link, sign-in start)
/// match this version and place, also after an update in place.
pub fn refresh_registration(drive_name: &str) {
    // start at sign-in stays as the person left it (the tray's checkbox)
    if let Ok(exe) = std::env::current_exe() { register(drive_name, &exe, crate::tray::starts_at_login()); }
}

fn register(drive_name: &str, exe: &Path, start_at_sign_in: bool) {
    let exe_q = format!("\"{}\"", exe.display());
    with_key(UNINSTALL_KEY, |k| {
        reg_set(k, "DisplayName", drive_name);
        reg_set(k, "DisplayVersion", env!("CARGO_PKG_VERSION"));
        reg_set(k, "Publisher", "Company Drive (open source)");
        reg_set(k, "DisplayIcon", &exe.display().to_string());
        reg_set(k, "UninstallString", &format!("{exe_q} uninstall"));
        reg_set(k, "InstallLocation", &exe.parent().unwrap().display().to_string());
        reg_dword(k, "NoModify", 1);
        reg_dword(k, "NoRepair", 1);
    });
    with_key(LINK_KEY, |k| {
        reg_set(k, "", "URL:Company Drive");
        reg_set(k, "URL Protocol", "");
    });
    with_key(&format!(r"{LINK_KEY}\shell\open\command"), |k| reg_set(k, "", &format!("{exe_q} \"%1\"")));
    if start_at_sign_in { with_key(RUN_KEY, |k| reg_set(k, "CompanyDrive", &exe_q)); }
    let _ = make_shortcut(drive_name, exe);
}

fn start_menu_link(drive_name: &str) -> Option<PathBuf> {
    std::env::var("APPDATA").ok().map(|d| {
        PathBuf::from(d).join(r"Microsoft\Windows\Start Menu\Programs").join(format!("{}.lnk", safe_name(drive_name)))
    })
}

fn make_shortcut(drive_name: &str, exe: &Path) -> Result<(), String> {
    let link = start_menu_link(drive_name).ok_or("no APPDATA")?;
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let shell: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(|e| e.to_string())?;
        shell.SetPath(&HSTRING::from(exe.as_os_str())).map_err(|e| e.to_string())?;
        shell.SetDescription(&HSTRING::from(format!("{drive_name} in File Explorer"))).map_err(|e| e.to_string())?;
        let file: IPersistFile = shell.cast().map_err(|e| e.to_string())?;
        file.Save(&HSTRING::from(link.as_os_str()), true).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// "company-drive uninstall" (Settings > Apps): the drive leaves File Explorer, the app and its entries go.
/// Files not yet uploaded stay in the drive's folder.
pub fn uninstall() -> Result<(), String> {
    let cfg = config::Config::load().ok();
    let name = cfg.as_ref().and_then(|c| c.drive_name.clone()).unwrap_or_else(|| "Company Drive".into());
    if !ask(&format!("Uninstall {name}?"), &format!("{name} leaves File Explorer and this PC forgets its key. Files on the drive stay there; files here that weren't uploaded yet stay in the folder.")) {
        return Ok(());
    }
    // the running app (tray) first: it holds the drive's connection
    if let Ok(exe) = std::env::current_exe() { crate::stop_running(&exe); }
    let kept = cfg.as_ref().map(|c| crate::sync::remove_drive_folder(c)).unwrap_or(0);
    let _ = config::Config::forget();
    unsafe {
        let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(UNINSTALL_KEY));
        let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(LINK_KEY));
    }
    with_key(RUN_KEY, |k| unsafe { let _ = windows::Win32::System::Registry::RegDeleteValueW(k, &HSTRING::from("CompanyDrive")); });
    if let Some(link) = start_menu_link(&name) { let _ = std::fs::remove_file(link); }
    tell("Company Drive", &if kept > 0 {
        format!("{name} was removed from this PC. {kept} file(s) that weren't uploaded yet were kept in its folder.")
    } else {
        format!("{name} was removed from this PC.")
    });
    // the exe can't delete itself while it runs: a short-lived cmd does it just after this process ends
    // (started only after the message above is closed, which kept the exe in use before)
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let _ = std::process::Command::new("cmd")
                .args(["/c", "ping", "-n", "3", "127.0.0.1", ">nul", "&", "rmdir", "/s", "/q"])
                .arg(dir)
                .spawn();
        }
    }
    Ok(())
}

/// Opens a copy of this app (the installed one, or the updated one) and lets this one end.
pub fn reopen(exe: &Path) -> Result<(), String> {
    std::process::Command::new(exe)
        .arg("--after")
        .arg(std::process::id().to_string())
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Started by reopen(): waits (up to 10 s) for the previous copy to end, and tidies after an update.
pub fn wait_for_previous(args: &[String]) {
    if let Some(i) = args.iter().position(|a| a == "--after") {
        if let Some(pid) = args.get(i + 1).and_then(|p| p.parse::<u32>().ok()) {
            for _ in 0..50 {
                if !process_alive(pid) { break }
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let _ = std::fs::remove_file(exe.with_extension("old.exe"));
    }
}

fn process_alive(pid: u32) -> bool {
    use windows::Win32::{Foundation::{CloseHandle, WAIT_TIMEOUT}, System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE}};
    unsafe {
        match OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            Ok(h) => {
                let alive = WaitForSingleObject(h, 0) == WAIT_TIMEOUT;
                let _ = CloseHandle(h);
                alive
            }
            Err(_) => false,
        }
    }
}

/// Update: downloads the drive's Windows app for this PC's chip, puts it in this exe's place and opens it.
pub fn update(api: &api::Api) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    let new = exe.with_extension("new.exe");
    api.download_url(&format!("{}/download/windows?arch={arch}", api.base()), &new)?;
    let bytes = std::fs::read(&new).map_err(|e| e.to_string())?;
    if bytes.len() < 100_000 || &bytes[..2] != b"MZ" {
        let _ = std::fs::remove_file(&new);
        return Err("the drive didn't send a Windows app".into());
    }
    let old = exe.with_extension("old.exe");
    let _ = std::fs::remove_file(&old);
    std::fs::rename(&exe, &old).map_err(|e| e.to_string())?;
    if let Err(e) = std::fs::rename(&new, &exe) {
        let _ = std::fs::rename(&old, &exe);
        return Err(e.to_string());
    }
    reopen(&exe)
}
