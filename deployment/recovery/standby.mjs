import {handoverDecision} from './handover.mjs';
import {checkCard} from '../../lib/protocol.mjs';
import {renewalAction} from '../../lib/successor-profile.mjs';
import {verifyPresenceGrant} from '../../lib/presence-keys.mjs';
import {verifyAuthorityDocument,verifyCutoff,cutoffAction} from '../../lib/account-authority.mjs';
import { recoverySchema, recoveryTriggers } from './schema.mjs';
import { recoveryDigest, recoveryLimit, verifyRecoveryRequest } from './wire.mjs';

const endpoint = '/internal/recovery/';
const initialize = `CREATE TABLE IF NOT EXISTS agentnet_recovery_authority (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), home TEXT NOT NULL, region TEXT NOT NULL,
  epoch INTEGER NOT NULL, owner TEXT NOT NULL, sequence INTEGER NOT NULL, digest TEXT NOT NULL,
  previous TEXT NOT NULL, snapshot TEXT, fence INTEGER NOT NULL CHECK(fence=1),
  CHECK((epoch=1 AND owner='primary') OR (epoch=2 AND owner='standby')))`;
const stateSQL = 'SELECT home,region,epoch,owner,sequence,digest FROM agentnet_recovery_authority WHERE singleton=1';
const sequenceTables = recoverySchema.filter(t => t.autoincrement);
const tableNames = recoverySchema.map(t => t.name);
const response = (value, status=200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const exact = (item, fields) => object(item) && Object.keys(item).length === fields.length && fields.every(k => Object.hasOwn(item,k));
const signedDigest = d => typeof d === 'string' && /^[a-f0-9]{64}$/.test(d);

function check(condition, status, msg) {
  if (!condition) throw Object.assign(new Error(msg), { status });
}
function checkSnapshot(data) {
  check(exact(data,['epoch','sequence','previous','tables','sequences']) && data.epoch===1 &&
    Number.isSafeInteger(data.sequence) && data.sequence>0 &&
    (data.sequence===1 ? data.previous==='' : signedDigest(data.previous)),400,'Invalid checkpoint cursor');
  // Only older exact schemas can acquire empty additive tables during restoration.
  // 0030 has no sequence. Normalize an omitted table before validating the exact older schema.
  if(object(data.tables)&&!Object.hasOwn(data.tables,'agent_repairs')) data.tables.agent_repairs=[];
  const withoutTransfers=tableNames.filter(name=>name!=='wallet_transfers');
  if(exact(data.tables,withoutTransfers))data.tables.wallet_transfers=[];
  const added=['wallet_transfers','task_updates','market_negotiations','market_fraud_reports','market_reviews','task_teams'];
  const older=tableNames.filter(name=>!added.includes(name));
  if([older,older.filter(n=>n!=='account_authority'),
      older.filter(n=>!['presence_keys','account_authority'].includes(n)),
      older.filter(n=>!['presence_keys','account_authority','relay_backoff','relay_dead_letters'].includes(n))]
    .some(names=>exact(data.tables,names))){
    check(exact(data.sequences,sequenceTables.map(t=>t.name).filter(n=>!added.includes(n))),400,'Invalid legacy sequence schema');
    for(const name of added)data.tables[name]=[];
    data.sequences.market_fraud_reports=0;
  }
  const beforeAuthority = tableNames.filter(name => name !== 'account_authority');
  const beforePresence = beforeAuthority.filter(name => name !== 'presence_keys');
  const beforeRelay = beforePresence.filter(name => name !== 'relay_backoff' && name !== 'relay_dead_letters');
  if (exact(data.tables,beforeRelay)) {
    data.tables.relay_backoff = [];
    data.tables.relay_dead_letters = [];
  }
  if (exact(data.tables,beforePresence)) data.tables.presence_keys = [];
  if (exact(data.tables,beforeAuthority)) data.tables.account_authority = [];
  check(exact(data.tables,tableNames) && exact(data.sequences,sequenceTables.map(t=>t.name)),400,'Invalid checkpoint schema');
  let count = 0;
  for (const t of recoverySchema) {
    const rows = data.tables[t.name];
    check(Array.isArray(rows) && (count+=rows.length)<=8192,400,'Invalid checkpoint row count');
    let high = 0;
    for (const row of rows) {
      check(Array.isArray(row) && row.length===t.columns.length &&
        row.every((val,i) => val===null || (t.types[i]==='INTEGER' ? Number.isSafeInteger(val) : typeof val==='string')),
      400,'Invalid checkpoint row');
      if (t.autoincrement) high=Math.max(high,row[t.columns.indexOf(t.primary)]);
    }
    if (t.autoincrement) check(Number.isSafeInteger(data.sequences[t.name]) && data.sequences[t.name]>=high,400,'Invalid sequence watermark');
  }
}
async function bodyText(req) {
  check(Number(req.headers.get('content-length') || 0)<=recoveryLimit,413,'Checkpoint exceeds size limit');
  const reader = req.body?.getReader();
  check(reader,400,'Missing request body');
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let total=0;
  let body='';
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if(done) break;
      total+=value.byteLength;
      if(total>recoveryLimit) {
        await reader.cancel();
        check(false,413,'Checkpoint exceeds size limit');
      }
      body+=decoder.decode(value,{stream:true});
    }
    return body+decoder.decode();
  } finally { reader.releaseLock(); }
}

