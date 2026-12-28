import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openDatabase,sqliteAdapter} from '../../lib/sqlite.mjs';
import {signedSettings} from '../../lib/federation.mjs';
import {peerTransport} from '../../lib/peer-transport.mjs';
import {createRecoveryPrimary} from './primary.mjs';
import {createRecoveryStandby} from './standby.mjs';
import {signRecoveryRequest} from './wire.mjs';

function requireLink(ok) {
  if (!ok) throw new Error('Recovery chain unavailable or inconsistent');
}

function openLink(file,pin) {
  requireLink(file && file!==':memory:');
  mkdirSync(dirname(file),{recursive:true,mode:0o700});
  const db=new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    if (!db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
      openDatabase(file).close();
      db.exec('BEGIN IMMEDIATE; CREATE TABLE agentnet_cascade (id INTEGER PRIMARY KEY CHECK(id=1), pin TEXT NOT NULL)');
      db.prepare('INSERT INTO agentnet_cascade VALUES(1,?)').run(pin);
      db.exec('COMMIT');
    }
    requireLink(db.prepare('SELECT pin FROM agentnet_cascade WHERE id=1').get()?.pin===pin);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// A dedicated middle home. The next promotion credential belongs only to
// the final standby and its watcher. Never forward an upstream request.
export function createRecoveryCascade(config,connect=peerTransport()) {
  const env={...config};
  const hosts=[env.RECOVERY_SOURCE_URL,env.PUBLIC_NODE_URL,env.RECOVERY_STANDBY_URL].map(value=>{
    const u=new URL(value);
    requireLink(u.protocol==='https:' && !u.port && u.origin===value && /^[a-z0-9.-]+\.[a-z]{2,63}$/.test(u.hostname));
    return u.hostname;
  });
  const secrets=[env.RECOVERY_REPLICA_KEY,env.RECOVERY_PROMOTION_KEY,env.RECOVERY_NEXT_REPLICA_KEY,
    env.ENROLLMENT_KEY,env.RATE_LIMIT_SECRET];
  requireLink(new Set(hosts).size===3 && env.NODE_REGION==='EU' && new Set(secrets).size===secrets.length &&
    secrets.every(s=>typeof s==='string' && s.length>=32));
  const pub=signedSettings(env).identity.pub;
  const pin=createHash('sha256').update(JSON.stringify([env.NODE_ID,pub,hosts,env.NODE_REGION,...secrets.slice(0,3)])).digest('hex');
  const db=openLink(env.DB_FILE,pin);
  env.DB=sqliteAdapter(db);
  const read=()=>db.prepare('SELECT * FROM agentnet_recovery_authority WHERE singleton=1').get();
  const downstream={...env,RECOVERY_REPLICA_KEY:env.RECOVERY_NEXT_REPLICA_KEY};
  async function exchange(action,data) {
    const init=await signRecoveryRequest(downstream.RECOVERY_REPLICA_KEY,env.NODE_ID,action,data);
    const response=await connect(env.RECOVERY_STANDBY_URL+'/internal/recovery/'+action,
      {...init,signal:AbortSignal.timeout(9000)});
    if (!response.ok) {await response.body?.cancel(); requireLink(false);}
    const remote=await response.json();
    requireLink(remote.home===env.NODE_ID && remote.region===env.NODE_REGION &&
      remote.epoch===1 && remote.owner==='primary' && remote.replica===undefined &&
      (action!=='status' || remote.issuer===pub));
    return remote;
  }
  // The sender reconciles status before every advance. Replay only a single
  // missing link and require the exact downstream digest before acknowledging.
  async function mirror() {
    const local=read();
    if (local.owner==='standby') return;
    let remote=await exchange('status',{});
    if (local.sequence===remote.sequence+1 && local.previous===remote.digest && local.snapshot) {
      remote=await exchange('checkpoint',JSON.parse(local.snapshot));
    }
    requireLink(remote.sequence===local.sequence && remote.digest===local.digest);
    return env.RECOVERY_STANDBY_URL;
  }

  let active;
  const standby=createRecoveryStandby({fetch(request,_env,context) {
    if (!active) {
      const {home,region,digest,sequence}=read();
      active=createRecoveryPrimary(downstream,connect,{home,region,digest,sequence,pin});
    }
    return active.fetch(request,context);
  }},mirror);
  let work=Promise.resolve(), queued=0, closed=false;
  return {
    fetch(request,context={}) {
      if (closed || queued>=12 || new URL(request.url).origin!==env.PUBLIC_NODE_URL)
        return new Response(null,{status:503});
      queued++;
      const job=work.then(()=>standby.fetch(request,env,context)).finally(()=>{queued--;});
      work=job.catch(()=>{});
      return job;
    },
    async close() {closed=true; await work; await active?.close(); db.close();}
  };
}
