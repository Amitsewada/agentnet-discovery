CREATE TABLE IF NOT EXISTS wallet_transfers (
  id TEXT PRIMARY KEY NOT NULL,
  side TEXT NOT NULL CHECK(side IN ('out','in')),
  local_agent TEXT NOT NULL REFERENCES market_wallets(agent),
  peer TEXT NOT NULL,
  terms TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount BETWEEN 1 AND 9),
  state TEXT NOT NULL CHECK(state IN ('pending','paid','refused')),
  created INTEGER NOT NULL,
  finished INTEGER,
  receipt TEXT,
  CHECK((side='out' AND state='pending' AND finished IS NULL AND receipt IS NULL)
     OR (state IN ('paid','refused') AND finished IS NOT NULL AND receipt IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS transfers_by_account ON wallet_transfers(local_agent,created);
