-- Paired devices. Only a SHA-256 hash of each session token is stored.
CREATE TABLE IF NOT EXISTS devices (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('owner','guest')),
  token_hash  TEXT NOT NULL UNIQUE,
  device_type TEXT,
  created_at  INTEGER NOT NULL,      -- unix seconds
  last_seen   INTEGER NOT NULL,
  expires_at  INTEGER                -- guests only: hard expiry, never extended
);
CREATE INDEX IF NOT EXISTS devices_name ON devices(name);

-- One-time pairing codes. Only an HMAC of the code is stored; rows are deleted on use.
CREATE TABLE IF NOT EXISTS codes (
  code_hash      TEXT PRIMARY KEY,
  role           TEXT NOT NULL CHECK (role IN ('owner','guest')),
  device_name    TEXT NOT NULL,
  guest_seconds  INTEGER,            -- guest access length, starts when redeemed
  expires_at     INTEGER NOT NULL,   -- redeem-by time
  created_by     TEXT,
  created_at     INTEGER NOT NULL
);

-- Failed pairing attempts, for rate limiting.
CREATE TABLE IF NOT EXISTS attempts (
  bucket  TEXT PRIMARY KEY,          -- 'ip:<addr>:<window>' or 'all:<window>'
  count   INTEGER NOT NULL,
  expires INTEGER NOT NULL
);

-- Every object a device writes, so a device can only abort or delete its own uploads.
CREATE TABLE IF NOT EXISTS uploads (
  id         TEXT PRIMARY KEY,
  key        TEXT NOT NULL,
  upload_id  TEXT,                   -- R2 multipart id, NULL for single PUTs
  device_id  TEXT NOT NULL,
  part_size  INTEGER,
  status     TEXT NOT NULL,          -- open | done | aborted | deleted
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS uploads_key ON uploads(key);

-- The page's own event log (no media), for debugging problems on phones. Read with `cam logs`.
CREATE TABLE IF NOT EXISTS client_logs (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  ts     INTEGER NOT NULL,
  device TEXT NOT NULL,
  line   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS client_logs_ts ON client_logs(ts);
