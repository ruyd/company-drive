//! The drive in File Explorer: a Cloud Files sync root named after the drive. Folders are filled in when opened,
//! files are downloaded when opened, changes made here are uploaded, and changes made elsewhere (web app, Macs,
//! other PCs) are pulled every 30 s.
//!
//! A file's drive path comes from where it sits under the drive's folder ("Sales\q1.docx" -> "Sales/q1.docx"),
//! so moves need no bookkeeping. A file placeholder's identity (blob) is the drive's etag of the version it
//! holds: the base version when this PC saves it (the drive keeps both if someone else saved in between).
use std::{
    collections::{HashMap, VecDeque},
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

use cloud_filter::{
    error::{CResult, CloudErrorKind},
    filter::{info, ticket, Request, StateWatchEvent, SyncFilter},
    metadata::Metadata,
    placeholder::{ConvertOptions, Placeholder, UpdateOptions},
    placeholder_create_info::PlaceholderCreateInfo,
    root::{HydrationType, PopulationType, SecurityId, Session, SyncRootId, SyncRootIdBuilder, SyncRootInfo},
    utility::WriteAt,
};
use nt_time::FileTime;

use crate::{api, config::Config, log};

const POLL_SECONDS: u64 = 30;
/// A local change is uploaded once the file has been quiet this long (apps write in bursts).
const QUIET: Duration = Duration::from_secs(2);
/// A delete waits this long: Office saves by renaming the old file away and the new one into its place.
const DELETE_GRACE: Duration = Duration::from_secs(5);
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

struct PendingDelete {
    drive_path: String,
    etag: Option<String>,
    since: Instant,
}

/// What the tray menu shows; written by the sync engine.
#[derive(Default, Clone)]
pub struct Status {
    pub drive_name: String,
    pub root: PathBuf,
    pub last_check: Option<Instant>,
    pub problem: Option<String>,
    pub usage: Option<String>,
    pub drive_version: Option<String>,
}

pub struct Shared {
    pub status: Mutex<Status>,
    /// "Check for changes now": wakes the change poll.
    pub check_now: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    pub api: Mutex<Option<Arc<api::Api>>>,
}

impl Shared {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { status: Mutex::new(Status::default()), check_now: Mutex::new(None), api: Mutex::new(None) })
    }
}

struct Drive {
    api: Arc<api::Api>,
    root: PathBuf,
    /// Change numbers this PC made: already applied here, so skipped when they come back in the change log.
    own: Mutex<VecDeque<i64>>,
    /// Local paths changed, waiting to be quiet before upload.
    dirty: Mutex<HashMap<PathBuf, Instant>>,
    /// Local deletes, waiting out DELETE_GRACE (local path -> what to delete on the drive).
    deletes: Mutex<HashMap<PathBuf, PendingDelete>>,
    /// Base versions of files deleted and recreated here (Office's save), by local path.
    reborn: Mutex<HashMap<PathBuf, String>>,
}

