# Settings page

Admins open **Settings** in the side menu of the web app. Everyone else only sees what it changes.

| Section | What it does |
|---|---|
| **Drive** | The drive's name and a company line, shown in the side menu, the sign-in page and the Mac app. |
| **Company logo** | PNG, JPEG or SVG, up to 1 MB, stored in the bucket at `_system/branding/logo`. It changes for everyone as soon as it's uploaded. The file type is checked from its first bytes. An SVG is served with a sandbox policy, so opening it on its own runs nothing. |
| **Colour scheme** | Blue, Teal, Violet, Amber, Rose or Graphite. Every scheme keeps white text on buttons at 4.5:1 or better, and the Mac panel gets a lighter shade of it in dark mode. Click one to try it, then save. |
| **Storage** | Read-only: provider, region, bucket, price, the last 4 characters of the drive's storage key, whether the key is limited to this bucket, and whether the cleanup rules and upload permission were in place. To replace the key, run Company Drive Admin again with the drive's web address. Keys never go through a browser or the drive's own routes. |
| **People** | Add a person (email and role) and get their access key (`cxk_…`), shown once, to send them. Removing someone stops their key, their Macs and any setup code at once. Their files stay. |

**Who is an admin:** the drive's owner (the person in the `DEV_TOKENS` secret, set by the setup wizard), anyone listed
in the `ADMINS` var (comma-separated emails, for sign-in with Cloudflare Access), and people added as Admin on the page.

**Where it's stored:** D1 tables `settings` (one JSON value per setting) and `people` (keys kept only as SHA-256
hashes), from migration `0007_settings_people.sql`. The setup wizard writes the storage facts into the `STORAGE_INFO`
Worker secret. Nothing in it is secret, but it lives with the other secrets so a redeploy doesn't overwrite it.
Drives set up before this change show "run the wizard again to see them here".

**API:** `GET /api/v1/branding` and `/api/v1/branding/logo` are public, because the sign-in page needs them.
`GET|POST /api/v1/settings`, `POST /api/v1/settings/logo[/remove]` and `POST /api/v1/people[/remove]` are for admins
only (403 for everyone else).

**Mac app:** the app is "Company Drive" for every company. It fetches the branding at start and every 5 minutes and
shows the logo and name in the menu bar panel, tinted with the scheme. It keeps the last branding so the panel looks
right offline too. The Finder location takes the drive name ("SodaPop Drive"). A new name is applied by adding the
domain again under the same identifier, which keeps the local files.

**Checked (12 Dec 2026):** smoke test 90/90 on the live test drive, including 21 new Settings checks (public
branding, members refused, logo type check, add and remove a person, the removed key signed out). The page was
tried locally in the browser: schemes, logo, save, add person, branded sign-in. The Mac build fetched the scheme and
logo. Not checked: what the menu bar panel looks like on screen.
