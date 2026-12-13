# Storing the files on Backblaze B2

The drive keeps everything except the files on Cloudflare's free tier: the API (Worker), the database (D1) and the
web app. The files themselves can live on Cloudflare R2 (the default) or on any S3-compatible service. Backblaze B2
costs about half as much per TB. Downloads work differently on each:

| | Storage | Downloads | Requests |
|---|---|---|---|
| Cloudflare R2 | $15 per TB a month, first 10 GB free | always free | 1 M writes, 10 M reads free a month, then paid |
| Backblaze B2 | $6.95 per TB a month, first 10 GB free | free up to 3× what you store each month, then $0.01 per GB | free |

Both have no minimum storage time, which matters here: every save keeps the old version for 30 days. (Services with
a 90-day minimum bill each of those versions for three times as long.)

When B2 suits you: lots of data that is downloaded less than three times a month, such as video archives, finished
projects or backups. When R2 suits you: a team that downloads the same big files over and over.

Prices were checked on 12 Dec 2026 at https://www.backblaze.com/cloud-storage/pricing and are in
`api/src/prices.json`.

## Easiest: the setup wizard

(It does Cloudflare R2 too: [setup-wizard.md](setup-wizard.md).)

Run Company Drive Admin (one file for Mac, Windows or Linux, nothing to install). It opens a page on this computer
(a local address only it knows) and asks for: a Cloudflare sign-in, where the files live, a Backblaze key, and the
drive's name and your email. No Backblaze account yet? The key screen links to its sign-up. Then it does everything below by itself, in about a minute:

- **A full-access key** (Backblaze: Application Keys → Add a New Application Key, all buckets): it creates a private
  bucket with the cleanup rules, a database, the drive, upload permission for the drive's address only, and a new key
  that can only list, read, save and delete files in that bucket. It stores that key as a Worker secret and saves a
  Welcome.txt to check it all works. The key you pasted is never saved anywhere; delete it in Backblaze afterwards.
- **A key limited to one bucket**: the drive uses it as it is. The wizard checks the bucket is private and has the
  cleanup rules and upload permission, and shows exactly what to add in the Backblaze console if not.
- **A key that can't work** (read-only, wrong, limited to some files only): it says what is missing.

At the end it shows your access key for the drive (once) and the drive's address. Running the wizard again with the same address carries on with the same bucket and database. It never takes an address that
another Worker on your account already uses.

The Cloudflare sign-in is an API token you make from the wizard's link; it stays in memory.

## By hand

### 1. Bucket and key

In the Backblaze web console (or with the `b2` command line tool):

1. Create a **private** bucket, for example `company-drive`. Note its endpoint, for example
   `s3.us-west-004.backblazeb2.com`; the region is the part after `s3.` (`us-west-004`).
2. Create an application key limited to that bucket, with read and write access. Note the key ID and the key.

### 2. Lifecycle rules (important)

On B2 a delete through the S3 API only *hides* a file, and hidden files are kept and billed forever unless a rule
deletes them. These rules keep only the live file (old versions are the drive's own copies under `_versions/`) and
clean up like the R2 rules do:

```json
[
  { "fileNamePrefix": "",                 "daysFromUploadingToHiding": null, "daysFromHidingToDeleting": 1 },
  { "fileNamePrefix": "_versions/",       "daysFromUploadingToHiding": 30,   "daysFromHidingToDeleting": 1 },
  { "fileNamePrefix": "_system/uploads/", "daysFromUploadingToHiding": 1,    "daysFromHidingToDeleting": 1 },
  { "fileNamePrefix": "_system/shares/",  "daysFromUploadingToHiding": 31,   "daysFromHidingToDeleting": 1 }
]
```

```bash
b2 bucket update company-drive allPrivate --lifecycle-rules "$(cat lifecycle.json)"
```

Change 30 if you change `VERSION_DAYS`. If B2 refuses the overlapping prefixes, keep the first rule (or choose
"Keep only the last version" in the console) and the three prefix rules as separate rules on those folders.

### 3. CORS (so browsers can upload straight to the bucket)

```json
[{
  "corsRuleName": "drive-uploads",
  "allowedOrigins": ["https://<your worker>.workers.dev"],
  "allowedOperations": ["s3_put", "s3_get", "s3_head"],
  "allowedHeaders": ["content-type"],
  "exposeHeaders": ["etag"],
  "maxAgeSeconds": 3600
}]
```

```bash
b2 bucket update company-drive allPrivate --cors-rules "$(cat cors.json)"
```

### 4. Point the drive at it

In `api/wrangler.toml`, remove the `[[r2_buckets]]` block and add to `[vars]`:

```toml
STORAGE = "s3"
S3_ENDPOINT = "https://s3.us-west-004.backblazeb2.com"
S3_REGION = "us-west-004"
S3_BUCKET = "company-drive"
PRICES = "b2"
```

Then store the key and deploy:

```bash
npx wrangler secret put S3_ACCESS_KEY_ID
npx wrangler secret put S3_SECRET_ACCESS_KEY
npx wrangler deploy
```

The usage page then shows B2's prices and download rule. The Mac app and the web app need no change.

### 5. Check it

```bash
API=https://<your worker>.workers.dev TOKENS=tokens.json npm run -s smoke
```

## Moving an existing drive from R2

Copy the bucket with rclone (`rclone copy r2:<old-bucket> b2:<new-bucket>`), then switch the settings. The change
history and versions list are in D1 and stay as they are. Copy during a quiet hour: files saved during the copy
need a second `rclone copy`.

## What was tested

12 Dec 2026, on a real B2 account (region us-east-005): the wizard set up a drive from a full-access key (one run
stopped on a B2 naming rule, the re-run carried on with the same bucket and database), the drive passed the full
smoke test (70 checks) twice, and the bucket, its four cleanup rules, its upload permission and the drive's key were
checked through Backblaze's API. Limited, read-only and wrong keys were classified correctly. B2 accepted the
overlapping cleanup rules.