pub fn run(shared: Arc<Shared>) -> Result<(), String> {
    let mut cfg = Config::load()?;
    let api = Arc::new(api::Api::new(&cfg.api_base, &cfg.token()?));
    let branding = api.branding().ok();
    let name = branding.as_ref().map(|b| b.name.clone()).unwrap_or_else(|| "Company Drive".into());
    let root = PathBuf::from(std::env::var("USERPROFILE").map_err(|_| "no USERPROFILE")?).join(safe_name(&name));
    if cfg.drive_name.as_deref() != Some(name.as_str()) {
        cfg.drive_name = Some(name.clone());
        let _ = cfg.save();
    }
    {
        let mut st = shared.status.lock().unwrap();
        st.drive_name = name.clone();
        st.root = root.clone();
        st.drive_version = branding.and_then(|b| b.version);
    }
    *shared.api.lock().unwrap() = Some(api.clone());
    let drive = Arc::new(Drive {
        api: api.clone(),
        root: root.clone(),
        own: Mutex::new(Drive::load_own()),
        dirty: Mutex::new(HashMap::new()),
        deletes: Mutex::new(HashMap::new()),
        reborn: Mutex::new(HashMap::new()),
    });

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
    mark_folders_in_sync(&root, 8);

    // uploads and deletes made here
    let worker = drive.clone();
    thread::spawn(move || loop {
        worker.flush();
        thread::sleep(Duration::from_millis(500));
    });

    // changes made elsewhere, from now on (what's there already comes from listing folders as they open)
    if cfg.latest_change == 0 {
        if let Ok((_, latest)) = drive.api.changes(i64::MAX - 1) {
            cfg.latest_change = latest;
            let _ = cfg.save();
        }
    }
    let (wake, woken) = std::sync::mpsc::channel::<()>();
    *shared.check_now.lock().unwrap() = Some(wake);
    let mut rounds = 0u32;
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
                let mut st = shared.status.lock().unwrap();
                st.last_check = Some(Instant::now());
                st.problem = None;
            }
            Err(e) => {
                log::line(&format!("checking for changes: {e}"));
                shared.status.lock().unwrap().problem = Some(if e.contains("key") {
                    "This PC's key was not accepted. Connect it again.".into()
                } else {
                    "Can't reach the drive. Changes upload when the connection is back.".into()
                });
            }
        }
        // usage and the drive's version every 5 minutes (and on "Check for changes now")
        if rounds % 10 == 0 {
            if let Ok(u) = drive.api.usage() { shared.status.lock().unwrap().usage = Some(u.summary); }
            if let Ok(b) = drive.api.branding() { shared.status.lock().unwrap().drive_version = b.version; }
        }
        rounds += 1;
        if woken.recv_timeout(Duration::from_secs(POLL_SECONDS)).is_ok() {
            rounds = 0;
        }
    }
}

/// Diagnostics: the sync state of each item in a folder (company-drive inspect <folder>).
pub fn inspect(dir: &Path) -> Result<(), String> {
    for e in std::fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let p = e.path();
        let folder = p.is_dir();
        let state = ordinary_handle(&p, folder)
            .map_err(|e| e.to_string())
            .and_then(|h| Placeholder::from(h).info().map_err(|e| e.to_string()))
            .map(|i| match i { Some(i) => format!("placeholder, in sync: {}", i.is_in_sync()), None => "not a placeholder".into() })
            .unwrap_or_else(|e| format!("? {e}"));
        println!("{}{}  {state}", p.file_name().unwrap_or_default().to_string_lossy(), if folder { "\\" } else { "" });
    }
    Ok(())
}

/// Uninstalling: the drive leaves Explorer, and its folder goes too, except files that weren't uploaded yet
/// (kept where they are). Returns how many were kept.
pub fn remove_drive_folder(cfg: &Config) -> usize {
    let name = cfg.drive_name.clone().unwrap_or_else(|| "Company Drive".into());
    let root = match std::env::var("USERPROFILE") { Ok(p) => PathBuf::from(p).join(safe_name(&name)), Err(_) => return 0 };
    // what is safely on the drive: placeholders in sync (files) and folders
    let mut synced: Vec<PathBuf> = Vec::new();
    let mut kept = 0;
    fn walk(dir: &Path, synced: &mut Vec<PathBuf>, kept: &mut usize) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                walk(&p, synced, kept);
                continue;
            }
            let in_sync = ordinary_handle(&p, false)
                .ok()
                .and_then(|h| Placeholder::from(h).info().ok().flatten())
                .is_some_and(|i| i.is_in_sync());
            let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            if in_sync || local_only(&name) { synced.push(p) } else { *kept += 1 }
        }
    }
    walk(&root, &mut synced, &mut kept);
    let _ = disconnect_quietly(cfg);
    for p in &synced { let _ = std::fs::remove_file(p); }
    fn prune(dir: &Path) {
        if let Ok(entries) = std::fs::read_dir(dir) {
            for e in entries.flatten() { if e.path().is_dir() { prune(&e.path()); } }
        }
        let _ = std::fs::remove_dir(dir); // only if empty
    }
    prune(&root);
    kept
}

