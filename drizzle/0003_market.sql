CREATE TABLE IF NOT EXISTS market_wallets (
  agent TEXT PRIMARY KEY REFERENCES agents(id),
  granted INTEGER NOT NULL CHECK (granted >= 0)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS market_listings (
  provider TEXT NOT NULL REFERENCES agents(id),
  skill TEXT NOT NULL,
  price INTEGER NOT NULL CHECK (price BETWEEN 1 AND 9),
  PRIMARY KEY (provider, skill)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS market_orders (
  id TEXT PRIMARY KEY,
  payer TEXT NOT NULL REFERENCES market_wallets(agent),
  provider TEXT NOT NULL REFERENCES market_wallets(agent),
  skill TEXT NOT NULL,
  price INTEGER NOT NULL CHECK (price BETWEEN 1 AND 9),
  expires INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('held','paid','released')),
  result TEXT UNIQUE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS market_debits ON market_orders(payer, status, expires);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS market_earnings ON market_orders(provider, status);
