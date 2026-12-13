# Company drive

A low-cost company drive on the company's own Cloudflare account: files in R2 (or Backblaze B2), a Workers API, a
web app, a Mac app that shows the drive in Finder like iCloud Drive, and a Windows app that shows it in File Explorer
like OneDrive. Built to pair with free office apps (the ArtCraft suite) and free Gmail / Calendar / Meet.
Company Drive Admin sets a drive up and updates it.

Status: early, in daily testing. The Mac app (notarized) and the Windows app (not signed yet) sync the drive: files
download when opened; saves, new files and folders, renames, moves and deletes go to the drive.

## api/

Cloudflare Worker, TypeScript. Routes (all need a signed-in user):

| Route | What |
|---|---|
| `GET /api/v1/me` | who am I |
| `GET /api/v1/files?prefix=Sales/` | folders and files in a folder (helper files like `.DS_Store` and reserved prefixes hidden) |
| `POST /api/v1/upload-url {path}` | signed PUT link to a staging upload in R2, 15 min; returns `uploadId` |
| `POST /api/v1/download-url {path, versionId?, download?}` | signed GET link, 15 min; `download: true` saves it under its own name |
| `POST /api/v1/commit {path, uploadId, baseEtag?}` | "save done": keeps the old file as a version, puts the upload in place, records who changed what; `conflict: true` if the file changed since `baseEtag` |
| `POST /api/v1/delete {path}` | moves the file to the trash (kept as a version) |
| `GET /api/v1/versions?path=` | previous versions, newest first |
| `POST /api/v1/restore {path, versionId}` | puts a version (or a trashed file) back; the current file is kept too |
| `GET /api/v1/trash` | deleted files that can still be restored |
| `GET /api/v1/changes?path=` / `?after=N` | change log, newest first; or changes since #N, oldest first, plus the latest id (how the Mac app syncs) |
| `GET /api/v1/usage?fresh=1` | space used (files / versions / uploads / other), free tier left, this month's estimate, one-line `summary` |
| `GET /api/v1/prices` | the R2 prices the estimate uses (`src/prices.json`, with source and date checked) |
| `POST /api/v1/folder {path}` | new empty folder |
| `POST /api/v1/move {from, to}` | rename or move a file, or a folder with everything in it (up to 1,000 items) |
| `POST /api/v1/delete-folder {path}` | a folder's files go to the trash, then the folder goes |
| `GET /api/v1/search?q=` | files whose name contains `q`, whole drive (lists the bucket: fine for small drives) |
| `POST /api/v1/shares {path, hours, password}` | "share a copy" link for people outside the company: a copy made now, expiring after 1, 24, 168 or 720 hours, with an optional password the drive makes (shown once, stored hashed, never in the link) |
| `GET /api/v1/shares?path=` | active share links |
| `POST /api/v1/setup-code` | one-time code (15 min) and a `companydrive://setup` link for the Mac or Windows app |
| `GET /api/v1/devices`, `POST /api/v1/devices/revoke {id}` | your Macs and PCs (and the browsers they signed in); removing one stops its key at once |
| `POST /api/v1/web-signin` | (a device key only) one-time code, 60 s: the desktop app opens the web app signed in |
| `POST /api/v1/shares/revoke {id}` | turns a link off and deletes its copy |

The file listing also says who changed each file last, how many old versions are kept and whether the last save
overwrote someone else's change. `GET|POST /s/<id>` is the page a share link opens (no sign-in; 10 wrong
passwords lock it). `POST /api/v1/setup/redeem {code, name}` (no sign-in) trades a setup code for a device key
(`cxd_…`, works in every `AUTH_MODE`; only hashes are stored). `GET /download/mac` and
`GET /download/windows?arch=x64|arm64` serve the apps of the drive's version (bundled by Company Drive Admin); with a
live `?code=` the download carries the drive's address and the code, so the app connects on first launch.

Sign-in: Cloudflare Access (work email, one-time code) with `AUTH_MODE = "access"`, or per-user dev tokens
(`AUTH_MODE = "dev"`, secret `DEV_TOKENS`) until Access is set up.

Setup:

```bash
cd api && npm install
npx wrangler d1 create company-drive           # put the id in wrangler.toml
npx wrangler d1 migrations apply company-drive --remote
npx wrangler deploy
npx wrangler secret put R2_ACCESS_KEY_ID        # R2 API token scoped to the bucket
npx wrangler secret put R2_SECRET_ACCESS_KEY
npx wrangler secret put DEV_TOKENS              # {"<token>": "name@company.com"}, dev mode only
API=https://<worker>.workers.dev TOKENS=tokens.json npm run smoke
```

Big files never pass through the Worker: clients upload and download with the signed links, then call `/commit`.