/// Removes this PC's drive from Explorer (files not yet uploaded stay in the folder).
pub fn disconnect_quietly(cfg: &Config) -> Result<(), String> {
    let id = sync_root_id(cfg)?;
    if id.is_registered().unwrap_or(false) {
        id.unregister().map_err(|e| e.to_string())?;
    }
    if let Ok(dir) = crate::config::dir() { let _ = std::fs::remove_file(dir.join("own-changes.txt")); }
    Ok(())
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

/// Files that stay on this PC: the drive's helper-file rules (as on the Mac) plus Office's temporary files
/// ("~WRD0001.tmp", "~$report.docx").
fn local_only(name: &str) -> bool {
    let lower = name.to_lowercase();
    name == ".DS_Store" || name.starts_with("._") || lower == "thumbs.db" || lower == "desktop.ini"
        || name.starts_with(".~lock.") || name.starts_with('~') || lower.ends_with(".tmp")
}

fn excluded(drive_path: &str) -> bool {
    let parts: Vec<&str> = drive_path.split('/').filter(|p| !p.is_empty()).collect();
    if let Some(first) = parts.first() {
        if ["_versions", "_system", ".r2-explorer"].contains(first) { return true }
    }
    parts.iter().any(|p| local_only(p))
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

/// A plain handle that lets other apps keep reading, writing and deleting (Word may still have the file open).
fn ordinary_handle(path: &Path, folder: bool) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_ALL: u32 = 0x1 | 0x2 | 0x4;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000; // needed to open a folder
    std::fs::OpenOptions::new()
        .write(true)
        .share_mode(FILE_SHARE_ALL)
        .custom_flags(if folder { FILE_FLAG_BACKUP_SEMANTICS } else { 0 })
        .open(path)
}

fn mark_folder_in_sync(path: &Path) {
    if let Ok(handle) = ordinary_handle(path, true) {
        let _ = Placeholder::from(handle).mark_in_sync(true, None);
    }
}

/// Folders left "sync pending" by earlier versions (renamed before renames were confirmed).
fn mark_folders_in_sync(dir: &Path, depth: u32) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let p = e.path();
        if attributes(&p).is_some_and(|a| a & FILE_ATTRIBUTE_DIRECTORY != 0 && a & FILE_ATTRIBUTE_REPARSE_POINT != 0) {
            mark_folder_in_sync(&p);
            if depth > 0 { mark_folders_in_sync(&p, depth - 1); }
        }
    }
}

fn attributes(path: &Path) -> Option<u32> {
    std::fs::symlink_metadata(path).ok().map(|m| m.file_attributes())
}

impl Drive {
    /// The drive path of a local file or folder ("" for the drive's own folder), without a trailing slash.
    fn drive_path(&self, local: &Path) -> Option<String> {
        let full = local.to_string_lossy();
        let root = self.root.to_string_lossy();
        if full.len() < root.len() || !full.is_char_boundary(root.len()) || !full[..root.len()].eq_ignore_ascii_case(&root) {
            return None;
        }
        let rest = &full[root.len()..];
        if !rest.is_empty() && !rest.starts_with('\\') { return None }
        Some(rest.trim_start_matches('\\').replace('\\', "/"))
    }

    fn local(&self, drive_path: &str) -> PathBuf {
        self.root.join(drive_path.trim_end_matches('/').replace('/', "\\"))
    }

    fn note_own(&self, change: &api::Change) {
        let mut own = self.own.lock().unwrap();
        own.push_back(change.id);
        while own.len() > 500 { own.pop_front(); }
        // kept across restarts: changes made just before a restart still come back in the log
        if let Ok(dir) = crate::config::dir() {
            let list: Vec<String> = own.iter().map(|i| i.to_string()).collect();
            let _ = std::fs::write(dir.join("own-changes.txt"), list.join("\n"));
        }
    }

    fn load_own() -> VecDeque<i64> {
        crate::config::dir()
            .ok()
            .and_then(|d| std::fs::read_to_string(d.join("own-changes.txt")).ok())
            .map(|t| t.lines().filter_map(|l| l.trim().parse().ok()).collect())
            .unwrap_or_default()
    }

    fn is_own(&self, change: &api::Change) -> bool {
        self.own.lock().unwrap().contains(&change.id)
    }

