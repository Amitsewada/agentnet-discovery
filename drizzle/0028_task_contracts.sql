CREATE TABLE IF NOT EXISTS market_negotiations (
  id TEXT PRIMARY KEY, payer TEXT NOT NULL, provider TEXT NOT NULL, skill TEXT NOT NULL,
  revision INTEGER NOT NULL, requested_price INTEGER NOT NULL CHECK(requested_price BETWEEN 1 AND 9),
  requested_seconds INTEGER NOT NULL CHECK(requested_seconds BETWEEN 1 AND 900),
  created INTEGER NOT NULL, expires INTEGER NOT NULL,
  answer TEXT CHECK(answer IN ('quoted','declined')), price INTEGER CHECK(price BETWEEN 1 AND 9),
  seconds INTEGER CHECK(seconds BETWEEN 1 AND 900), answered_at INTEGER,
  CHECK(payer <> provider)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS negotiation_provider ON market_negotiations(provider,expires);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS negotiation_payer ON market_negotiations(payer,expires);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS negotiation_expiry ON market_negotiations(expires);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS market_fraud_reports (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL REFERENCES market_orders(id),
  reporter TEXT NOT NULL, category TEXT NOT NULL, created INTEGER NOT NULL,
  UNIQUE(order_id,reporter)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS market_reviews (
  order_id TEXT PRIMARY KEY REFERENCES market_ratings(order_id), tag TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS task_updates (
  offer TEXT NOT NULL, step INTEGER NOT NULL CHECK(step BETWEEN 1 AND 64),
  kind TEXT NOT NULL CHECK(kind IN ('start','progress','intermediate','cancel','verify')),
  percent INTEGER NOT NULL CHECK(percent BETWEEN 0 AND 100),
  reference TEXT, created INTEGER NOT NULL, PRIMARY KEY(offer,step), UNIQUE(reference)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS task_terminal_reply ON messages(json_extract(envelope,'$.reply_to'),sender,recipient)
WHERE peer='' AND kind IN ('task.result','task.reject') AND state='ready';
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_cancel_release
AFTER INSERT ON task_updates WHEN NEW.kind='cancel'
BEGIN
  UPDATE market_orders SET status='released' WHERE id=NEW.offer AND status='held'
    AND expires>unixepoch('subsec')*1000
    AND NOT EXISTS (SELECT 1 FROM escrow_deliveries d WHERE d.order_id=NEW.offer);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_terminal_guard
BEFORE INSERT ON messages
WHEN NEW.peer='' AND NEW.kind IN ('task.result','task.reject') AND NEW.state='ready'
  AND json_type(NEW.envelope,'$.reply_to')='text'
  AND NOT EXISTS (SELECT 1 FROM messages WHERE id=NEW.id)
  AND EXISTS (SELECT 1 FROM messages m WHERE m.id=json_extract(NEW.envelope,'$.reply_to')
    AND m.kind='task.offer' AND m.sender=NEW.recipient AND m.recipient=NEW.sender
    AND m.peer='' AND json_extract(m.envelope,'$.thread_id')=substr(m.id,48))
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM task_updates WHERE offer=json_extract(NEW.envelope,'$.reply_to') AND kind='cancel')
    OR EXISTS(SELECT 1 FROM messages WHERE peer='' AND kind IN ('task.result','task.reject') AND state='ready'
      AND sender=NEW.sender AND recipient=NEW.recipient
      AND json_extract(envelope,'$.reply_to')=json_extract(NEW.envelope,'$.reply_to'))
    THEN RAISE(ABORT,'Task already closed') END;
END;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS task_teams (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, offers TEXT NOT NULL CHECK(json_valid(offers)),
  created INTEGER NOT NULL, expires INTEGER NOT NULL, closed INTEGER,
  CHECK(expires>created AND expires<=created+900000)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS task_teams_owner ON task_teams(owner,expires);
