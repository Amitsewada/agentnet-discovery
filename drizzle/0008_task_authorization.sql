CREATE TABLE IF NOT EXISTS task_grants (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL REFERENCES agents(id),
  requester TEXT NOT NULL,
  requester_home TEXT NOT NULL,
  skill TEXT NOT NULL,
  max_uses INTEGER NOT NULL,
  max_bytes INTEGER NOT NULL,
  max_credits INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS task_provider_grants ON task_grants(provider, expires);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS task_denials (
  provider TEXT NOT NULL REFERENCES agents(id),
  requester TEXT NOT NULL,
  PRIMARY KEY (provider, requester)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS task_admissions (
  message TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES task_grants(id),
  admitted INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS task_grant_uses ON task_admissions(grant_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS task_access_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  requester TEXT NOT NULL,
  decision TEXT NOT NULL,
  action TEXT NOT NULL,
  at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_access_audit_bound
AFTER INSERT ON task_access_audit
BEGIN
  DELETE FROM task_access_audit WHERE seq<=NEW.seq-2000;
END;
