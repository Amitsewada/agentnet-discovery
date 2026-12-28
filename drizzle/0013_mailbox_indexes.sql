CREATE INDEX IF NOT EXISTS pending_by_sender ON messages(sender)
WHERE acked IS NULL AND state!='forwarded';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS message_sender_history ON messages(sender,seq);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS queued_by_sequence ON messages(seq) WHERE state='queued';
