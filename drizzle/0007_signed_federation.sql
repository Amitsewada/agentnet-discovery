CREATE TABLE IF NOT EXISTS federation_nodes (
  node TEXT PRIMARY KEY,
  pub TEXT NOT NULL UNIQUE,
  endpoint TEXT NOT NULL UNIQUE,
  region TEXT NOT NULL,
  revision INTEGER NOT NULL,
  issued INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  card TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS federation_nodes_expires ON federation_nodes(expires);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS federation_nonces (
  node TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY (node, nonce)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS federation_nonce_expiry ON federation_nonces(expires);
