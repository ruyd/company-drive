-- Who changed what: one row per save or delete through the API.
CREATE TABLE changes (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  path   TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('save', 'delete')),
  email  TEXT NOT NULL,
  size   INTEGER,
  etag   TEXT,
  at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX changes_path ON changes (path, id DESC);
