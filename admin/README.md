# Company Drive Admin

The admin tool: sets up or updates a Company Drive on the person's **own** Cloudflare account. One file of about 7 MB per
platform, nothing to install, no Node, no wrangler. It serves the setup wizard (`wizard/index.html`, `wizard.js`)
on 127.0.0.1 and opens it in the browser.

- **Sign-in:** a Cloudflare API token the person makes on their own account. The wizard links to Cloudflare's token
  page with the drive's permissions filled in (Workers Scripts Edit, D1 Edit, Workers R2 Storage Edit, Account
  Settings Read). Nothing of ours is registered or involved; any fork works the same. The token stays in memory.
- **Existing drives:** update to this version, or make a new owner access key when the old one was lost.
- **Naming:** "Company Drive Admin" is this tool (`Company-Drive-Admin-<version>-<arch>.exe`, installs nothing);
  "Company Drive" is the app members use (Mac: `install-drive.dmg`, holding `Connect Drive.app`). "Setup" stays for the wizard's
  action ("Set up your drive"), never a file name, so it can't be mistaken for the member app's installer.
- **The drive** (Worker bundle, web app, migrations) is built into the binary at release time by `prepare.sh`.
- **Cloudflare work** is plain REST: database, migrations (in wrangler's `d1_migrations` table, so both tools
  agree), R2 bucket + rules + CORS, web files, Worker, secrets. Cloudflare's bindings are the record of each
  drive: there are no settings files on disk.

```sh
sh prepare.sh        # release step: bundle the Worker, copy web app, migrations, wizard (needs Node + api/ packages)
sh build.sh          # binaries for Mac, Windows (arm64/x64) and Linux in dist/
NOTARY_PROFILE=<p> sh notarize.sh   # sign and notarize the two Mac binaries (Developer ID)
go run . --no-open   # run it here; --key-file F, --token-file F, --port N
```

It is the only setup path (the Node wizard with wrangler sign-in and the Electron app were removed). The wizard's page
is in `wizard/` (`index.html` + `wizard.js`).
