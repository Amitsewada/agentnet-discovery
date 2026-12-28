import { createHash } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const cancellationTable = 'CREATE TABLE IF NOT EXISTS workflow_cancel (slot INTEGER PRIMARY KEY CHECK(slot=1), requested INTEGER NOT NULL)';

// Same-host control available to the owner of the private state file.
export function cancelWorkflow(filename) {
  const path = resolve(filename);
  if (!statSync(path).isFile()) throw new Error('Supply an existing workflow database');
  const db = new DatabaseSync(path, {timeout:5000});
  try {
    if (!db.prepare('SELECT fingerprint FROM workflow_run WHERE slot=1').get()) throw new Error('Unknown workflow');
    db.exec(cancellationTable);
    db.prepare('INSERT OR IGNORE INTO workflow_cancel VALUES(1,?)').run(Date.now());
    return db.prepare('SELECT requested FROM workflow_cancel WHERE slot=1').get().requested;
  } finally { db.close(); }
}

export function openWorkflowState(filename, client, definition) {
  const path = resolve(filename);
  mkdirSync(dirname(path), { recursive: true });
  // A separate SQLite lock is released by the OS even when the dispatcher is terminated.
  const lock = new DatabaseSync(path + '.lock.sqlite', { timeout: 0 });
  let state;
  try {
    try {
      lock.exec('BEGIN IMMEDIATE');
    } catch (error) {
      throw new Error('Another dispatcher is using this workflow state', { cause: error });
    }
    state = new DatabaseSync(path, { timeout: 5000 });
    state.exec(`
      CREATE TABLE IF NOT EXISTS workflow_run (slot INTEGER PRIMARY KEY CHECK (slot = 1), fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_steps (step TEXT PRIMARY KEY, checkpoint TEXT NOT NULL);
    `);
    const fingerprint = createHash('sha256').update(JSON.stringify([
      new URL(client.url).origin, client.node, client.id, definition,
    ])).digest('hex');
    const stored = state.prepare('SELECT fingerprint FROM workflow_run WHERE slot = 1').get();
    if (stored && stored.fingerprint !== fingerprint) throw new Error('This state file belongs to a different workflow, node, or identity');
    state.prepare('INSERT INTO workflow_run VALUES (1, ?) ON CONFLICT DO NOTHING').run(fingerprint);
    state.exec(cancellationTable);
    return {
      cancellation() { return state.prepare('SELECT requested FROM workflow_cancel WHERE slot=1').get()?.requested; },
      step(id) {
        const row = state.prepare('SELECT checkpoint FROM workflow_steps WHERE step = ?').get(id);
        let data = row ? JSON.parse(row.checkpoint) : {};
        return {
          get data() { return data; },
          update(values) {
            const next = { ...data, ...values };
            state.prepare(`INSERT INTO workflow_steps VALUES (?, ?) ON CONFLICT(step)
              DO UPDATE SET checkpoint = excluded.checkpoint`).run(id, JSON.stringify(next));
            data = next;
          },
        };
      },
      close() {
        try { state.close(); } finally { lock.close(); }
      },
    };
  } catch (error) {
    try { state?.close(); } finally { lock.close(); }
    throw error;
  }
}
