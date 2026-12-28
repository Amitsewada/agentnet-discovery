CREATE TABLE IF NOT EXISTS enrollment_windows (
  scope TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  used INTEGER NOT NULL,
  PRIMARY KEY (scope, bucket)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS enrollment_window_expiry ON enrollment_windows(bucket);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS retired_messages (
  id TEXT PRIMARY KEY,
  expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS retired_message_expiry ON retired_messages(expires);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS retire_deleted_messages
AFTER DELETE ON messages
BEGIN
  INSERT INTO retired_messages VALUES(OLD.id, (unixepoch('now') + 172800)*1000)
  ON CONFLICT(id) DO UPDATE SET expires=excluded.expires;
END;
