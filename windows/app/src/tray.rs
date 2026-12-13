//! The tray icon and its menu: the Windows counterpart of the Mac app's menu bar panel.
//!
//!   SodaPop Drive                      (title)
//!   Up to date · checked just now      (status)
//!   12 MB of 10 GB free used · …       (usage)
//!   ─────
//!   Open in File Explorer
//!   Open the web app                   (signed in, through a one-time code)
//!   Check for changes now
//!   Version 0.2.17 is on the drive     (only when the drive has a newer app)
//!   ─────
//!   Start when I sign in to Windows    (checkbox)
//!   Uninstall SodaPop Drive…           (asks first)
//!   Quit SodaPop Drive
//!   Version 0.2.16
use std::{sync::Arc, time::Instant};

use tray_icon::{
    menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem},
    Icon, TrayIconBuilder,
};
use windows::{
    core::{HSTRING, PCWSTR},
    Win32::{
        System::Registry::{
            RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
            KEY_SET_VALUE, REG_SZ,
        },
        UI::{
            Shell::ShellExecuteW,
            WindowsAndMessaging::{DispatchMessageW, GetMessageW, KillTimer, PostQuitMessage, SetTimer, TranslateMessage, MSG, SW_SHOWNORMAL},
        },
    },
};

use crate::{log, sync::Shared};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "CompanyDrive";

pub fn run(shared: Arc<Shared>) {
    let rgba = include_bytes!("../assets/tray-32.rgba").to_vec();
    let icon = Icon::from_rgba(rgba, 32, 32).expect("tray icon");

    let title = MenuItem::new("Company Drive", false, None);
    let status = MenuItem::new("Starting…", false, None);
    let usage = MenuItem::new("", false, None);
    let open_explorer = MenuItem::new("Open in File Explorer", true, None);
    let open_web = MenuItem::new("Open the web app", true, None);
    let check = MenuItem::new("Check for changes now", true, None);
    let newer = MenuItem::new("", false, None);
    let at_login = CheckMenuItem::new("Start when I sign in to Windows", true, starts_at_login(), None);
    let uninstall = MenuItem::new("Uninstall…", true, None);
    let quit = MenuItem::new("Quit", true, None);
    let version = MenuItem::new(format!("Version {VERSION}"), false, None);

    let menu = Menu::new();
    let _ = menu.append_items(&[
        &title, &status, &usage, &PredefinedMenuItem::separator(), &open_explorer, &open_web, &check,
        &PredefinedMenuItem::separator(), &at_login, &uninstall, &quit, &version,
    ]);
    let tray = TrayIconBuilder::new().with_menu(Box::new(menu.clone())).with_tooltip("Company Drive").with_icon(icon).build();
    let tray = match tray {
        Ok(t) => t,
        Err(e) => {
            log::line(&format!("no tray icon: {e}"));
            return;
        }
    };

    // first start: start at sign-in by default, as the Mac app does
    if !starts_at_login() && !crate::config::dir().map(|d| d.join("login-asked").exists()).unwrap_or(true) {
        set_start_at_login(true);
        at_login.set_checked(true);
        if let Ok(d) = crate::config::dir() { let _ = std::fs::write(d.join("login-asked"), ""); }
    }

    let mut newer_shown = false;
    let mut updating = false;
    unsafe {
        let timer = SetTimer(None, 0, 1000, None);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);

            while let Ok(event) = MenuEvent::receiver().try_recv() {
                let id = event.id();
                if id == open_explorer.id() {
                    let root = shared.status.lock().unwrap().root.clone();
                    shell_open(&root.to_string_lossy());
                } else if id == open_web.id() {
                    open_web_app(&shared);
                } else if id == check.id() {
                    if let Some(tx) = shared.check_now.lock().unwrap().as_ref() { let _ = tx.send(()); }
                    status.set_text("Checking…");
                } else if id == at_login.id() {
                    set_start_at_login(at_login.is_checked());
                } else if id == newer.id() {
                    newer.set_text("Updating…");
                    let api = shared.api.lock().unwrap().clone();
                    match api.map(|a| crate::setup::update(&a)) {
                        Some(Ok(())) => {
                            updating = true;
                            PostQuitMessage(0); // the new version opens and takes over
                        }
                        Some(Err(e)) => {
                            log::line(&format!("update: {e}"));
                            crate::setup::warn("Couldn't update", &format!("{e}\n\nOn the drive's web page, choose Get the Windows app."));
                        }
                        None => {}
                    }
                } else if id == uninstall.id() {
                    // a separate run of this exe asks first; on Yes it closes this one and removes everything
                    if let Ok(exe) = std::env::current_exe() {
                        let _ = std::process::Command::new(exe).arg("uninstall").spawn();
                    }
                } else if id == quit.id() {
                    PostQuitMessage(0);
                }
            }

            // refresh the texts once a second
            let st = shared.status.lock().unwrap().clone();
            if !st.drive_name.is_empty() {
                title.set_text(&st.drive_name);
                quit.set_text(format!("Quit {}", st.drive_name));
                uninstall.set_text(format!("Uninstall {}…", st.drive_name));
            }
            let line = match (&st.problem, st.last_check) {
                (Some(p), _) => p.clone(),
                (None, Some(t)) => format!("Up to date · checked {}", ago(t)),
                (None, None) => "Starting…".into(),
            };
            if status.text() != "Checking…" || st.last_check.is_some_and(|t| t.elapsed().as_secs() < 2) {
                status.set_text(&line);
            }
            let _ = tray.set_tooltip(Some(format!("{} — {line}", if st.drive_name.is_empty() { "Company Drive" } else { &st.drive_name })));
            // the drive's summary is "space · cost · people": the menu shows space and cost
            usage.set_text(st.usage.as_deref().map(|u| u.split(" · ").take(2).collect::<Vec<_>>().join(" · ")).unwrap_or_default());
            match st.drive_version.as_deref().filter(|v| is_newer(v, VERSION)) {
                Some(v) => {
                    if newer.text() != "Updating…" { newer.set_text(format!("Update to version {v}")); }
                    newer.set_enabled(true);
                    if !newer_shown { let _ = menu.insert(&newer, 7); newer_shown = true; }
                }
                None => {
                    if newer_shown { let _ = menu.remove(&newer); newer_shown = false; }
                }
            }
        }
        let _ = KillTimer(None, timer);
    }
    log::line(if updating { "restarting as the new version" } else { "quit from the tray" });
}

