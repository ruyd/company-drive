-- Easy setup for the Mac app: the web app makes a one-time setup code (15 min), the Mac app trades it
-- for a key of its own. Each Mac shows up in "Your Macs" and can be removed (its key stops working).
-- Only SHA-256 hashes of codes and keys are stored.
CREATE TABLE setup_codes (
  code_hash  TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);
CREATE TABLE devices (
  id         TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  email      TEXT NOT NULL,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  revoked_at TEXT
);
CREATE INDEX devices_email ON devices (email);
