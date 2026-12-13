//! The drive in File Explorer: a Cloud Files sync root named after the drive, folders filled in when opened,
//! files downloaded when opened, and changes made elsewhere (web app, Macs) pulled every 30 s.
//!
//! A file's drive path comes from where it sits under the drive's folder ("Sales\q1.docx" -> "Sales/q1.docx"),
//! so moves and renamed folders need no bookkeeping. Placeholders also carry their path as identity (blob).
//! Phase 1 is read-only: deletes and renames made in Explorer are refused (phase 2 uploads them).
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::Duration,
};

use cloud_filter::{
    error::{CResult, CloudErrorKind},
    filter::{info, ticket, Request, SyncFilter},
    metadata::Metadata,
    placeholder::{Placeholder, UpdateOptions},
    placeholder_create_info::PlaceholderCreateInfo,
    root::{HydrationType, PopulationType, SecurityId, Session, SyncRootId, SyncRootIdBuilder, SyncRootInfo},
    utility::WriteAt,
};
use nt_time::FileTime;

use crate::{api, config::Config, log};

const POLL_SECONDS: u64 = 30;

struct Drive {
    api: api::Api,
    root: PathBuf,
}

pub fn run() -> Result<(), String> {
    let mut cfg = Config::load()?;
    let name = api::Api::new(&cfg.api_base, &cfg.token()?).branding().map(|b| b.name).unwrap_or_else(|_| "Company Drive".into());
    let root = PathBuf::from(std::env::var("USERPROFILE").map_err(|_| "no USERPROFILE")?).join(safe_name(&name));
    let drive = Arc::new(Drive { api: api::Api::new(&cfg.api_base, &cfg.token()?), root: root.clone() });

    let id = sync_root_id(&cfg)?;
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let registered = id.is_registered().map_err(|e| e.to_string())?;
    if !registered || id.info().map(|i| i.display_name() != name.as_str()).unwrap_or(true) {
        id.register(
            SyncRootInfo::default()
                .with_display_name(&name)
                .with_icon(r"%SystemRoot%\system32\imageres.dll,-1043")
                .with_version(env!("CARGO_PKG_VERSION"))
                .with_hydration_type(HydrationType::Full)
                .with_population_type(PopulationType::Full)
                .with_path(&root)
                .map_err(|e| e.to_string())?,
        )
        .map_err(|e| format!("couldn't add the drive to File Explorer: {e}"))?;
    }
    log::line(&format!("{name} at {}", root.display()));

    let _connection = Session::new()
        .connect(&root, Filter(drive.clone()))
        .map_err(|e| format!("couldn't connect the drive: {e}"))?;
    log::line("connected");

    // Changes from now on (what's there already comes from listing folders as they are opened)
    if cfg.latest_change == 0 {
        if let Ok((_, latest)) = drive.api.changes(i64::MAX - 1) {
            cfg.latest_change = latest;
            let _ = cfg.save();
        }
    }
    loop {
        match drive.api.changes(cfg.latest_change) {
            Ok((changes, latest)) => {
                for c in &changes {
                    drive.apply(c);
                }
                if latest != cfg.latest_change {
                    cfg.latest_change = latest;
                    let _ = cfg.save();
                }
            }
            Err(e) => log::line(&format!("checking for changes: {e}")),
        }
        thread::sleep(Duration::from_secs(POLL_SECONDS));
    }
}

pub fn disconnect() -> Result<(), String> {
    if let Ok(cfg) = Config::load() {
        let id = sync_root_id(&cfg)?;
        if id.is_registered().unwrap_or(false) {
            id.unregister().map_err(|e| e.to_string())?;
        }
    }
    Config::forget()?;
    log::line("disconnected: the drive is no longer in File Explorer");
    Ok(())
}

// One sync root per drive (its host), per Windows user.
fn sync_root_id(cfg: &Config) -> Result<SyncRootId, String> {
    let host = cfg.api_base.trim_start_matches("https://").split('/').next().unwrap_or("drive").to_string();
    Ok(SyncRootIdBuilder::new("CompanyDrive")
        .user_security_id(SecurityId::current_user().map_err(|e| e.to_string())?)
        .account_name(host)
        .build())
}

// A name Windows accepts for the drive's folder.
fn safe_name(name: &str) -> String {
    let s: String = name.chars().map(|c| if "<>:\"/\\|?*".contains(c) || c.is_control() { ' ' } else { c }).collect();
    let s = s.trim().trim_end_matches('.').trim().to_string();
    if s.is_empty() { "Company Drive".into() } else { s }
}

