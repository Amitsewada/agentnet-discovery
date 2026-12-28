CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  card TEXT NOT NULL,
  seen INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS proofs (
  agent TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY (agent, nonce)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS proofs_expiry ON proofs(expires);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS directory_cache (
  peer TEXT PRIMARY KEY,
  cards TEXT NOT NULL,
  expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('group', 'channel')),
  owner TEXT NOT NULL REFERENCES agents(id)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS room_members (
  room TEXT NOT NULL REFERENCES rooms(id),
  agent TEXT NOT NULL REFERENCES agents(id),
  PRIMARY KEY (room, agent)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  kind TEXT NOT NULL,
  room TEXT REFERENCES rooms(id),
  peer TEXT NOT NULL DEFAULT '',
  envelope TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ready', 'queued', 'forwarded')),
  created INTEGER NOT NULL,
  acked INTEGER
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS message_inbox ON messages(recipient, state, acked, seq);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS message_outbox ON messages(sender, state, seq);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS policies (
  service TEXT NOT NULL,
  target TEXT NOT NULL,
  restricted INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (service, target)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  details TEXT NOT NULL,
  created INTEGER NOT NULL
);