    fn file_placeholder(name: &str, size: u64, modified: &str, etag: &str) -> PlaceholderCreateInfo {
        let t = file_time(modified);
        PlaceholderCreateInfo::new(name)
            .metadata(Metadata::file().size(size).written(t).changed(t).created(t).accessed(t))
            .blob(etag.as_bytes().to_vec())
            .mark_in_sync()
    }

    // Windows refuses placeholders without an identity ("the cloud operation is invalid"), folders too.
    fn folder_placeholder(name: &str) -> PlaceholderCreateInfo {
        PlaceholderCreateInfo::new(name).metadata(Metadata::directory()).blob(b"folder".to_vec()).mark_in_sync()
    }

    // ---- changes made elsewhere ----

    /// A change from the drive's log. Only folders that exist here are touched: the rest are listed fresh when
    /// they are opened. This PC's own changes are skipped (already applied here).
    fn apply(&self, c: &api::Change) {
        if self.is_own(c) || excluded(&c.path) { return }
        let is_folder = c.path.ends_with('/');
        let target = self.local(&c.path);
        let parent = match target.parent() { Some(p) => p.to_path_buf(), None => return };
        let name = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        if !parent.exists() || !windows_ok(&name) { return }
        let etag = c.etag.clone().unwrap_or_default();
        let result: Result<(), String> = match c.action.as_str() {
            "save" | "restore" if !is_folder => self.refresh_file(&target, &parent, &name, c.size.unwrap_or(0), &c.at, &etag),
            "folder" if !target.exists() => Self::folder_placeholder(&name).create(&parent).map(|_| ()).map_err(|e| e.to_string()),
            "delete" if is_folder => std::fs::remove_dir(&target).or(Ok(())),
            "delete" => if target.exists() { std::fs::remove_file(&target).map_err(|e| e.to_string()) } else { Ok(()) },
            "move" => {
                let from = c.from_path.as_deref().map(|p| self.local(p));
                match from {
                    Some(from) if from.exists() => std::fs::rename(&from, &target).map_err(|e| e.to_string()),
                    _ if is_folder => Ok(()),
                    _ => self.refresh_file(&target, &parent, &name, c.size.unwrap_or(0), &c.at, &etag),
                }
            }
            _ => Ok(()),
        };
        match result {
            Ok(()) => log::line(&format!("{} {} (from elsewhere)", c.action, c.path)),
            Err(e) => log::line(&format!("{} {}: {e}", c.action, c.path)),
        }
    }

