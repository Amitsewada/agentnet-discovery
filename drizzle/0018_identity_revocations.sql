CREATE TABLE IF NOT EXISTS identity_revocation_feed (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL UNIQUE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS agents_revoked_identity ON agents(id) WHERE revoked=1;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS identity_revocation_feed_on_revoke
  AFTER UPDATE OF revoked ON agents WHEN NEW.revoked=1 AND OLD.revoked=0
  BEGIN
    INSERT OR IGNORE INTO identity_revocation_feed(agent) VALUES (NEW.id);
  END;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS peer_identity_revocations (
  peer TEXT NOT NULL,
  pub TEXT NOT NULL,
  region TEXT NOT NULL,
  seq INTEGER NOT NULL,
  agent TEXT NOT NULL,
  PRIMARY KEY(peer,pub,region,seq),
  UNIQUE(peer,pub,region,agent)
);
