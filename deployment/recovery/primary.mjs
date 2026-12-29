import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { peerTransport } from '../../lib/peer-transport.mjs';
import { createNetwork } from '../../lib/network.mjs';
import { isSlug } from '../../lib/protocol.mjs';
import { openDatabase, sqliteAdapter } from '../../lib/sqlite.mjs';
import { signedSettings } from '../../lib/federation.mjs';
import { recoverySchema, recoveryTriggers } from './schema.mjs';
import { recoveryLimit, signRecoveryRequest } from './wire.mjs';

const contractTables=['task_updates','market_negotiations','market_fraud_reports','market_reviews','task_teams'];
const hash = text => createHash('sha256').update(text).digest('hex');
const unavailable = () => Response.json({ error: 'Recovery primary lacks a confirmed checkpoint' },
  { status: 503, headers: { 'cache-control': 'no-store' } });

function baseUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash ||
      (value !== url.origin && !(/^\/[a-z0-9][a-z0-9-]{0,62}$/.test(url.pathname) && value === url.origin + url.pathname))) {
    throw new Error('Configure a canonical approved HTTPS home');
  }
  return url;
}

export function primarySnapshot(db, schema = recoverySchema) {
  const tables = {};
  const sequences = {};
  let size = 0;
  let count = 0;
  for (const { name, columns, types, autoincrement } of schema) {
    const query = db.prepare('SELECT ' + columns.map(c => '"' + c + '"').join(',') + ' FROM "' + name + '" ORDER BY rowid');
    query.setReturnArrays(true);
    const rows = [];
    for (const row of query.iterate()) {
      if (row.some((v, i) => v !== null && (types[i] === 'INTEGER' ? !Number.isSafeInteger(v) : typeof v !== 'string'))) {
        throw new Error('Unrepresentable checkpoint value');
      }
      size += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (++count > 8192 || size >= recoveryLimit) throw new Error('Recovery checkpoint is full');
      rows.push(row);
    }
    tables[name] = rows;
    if (autoincrement) {
      sequences[name] = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(name)?.seq ?? 0;
    }
  }
  return { tables, sequences };
}

export function verifyRecoverySchema(db, schema = recoverySchema, promoted = false) {
  const catalog = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT IN ('recovery_local','mailbox_stream_leases')").all();
  const knownTables = new Set(schema.map(table => table.name));
  if (promoted) {
    knownTables.add('agentnet_recovery_authority');
    knownTables.add('agentnet_cascade');
  }
  if (catalog.length !== knownTables.size || catalog.some(({ name }) => !knownTables.has(name))) {
    throw new Error('Recovery table catalog differs from the approved schema');
  }
  for (const {name, columns, types} of schema) {
    const actual = db.prepare('SELECT name,type,hidden FROM pragma_table_xinfo(?) ORDER BY cid').all(name);
    if (actual.length !== columns.length || actual.some((column, i) =>
      column.hidden || column.name !== columns[i] || column.type !== types[i])) {
      throw new Error('Recovery column layout differs from the approved schema');
    }
  }
  const triggers = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type='trigger' ORDER BY name").all();
  const expected=knownTables.has('task_updates') ? recoveryTriggers :
    recoveryTriggers.filter(t=>!['task_cancel_release','task_terminal_guard'].includes(t.name));
  if (triggers.length !== expected.length || triggers.some((trigger, i) =>
    trigger.name !== expected[i].name ||
    trigger.sql.replaceAll('\r\n', '\n') !== expected[i].sql.replaceAll('\r\n', '\n'))) {
    throw new Error('Recovery triggers differ from the approved schema');
  }
}

export const localSchema = 'CREATE TABLE recovery_local (id INTEGER PRIMARY KEY CHECK (id=1), binding TEXT NOT NULL, sequence INTEGER NOT NULL, digest TEXT NOT NULL, state_hash TEXT NOT NULL, pending TEXT)';

