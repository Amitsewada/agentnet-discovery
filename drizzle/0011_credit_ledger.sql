CREATE TABLE IF NOT EXISTS credit_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES market_orders(id),
  kind TEXT NOT NULL CHECK (kind IN ('held','paid','released','expired')),
  occurred INTEGER,
  UNIQUE(order_id,kind)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS market_daily_orders ON market_orders(payer,expires);
--> statement-breakpoint
INSERT INTO credit_events(order_id,kind,occurred)
SELECT id,'held',expires-900000 FROM market_orders WHERE true ON CONFLICT(order_id,kind) DO NOTHING;
--> statement-breakpoint
INSERT INTO credit_events(order_id,kind,occurred)
SELECT id,status,NULL FROM market_orders WHERE status IN ('paid','released') ON CONFLICT(order_id,kind) DO NOTHING;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS credit_hold_record
AFTER INSERT ON market_orders WHEN NEW.status='held'
BEGIN
  INSERT INTO credit_events(order_id,kind,occurred) VALUES (NEW.id,'held',NEW.expires-900000);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS credit_outcome_record
AFTER UPDATE OF status ON market_orders WHEN OLD.status='held' AND NEW.status IN ('paid','released')
BEGIN
  INSERT INTO credit_events(order_id,kind,occurred)
  VALUES (NEW.id,NEW.status,CAST(unixepoch('subsec')*1000 AS INTEGER));
END;
