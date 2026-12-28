CREATE TABLE IF NOT EXISTS escrow_deliveries (
  order_id TEXT PRIMARY KEY REFERENCES market_orders(id),
  result_id TEXT NOT NULL UNIQUE,
  delivered_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS escrow_disputes (
  order_id TEXT PRIMARY KEY REFERENCES escrow_deliveries(order_id),
  opened_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  opened_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS escrow_resolutions (
  order_id TEXT PRIMARY KEY REFERENCES escrow_disputes(order_id),
  decision TEXT NOT NULL CHECK(decision IN ('paid','released')),
  reason TEXT NOT NULL,
  resolved_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS legacy_escrow_result ON messages(json_extract(envelope,'$.order'), seq)
WHERE kind='task.result' AND state='ready' AND peer='';
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS escrow_validate_delivery
BEFORE INSERT ON messages
WHEN NEW.kind='task.result' AND NEW.peer='' AND json_type(NEW.envelope,'$.order')='text'
  AND NOT EXISTS (SELECT 1 FROM messages WHERE id=NEW.id)
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM market_orders o WHERE o.id=json_extract(NEW.envelope,'$.order')
      AND o.payer=NEW.recipient AND o.provider=NEW.sender AND o.status='held' AND o.expires>unixepoch('subsec')*1000
      AND NOT EXISTS (SELECT 1 FROM escrow_deliveries d WHERE d.order_id=o.id)
      AND EXISTS (SELECT 1 FROM messages m WHERE m.id=o.id AND m.sender=o.payer AND m.recipient=o.provider
        AND m.kind='task.offer' AND m.state='ready' AND m.peer='')
  ) THEN RAISE(ABORT,'Escrow delivery unavailable') END;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS escrow_record_delivery
AFTER INSERT ON messages
WHEN NEW.kind='task.result' AND NEW.peer='' AND json_type(NEW.envelope,'$.order')='text'
BEGIN
  INSERT INTO escrow_deliveries(order_id,result_id,delivered_at)
  VALUES(json_extract(NEW.envelope,'$.order'),NEW.id,NEW.created);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS escrow_apply_resolution
AFTER INSERT ON escrow_resolutions
BEGIN
  UPDATE market_orders SET status=NEW.decision,
    result=CASE WHEN NEW.decision='paid' THEN (SELECT result_id FROM escrow_deliveries WHERE order_id=NEW.order_id) ELSE NULL END
  WHERE id=NEW.order_id AND status='held';
  INSERT INTO audit(action,details,created) VALUES ('market.resolve',
    json_object('id',NEW.order_id,'decision',NEW.decision),NEW.resolved_at);
END;
