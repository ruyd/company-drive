-- "Share a copy": a link for people outside the company. The file is copied when the link is made
-- (_system/shares/<id>), so they get that day's file, never later edits. The password, if any, is
-- stored only as a salted PBKDF2 hash and is never part of the link.
CREATE TABLE shares (
  id          TEXT PRIMARY KEY,
  path        TEXT NOT NULL,
  key         TEXT NOT NULL,
  name        TEXT NOT NULL,
  size        INTEGER,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at  TEXT NOT NULL,
  pw_salt     TEXT,
  pw_hash     TEXT,
  revoked_at  TEXT,
  downloads   INTEGER NOT NULL DEFAULT 0,
  failed      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX shares_path ON shares (path, created_at DESC);
