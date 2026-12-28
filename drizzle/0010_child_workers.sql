CREATE TABLE IF NOT EXISTS child_workers (
  child TEXT PRIMARY KEY,
  parent TEXT NOT NULL REFERENCES agents(id),
  skills TEXT NOT NULL,
  created INTEGER NOT NULL,
  expires INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS child_worker_parent ON child_workers(parent, expires);
--> statement-breakpoint
INSERT INTO child_workers(child,parent,skills,created,revoked)
SELECT g.child,g.parent,g.skills,g.created,max(coalesce(a.revoked,0),p.revoked)
FROM child_grants g JOIN agents p ON p.id=g.parent LEFT JOIN agents a ON a.id=g.child WHERE true
ON CONFLICT(child) DO NOTHING;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS child_worker_granted
AFTER INSERT ON child_workers WHEN NEW.expires>0
BEGIN
  INSERT INTO audit(action,details,created) VALUES ('child.grant',
    json_object('parent',NEW.parent,'child',NEW.child,'expires',NEW.expires),unixepoch('now')*1000);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS child_worker_lifetime_changed
AFTER UPDATE OF expires,revoked ON child_workers
WHEN OLD.expires IS NOT NEW.expires OR OLD.revoked!=NEW.revoked
BEGIN
  INSERT INTO audit(action,details,created) VALUES (
    CASE WHEN NEW.revoked=1 THEN 'child.revoke' WHEN NEW.expires=0 THEN 'child.end' ELSE 'child.grant' END,
    json_object('parent',NEW.parent,'child',NEW.child,'expires',NEW.expires),unixepoch('now')*1000);
END;