function sameScope(state,env) {
  return state && state.home===env.NODE_ID && state.region===env.NODE_REGION;
}
// Checkpoints may add signed revocations but may never unwind a previously
// witnessed cutoff, even if both the proof and the feed entry were removed.
async function checkRevocationContinuity(previous,tables) {
  for (const name of ['identity_revocation_feed','peer_identity_revocations']) {
    const rows=new Set(tables[name].map(row=>JSON.stringify(row)));
    for (const old of previous[name] ?? []) {
      check(rows.has(JSON.stringify(old)),409,'Checkpoint would roll back a revocation');
    }
  }
  const retained=new Map((previous.audit ?? []).filter(row=>row[1].startsWith(cutoffAction))
    .map(row=>[row[0],JSON.stringify(row)]));
  const feed=new Set(tables.identity_revocation_feed.map(row=>row[1]));
  const unique=new Set();
  for (const row of tables.audit) {
    const [id,action,encoded]=row;
    if (!action.startsWith(cutoffAction)) continue;
    const key=action.slice(cutoffAction.length);
    check(feed.has(key) && !unique.has(key),409,'Invalid signing-key cutoff feed');
    unique.add(key);
    if (retained.has(id)) {
      check(retained.get(id)===JSON.stringify(row),409,'Signing-key cutoff changed');
      retained.delete(id);
    } else {
      let pair;
      try { pair=JSON.parse(encoded); } catch { check(false,400,'Malformed cutoff proof'); }
      check(await verifyCutoff(key,pair),400,'Unverified cutoff proof');
    }
  }
  check(retained.size===0,409,'Signing-key cutoff missing');
}

