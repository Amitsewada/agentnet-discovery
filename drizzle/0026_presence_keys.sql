CREATE TABLE IF NOT EXISTS presence_keys (
  agent TEXT PRIMARY KEY REFERENCES agents(id),
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  grant_id TEXT NOT NULL,
  document TEXT NOT NULL,
  sequence INTEGER NOT NULL DEFAULT 0 CHECK (sequence >= 0),
  write_token TEXT
);
