# Company Drive Admin: the setup wizard

Company Drive Admin is one file for Mac, Windows or Linux (built from [setup-go/](../setup-go/README.md)); nothing to
install. It opens a page on this computer at a local address with a one-time token in the link, so no other website
can drive it. The steps: sign in to Cloudflare, where the files live, a key (skipped for R2), the drive's name and your
email, then setup. The drive, its web page and its database run on Cloudflare's free tier whatever storage you pick.

**Sign-in:** a Cloudflare API token you make on your own account, from the link on the first screen (the permissions
are filled in; choose 7 days). It stays in memory and goes only to Cloudflare; delete it when you're done.

The key you paste stays in memory, goes only to the storage provider, and is forgotten when setup ends. The drive
always ends up with a key that reaches only its own bucket, stored as a Worker secret, unless you hand it a wider one.

## Which key

| | Easiest | Most careful | Refused |
|---|---|---|---|
| **Backblaze B2** | A full-access key (Application Keys → Add a New Application Key, all buckets). The wizard creates a private bucket with the cleanup rules and upload permission, and a new key that can only list, read, save and delete files in it. Delete the pasted key afterwards. | A key limited to one private bucket, read and write. Used as it is; the wizard checks the bucket and shows what to add in the Backblaze console if rules are missing. | Read-only keys, keys limited to some files, wrong keys: it says what is missing. |
| **Cloudflare R2** | Nothing to paste: the sign-in token (its link includes **API Tokens: Edit**) creates the bucket and a new R2 key limited to it. | An R2 key made in R2 → Manage API tokens, **Object Read & Write**, applied to one bucket, plus that bucket's name. Used as it is. | Tokens that can't create tokens, keys that can't write, wrong keys. |

On R2 the bucket, its cleanup rules and its upload permission are always set through your Cloudflare sign-in, so nothing
is left to do by hand. An R2 key that reaches every bucket works too, with a warning: a key limited to the drive's
bucket keeps your other buckets safe if the drive's key ever leaked.

## What it makes

- the bucket (private) with its cleanup rules: old versions after 30 days, shared copies after 31, unfinished uploads
  after 1 (B2 also: hidden and replaced files deleted after a day, since B2 keeps them otherwise);
- upload permission (CORS) for the drive's web address only;
- a database `<address>-db` and the drive at `https://<address>.<you>.workers.dev`;
- your first access key, shown once (Copy, or Download as `<drive> access key.txt`; leaving the page asks first), and a
  Welcome.txt saved and read back to check it all works.

The drive's settings live on Cloudflare (its bindings and secrets), not in files on this computer.

Running it again with the same address carries on with the same bucket and database. It never takes an address that
another Worker on your account already uses.

`--key-file <file>` reads the storage key from a file instead of the page (`S3_ACCESS_KEY_ID` /
`S3_SECRET_ACCESS_KEY` for B2, `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` for R2); `--token-file <file>` reads the
Cloudflare token.

## Existing drives

After sign-in, the wizard lists the drives on that Cloudflare account, with the version each runs.

**New access key:** for an owner who lost theirs. A key can't be shown again (it's a Worker secret), so this asks the
owner's email (pre-filled from the drive's history) and writes a new key; the old one stops working. People's keys
and the Macs' keys don't change.

**Update to x.y.z** puts this wizard's version online:

1. Check the Cloudflare sign-in.
2. Read the drive's settings from Cloudflare: its name, database, bucket and every non-secret setting.
   Nothing comes from an earlier run, so any computer signed in to that
   Cloudflare account can update the drive (a new consultant, the office manager, a replaced laptop).
3. Apply the new release's database changes (D1 keeps 30 days of point-in-time restore).
4. Deploy the new code and web app.
5. Wait until the drive answers with the new version.

Keys and files aren't touched: secrets stay on Cloudflare, and a deploy doesn't change them. Members' apps keep
working without doing anything.

How the wizard recognises a drive: a Worker with the `DB` database, a `DRIVE_NAME` setting and the web app.
Its version comes from the drive's public `GET /api/v1/branding` (`version`, from `api/src/version.ts`). Drives
from before 0.2 don't report one and show as "An older version". For the listing it reads Cloudflare's API with
the sign-in token, kept in memory only.

Only drives on `workers.dev` show their version; a drive on a custom domain only shows its Worker name, for now.

## Tested (12 Dec 2026)

- B2, full-access key: drive set up on a real account (one stop on a B2 naming rule, the re-run carried on), smoke
  test 70/70 twice; bucket rules, upload permission and the limited key checked through Backblaze's API. Limited,
  read-only and wrong keys classified correctly.
- R2, key reaching every bucket: drive set up first time, smoke test all passed; bucket rules and upload permission
  checked with wrangler. Tokens that can't create tokens, wrong tokens and malformed keys refused with a plain reason.
- **Not yet run:** R2 with a "Create Additional Tokens" token (the path where the wizard makes the R2 key), and R2
  with a key limited to one bucket.
