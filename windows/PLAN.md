# Company Drive for Windows: plan

Decided 13 Dec 2026: **Rust**, on the Windows Cloud Files API, the way OneDrive does it. Why, and what the spike
proved: [SPIKE.md](SPIKE.md). Starting point: [spike-rs/](spike-rs/).

The Windows app is the Mac app's twin. Same drive API (no server changes), same behaviour, same words:
the drive shows in File Explorer's navigation pane under the drive's name, files are placeholders that download on
open, saves upload, and a tray icon replaces the Mac's menu bar panel.

## Constraints

- **One small native exe**, no runtime to install. The drive serves it from Cloudflare assets, which caps a file at
  25 MiB. Rust release builds are well under 1 MB today.
- **Built on the Mac**: `cargo xwin build --release --target aarch64-pc-windows-msvc` and `x86_64-pc-windows-msvc`
  (`XWIN_ACCEPT_LICENSE=1`; Ruy accepted Microsoft's licence for the CRT/SDK libraries on 13 Dec 2026).
- **Unsigned for now** (signing parked until the video proves interest: research/company-drive/PLAN.md).
  Windows shows "unknown publisher" on first run.
- **Unpackaged**: no MSIX. The spike registered a sync root from a plain exe on Windows 11.
- `cloud-filter` (0.1, MIT) is young ("experimental"). Keep our use of it behind one module (`sync/`), so it can be
  swapped for direct calls through Microsoft's `windows` crate if it falls short.

## Mapping from the Mac app

| Mac | Windows |
|---|---|
| File Provider extension (DriveExtension) | Cloud Files sync root + `SyncFilter` callbacks, in the same process |
| Finder location named after the app file | Explorer nav pane entry named by the sync root's display name (the drive's name) |
| Menu bar panel | Tray icon + menu: status line ("Up to date · checked just now"), usage, Open in Explorer, Open the web app (signed in, `#/signin?code=`), Check for changes now, Update, Settings, Quit <drive> |
| Settings window | Small native dialogs (start at login, connect by hand, version, remove from Explorer); the rest on the web page |
| `install-drive.dmg` + `.setup.config` | A download the drive personalizes (drive address, name, setup code), see Phase 4 |
| Connect prompt on first launch | Same text: "Connect this PC to <drive>?" |
| Self-rename to `<drive>.app` | Not needed: the nav pane uses the sync root's display name |
| Update (download, verify, swap, reopen) | Same idea; verification by hash from the drive until the exe is signed |
| Device key (`cxd_…`) via `/api/v1/setup/redeem` | Same, named after the PC (`COMPUTERNAME`) |

## API used (unchanged)

`/api/v1/setup/redeem`, `files?prefix=`, `download-url`, `upload-url` + `commit` (with `baseEtag` for conflicts),
`folder`, `move`, `delete`, `delete-folder`, `changes?after=`, `usage`, `branding` (name, colours, logo, version),
`web-signin`, `signout`. Device keys are `cxd_…` bearer tokens, stored with Windows DPAPI (per user).

## Phases