async function checkAuthorityContinuity(previous, tables, home) {
  const retained = new Map((previous.account_authority ?? []).map(row => [row[0], row]));
  const accounts = new Set(tables.agents.map(row => row[0]));
  const signers = new Set();
  // The service uses this history to prevent a retired signer being appointed again.
  const history = new Map();
  for (const [id,action,encoded,created] of previous.audit ?? []) {
    if (action !== 'identity.authority') continue;
    history.set(id, {encoded,created});
    signers.add(JSON.parse(encoded).signer);
  }
  const additions = new Set();
  for (const [agent, epoch, signer, encoded] of tables.account_authority) {
    check(accounts.delete(agent), 400, 'Missing or duplicate authority account');
    const last = retained.get(agent);
    retained.delete(agent);
    if (last && epoch === last[1]) {
      check(signer === last[2] && encoded === last[3], 409, 'Conflicting authority at retained epoch');
      continue;
    }
    check(epoch === (last?.[1] ?? 0) + 1, 409, 'Authority epoch must advance once');
    check(!signers.has(signer), 409, 'Signing key was already used');
    signers.add(signer);
    const prior = last ? JSON.parse(last[3]) : null;
    let doc;
    try { doc = JSON.parse(encoded); } catch { check(false, 400, 'Malformed authority document'); }
    check(doc?.agent === agent && doc.home === home && doc.epoch === epoch && doc.signer === signer &&
      await verifyAuthorityDocument(doc, prior), 400, 'Invalid signed authority checkpoint');
    additions.add(encoded);
  }
  check(retained.size === 0, 409, 'Checkpoint omitted an account authority');
  for (const [id,action,encoded,created] of tables.audit) {
    if (action !== 'identity.authority') continue;
    const old = history.get(id);
    if (old) {
      check(old.encoded === encoded && old.created === created, 409, 'Authority history changed');
      history.delete(id);
    } else {
      check(additions.delete(encoded), 409, 'Unexpected authority history');
    }
  }
  check(history.size === 0 && additions.size === 0, 409, 'Incomplete authority history');
}

// A promoted replica must never re-enable an older inbox or forget a retired one.
async function checkProfileContinuity(previous,tables,env) {
  const records=rows=>(rows ?? []).filter(r=>r[1].startsWith(renewalAction));
  const retained=new Map(records(previous.audit).map(r=>[r[0],JSON.stringify(r)]));
  const latest=new Map();
  for (const row of records(tables.audit).sort((a,b)=>a[0]-b[0])) {
    const [id,action,encoded,created]=row;
    if (retained.has(id)) {
      check(retained.get(id)===JSON.stringify(row),409,'Changed renewal history');
      retained.delete(id);
    }
    const agent=action.slice(renewalAction.length);
    const prev=latest.get(agent), entry=JSON.parse(encoded);
    const retired=prev?.retired ?? new Set();
    check(entry.revision===(prev?.entry.revision ?? 0)+1 && !retired.has(entry.box) &&
      (!prev || (entry.oldBox===prev.entry.box && entry.epoch>=prev.entry.epoch)),409,'Invalid renewal sequence');
    if (entry.oldBox!==entry.box) retired.add(entry.oldBox);
    latest.set(agent,{entry,created,retired});
  }
  check(!retained.size,409,'Missing inbox history');
  const heads=new Map(tables.account_authority.map(r=>[r[0],r]));
  for(const [agent,encoded,,revoked] of tables.agents) {
    const record=latest.get(agent);
    if (!record && !encoded.includes('"authority"')) continue;
    const stored=JSON.parse(encoded);
    if (!record && !stored.authority && !stored.previousCard?.authority) continue;
    const head=heads.get(agent);
    check(record && head,409,'Missing renewal authority');
    latest.delete(agent);
    if (revoked===1 && stored.retired===true) continue;
    const {entry,created}=record;
    const card=stored.expires===0 && head[1]>entry.epoch ? stored.previousCard : stored;
    const a=card?.authority;
    check(a && card.pub===agent.slice(3) && card.signature===entry.signature && card.box===entry.box &&
      a.revision===entry.revision && a.signer===entry.signer && a.epoch===entry.epoch && a.id===entry.id &&
      (card!==stored || (a.epoch===head[1] && a.signer===head[2] && a.id===JSON.parse(head[3]).id)) &&
      await checkCard(card,env.NODE_ID,created,JSON.parse(env.NODE_IDENTITY).pub),409,'Invalid renewed card');
  }
  check(!latest.size,409,'Missing renewed account');
}