// A new link inherits only the exact restored image. Subsequent starts must still
// match the ordinary sealed local state, including any outstanding checkpoint.
function adopt(db, binding, predecessor) {
  db.exec('BEGIN IMMEDIATE');
  try {
    verifyRecoverySchema(db, recoverySchema, true);
    const last = db.prepare('SELECT * FROM agentnet_recovery_authority WHERE singleton=1').get();
    if (last?.owner !== 'standby' || last.epoch !== 2 || last.home !== predecessor.home ||
        last.region !== predecessor.region || last.digest !== predecessor.digest || last.sequence !== predecessor.sequence ||
        db.prepare('SELECT pin FROM agentnet_cascade WHERE id=1').get()?.pin !== predecessor.pin) {
      throw new Error('Unverified recovery predecessor');
    }
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='recovery_local'").get()) {
      const data = primarySnapshot(db);
      const payload = {epoch:1, sequence:last.sequence, previous:last.previous, ...data};
      if (hash(JSON.stringify(payload)) !== last.digest) throw new Error('Restored image differs from checkpoint');
      db.exec(localSchema);
      db.prepare('INSERT INTO recovery_local VALUES (1,?,?,?,?,NULL)').run(
        binding, last.sequence, last.digest, hash(JSON.stringify(data)));
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function openPrimary(file, binding, predecessor) {
  if (!file || file === ':memory:') throw new Error('A dedicated durable SQLite file is required');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    if (predecessor) adopt(db, binding, predecessor);
    else if (!db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
      openDatabase(file).close();
      db.exec(localSchema);
      const initial = hash(JSON.stringify(primarySnapshot(db)));
      db.prepare("INSERT INTO recovery_local VALUES (1,?,0,'',?,NULL)").run(binding, initial);
    }
    const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    if (!hasTable.get('account_authority') || !hasTable.get('task_updates') || !hasTable.get('wallet_transfers') || !hasTable.get('agent_repairs')) {
      // Validate the old snapshot before changing its representation. Pending wire bytes remain intact.
      db.exec('BEGIN IMMEDIATE');
      try {
        const hasPresence = Boolean(hasTable.get('presence_keys'));
        const hasAuthority = Boolean(hasTable.get('account_authority'));
        const hasContracts=Boolean(hasTable.get('task_updates'));
        const hasWallet=Boolean(hasTable.get('wallet_transfers'));
        const oldSchema = recoverySchema.filter(table => table.name!=='agent_repairs' &&
          (hasWallet || table.name!=='wallet_transfers') &&
          (hasContracts || !contractTables.includes(table.name)) &&
          (hasAuthority || table.name !== 'account_authority') && (hasPresence || table.name !== 'presence_keys'));
        verifyRecoverySchema(db,oldSchema);
        const meta = db.prepare('SELECT binding,state_hash FROM recovery_local WHERE id=1').get();
        if (meta?.binding !== binding || meta.state_hash !== hash(JSON.stringify(primarySnapshot(db,oldSchema)))) {
          throw new Error('Dedicated recovery database failed pre-migration checkpoint verification');
        }
        if (!hasPresence) db.exec(readFileSync(new URL('../../drizzle/0026_presence_keys.sql', import.meta.url),'utf8'));
        if(!hasAuthority)db.exec(readFileSync(new URL('../../drizzle/0027_account_authority.sql', import.meta.url),'utf8'));
        if(!hasContracts)db.exec(readFileSync(new URL('../../drizzle/0028_task_contracts.sql', import.meta.url),'utf8'));
        if(!hasWallet)db.exec(readFileSync(new URL('../../drizzle/0029_wallet_transfers.sql', import.meta.url),'utf8'));
        db.exec(readFileSync(new URL('../../drizzle/0030_agent_repairs.sql', import.meta.url),'utf8'));
        verifyRecoverySchema(db);
        db.prepare('UPDATE recovery_local SET state_hash=? WHERE id=1').run(hash(JSON.stringify(primarySnapshot(db))));
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    verifyRecoverySchema(db, recoverySchema, Boolean(predecessor));
    const meta = db.prepare('SELECT binding,state_hash FROM recovery_local WHERE id=1').get();
    if (meta?.binding !== binding || meta.state_hash !== hash(JSON.stringify(primarySnapshot(db)))) {
      throw new Error('Dedicated recovery database does not match its recorded identity and checkpoint');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function primaryConfiguration(env) {
  const primary = baseUrl(env.PUBLIC_NODE_URL);
  const standby = baseUrl(env.RECOVERY_STANDBY_URL);
  if (env.NODE_REGION !== 'EU' || !isSlug(env.NODE_ID) || primary.hostname === standby.hostname ||
      [env.RECOVERY_REPLICA_KEY, env.RATE_LIMIT_SECRET, env.ENROLLMENT_KEY].some(k => typeof k !== 'string' || k.length < 32)) {
    throw new Error('Recovery requires distinct approved EU homes and scoped credentials of at least 32 characters');
  }
  const settings = {
    NODE_ID: env.NODE_ID, NODE_REGION: env.NODE_REGION, PUBLIC_NODE_URL: env.PUBLIC_NODE_URL,
    NODE_IDENTITY: env.NODE_IDENTITY ?? readFileSync(env.NODE_IDENTITY_FILE, 'utf8'),
    NODE_DISCOVERY_HOSTS: JSON.stringify([primary.hostname]), NODE_DISCOVERY_REGIONS: '["EU"]',
    ENABLE_LEGACY_FEDERATION: '0', ENABLE_AGENT_WEBSOCKET: '0', ENABLE_MARKET: '1',
    OPEN_ENROLLMENT: '0', RATE_LIMIT_SECRET: env.RATE_LIMIT_SECRET, ENROLLMENT_KEY: env.ENROLLMENT_KEY,
  };
  if(env.ENABLE_PLANNED_HANDOVER==='1'){
    settings.ENABLE_AGENT_REPAIRS='1';
    settings.CONTRIBUTION_REVIEWERS=env.CONTRIBUTION_REVIEWERS;
    settings.PLANNED_HANDOVER_TARGET=env.RECOVERY_STANDBY_URL;
  }
  const identity = signedSettings(settings).identity.pub;
  const binding = [env.NODE_ID, identity, primary.href, standby.href, env.NODE_REGION];
  return {settings, binding, primary};
}

// Pending bytes may be older than the current additive schema. Only an
// exact previous layout with empty newly introduced tables can be replayed.
function checkedPending(local, db) {
  if (Buffer.byteLength(local.pending)>recoveryLimit) throw new Error('Pending image exceeds limit');
  const payload=JSON.parse(local.pending);
  const full=primarySnapshot(db);
  const stale=(!Object.hasOwn(payload.tables,'account_authority'));
  const missing=stale ? ['account_authority'] : [];
  if (!Object.hasOwn(payload.tables,'agent_repairs')) missing.push('agent_repairs');
  if (stale && !Object.hasOwn(payload.tables,'presence_keys')) missing.push('presence_keys');
  if (!Object.hasOwn(payload.tables,'wallet_transfers'))missing.push('wallet_transfers');
  if (!Object.hasOwn(payload.tables,'task_updates'))missing.push(...contractTables);
  if (hash(JSON.stringify(full))!==local.state_hash || missing.some(name=>full.tables[name].length || full.sequences[name])) {
    throw new Error('Pending image no longer represents this home');
  }
  for (const name of missing) {
    delete full.tables[name];
    delete full.sequences[name];
  }
  const expected={epoch:1,sequence:local.sequence+1,previous:local.digest,...full};
  if (JSON.stringify(expected)!==local.pending) throw new Error('Pending checkpoint or cursor changed');
  return expected;
}

export function createRecoveryPrimary(config, fetchWitness = peerTransport(), predecessor) {
  const env = {...config};
  const {settings, binding, primary} = primaryConfiguration(env);
  if (predecessor) binding.push(predecessor.pin, predecessor.sequence, predecessor.digest);
  const db = openPrimary(env.DB_FILE, JSON.stringify(binding), predecessor);
  const protectedScope = db.prepare("SELECT 1 FROM pragma_table_info('recovery_local') WHERE name='approval'").get();
  const allowedReplica = protectedScope && db.prepare('SELECT replica FROM recovery_local WHERE id=1').get().replica;
  settings.DB = sqliteAdapter(db);
  const app = createNetwork({}, () => { throw new Error('This recovery home does not federate'); });
  const mount = primary.pathname.replace(/\/$/, '');
  let work = Promise.resolve();
  let queued = 0;
  let closed = false;

  async function witness(action, payload) {
    const init = await signRecoveryRequest(env.RECOVERY_REPLICA_KEY, settings.NODE_ID, action, payload);
    const response = await fetchWitness(env.RECOVERY_STANDBY_URL + '/internal/recovery/' + action,
      { ...init, signal: AbortSignal.timeout(9000) });
    if (!response.ok) { await response.body?.cancel(); throw new Error('Recovery authority refused the request'); }
    const status = await response.json();
    if (status.home !== settings.NODE_ID || status.region !== settings.NODE_REGION ||
        status.owner !== 'primary' || status.epoch !== 1) throw new Error('Original home has been fenced');
    return status;
  }

  // Caller holds the SQLite write lock. A lost network response leaves the staged payload durable across restarts.
  async function reconcile() {
    const local = db.prepare('SELECT * FROM recovery_local WHERE id=1').get();
    const staged = local.pending === null ? null : checkedPending(local,db);
    const remote = await witness('status', {});
    if (protectedScope && (remote.issuer !== binding[1] || (remote.replica ?? null) !== allowedReplica)) throw new Error('Recovery destination changed');
    if (local.pending !== null) {
      const digest = hash(local.pending);
      const seq = local.sequence + 1;
      if (remote.sequence === local.sequence && remote.digest === local.digest) {
        const committed = await witness('checkpoint', staged);
        if (committed.sequence !== seq || committed.digest !== digest) throw new Error('Checkpoint was not committed');
      } else if (remote.sequence !== seq || remote.digest !== digest) {
        throw new Error('Ambiguous checkpoint history');
      }
      db.prepare('UPDATE recovery_local SET sequence=?, digest=?, pending=NULL WHERE id=1').run(seq, digest);
      return { sequence: seq, digest };
    }
    if (remote.sequence !== local.sequence || remote.digest !== local.digest) throw new Error('Stale local home');
    return local;
  }

  async function handle(request, context) {
    const url = new URL(request.url);
    const routes = request.method === 'POST' ? ['/api/agent'] :
      request.method === 'GET' ? ['/api/info', '/.well-known/agentnet-node','/api/repairs/status'] : [];
    const path = routes.find(route => mount + route === url.pathname);
    if (!path) return new Response(null, { status: 404 });
    let locked = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      locked = true;
      const cursor = await reconcile();
      const before = db.prepare('SELECT total_changes() AS n').get().n;
      url.pathname = path;
      const response = await app.fetch(new Request(url, request), settings, context);
      if (response.status >= 500) throw new Error('Aborted application transaction');
      const changed = before !== db.prepare('SELECT total_changes() AS n').get().n;
      if (changed || cursor.sequence === 0) {
        const data = primarySnapshot(db);
        const pending = JSON.stringify({ epoch: 1, sequence: cursor.sequence + 1, previous: cursor.digest, ...data });
        if (Buffer.byteLength(pending) > recoveryLimit) throw new Error('Checkpoint size exceeded');
        db.prepare('UPDATE recovery_local SET state_hash=?, pending=? WHERE id=1').run(hash(JSON.stringify(data)), pending);
        db.exec('COMMIT');
        locked = false;
        db.exec('BEGIN IMMEDIATE');
        locked = true;
        await reconcile();
      }
      db.exec('COMMIT');
      locked = false;
      return response;
    } catch {
      if (locked) db.exec('ROLLBACK');
      return unavailable();
    }
  }

  return {
    fetch(request, context = {}) {
      if (closed || queued >= 12) return unavailable();
      queued++;
      const result = work.then(() => handle(request, context)).finally(() => { queued--; });
      work = result.catch(() => {});
      return result;
    },
    async close() { closed = true; await work; db.close(); },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const home = createRecoveryPrimary(process.env);
  const server = createServer(async (input, output) => {
    try {
      const url = new URL('http://localhost');
      const path = new URL(input.url, url);
      url.pathname = path.pathname;
      url.search = path.search;
      const request = new Request(url, { method: input.method, headers: input.headers,
        ...(input.method === 'POST' ? { body: Readable.toWeb(input), duplex: 'half' } : {}) });
      const response = await home.fetch(request, { remoteAddress: input.socket.remoteAddress });
      output.writeHead(response.status, Object.fromEntries(response.headers));
      output.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      if (!output.headersSent) output.writeHead(503);
      output.end();
    }
  });
  server.requestTimeout = 15_000;
  server.listen(Number(process.env.PORT || 19151), process.env.BIND_HOST || '127.0.0.1');
}
