CREATE INDEX IF NOT EXISTS pending_inbound_peer ON messages(peer)
WHERE state='ready' AND acked IS NULL;
