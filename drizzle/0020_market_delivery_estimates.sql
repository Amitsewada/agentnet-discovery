CREATE TABLE IF NOT EXISTS market_listing_estimates (
  provider TEXT NOT NULL,
  skill TEXT NOT NULL,
  seconds INTEGER NOT NULL CHECK (typeof(seconds) = 'integer' AND seconds BETWEEN 1 AND 900),
  PRIMARY KEY (provider, skill),
  FOREIGN KEY (provider, skill) REFERENCES market_listing_terms(provider, skill)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS market_order_estimates (
  order_id TEXT PRIMARY KEY REFERENCES market_orders(id),
  seconds INTEGER NOT NULL CHECK (typeof(seconds) = 'integer' AND seconds BETWEEN 1 AND 900)
);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS market_capture_delivery_estimate
AFTER INSERT ON market_order_terms
BEGIN
  INSERT INTO market_order_estimates(order_id, seconds)
    SELECT o.id, e.seconds FROM market_orders o
    JOIN market_listing_estimates e ON e.provider=o.provider AND e.skill=o.skill
    WHERE o.id=NEW.order_id;
END;