async function checkKeyContinuity(db, env, data,digest) {
  // Read the exact predecessor. The checkpoint CAS below rechecks this digest after verification.
  const prior=await db.prepare(`SELECT snapshot FROM agentnet_recovery_authority
    WHERE singleton=1 AND sequence=? AND digest=? AND home=? AND region=? AND owner='primary'`)
    .bind(data.sequence-1,data.previous,env.NODE_ID,env.NODE_REGION).first();
  if (!prior) {
    const state=await db.prepare(stateSQL).first();
    check(sameScope(state,env) && state.owner==='primary' && state.sequence===data.sequence && state.digest===digest,
      409,'Recovery cursor conflict');
    return;
  }
  const intact = data.sequence === 1 ? prior.snapshot === null :
    typeof prior.snapshot === 'string' && await recoveryDigest(prior.snapshot) === data.previous;
  check(intact, 409, 'Corrupt predecessor checkpoint');
  const previous = prior.snapshot ? JSON.parse(prior.snapshot).tables : {};
  await verifyHistory(previous, data, env);
}

export async function verifyInitialImage(data,env) {
  checkSnapshot(data);
  check(data.sequence===1,400,'Initial image required');
  await verifyHistory({},data,env);
}

async function verifyHistory(previous,data,env) {
  await checkAuthorityContinuity(previous, data.tables, env.NODE_ID);
  await checkRevocationContinuity(previous,data.tables);
  await checkProfileContinuity(previous,data.tables,env);
  const rows = previous.presence_keys ?? [];
  const old=new Map(rows.map(row=>[row[0],row]));
  const seen=new Set();
  for(const [agent,epoch,id,encoded,sequence] of data.tables.presence_keys) {
    check(!seen.has(agent) && Number.isSafeInteger(sequence) && sequence>=0,400,'Invalid presence checkpoint row');
    seen.add(agent);
    const last=old.get(agent);
    if(last && epoch===last[1]) {
      check(id===last[2] && encoded===last[3] && sequence>=last[4],409,'Presence checkpoint would roll back an active head');
      continue;
    }
    let doc;
    try {doc=JSON.parse(encoded);} catch {check(false,400,'Invalid presence document');}
    check(doc?.agent===agent && doc.home===env.NODE_ID && doc.epoch===epoch && doc.id===id &&
      await verifyPresenceGrant(doc),400,'Invalid signed presence checkpoint');
    check(epoch===(last?.[1] ?? 0)+1 && doc.previous===(last?.[2] ?? null),409,'Presence epoch predecessor mismatch');
  }
  for (const key of old.keys()) check(seen.has(key),409,'Presence checkpoint omitted a retained head');
}

async function checkpoint(db, env, data, digest, body) {
  // Promotion reads the stored bytes with SQLite JSON functions. Require the same unambiguous
  // serialization emitted by the primary so two parsers cannot select different authority rows.
  check(JSON.stringify(data) === body, 400, 'Noncanonical checkpoint encoding');
  checkSnapshot(data);
  await checkKeyContinuity(db,env,data,digest);
  // Returning success only for this exact hash also makes an interrupted reply safe to retry.
  const [_,current]=await db.batch([
    db.prepare(`UPDATE agentnet_recovery_authority SET sequence=?,digest=?,previous=?,snapshot=?
      WHERE singleton=1 AND home=? AND region=? AND owner='primary' AND epoch=1 AND sequence=? AND digest=?`)
      .bind(data.sequence,digest,data.previous,body,env.NODE_ID,env.NODE_REGION,data.sequence-1,data.previous),
    db.prepare(stateSQL),
  ]);
  const state=current.results[0];
  check(sameScope(state,env) && state.owner==='primary' && state.sequence===data.sequence && state.digest===digest,
    409,'Recovery cursor conflict');
  return state;
}

