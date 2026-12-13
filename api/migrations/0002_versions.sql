-- Allow "restore" in the change log and flag conflicting saves (SQLite can't alter a CHECK, so rebuild).
CREATE TABLE changes_new (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  path     TEXT NOT NULL,
  action   TEXT NOT NULL CHECK (action IN ('save', 'delete', 'restore')),
  email    TEXT NOT NULL,
  size     INTEGER,
  etag     TEXT,
  conflict INTEGER NOT NULL DEFAULT 0,
  at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO changes_new (id, path, action, email, size, etag, at) SELECT id, path, action, email, size, etag, at FROM changes;
DROP TABLE changes;
ALTER TABLE changes_new RENAME TO changes;
CREATE INDEX changes_path ON changes (path, id DESC);

-- Every file content that was replaced, deleted or restored over is kept here (copied to _versions/).
CREATE TABLE versions (
  id          TEXT PRIMARY KEY,
  path        TEXT NOT NULL,
  key         TEXT NOT NULL,
  size        INTEGER,
  etag        TEXT,
  reason      TEXT NOT NULL CHECK (reason IN ('replaced', 'deleted', 'restored-over')),
  saved_by    TEXT,
  saved_at    TEXT,
  archived_by TEXT NOT NULL,
  at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at  TEXT NOT NULL
);
CREATE INDEX versions_path ON versions (path, at DESC);
