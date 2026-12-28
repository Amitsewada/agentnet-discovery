import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { recoverEscrowDeliveries } from './escrow-recovery.mjs';

export function openDatabase(file, { standby = false } = {}) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // Never let the ordinary startup path bypass the recovery writer fence.
  try {
    const roles = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
      AND name IN ('recovery_local','agentnet_recovery_authority','agentnet_cascade')`).all().map(row => row.name);
    if (roles.includes('recovery_local')) throw new Error('Protected home requires the recovery primary');
    if (roles.includes('agentnet_cascade')) throw new Error('Protected home requires the cascade adapter');
    if (!standby && roles.includes('agentnet_recovery_authority')) {
      throw new Error('Protected home requires the recovery standby');
    }
  } catch (error) {
    db.close();
    throw error;
  }
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const { tag } of journal.entries) {
    db.exec(readFileSync(new URL('../drizzle/' + tag + '.sql', import.meta.url), 'utf8'));
  }
  const deadline = Date.now();
  const recover = db.prepare(recoverEscrowDeliveries);
  let recovered;
  do {
    recovered = recover.run(deadline).changes;
  } while (recovered === 64);
  return sqliteAdapter(db);
}

// A replicated node supplies an enclosing per-request transaction on the same connection.
export function sqliteAdapter(db) {
  function statement(sql, values = []) {
    return {
      bind: (...args) => statement(sql, args),
      first: async () => db.prepare(sql).get(...values) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...values) }),
      run: async () => {
        const result = db.prepare(sql).run(...values);
        return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
      },
    };
  }
  // Keep a transaction synchronous so another request cannot enter before commit.
  function forBatch(sql, values = []) {
    return {
      ...statement(sql, values),
      bind: (...args) => forBatch(sql, args),
      execute() {
        const query = db.prepare(sql);
        if (query.columns().length) return { results: query.all(...values), meta: { changes: 0 } };
        const result = query.run(...values);
        return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
      },
    };
  }
  return {
    prepare: forBatch,
    async batch(statements) {
      const nested = db.isTransaction;
      db.exec(nested ? 'SAVEPOINT network_batch' : 'BEGIN IMMEDIATE');
      try {
        const results = statements.map((operation) => operation.execute());
        db.exec(nested ? 'RELEASE network_batch' : 'COMMIT');
        return results;
      } catch (error) {
        db.exec(nested ? 'ROLLBACK TO network_batch; RELEASE network_batch' : 'ROLLBACK');
        throw error;
      }
    },
    close: () => db.close(),
  };
}