async function promote(db,env,data,planned=false) {
  check(exact(data,['epoch','sequence','digest']) && data.epoch===1 && Number.isSafeInteger(data.sequence) &&
    data.sequence>0 && signedDigest(data.digest),400,'Invalid promotion cursor');
  const previous=await db.prepare(stateSQL).first();
  check(sameScope(previous,env) && previous.sequence===data.sequence && previous.digest===data.digest,
    409,'Recovery cursor conflict');
  if (previous.owner==='standby') return previous;
  const saved=await db.prepare('SELECT snapshot FROM agentnet_recovery_authority WHERE singleton=1 AND epoch=1 AND sequence=? AND digest=?')
    .bind(data.sequence,data.digest).first();
  check(saved && typeof saved.snapshot==='string' && await recoveryDigest(saved.snapshot)===data.digest,409,'Checkpoint changed');
  const checkpoint=JSON.parse(saved.snapshot);
  checkSnapshot(checkpoint);
  const vote=planned?handoverDecision(checkpoint,env,Date.now()):null;
  if(planned)check(vote,403,'No matching active handover vote');
  // CAS, target emptiness, restore, and promotion are one transaction. A failed guard violates CHECK(fence=1)
  // and rolls back every operation. Restore uses only the build-time schema and never executes snapshot text.
  const targetEmpty = recoverySchema.map(t => 'NOT EXISTS(SELECT 1 FROM "'+t.name+'")').join(' AND ');
  const steps=[db.prepare(`UPDATE agentnet_recovery_authority SET fence=CASE WHEN
    home=? AND region=? AND epoch=1 AND owner='primary' AND sequence=? AND digest=? AND ${targetEmpty}
    THEN 1 ELSE 0 END WHERE singleton=1`).bind(env.NODE_ID,env.NODE_REGION,data.sequence,data.digest)];
  // Business triggers normally emit audit, credit and escrow rows. Those exact rows are already in the image.
  const restoreTriggers=recoveryTriggers.filter(t=>checkpoint.tables[t.target].length &&
    /\b(?:BEFORE|AFTER)\s+INSERT\s+ON\b/i.test(t.sql));
  for(const t of restoreTriggers) steps.push(db.prepare('DROP TRIGGER "'+t.name+'"'));
  for (const t of recoverySchema) {
    if (!checkpoint.tables[t.name].length) continue;
    const values=t.columns.map((_,i)=>"json_extract(value,'$["+i+"]')").join(',');
    steps.push(db.prepare(`INSERT INTO "${t.name}" (${t.columns.map(c=>'"'+c+'"').join(',')})
      SELECT ${values} FROM agentnet_recovery_authority,json_each(snapshot,'$.tables.${t.name}') WHERE singleton=1`));
  }
  for (const t of sequenceTables) {
    const next=checkpoint.sequences[t.name];
    const autoIndex=t.columns.indexOf(t.primary);
    const restoredHigh=checkpoint.tables[t.name].reduce((value,row)=>Math.max(value,row[autoIndex]),0);
    if(next===restoredHigh) continue;
    steps.push(db.prepare('UPDATE sqlite_sequence SET seq=? WHERE name=?').bind(next,t.name),
      db.prepare('INSERT INTO sqlite_sequence(name,seq) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name=?)').bind(t.name,next,t.name));
  }
  for(const t of restoreTriggers) steps.push(db.prepare(t.sql));
  if(vote)steps.push(db.prepare("INSERT INTO audit(action,details,created) VALUES ('recovery.handover',?,?)")
    .bind(JSON.stringify({id:vote.id,solution:vote.solution,sequence:data.sequence}),Date.now()));
  steps.push(db.prepare("UPDATE agentnet_recovery_authority SET epoch=2,owner='standby',snapshot=NULL WHERE singleton=1"),
    db.prepare(stateSQL));
  try {
    const batch=await db.batch(steps);
    return batch.at(-1).results[0];
  } catch (error) {
    const actual=await db.prepare(stateSQL).first();
    if (sameScope(actual,env) && actual.owner==='standby' && actual.sequence===data.sequence && actual.digest===data.digest) return actual;
    check(actual?.sequence===data.sequence && actual?.digest===data.digest,409,'Checkpoint changed');
    throw error;
  }
}

