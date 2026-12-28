CREATE TABLE IF NOT EXISTS child_grants (
  child TEXT PRIMARY KEY,
  parent TEXT NOT NULL REFERENCES agents(id),
  skills TEXT NOT NULL,
  created INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS child_parent ON child_grants(parent);
