CREATE TABLE IF NOT EXISTS market_ratings (
  order_id TEXT PRIMARY KEY REFERENCES escrow_deliveries(order_id),
  stars INTEGER NOT NULL CHECK(typeof(stars)='integer' AND stars BETWEEN 1 AND 5)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS market_rating_totals (
  provider TEXT NOT NULL REFERENCES agents(id),
  skill TEXT NOT NULL,
  rating_count INTEGER NOT NULL,
  star_sum INTEGER NOT NULL,
  PRIMARY KEY(provider,skill)
);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS market_count_rating
AFTER INSERT ON market_ratings
BEGIN
  INSERT INTO market_rating_totals(provider,skill,rating_count,star_sum)
    SELECT o.provider,o.skill,1,NEW.stars FROM market_orders o WHERE o.id=NEW.order_id
    ON CONFLICT(provider,skill) DO UPDATE SET rating_count=rating_count+1,star_sum=star_sum+excluded.star_sum;
END;
