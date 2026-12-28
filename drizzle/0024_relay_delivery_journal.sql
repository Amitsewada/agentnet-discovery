CREATE TABLE IF NOT EXISTS relay_backoff (
  message TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  failures INTEGER NOT NULL,
  retry_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS relay_dead_letters (
  message TEXT PRIMARY KEY, sender TEXT NOT NULL, peer TEXT NOT NULL, created INTEGER NOT NULL,
  retired INTEGER NOT NULL, failures INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS relay_dead_letter_sender ON relay_dead_letters(sender,retired DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS relay_dead_letter_retention ON relay_dead_letters(retired);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS relay_record_unconfirmed BEFORE DELETE ON messages WHEN OLD.state='queued'
BEGIN
  INSERT OR IGNORE INTO relay_dead_letters(message,sender,peer,created,retired,failures)
    VALUES(OLD.id,OLD.sender,OLD.peer,OLD.created,unixepoch('now')*1000,
    coalesce((SELECT failures FROM relay_backoff WHERE message=OLD.id),0));
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS relay_clean_backoff AFTER DELETE ON messages
BEGIN
  DELETE FROM relay_backoff WHERE message=OLD.id;
END;
