import {agentId, isAgent, isKey, isSlug, isUuid, sign, verify} from './protocol.mjs';

export const presenceKeyProfile = 'agentnet-presence-key/1';
export const maxPresenceKeyLifetime = 86_400_000;
const fields = ['profile','agent','home','epoch','previous','id','key','issued','expires'];
const tuple = record => fields.map(field=>record[field]);

// The root and delegate can sign on different machines. Only public fields cross that boundary.
export function newPresenceGrant(agent, home, key, prior = null, lifetime = maxPresenceKeyLifetime) {
  const issued = Date.now();
  return {profile:presenceKeyProfile,agent,home,epoch:(prior?.epoch ?? 0)+1,previous:prior?.id ?? null,
    id:crypto.randomUUID(),key,issued,expires:key === null ? issued : issued+lifetime};
}
export const approvePresenceGrant = (root, record) => sign(root,['owner',...tuple(record)]);
export const acceptPresenceGrant = (delegate, record) => sign(delegate,['delegate',...tuple(record)]);

export async function verifyPresenceGrant(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      Object.keys(record).length !== fields.length+2 || ![...fields,'ownerSignature','delegateSignature'].every(k=>Object.hasOwn(record,k)) ||
      record.profile !== presenceKeyProfile || !isAgent(record.agent) || !isSlug(record.home) ||
      !Number.isSafeInteger(record.epoch) || record.epoch<1 || !isUuid(record.id) ||
      !(record.epoch===1 ? record.previous===null : isUuid(record.previous) && record.previous!==record.id) ||
      !Number.isSafeInteger(record.issued) || !Number.isSafeInteger(record.expires) ||
      !(record.key===null ? record.expires===record.issued && record.delegateSignature===null :
        isKey(record.key) && agentId(record.key)!==record.agent && record.expires>record.issued &&
        record.expires-record.issued<=maxPresenceKeyLifetime)) return false;
  return await verify(record.agent.slice(3),record.ownerSignature,['owner',...tuple(record)]) &&
    (record.key===null || await verify(record.key,record.delegateSignature,['delegate',...tuple(record)]));
}

const activeRoot = `EXISTS (SELECT 1 FROM agents a WHERE a.id=? AND a.revoked=0
  AND json_extract(a.card,'$.expires')>? AND json_extract(a.card,'$.authority') IS NULL AND NOT EXISTS (SELECT 1 FROM child_workers w WHERE w.child=a.id))`;

export async function installPresenceGrant(n, id, doc, require) {
  const now = Date.now();
  require(await verifyPresenceGrant(doc) && doc.agent===id && doc.home===n.node,403,'Invalid presence grant');
  require(Math.abs(now-doc.issued)<=60_000 && (doc.key===null || doc.expires>now),400,'Stale presence grant');
  const encoded=JSON.stringify(doc);
  const statement = doc.epoch===1 ?
    n.query(`INSERT INTO presence_keys(agent,epoch,grant_id,document,sequence,write_token)
      SELECT ?,?,?,?,0,NULL WHERE ${activeRoot} ON CONFLICT(agent) DO NOTHING`,id,doc.epoch,doc.id,encoded,id,now) :
    n.query(`UPDATE presence_keys SET epoch=?,grant_id=?,document=?,sequence=0,write_token=NULL
      WHERE agent=? AND epoch=? AND grant_id=? AND ${activeRoot}`,doc.epoch,doc.id,encoded,id,doc.epoch-1,doc.previous,id,now);
  const result=await statement.run();
  if (!result.meta.changes) {
    const current=await n.query('SELECT document FROM presence_keys WHERE agent=?',id).first();
    require(current && JSON.parse(current.document).ownerSignature===doc.ownerSignature,409,'Presence grant head changed');
  }
  return {agent:id,epoch:doc.epoch,id:doc.id};
}

export async function applyDelegatedPresence(n,envelope,args,require) {
  const {agent,grant,epoch,sequence,availability}=args;
  require(isAgent(agent) && isUuid(grant) && Number.isSafeInteger(epoch) && epoch>0 &&
    Number.isSafeInteger(sequence) && sequence>0 && ['available','busy','offline'].includes(availability),
    400,'Invalid delegated presence');
  const now=Date.now();
  const current = await n.query(`SELECT grant_id FROM presence_keys WHERE agent=? AND epoch=? AND grant_id=?
    AND json_extract(document,'$.key')=? AND json_extract(document,'$.expires')>?`,agent,epoch,grant,envelope.pub,now).first();
  require(current,403,'Presence key is inactive');
  // A new transaction marker distinguishes this call from retries with the same signed nonce.
  const token = crypto.randomUUID();
  // Presence-only authority must never consume the root's rotation or recovery capacity.
  const quotaId = 'presence:' + agent;
  const admitted = 'EXISTS(SELECT 1 FROM presence_keys WHERE agent=? AND grant_id=? AND write_token=?)';
  const guard = [agent,grant,token];
  const results=await n.db.batch([
    n.query('DELETE FROM proofs WHERE expires<?',now),
    n.query(`UPDATE presence_keys SET sequence=?,write_token=? WHERE agent=? AND epoch=? AND grant_id=?
      AND sequence<? AND json_extract(document,'$.key')=? AND json_extract(document,'$.expires')>?
      AND ${activeRoot} AND NOT EXISTS(SELECT 1 FROM proofs WHERE agent=? AND nonce=?)
      AND (SELECT count(*) FROM proofs WHERE agent=? AND expires>=?)<?`,
      sequence,token,agent,epoch,grant,sequence,envelope.pub,now,agent,now,quotaId,envelope.nonce,
      quotaId,now+60_000,n.quota.requestsPerMinute),
    n.query(`INSERT INTO proofs(agent,nonce,expires) SELECT ?,?,? WHERE ${admitted}`,quotaId,envelope.nonce,now+120_000,...guard),
    n.query(`UPDATE agents SET seen=? WHERE id=? AND ${admitted}`,availability==='offline'?0:now,agent,...guard),
    availability==='busy' ? n.query(`INSERT INTO agent_busy(agent,until_ms) SELECT ?,? WHERE ${admitted}
      ON CONFLICT(agent) DO UPDATE SET until_ms=excluded.until_ms`,agent,now+120_000,...guard) :
      n.query(`DELETE FROM agent_busy WHERE agent=? AND ${admitted}`,agent,...guard),
  ]);
  if (!results[1].meta.changes) {
    const count=await n.query('SELECT count(*) AS used FROM proofs WHERE agent=? AND expires>=?',quotaId,now+60_000).first();
    require(count.used<n.quota.requestsPerMinute,429,'Agent request limit reached');
    require(false,409,'Presence grant, nonce or sequence is stale');
  }
  return {agent,epoch,sequence,availability};
}
