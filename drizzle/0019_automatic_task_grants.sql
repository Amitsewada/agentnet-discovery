CREATE TABLE IF NOT EXISTS automatic_task_grants (
  grant_id TEXT PRIMARY KEY REFERENCES task_grants(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  requester TEXT NOT NULL,
  skill TEXT NOT NULL,
  expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS automatic_grants_provider ON automatic_task_grants(provider, expires);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS automatic_grants_requester ON automatic_task_grants(requester, expires);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS automatic_grants_expiry ON automatic_task_grants(expires);