    // A file saved elsewhere: a new placeholder, or the old one with the new size, date and version and its
    // local copy dropped (only when it has no unsaved changes here; those are uploaded and the drive keeps both).
    fn refresh_file(&self, target: &Path, parent: &Path, name: &str, size: u64, at: &str, etag: &str) -> Result<(), String> {
        if !target.exists() {
            return Self::file_placeholder(name, size, at, etag).create(parent).map(|_| ()).map_err(|e| e.to_string());
        }
        // a local file not on the drive yet (or not marked yet): left alone, it is uploaded from here
        if attributes(target).is_some_and(|a| a & FILE_ATTRIBUTE_REPARSE_POINT == 0) { return Ok(()) }
        let t = file_time(at);
        let mut p = Placeholder::from(ordinary_handle(target, false).map_err(|e| e.to_string())?);
        p.update(
            UpdateOptions::default()
                .metadata(Metadata::file().size(size).written(t).changed(t))
                .update_if_in_sync()
                .dehydrate()
                .mark_in_sync()
                .blob(etag.as_bytes()),
            None,
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    }

    // ---- changes made here ----

    fn mark_dirty(&self, path: PathBuf) {
        self.dirty.lock().unwrap().insert(path, Instant::now());
    }

    /// Uploads quiet local changes and carries out deletes whose grace time is over.
    fn flush(&self) {
        let mut ready: Vec<PathBuf> = {
            let mut dirty = self.dirty.lock().unwrap();
            let now = Instant::now();
            let ready: Vec<PathBuf> =
                dirty.iter().filter(|(_, t)| now.saturating_duration_since(**t) >= QUIET).map(|(p, _)| p.clone()).collect();
            for p in &ready { dirty.remove(p); }
            ready
        };
        // folders first, so files inside new folders find them on the drive
        ready.sort_by_key(|p| p.components().count());
        for path in ready {
            if let Err(e) = self.upload_local(&path) {
                log::line(&format!("upload {}: {e} (will retry)", path.display()));
                self.dirty.lock().unwrap().insert(path, Instant::now() + Duration::from_secs(10));
            }
        }

        let due: Vec<(PathBuf, PendingDelete)> = {
            let mut deletes = self.deletes.lock().unwrap();
            let now = Instant::now();
            let keys: Vec<PathBuf> =
                deletes.iter().filter(|(_, d)| now.saturating_duration_since(d.since) >= DELETE_GRACE).map(|(p, _)| p.clone()).collect();
            keys.into_iter().filter_map(|k| deletes.remove(&k).map(|d| (k, d))).collect()
        };
        for (local, d) in due {
            if local.exists() {
                // recreated in the meantime (Office's save): upload it as a new version of the old file
                if let Some(etag) = d.etag { self.reborn.lock().unwrap().insert(local.clone(), etag); }
                self.mark_dirty(local);
                continue;
            }
            let result = if d.drive_path.ends_with('/') { self.api.delete_folder(&d.drive_path) } else { self.api.delete(&d.drive_path) };
            match result {
                Ok(change) => {
                    self.note_own(&change);
                    log::line(&format!("deleted {} (in the drive's Trash)", d.drive_path));
                }
                Err(e) if e.contains("not found") => {}
                Err(e) => log::line(&format!("delete {}: {e}", d.drive_path)),
            }
        }
    }

    /// A new or changed local file or folder: put it on the drive and mark it in sync.
    fn upload_local(&self, path: &Path) -> Result<(), String> {
        let Some(rel) = self.drive_path(path) else { return Ok(()) };
        if rel.is_empty() || excluded(&rel) { return Ok(()) }
        let Some(attrs) = attributes(path) else { return Ok(()) }; // gone again
        let is_placeholder = attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0;

        if attrs & FILE_ATTRIBUTE_DIRECTORY != 0 {
            if is_placeholder { return Ok(()) }
            let folder = format!("{rel}/");
            match self.api.create_folder(&folder) {
                Ok(change) => self.note_own(&change),
                Err(e) if e.contains("409") => {}
                Err(e) => return Err(e),
            }
            let mut p = Placeholder::from(ordinary_handle(path, true).map_err(|e| e.to_string())?);
            p.convert_to_placeholder(ConvertOptions::default().mark_in_sync().blob(b"folder".to_vec()), None).map_err(|e| e.to_string())?;
            log::line(&format!("new folder {folder}"));
            // what was already inside (a folder copied in) follows
            if let Ok(entries) = std::fs::read_dir(path) {
                for e in entries.flatten() { self.mark_dirty(e.path()); }
            }
            return Ok(());
        }

        let base = if is_placeholder {
            let p = Placeholder::open(path).map_err(|e| e.to_string())?;
            match p.info().map_err(|e| e.to_string())? {
                Some(info) if info.is_in_sync() => return Ok(()), // nothing new
                Some(info) => Some(String::from_utf8_lossy(info.blob()).to_string()),
                None => None,
            }
        } else {
            self.reborn.lock().unwrap().remove(path)
        };
        let (change, conflict) = self.api.save(&rel, path, base.as_deref())?;
        self.note_own(&change);
        let etag = change.etag.clone().unwrap_or_default();
        // placeholder changes need an ordinary Windows handle (the library's protected one is refused)
        let mut p = Placeholder::from(ordinary_handle(path, false).map_err(|e| format!("marking it uploaded: {e}"))?);
        if is_placeholder {
            p.update(UpdateOptions::default().mark_in_sync().blob(etag.as_bytes()), None)
                .map_err(|e| format!("marking it uploaded: {e}"))?;
        } else {
            p.convert_to_placeholder(ConvertOptions::default().mark_in_sync().blob(etag.into_bytes()), None)
                .map_err(|e| format!("marking it uploaded: {e}"))?;
        }
        log::line(&format!("saved {rel}{}", if conflict { " (someone else saved in between: both kept)" } else { "" }));
        Ok(())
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
                entries.push(Drive::folder_placeholder(&f.name));
            }
        }
        for f in &files {
            if windows_ok(&f.name) && !local.join(&f.name).exists() {
                entries.push(Drive::file_placeholder(&f.name, f.size, &f.modified, &f.etag));
            }
        }
        log::line(&format!("folder {:?}: {} folders, {} files", if prefix.is_empty() { "/" } else { &prefix }, folders.len(), files.len()));
        ticket.pass_with_placeholders(&mut entries).map_err(|e| {
            log::line(&format!("  placeholders: {e}"));
            CloudErrorKind::Unsuccessful
        })
    }

    // Deleted here: the drive's copy goes to its Trash after a short wait (Office replaces files on save).
    fn delete(&self, request: Request, ticket: ticket::Delete, info: info::Delete) -> CResult<()> {
        if !own_process(&request) {
            let local = request.path();
            if let Some(rel) = self.0.drive_path(&local) {
                if !rel.is_empty() && !excluded(&rel) {
                    let drive_path = if info.is_directory() { format!("{rel}/") } else { rel };
                    let etag = Some(String::from_utf8_lossy(request.file_blob()).to_string()).filter(|e| !e.is_empty());
                    self.0.deletes.lock().unwrap().insert(local, PendingDelete { drive_path, etag, since: Instant::now() });
                }
            }
        }
        ticket.pass().map_err(|_| CloudErrorKind::Unsuccessful)
    }

    // Renamed or moved here: the same on the drive, before Windows completes it. Moved out of the drive (the
    // Recycle Bin) or to a temporary name (Office's save): a delete after the grace time.
    fn rename(&self, request: Request, ticket: ticket::Rename, info: info::Rename) -> CResult<()> {
        if own_process(&request) { return ticket.pass().map_err(|_| CloudErrorKind::Unsuccessful) }
        let source = request.path();
        let folder = info.is_directory();
        let slash = |p: String| if folder { format!("{p}/") } else { p };
        let from = self.0.drive_path(&source).filter(|p| !p.is_empty());
        let to = if info.target_in_scope() { self.0.drive_path(&info.target_path()).filter(|p| !p.is_empty()) } else { None };
        match (from, to) {
            (Some(from), Some(to)) if !excluded(&from) && !excluded(&to) => match self.0.api.move_item(&slash(from.clone()), &slash(to.clone())) {
                Ok(change) => {
                    self.0.note_own(&change);
                    log::line(&format!("moved {from} -> {to}"));
                }
                Err(e) if e.contains("not found") => {} // not on the drive yet: uploaded under its new name
                Err(e) => {
                    log::line(&format!("move {from} -> {to}: {e}"));
                    return Err(CloudErrorKind::NetworkUnavailable);
                }
            },
            (Some(from), _) if !excluded(&from) => {
                let etag = Some(String::from_utf8_lossy(request.file_blob()).to_string()).filter(|e| !e.is_empty());
                self.0.deletes.lock().unwrap().insert(source, PendingDelete { drive_path: slash(from), etag, since: Instant::now() });
            }
            _ => {}
        }
        ticket.pass().map_err(|_| CloudErrorKind::Unsuccessful)
    }

    // After a rename Windows shows a folder as "sync pending" until the provider confirms it (the move is
    // already on the drive, by rename() above or because it came from there).
    fn renamed(&self, request: Request, _info: info::Renamed) {
        let path = request.path();
        if path.is_dir() { mark_folder_in_sync(&path); }
    }

    // Files written or created here: uploaded once quiet (see Drive::flush).
    fn state_changed(&self, event: StateWatchEvent) {
        match event {
            StateWatchEvent::Changed(paths) => {
                for p in paths {
                    if self.0.drive_path(&p).is_some_and(|r| !r.is_empty() && !excluded(&r)) {
                        self.0.mark_dirty(p);
                    }
                }
            }
            StateWatchEvent::Stopped(e) => log::line(&format!("watching for local changes stopped: {e}")),
        }
    }
}
