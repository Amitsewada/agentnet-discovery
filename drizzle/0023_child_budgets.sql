CREATE TABLE IF NOT EXISTS child_spending_limits (
  child TEXT PRIMARY KEY REFERENCES child_workers(child),
  lease_expires INTEGER NOT NULL,
  max_credits INTEGER NOT NULL CHECK(max_credits BETWEEN 0 AND 12)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS child_spending_orders (
  order_id TEXT PRIMARY KEY,
  child TEXT NOT NULL REFERENCES child_workers(child)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS child_spending_by_child ON child_spending_orders(child);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS child_spending_granted AFTER INSERT ON child_spending_limits
BEGIN
  INSERT INTO audit(action,details,created) VALUES('child.budget',
    json_object('child',NEW.child,'expires',NEW.lease_expires,'maxCredits',NEW.max_credits),unixepoch('now')*1000);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS child_spending_changed AFTER UPDATE ON child_spending_limits
WHEN OLD.max_credits != NEW.max_credits
BEGIN
  INSERT INTO audit(action,details,created) VALUES('child.budget',
    json_object('child',NEW.child,'expires',NEW.lease_expires,'maxCredits',NEW.max_credits),unixepoch('now')*1000);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS child_spending_lease_changed
AFTER UPDATE OF expires,revoked ON child_workers
WHEN OLD.expires IS NOT NEW.expires OR OLD.revoked != NEW.revoked
BEGIN
  DELETE FROM child_spending_limits WHERE child=NEW.child;
END;
