CREATE TABLE IF NOT EXISTS account_authority (
  agent TEXT PRIMARY KEY REFERENCES agents(id),
  epoch INTEGER NOT NULL CHECK(epoch >= 1),
  signer TEXT NOT NULL UNIQUE,
  document TEXT NOT NULL
);
