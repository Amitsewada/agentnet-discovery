CREATE TABLE IF NOT EXISTS compute_leases (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL REFERENCES agents(id),
  skill TEXT NOT NULL,
  day INTEGER NOT NULL,
  opened INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'consumed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS compute_lease_capacity ON compute_leases(day, state, expires);
