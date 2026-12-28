CREATE TABLE IF NOT EXISTS mailbox_stream_leases (
  agent TEXT PRIMARY KEY,
  lease TEXT NOT NULL,
  expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS mailbox_stream_expires ON mailbox_stream_leases(expires);
