CREATE INDEX IF NOT EXISTS queued_peer_message ON messages(peer, seq) WHERE state='queued';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS relay_pull_offers (
  message TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  peer TEXT NOT NULL,
  pub TEXT NOT NULL,
  region TEXT NOT NULL,
  pulled INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS relay_pull_directories (
  peer TEXT PRIMARY KEY,
  pub TEXT NOT NULL,
  region TEXT NOT NULL,
  cards TEXT NOT NULL,
  expires INTEGER NOT NULL
);
