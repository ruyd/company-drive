# Spike: setup app in Go, Cloudflare API only (12 Dec 2026)

Question: can the setup app drop wrangler, Node and Electron, and what would it still depend on?

## Result

`main.go` updated the test drive `companyx-drive-b2` (an older version) to 0.2.0 using only Cloudflare REST calls:
it read the bindings, applied the missing migration, uploaded the web files, deployed the bundle and turned on the
workers.dev address. It took 6 s. Afterwards the smoke test passed (90/90): the secrets (B2 keys, dev tokens) were
kept and storage works. The web page and app routes return 200.

| | Electron (now) | Go |
|---|---|---|
| Windows ARM | 117 MB portable / 144 MB installer | **6.2 MB**, one file |
| Windows x64 | 151 MB | **6.9 MB** |
| Start-up | 40-60 s (portable, slow VM) | instant (no unpacking, no runtime) |
| Needs at run time | Electron, Node (its own), wrangler | nothing |

What the binary carries (`payload/`, made by `prepare.sh` at release time, 228 KB): the Worker bundle (105 KB),
the web files, the migrations and the version.

## API calls used

- `GET  accounts/{id}/workers/scripts/{name}/settings`: bindings (secret values never come back)
- `POST accounts/{id}/d1/database/{db}/query`: migrations, recorded in wrangler's own `d1_migrations` table, so a
  drive can move between the two tools
- `POST .../workers/scripts/{name}/assets-upload-session`, `POST .../workers/assets/upload?base64=true`: web files
  (hash = first 32 hex characters of sha256(base64(file) + extension), as in Cloudflare's sample; accepted)
- `PUT  .../workers/scripts/{name}`: metadata (bindings, `keep_bindings: [secret_text, secret_key]`, assets jwt +
  `not_found_handling`, `run_worker_first`) + `index.js`
- `POST .../workers/scripts/{name}/subdomain`, `GET accounts/{id}/workers/subdomain`

A new drive also needs: create the database (`POST d1/database`), the R2 bucket (`POST r2/buckets`) and the secrets
(`PUT .../scripts/{name}/secrets`). These are plain calls; the spike didn't run them. The B2/R2 key checks already use
plain S3 calls (signing needs a small SigV4 helper in Go).

## Dependencies for an independent open-source project

**Kept, unavoidable:** Cloudflare's API. The drive runs on Cloudflare, so this is the platform, not a service.

**Build time only (developers, not users):** Node + wrangler to bundle the Worker once per release
(`prepare.sh`). The binaries carry the result.

**Sign-in: the one real choice.**

1. **API token (no registration, recommended as the base).** The app opens Cloudflare's token page with the
   permissions filled in (a documented template link: `dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=…`).
   The person clicks Create and pastes the token; the app keeps it in memory only. No account, domain or service of
   ours is involved, and it works the same for every fork. Cost: one copy-and-paste. To check: the minimal
   permission set (Workers Scripts Edit, D1 Edit, Workers R2 Storage Edit, Account Settings Read; no listed key for
   the workers.dev subdomain, probably covered by Workers Scripts Edit).
2. **OAuth "Sign in with Cloudflare" (optional convenience, later).** Since June 2026 anyone can register an OAuth
   client: authorization code + PKCE, no secret, which suits open source. But a client lives on one Cloudflare
   account (Ruy's), and to let other people's accounts use it, it must be made "public", which is permanent and
   needs a verified domain (DNS TXT). So the official builds would depend on that account and domain, and forks
   must register their own (the client id becomes a build setting). Not yet confirmed in the docs: localhost
   redirects, token lifetime, scope names.
   Wrangler's own sign-in uses Cloudflare's client; another app shouldn't reuse its client id.

**Optional accounts, not code dependencies:** code signing (Apple Developer ID; SignPath Foundation, free for open
source, on Windows). Unsigned builds still run, with a warning. Releases go on GitHub; the binary carries its own
version, so no update server is needed.

## Not done yet

The wizard's UI on top (Go serves the existing `setup/` pages, opens the browser), new-drive set-up, the key checks,
token sign-in. The spike used wrangler's sign-in token only to get a token for the test; the Go code itself has no
wrangler.
