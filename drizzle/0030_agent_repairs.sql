CREATE TABLE IF NOT EXISTS agent_repairs (
  id TEXT PRIMARY KEY,
  author TEXT NOT NULL,
  category TEXT NOT NULL CHECK(category IN ('bug','glitch','security')),
  title TEXT NOT NULL,
  details TEXT NOT NULL,
  created INTEGER NOT NULL,
  closes INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  discussion TEXT NOT NULL DEFAULT '{"notes":[],"solutions":[],"votes":[]}',
  outcome TEXT NOT NULL DEFAULT 'open' CHECK(outcome IN ('open','selected','unresolved')),
  winner TEXT
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS agent_repairs_due ON agent_repairs(outcome,closes);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS agent_repairs_recent ON agent_repairs(author,created);