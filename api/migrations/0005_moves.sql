-- Renames/moves and new folders go in the change log too, so every Mac can follow them
-- (the Mac app asks for "changes since #N"). A move is one row on the new path with from_path = the old one.
CREATE TABLE changes_new (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  path      TEXT NOT NULL,
  action    TEXT NOT NULL CHECK (action IN ('save', 'delete', 'restore', 'move', 'folder')),
  email     TEXT NOT NULL,
  size      INTEGER,
  etag      TEXT,
  conflict  INTEGER NOT NULL DEFAULT 0,
  from_path TEXT,
  at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO changes_new (id, path, action, email, size, etag, conflict, at)
  SELECT id, path, action, email, size, etag, conflict, at FROM changes;
DROP TABLE changes;
ALTER TABLE changes_new RENAME TO changes;
CREATE INDEX changes_path ON changes (path, id DESC);
CREATE INDEX changes_from ON changes (from_path) WHERE from_path IS NOT NULL;
