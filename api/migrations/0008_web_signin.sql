-- "Open the web app" from the Mac app signs the browser in: the Mac asks for a one-time code (60 s),
-- the web page trades it for a browser key of its own. Browser keys live with the Macs' keys, marked
-- kind = 'browser' with the Mac that made them (parent_id): removing that Mac signs its browsers out.
ALTER TABLE devices ADD COLUMN kind TEXT NOT NULL DEFAULT 'mac';
ALTER TABLE devices ADD COLUMN parent_id TEXT;
CREATE TABLE signin_codes (
  code_hash  TEXT PRIMARY KEY,
  device_id  TEXT NOT NULL,
  email      TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);