1. **Read-only drive.** Connect with a setup code typed in (for now); register the sync root with the drive's
   name and icon; populate placeholders from `files?prefix=` (folders on demand: `PopulationType::Full` with
   `fetch_placeholders`); hydrate on open via `download-url` with progress; pull remote changes every 30 s from
   `changes?after=` (update/add/remove placeholders). Done when: open, browse and read the real SodaPop drive in
   Explorer, and a file changed on the web shows up within a minute.
   **Done 13 Dec 2026** (`windows/app/`, 0.9 MB ARM64 / 1.0 MB x64, built on the Mac): connected to SodaPop in
   the VM; folders listed on open; Welcome.txt and a 4 MB video downloaded on open (MD5 matches the drive's);
   Mac-side new folder, saves and moves arrived within 30 s. Lessons: ureq needs NativeTls + PlatformVerifier
   roots set explicitly; a file's drive path comes from its location, not the placeholder blob (moves); one
   retry for connections the network drops. Connect is a command for now (`company-drive connect <url> <code>`).
2. **Writes.** Watch local changes (`state_changed`), upload with `upload-url` + `commit` and `baseEtag`,
   conflicts kept as a "(conflict)" copy like the Mac app, new folders, renames/moves, deletes (to the drive's
   trash), skip helper files (`~$*.docx`, `.tmp`, `Thumbs.db`, `desktop.ini`), mark in sync after commit.
   Done when: Word and Excel save in place on the drive and the web shows the new version.
   **Built 13 Dec 2026**, tested in the VM against SodaPop: new folder and subfolder, new file, edit of a synced
   file (with its base version: no false conflicts), rename, an Office-style save (rename away, new temp file
   renamed into place, delete) recorded as one save that keeps the version history, delete of a file and of a
   folder (to the drive's Trash). Details: uploads once a file is quiet for 2 s; deletes wait 5 s (Office);
   the placeholder blob is the drive's etag (base version); this PC's own changes are skipped when they come
   back (kept across restarts); placeholder updates need ordinary Windows handles. Not yet tried: real Word
   and Excel (no Office in the VM), dragging between folders in Explorer, files over a few hundred MB (read
   into memory for upload).
3. **Tray app.** Tray icon and menu (status, usage, actions above), start at login (HKCU Run key), single instance,
   Open the web app signed in, Update from the drive (download `/download/windows`, check, swap, restart),
   version in the menu. Problem states (offline, key refused) shown in the menu and icon.
   **Built 13 Dec 2026** (`tray.rs`, `tray-icon` crate; 1.1 MB): tray icon and menu (drive name, status, space
   and cost, Open in File Explorer, Open the web app signed in, Check for changes now, "Version X is on the
   drive" when newer, Start when I sign in to Windows (on by default), Quit, version); windows subsystem (no
   console; a terminal still gets the output); one copy per user. Renamed folders are confirmed in sync (they
   showed "sync pending"). Ruy saw the menu in the VM. Update in place waits for /download/windows (phase 4).
4. **Install and connect.** The drive serves `/download/windows` (Admin bundles the exes like the Mac DMG) and
   personalizes it with the drive address, name and a live setup code (a fixed-size placeholder in the exe's
   resources or an appended block, patched by the Worker; to decide in this phase). First launch asks "Connect
   this PC to <drive>?". The web page gets "Get the Windows app" next to the Mac one, plus a fallback "Connect this
   PC" link (`companydrive://setup?…`, registered under HKCU). Installs to `%LOCALAPPDATA%\Programs\<drive>`;
   uninstall entry under HKCU (removes the sync root, keeps files not yet uploaded).
   **Built 13 Dec 2026**: a 4 KB setup slot in the exe (`setup.rs`, marker `#CDWIN1#` at both ends) that
   `/download/windows?arch=x64|arm64&code=` fills per download (`api/src/winconfig.ts`, ~2.5 ms); "Connect
   this PC to <drive>?" on first launch; self-install to %LOCALAPPDATA%\Programs\<drive>\<drive>.exe with a
   Start menu shortcut, Settings > Apps entry (`uninstall`), the companydrive:// link (the web page's Connect
   this PC) and start at sign-in; Update in place from the tray (renames the running exe aside). The web
   page offers the Windows app on Windows ("Get the Windows app", ARM or Intel/AMD), switchable to the Mac.
   `windows/scripts/release.sh` builds both exes on the Mac; Admin's prepare.sh bundles them.
   Tested in the VM: a personalized download on an already-connected PC installed itself and registered
   everything. **End to end on SodaPop (0.2.19, Ruy, 13 Dec):** clean VM → signed in on the web → Get the
   Windows app → download → connect with the real code → installed, drive and folders in Explorer → tray
   Uninstall → nothing left (app, folders, key, Explorer entry, Settings > Apps, sign-in start, link,
   shortcut). Fixed on the way: install over a running copy, uninstall closing the app, folder placeholders
   needing an identity, uninstall deleting its own exe. Still untested: Update in place, the companydrive://
   link from the web page.
5. **Release.** `windows/scripts/release.sh` builds both exes on the Mac; Admin's `prepare.sh` copies them into the
   payload; version from `api/src/version.ts`. README and docs.

## Testing

- The UTM VM "Windows" (Windows 11 ARM64): `utmctl exec <id> --cmd …` runs commands as SYSTEM; `utmctl file push`
  copies files in. Sync roots are per user, so the app must run in Ruy's session: start it with a scheduled task
  with an Interactive principal for user `Ruy` (see SPIKE.md), and remove the task afterwards.
- Explorer checks by screenshot of the UTM window. x64 builds need an x64 PC (the ARM VM can also run x64 exes
  under emulation, but test ARM64 first).
- Test against SodaPop (Ruy's test drive). Keep the Mac app's tests in mind (mac/scripts/finder-test.sh) for a
  Windows equivalent in PowerShell.