Keep every version: replaced, deleted and restored-over files are copied (on R2's side) to `_versions/<path>/<id>`
and listed in D1. R2 lifecycle rules delete `_versions/` after 30 days (`VERSION_DAYS`) and abandoned staging uploads
(`_system/uploads/`) after 1 day:

```bash
npx wrangler r2 bucket lifecycle add <bucket> versions-30d "_versions/" --expire-days 30
npx wrangler r2 bucket lifecycle add <bucket> stale-uploads-1d "_system/uploads/" --expire-days 1
npx wrangler r2 bucket lifecycle add <bucket> shares-31d "_system/shares/" --expire-days 31
```

**Download:** [GitHub Releases](https://github.com/ruyd/company-drive/releases/latest) has Company Drive Admin for Mac,
Windows and Linux, plus the Mac and Windows apps. Admin tells you when a newer release is out.

**New drive, the easy way:** Company Drive Admin, one file for Mac, Windows and Linux ([admin/](admin/README.md)),
opens the setup wizard: sign in to Cloudflare with a token, pick Cloudflare R2 or Backblaze B2 (paste its key), and it makes the bucket, a key limited to it, the database and the drive, then checks it
works. See [docs/setup-wizard.md](docs/setup-wizard.md); B2 prices and trade-offs in [docs/backblaze-b2.md](docs/backblaze-b2.md).

**Other storage:** the files can live on any S3-compatible service instead of R2 (`STORAGE = "s3"` with
`S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, the `S3_*` key secrets, and `PRICES` for the usage page).
Backblaze B2 setup, prices and trade-offs: [docs/backblaze-b2.md](docs/backblaze-b2.md).

Browsers upload straight to R2, so the bucket needs CORS for the web app's address:

```bash
npx wrangler r2 bucket cors set <bucket> --file cors.json
# cors.json: {"rules":[{"allowed":{"origins":["https://<worker>.workers.dev"],"methods":["PUT","GET"],"headers":["content-type"]},"maxAgeSeconds":3600}]}
```

## web/

The web app: plain HTML, CSS and JavaScript, no build step. The Worker serves it as static assets (`[assets]` in
`api/wrangler.toml`), so `npx wrangler deploy` in `api/` ships both. Files (upload by button or drag and drop, new
folder, search), Versions and Restore, Share a copy, Recent changes, Trash (put back, with undo after a delete) and
Usage and cost (space used, what takes it, this month's R2 estimate) and, for admins, Settings (name, logo, colour
scheme, storage, people; see [docs/settings.md](docs/settings.md)). On a Mac, "Open on my Mac" opens the file
through the Mac app (`companydrive://open?path=…`).

Local run: `cd api && npx wrangler dev` with a `.dev.vars` holding `DEV_TOKENS` (and R2 keys for uploads), then
http://localhost:8787. Apply migrations with `--local` first.

## mac/

A menu bar app plus a File Provider extension (`xcodegen generate`, then build the `CompanyDrive` scheme; signed
with a Developer ID). It puts the company's drive in Finder under Locations, like iCloud Drive, named as on its Settings page
("SodaPop Drive"):

- Files download when opened; saves, new files and folders, renames, moves and deletes go to the drive (a delete
  goes to the drive's Trash for 30 days). Every save keeps the old version; if someone else saved in between, both
  are kept. Helper files (`.DS_Store`, Office lock files) stay on the Mac.
- Changes made elsewhere (web app, other Macs) arrive through `changes?after=N`; the menu bar app asks every 30 s.
- Items keep a stable identifier on this Mac (a path <-> id table in the app group), so renaming a folder doesn't
  download its files again.
- Menu bar: space used and this month's cost, upload progress, open in Finder / the web app, settings (drive address
  and access key, start at login, "use the Craft apps" for double-clicks), "Open on my Mac" links
  (`companydrive://open?path=…`) opened in the right Craft app (WordCraft, GridCraft, DeckCraft, PdfCraft,
  PhotoCraft, FilmCraft), never Pages, which imports a .docx as a new copy each time.

Install for a person: web app → **Get the Mac app** → Download (`install-drive.dmg`, with the drive's address and a
setup code written in), drag **Connect Drive.app** onto Applications, open it, click **Connect**. The app gets a key
of its own, renames itself to `<drive>.app` (Finder names the location after the app file) and later updates itself
from the menu bar (**Update**). Opened straight from the installer, it offers to move itself to Applications.

Release: `NOTARY_PROFILE=<profile> mac/scripts/release.sh` builds a Developer ID signed, notarized and stapled app,
a DMG and the template DMG each drive personalizes (one-time `xcrun notarytool store-credentials`, see the script).
Company Drive Admin bundles the template (`admin/prepare.sh`), so every drive it sets up or updates serves it.

Test: `API=https://<worker>.workers.dev TOKENS=tokens.json mac/scripts/finder-test.sh` works in the Finder drive like a
person and checks each step on the server, then changes things as a second user and waits for Finder.

## windows/

The Windows app, in Rust (`windows/app/`: the `windows` and `cloud-filter` crates, one small exe, no runtime to
install). It puts the drive in File Explorer's side pane through Windows' Cloud Files API, like OneDrive:

- Files download when opened (with progress in Explorer); saves, new files and folders, renames, moves and deletes
  go to the drive. Office's save-by-replace counts as one save of the same file, keeping its version history.
- Changes made elsewhere arrive through `changes?after=N` every 30 s.
- Tray icon: status, space and cost, Open in File Explorer, Open the web app (signed in), Check for changes now,
  Update, start at sign-in, Uninstall.

Install for a person: web app on Windows → **Get the Windows app** → Download (`Connect Drive.exe`, ARM or Intel/AMD,
with the drive's address and a setup code written into the exe), open it (Windows warns: the exe isn't signed yet,
so **More info** → **Run anyway**), click **Connect**. It installs itself for that user in
`%LOCALAPPDATA%\Programs\<drive>`, with a Start menu entry and an entry in Settings > Apps.

Build (on a Mac or Linux, no Windows needed): `windows/scripts/release.sh` builds both exes with `cargo-xwin`
(`cargo install cargo-xwin`; it downloads Microsoft's C runtime and SDK libraries under their licence). The icon:
`windows/scripts/make-icon.py`. Plan, status and lessons: [windows/PLAN.md](windows/PLAN.md),
[windows/SPIKE.md](windows/SPIKE.md).

## License

MIT, see [LICENSE](LICENSE).
