import {agentId, isAgent, isKey, isSlug, isUuid, sign, verify} from './protocol.mjs';

export const authorityProfile = 'agentnet-account-authority/1';
const fields = ['profile','agent','home','guardians','epoch','signer','previous','id','issued'];
const roles = ['signer','first','second'];
const tuple = (role, doc) => [role, ...fields.map(field => doc[field])];
const exact = (object, names) => object && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).length === names.length && names.every(key => Object.hasOwn(object,key));

export function draftAuthority({agent,home,guardians,signer,prior=null}) {
  return {profile:authorityProfile,agent,home,guardians:[...guardians],epoch:(prior?.epoch ?? 0)+1,
    signer,previous:prior?.id ?? null,id:crypto.randomUUID(),issued:Date.now()};
}

export function signAuthority(identity,role,doc) {
  if (!roles.includes(role)) throw new Error('Invalid account authority role');
  return sign(identity,tuple(role,doc));
}

// Offline verification deliberately accepts historic signatures. Admission separately checks freshness.
export async function verifyAuthorityDocument(doc,prior=null) {
  if (doc?.epoch!==(prior?.epoch ?? 0)+1 || doc?.previous!==(prior?.id ?? null)) return false;
  if (prior && (doc.agent!==prior.agent || doc.home!==prior.home || doc.signer===prior.signer ||
    !Array.isArray(doc.guardians) || doc.guardians.some((key,i)=>key!==prior.guardians[i]))) return false;
  return signedDocument(doc);
}

async function signedDocument(doc) {
  if (!exact(doc,[...fields,'signatures']) || doc.profile!==authorityProfile || !isAgent(doc.agent) ||
      !isSlug(doc.home) || !isKey(doc.signer) || !Number.isSafeInteger(doc.issued) || doc.issued<1 ||
      !Number.isSafeInteger(doc.epoch) || doc.epoch<1 ||
      !isUuid(doc.id) || (doc.epoch===1 ? doc.previous!==null : !isUuid(doc.previous)) || doc.id===doc.previous ||
      !Array.isArray(doc.guardians) || doc.guardians.length!==2 || !doc.guardians.every(isKey) ||
      !Array.isArray(doc.signatures) || doc.signatures.length!==3) return false;
  const root=doc.agent.slice(3);
  if ((doc.epoch===1)!==(doc.signer===root)) return false;
  const keys=[doc.signer,...doc.guardians];
  if (new Set(keys).size!==3 || doc.guardians.includes(root)) return false;
  const valid=await Promise.all(keys.map((key,i)=>verify(key,doc.signatures[i],tuple(roles[i],doc))));
  return valid.every(Boolean);
}

// A forwarded pair can only disable the first signer's own key. It can never
// install a successor, transfer ownership or change a wallet on another home.
export async function verifyCutoff(agent,pair) {
  return Array.isArray(pair) && pair.length===2 && isAgent(agent) &&
    pair[0]?.signer===agent.slice(3) && await signedDocument(pair[0]) &&
    await verifyAuthorityDocument(pair[1],pair[0]);
}

export const cutoffAction = 'identity.cutoff.';
export function cutoffStatements(n,agent,pair,condition='1',params=[]) {
  const action=cutoffAction+agent;
  return [
    n.query(`INSERT INTO audit(action,details,created) SELECT ?,?,? WHERE ${condition}
      AND NOT EXISTS(SELECT 1 FROM audit WHERE action=?)`,action,JSON.stringify(pair),Date.now(),...params,action),
    n.query(`INSERT OR IGNORE INTO identity_revocation_feed(agent) SELECT ? WHERE ${condition}
      AND NOT EXISTS(SELECT 1 FROM identity_revocation_feed WHERE agent=?)`,agent,...params,agent),
    n.query(`UPDATE agents SET seen=0,card=json_object('previousCard',json(card),'expires',0)
      WHERE (id=? OR id=?) AND revoked=0 AND json_extract(card,'$.previousCard') IS NULL
        AND coalesce(json_extract(card,'$.authority.signer'),json_extract(card,'$.pub'))=? AND ${condition}`,
      agent,pair[0].agent,pair[0].signer,...params),
    n.query(`UPDATE task_grants SET revoked=1 WHERE provider IN (?,?) AND revoked=0
      AND NOT EXISTS(SELECT 1 FROM agents WHERE id=task_grants.provider AND json_extract(card,'$.authority.signer') IS NOT NULL)
      AND ${condition}`,agent,pair[0].agent,...params),
    n.query(`DELETE FROM mailbox_stream_leases WHERE agent=? AND ${condition}`,agent,...params),
  ];
}