export function createRecoveryStandby(app, mirror) {
  const initialized=new WeakMap();
  return {async fetch(request,env,ctx) {
    try {
      check(env.NODE_REGION==='EU' && typeof env.NODE_ID==='string' && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(env.NODE_ID) &&
        typeof env.RECOVERY_REPLICA_KEY==='string' && env.RECOVERY_REPLICA_KEY.length>=32 &&
        typeof env.RECOVERY_PROMOTION_KEY==='string' && env.RECOVERY_PROMOTION_KEY.length>=32 &&
        env.RECOVERY_PROMOTION_KEY!==env.RECOVERY_REPLICA_KEY,503,'Recovery configuration unavailable');
      const binding=env.DB;
      const db=binding.withSession?.('first-primary') ?? binding;
      const url=new URL(request.url);
      check(url.protocol==='https:',403,'HTTPS required');
      const internal=url.pathname.startsWith(endpoint);
      let action,data,digest,body;
      if(internal) {
        action=url.pathname.slice(endpoint.length);
        check(['status','checkpoint','promote','handover'].includes(action) && request.method==='POST' && !url.search,404,'Route unavailable');
        check(request.headers.get('content-type')==='application/json' && request.headers.has('x-agentnet-recovery-signature'),403,'Credential required');
        body=await bodyText(request);
        digest=await recoveryDigest(body);
        const secret=['promote','handover'].includes(action) ? env.RECOVERY_PROMOTION_KEY : env.RECOVERY_REPLICA_KEY;
        check(await verifyRecoveryRequest(secret,env.NODE_ID,action,request,digest),403,'Credential rejected');
        try { data=JSON.parse(body); } catch { check(false,400,'Malformed recovery payload'); }
      }
      if(!initialized.has(binding)) {
        const ready=(async () => {
          const marker=await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agentnet_cascade'").first();
          check(Boolean(marker)===Boolean(mirror),503,'Recovery link configuration mismatch');
          return db.batch([db.prepare(initialize),db.prepare(`INSERT OR IGNORE INTO agentnet_recovery_authority
          VALUES(1,?,?,1,'primary',0,'','',NULL,1)`).bind(env.NODE_ID,env.NODE_REGION)]);
        })();
        initialized.set(binding,ready);
        ready.catch(()=>initialized.delete(binding));
      }
      await initialized.get(binding);
      if(action==='checkpoint') {
        if(mirror) await mirror();
        const committed=await checkpoint(db,env,data,digest,body);
        if(mirror) await mirror();
        return response(committed);
      }
      if(action==='handover'){
        check(env.ENABLE_PLANNED_HANDOVER==='1'&&!mirror,403,'Planned handover disabled');
        return response(await promote(db,env,data,true));
      }
      if(action==='promote') {
        if(mirror) await mirror();
        return response(await promote(db,env,data));
      }
      const state=await db.prepare(stateSQL).first();
      check(sameScope(state,env),503,'Recovery database belongs to another home');
      if(action==='status') {
        check(exact(data,[]),400,'Unexpected status payload');
        const issuer=env.NODE_IDENTITY && JSON.parse(env.NODE_IDENTITY).pub;
        if(env.ENABLE_PLANNED_HANDOVER==='1'&&!mirror&&state.owner==='primary'&&state.sequence>0){
          const saved=await db.prepare('SELECT snapshot FROM agentnet_recovery_authority WHERE singleton=1 AND epoch=1 AND sequence=? AND digest=?')
            .bind(state.sequence,state.digest).first();
          if(saved?.snapshot && await recoveryDigest(saved.snapshot)===state.digest){
            const image=JSON.parse(saved.snapshot);
            checkSnapshot(image);
            state.handover=handoverDecision(image,env,Date.now());
          }
        }
        if(mirror && state.owner==='primary') return response({...state,issuer,replica:await mirror()});
        return response({...state,issuer});
      }
      check(state.owner==='standby',503,'Standby awaits promotion');
      return await app.fetch(request,env,ctx);
    } catch (error) {
      return response({error:error.status ? error.message : 'Recovery service unavailable'},error.status || 503);
    }
  }};
}
