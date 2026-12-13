-- The Settings page: how the drive looks for everyone (name, company line, colour scheme, logo),
-- one row per setting, the value as JSON. The logo itself is in the bucket at _system/branding/logo.
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- People an admin added on the Settings page. Each gets an access key ("cxk_…"), shown once;
-- only its SHA-256 hash is kept. Removing someone stops their key and their Macs at once.
-- The person who ran the setup wizard (the DEV_TOKENS secret) is the drive's owner and an admin.
CREATE TABLE people (
  email      TEXT PRIMARY KEY,
  role       TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  key_hash   TEXT UNIQUE,
  added_by   TEXT NOT NULL,
  added_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen  TEXT,
  removed_at TEXT
);