export async function installAuthority(n,envelope,doc,require) {
  require(isAgent(doc?.agent) && doc.home===n.node && doc.signer===envelope.pub &&
    doc.agent!==n.managedId && Math.abs(Date.now()-doc.issued)<=60_000,403,'Invalid authority destination or signer');
  const current=await n.query('SELECT document FROM account_authority WHERE agent=?',doc.agent).first();
  const prior=current ? JSON.parse(current.document) : null;
  const encoded=JSON.stringify(doc);
  const result={agent:doc.agent,epoch:doc.epoch,id:doc.id};
  const retry=current?.document===encoded;
  require(retry || await verifyAuthorityDocument(doc,prior),403,'Invalid authority approvals or predecessor');
  require(await n.query('SELECT 1 FROM agents WHERE id=? AND revoked=0',doc.agent).first(),409,'Account unavailable');
  await n.consumeProof('succession:'+envelope.pub,envelope,Date.now());
  if (retry) {
    require(!await n.query('SELECT 1 FROM audit WHERE action=?',cutoffAction+agentId(envelope.pub)).first(),
      403,'Signing authority is inactive');
    require(await n.query('SELECT 1 FROM account_authority WHERE agent=? AND document=?',doc.agent,encoded).first(),
      409,'Authority changed');
    return result;
  }
  const eligible=`NOT EXISTS (SELECT 1 FROM audit WHERE action=?) AND EXISTS (SELECT 1 FROM agents a WHERE a.id=? AND a.revoked=0
    AND NOT EXISTS (SELECT 1 FROM child_workers WHERE child=a.id)
    AND NOT EXISTS (SELECT 1 FROM child_workers WHERE parent=a.id AND revoked=0 AND (expires IS NULL OR expires>?)))`;
  const now=Date.now();
  // The audit log is also the immutable list of previously authorized signing keys.
  const change=prior ?
    n.query(`UPDATE account_authority SET epoch=?,signer=?,document=?
      WHERE agent=? AND document=? AND ${eligible}
      AND NOT EXISTS (SELECT 1 FROM agents WHERE id=?)
      AND NOT EXISTS (SELECT 1 FROM account_authority WHERE signer=?)
      AND NOT EXISTS (SELECT 1 FROM audit WHERE action='identity.authority' AND json_extract(details,'$.signer')=?)`,
      doc.epoch,doc.signer,encoded,doc.agent,current.document,cutoffAction+agentId(doc.signer),doc.agent,now,agentId(doc.signer),doc.signer,doc.signer) :
    n.query(`INSERT INTO account_authority(agent,epoch,signer,document)
      SELECT ?,1,?,? WHERE ${eligible} AND EXISTS (SELECT 1 FROM agents WHERE id=? AND json_extract(card,'$.expires')>?)
      ON CONFLICT DO NOTHING`,doc.agent,doc.signer,encoded,cutoffAction+agentId(doc.signer),doc.agent,now,doc.agent,now);
  const matches='EXISTS (SELECT 1 FROM account_authority WHERE agent=? AND document=?)';
  const batch=[change,n.query(`INSERT INTO audit(action,details,created)
    SELECT 'identity.authority',?,? WHERE ${matches} AND NOT EXISTS
      (SELECT 1 FROM audit WHERE action='identity.authority' AND details=?)`,encoded,now,doc.agent,encoded,encoded)];
  if (prior) {
    batch.push(...cutoffStatements(n,agentId(prior.signer),[prior,doc],matches,[doc.agent,encoded]));
  }
  batch.push(n.query('SELECT document FROM account_authority WHERE agent=?',doc.agent));
  const committed=await n.db.batch(batch);
  require(committed.at(-1).results[0]?.document===encoded,409,'Account unavailable or authority changed');
  // The durable feed was written in the same transaction as the new head.
  // Try delivery immediately. Background / demand-driven reconciliation retries
  // unavailable destinations, including pull-only peers, without undoing the head.
  if (prior && committed[0].meta.changes===1 && n.signed?.settings.trustedNodes.some(p=>p.revocations)) {
    try {
      await n.signed.load({refresh:true});
      await n.revocations.sync();
    } catch { /* The local replacement remains committed. */ }
  }
  return result;
}

export function validAuthorityReference(ref) {
  return exact(ref,['agent','epoch','id']) && isAgent(ref.agent) && isUuid(ref.id) &&
    Number.isSafeInteger(ref.epoch) && ref.epoch>=2;
}

// A signed operation can span multiple awaits. Recheck its signing epoch inside every
// mutation transaction, including jobs that passed authentication before replacement.
export function guardAuthority(db,agent,reference,signer,require) {
  const head=reference ?
    "EXISTS (SELECT 1 FROM account_authority WHERE agent=? AND epoch=? AND signer=? AND json_extract(document,'$.id')=?)" :
    "NOT EXISTS (SELECT 1 FROM account_authority WHERE (agent=? OR signer=?) AND epoch>1)";
  const predicate=`(${head}) AND NOT EXISTS (SELECT 1 FROM identity_revocation_feed
    WHERE agent=? AND EXISTS(SELECT 1 FROM audit WHERE action=?))`;
  const values=reference ? [agent,reference.epoch,signer,reference.id] : [agent,signer];
  values.push(agentId(signer),cutoffAction+agentId(signer));
  async function check() {
    const row=await db.prepare('SELECT '+predicate+' AS authorized').bind(...values).first();
    require(row?.authorized===1,403,'Signing authority is inactive');
  }
  const raw=new WeakMap();
  async function batch(statements) {
    // An invalid epoch violates the schema CHECK and rolls back the entire SQLite/D1 batch.
    const guard=db.prepare(`INSERT INTO account_authority(agent,epoch,signer,document)
      SELECT ?,0,?,'{}' WHERE NOT (${predicate})`).bind(agent,signer,...values);
    try {
      const results=await db.batch([guard,...statements.map(statement=>raw.get(statement) ?? statement)]);
      return results.slice(1);
    } catch (error) {
      await check();
      throw error;
    }
  }
  function wrap(statement) {
    const wrapped={
      bind:(...args)=>wrap(statement.bind(...args)),
      first:(...args)=>statement.first(...args),
      all:(...args)=>statement.all(...args),
      run:async()=> (await batch([wrapped]))[0],
    };
    raw.set(wrapped,statement);
    return wrapped;
  }
  return {check,db:{batch,prepare:sql=>wrap(db.prepare(sql))}};
}
