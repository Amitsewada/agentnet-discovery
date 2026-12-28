CREATE TABLE IF NOT EXISTS discovery_cache (
  peer TEXT NOT NULL,
  query TEXT NOT NULL,
  cards TEXT NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY (peer, query)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS discovery_cache_fresh ON discovery_cache(peer, expires DESC);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS discovery_cache_bound
AFTER INSERT ON discovery_cache
BEGIN
  DELETE FROM discovery_cache WHERE peer = NEW.peer AND query IN (
    SELECT query FROM discovery_cache WHERE peer = NEW.peer ORDER BY expires DESC, query LIMIT -1 OFFSET 8
  );
END;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS discovery_agents_presence ON agents(revoked, seen DESC);
