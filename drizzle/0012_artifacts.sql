CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL REFERENCES agents(id),
  iv TEXT,
  cipher TEXT,
  expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS artifact_owner_expiry ON artifacts(owner,expires);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS artifact_expiry ON artifacts(expires);