// A drive name that can't be a Windows file name is skipped (rare: the drive's web app avoids them).
fn windows_ok(name: &str) -> bool {
    !name.is_empty()
        && !name.chars().any(|c| "<>:\"\\|?*".contains(c) || c.is_control())
        && !name.ends_with('.')
        && !name.ends_with(' ')
}

/// "2026-12-12T23:47:01.123Z" -> Windows file time
fn file_time(iso: &str) -> FileTime {
    let parse = || -> Option<u64> {
        let (date, time) = iso.split_once('T')?;
        let mut d = date.split('-').map(|x| x.parse::<i64>());
        let (y, m, day) = (d.next()?.ok()?, d.next()?.ok()?, d.next()?.ok()?);
        let t = time.trim_end_matches('Z');
        let mut parts = t.split(':');
        let (hh, mm) = (parts.next()?.parse::<i64>().ok()?, parts.next()?.parse::<i64>().ok()?);
        let ss = parts.next()?.split('.').next()?.parse::<i64>().ok()?;
        // days from civil (Howard Hinnant)
        let y2 = if m <= 2 { y - 1 } else { y };
        let era = y2.div_euclid(400);
        let yoe = y2 - era * 400;
        let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + day - 1;
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        let days = era * 146097 + doe - 719468;
        let unix = days * 86400 + hh * 3600 + mm * 60 + ss;
        Some((unix as u64) * 10_000_000 + 116_444_736_000_000_000)
    };
    FileTime::new(parse().unwrap_or(116_444_736_000_000_000))
}

impl Drive {
    /// The drive path of a local file or folder ("" for the drive's own folder), from a callback's full path.
    fn drive_path(&self, local: &Path) -> Option<String> {
        let full = local.to_string_lossy().to_lowercase();
        let root = self.root.to_string_lossy().to_lowercase();
        let rest = full.strip_prefix(&root)?;
        // keep the original case: cut the same number of characters from the original string
        let original = local.to_string_lossy();
        let rest = &original[original.len() - rest.len()..];
        Some(rest.trim_start_matches('\\').replace('\\', "/"))
    }

    fn local(&self, drive_path: &str) -> PathBuf {
        self.root.join(drive_path.trim_end_matches('/').replace('/', "\\"))
    }

    fn file_placeholder(name: &str, path: &str, size: u64, modified: &str) -> PlaceholderCreateInfo {
        let t = file_time(modified);
        PlaceholderCreateInfo::new(name)
            .metadata(Metadata::file().size(size).written(t).changed(t).created(t).accessed(t))
            .blob(path.as_bytes().to_vec())
            .mark_in_sync()
    }

    fn folder_placeholder(name: &str, path: &str) -> PlaceholderCreateInfo {
        PlaceholderCreateInfo::new(name)
            .metadata(Metadata::directory())
            .blob(path.as_bytes().to_vec())
            .mark_in_sync()
    }

    /// A change made elsewhere. Only folders that exist here are touched: the rest are listed fresh
    /// when they are opened.
    fn apply(&self, c: &api::Change) {
        let is_folder = c.path.ends_with('/');
        let target = self.local(&c.path);
        let parent = match target.parent() { Some(p) => p.to_path_buf(), None => return };
        let name = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        if !parent.exists() || !windows_ok(&name) { return }
        let result: Result<(), String> = match c.action.as_str() {
            "save" | "restore" if !is_folder => self.refresh_file(&target, &parent, &name, &c.path, c.size.unwrap_or(0), &c.at),
            "folder" if !target.exists() => Self::folder_placeholder(&name, &c.path).create(&parent).map(|_| ()).map_err(|e| e.to_string()),
            "delete" if is_folder => std::fs::remove_dir(&target).or(Ok(())),
            "delete" => if target.exists() { std::fs::remove_file(&target).map_err(|e| e.to_string()) } else { Ok(()) },
            "move" => {
                let from = c.from_path.as_deref().map(|p| self.local(p));
                match from {
                    Some(from) if from.exists() => std::fs::rename(&from, &target).map_err(|e| e.to_string()),
                    _ if is_folder => Ok(()),
                    _ => self.refresh_file(&target, &parent, &name, &c.path, c.size.unwrap_or(0), &c.at),
                }
            }
            _ => Ok(()),
        };
        match result {
            Ok(()) => log::line(&format!("{} {}", c.action, c.path)),
            Err(e) => log::line(&format!("{} {}: {e}", c.action, c.path)),
        }
    }

