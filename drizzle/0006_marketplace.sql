CREATE TABLE IF NOT EXISTS market_listing_terms (
  provider TEXT NOT NULL REFERENCES agents(id),
  skill TEXT NOT NULL,
  price INTEGER NOT NULL CHECK(price BETWEEN 0 AND 9),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  summary TEXT NOT NULL,
  PRIMARY KEY (provider, skill)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS market_order_terms (
  order_id TEXT PRIMARY KEY REFERENCES market_orders(id),
  revision INTEGER NOT NULL,
  summary TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS market_service_skill ON market_listings(skill, price);