fn ago(t: Instant) -> String {
    let s = t.elapsed().as_secs();
    if s < 60 { "just now".into() } else if s < 3600 { format!("{} min ago", s / 60) } else { format!("{} h ago", s / 3600) }
}

fn is_newer(a: &str, b: &str) -> bool {
    let p = |v: &str| v.split('.').map(|x| x.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    let (a, b) = (p(a), p(b));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y { return x > y }
    }
    false
}

fn shell_open(target: &str) {
    unsafe {
        ShellExecuteW(None, &HSTRING::from("open"), &HSTRING::from(target), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL);
    }
}

// The drive's web page, signed in as this PC's person (a one-time code after the #), or the plain page.
fn open_web_app(shared: &Shared) {
    let Some(api) = shared.api.lock().unwrap().clone() else { return };
    let base = api.base().trim_end_matches('/').to_string();
    let url = match api.web_signin_code() {
        Ok(code) => format!("{base}/#/signin?code={code}"),
        Err(e) => {
            log::line(&format!("web sign-in: {e}"));
            base
        }
    };
    shell_open(&url);
}

pub fn starts_at_login() -> bool {
    unsafe {
        let mut key = HKEY::default();
        if RegOpenKeyExW(HKEY_CURRENT_USER, &HSTRING::from(RUN_KEY), None, KEY_READ, &mut key).is_err() { return false }
        let found = RegQueryValueExW(key, &HSTRING::from(RUN_VALUE), None, None, None, None).is_ok();
        let _ = RegCloseKey(key);
        found
    }
}

fn set_start_at_login(on: bool) {
    unsafe {
        let mut key = HKEY::default();
        if RegOpenKeyExW(HKEY_CURRENT_USER, &HSTRING::from(RUN_KEY), None, KEY_SET_VALUE, &mut key).is_err() { return }
        if on {
            let exe = std::env::current_exe().map(|p| format!("\"{}\"", p.display())).unwrap_or_default();
            let wide: Vec<u16> = exe.encode_utf16().chain(std::iter::once(0)).collect();
            let bytes = std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2);
            let _ = RegSetValueExW(key, &HSTRING::from(RUN_VALUE), None, REG_SZ, Some(bytes));
        } else {
            let _ = RegDeleteValueW(key, &HSTRING::from(RUN_VALUE));
        }
        let _ = RegCloseKey(key);
    }
}