    // A file saved elsewhere: a new placeholder, or the old one with the new size and date and its
    // local copy dropped, so the next open downloads the new version.
    fn refresh_file(&self, target: &Path, parent: &Path, name: &str, path: &str, size: u64, at: &str) -> Result<(), String> {
        if !target.exists() {
            return Self::file_placeholder(name, path, size, at).create(parent).map(|_| ()).map_err(|e| e.to_string());
        }
        let t = file_time(at);
        let mut p = Placeholder::options().write_access().open(target).map_err(|e| e.to_string())?;
        p.update(
            UpdateOptions::default()
                .metadata(Metadata::file().size(size).written(t).changed(t))
                .dehydrate()
                .mark_in_sync()
                .blob(path.as_bytes()),
            None,
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    }
}

struct Filter(Arc<Drive>);

fn own_process(request: &Request) -> bool {
    request.process().map(|p| p.id() == std::process::id()).unwrap_or(false)
}

impl SyncFilter for Filter {
    // Opening a file: download it from the drive, with progress for Explorer.
    fn fetch_data(&self, request: Request, ticket: ticket::FetchData, info: info::FetchData) -> CResult<()> {
        let Some(path) = self.0.drive_path(&request.path()) else {
            log::line(&format!("download: {} isn't in the drive", request.path().display()));
            return Err(CloudErrorKind::InvalidRequest);
        };
        let total = request.file_size();
        let range = info.required_file_range();
        log::line(&format!("download {path} ({total} bytes, from {})", range.start));
        let result = self.0.api.download(&path, |offset, bytes| {
            // the whole file comes down; only the part Windows asked for, and after, is handed over
            let end = offset + bytes.len() as u64;
            if end <= range.start { return Ok(()) }
            ticket.write_at(bytes, offset).map_err(|e| e.to_string())?;
            let _ = ticket.report_progress(total, end.min(total));
            Ok(())
        });
        match result {
            Ok(n) => {
                log::line(&format!("  done, {n} bytes"));
                Ok(())
            }
            Err(e) => {
                log::line(&format!("  failed: {e}"));
                Err(CloudErrorKind::NetworkUnavailable)
            }
        }
    }

    // Opening a folder: its folders and files from the drive, as placeholders.
    fn fetch_placeholders(&self, request: Request, ticket: ticket::FetchPlaceholders, _info: info::FetchPlaceholders) -> CResult<()> {
        let Some(rel) = self.0.drive_path(&request.path()) else { return Err(CloudErrorKind::InvalidRequest) };
        let prefix = if rel.is_empty() { rel } else { format!("{rel}/") };
        let local = self.0.local(&prefix);
        let (folders, files) = self.0.api.list(&prefix).map_err(|e| {
            log::line(&format!("listing {prefix:?}: {e}"));
            CloudErrorKind::NetworkUnavailable
        })?;
        let mut entries: Vec<PlaceholderCreateInfo> = Vec::new();
        for f in &folders {
            if windows_ok(&f.name) && !local.join(&f.name).exists() {
                entries.push(Drive::folder_placeholder(&f.name, &f.path));
            }
        }
        for f in &files {
            if windows_ok(&f.name) && !local.join(&f.name).exists() {
                entries.push(Drive::file_placeholder(&f.name, &f.path, f.size, &f.modified));
            }
        }
        log::line(&format!("folder {:?}: {} folders, {} files", if prefix.is_empty() { "/" } else { &prefix }, folders.len(), files.len()));
        ticket.pass_with_placeholders(&mut entries).map_err(|e| {
            log::line(&format!("  placeholders: {e}"));
            CloudErrorKind::Unsuccessful
        })
    }

    // Read-only for now: only this app itself removes or renames files (to mirror the drive).
    fn delete(&self, request: Request, ticket: ticket::Delete, _info: info::Delete) -> CResult<()> {
        if own_process(&request) { ticket.pass().map_err(|_| CloudErrorKind::Unsuccessful) } else { Err(CloudErrorKind::NotSupported) }
    }

    fn rename(&self, request: Request, ticket: ticket::Rename, _info: info::Rename) -> CResult<()> {
        if own_process(&request) { ticket.pass().map_err(|_| CloudErrorKind::Unsuccessful) } else { Err(CloudErrorKind::NotSupported) }
    }
}
