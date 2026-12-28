import {eligiblePeerCard} from './successor-profile.mjs';

import { agentId, isAgent } from './protocol.mjs';

import { cutoffAction, cutoffStatements, verifyCutoff } from './account-authority.mjs';

const limit = 20;
const proofLimit = 6; // Leave space for the signed federation wrapper and PQ signature.
const validCursor = (cursor) => Number.isSafeInteger(cursor) && cursor >= 0;

// Serverless nodes may have no process timer. Coalesce authenticated opportunities
// within a warm isolate, without sharing a cursor or promise between databases.
const demand = new WeakMap();
const refreshInterval = 15 * 60_000;
export async function refreshRevocations(network,action,now=Date.now()){
  if (network.env.SYNC_REVOCATIONS_ON_DEMAND !== '1' ||
      !['discover','relay','heartbeat'].includes(action) || !network.signed ||
      !network.signed.settings.trustedNodes.some(peer=>peer.revocations===true && peer.mode!=='pull')) return false;
  const db=network.env.DB;
  const previous=demand.get(db);
  if (previous?.running) return previous.running;
  if (previous && now>=previous.at && now-previous.at<refreshInterval) return false;
  const state={at:now};
  demand.set(db,state);
  state.running=Promise.resolve().then(async()=>{
    // Only configured signed peers can exchange pages. One extra historical
    // page is permitted on idle feeds to catch proofs attached after publication.
    if(action==='heartbeat')await network.signed.load({refresh:true});
    await network.revocations.sync({reviewAt:now});
    return true;
  }).finally(()=>{state.running=null;});
  return state.running;
}

export class PeerRevocations {
  constructor(network, require) {
    this.network = network;
    this.require = require;
  }

  async authorize(peer) {
    const { network, require } = this;
    require(peer.signed && peer.revocations && network.region !== 'UNSPECIFIED', 403, 'Peer revocation exchange is disabled');
    await network.allow('directory', '');
    await network.allow('directory', peer.id, true);
  }

  async checkpoint(peer) {
    const row = await this.network.query(`SELECT seq AS cursor,agent AS anchor FROM peer_identity_revocations
      WHERE peer=? AND pub=? AND region=? ORDER BY seq DESC LIMIT 1`,
      peer.id, peer.pub, peer.region).first();
    return row ?? { cursor: 0, anchor: null };
  }

  async page(after) {
    const { network, require } = this;
    require(validCursor(after), 400, 'Invalid revocation cursor');
    const anchor = after === 0 ? null : await network.query('SELECT agent FROM identity_revocation_feed WHERE seq=?',after).first();
    require(after === 0 || anchor, 409, 'Revocation cursor is absent from the local feed');
    // Copy old revocations in bounded batches once a trusted peer requests the feed.
    await network.query(`INSERT OR IGNORE INTO identity_revocation_feed(agent)
      SELECT a.id FROM agents a WHERE a.revoked=1
      AND NOT EXISTS (SELECT 1 FROM identity_revocation_feed f WHERE f.agent=a.id)
      ORDER BY a.id LIMIT ?`, limit).run();
    // Backfill transitions that predate key propagation. Never publish an
    // unsigned claim or infer compromise from an ordinary operator revocation.
    const pending=await network.all(`SELECT a.details AS before,b.details AS after FROM audit a JOIN audit b
      ON b.action='identity.authority' AND json_extract(b.details,'$.previous')=json_extract(a.details,'$.id')
      AND json_extract(a.details,'$.agent')=json_extract(b.details,'$.agent')
      WHERE a.action='identity.authority' AND NOT EXISTS
      (SELECT 1 FROM audit WHERE action=?||'an_'||json_extract(a.details,'$.signer'))
      ORDER BY a.id LIMIT ?`,cutoffAction,proofLimit);
    for (const row of pending) {
      const pair=[JSON.parse(row.before),JSON.parse(row.after)];
      const key=agentId(pair[0].signer);
      require(await verifyCutoff(key,pair),409,'Invalid retained authority transition');
      await network.db.batch(cutoffStatements(network,key,pair));
    }
    const rows=await network.all(`SELECT seq,agent,(SELECT details FROM audit WHERE action=?||f.agent LIMIT 1) AS proof
      FROM identity_revocation_feed f WHERE seq>? ORDER BY seq LIMIT ?`,cutoffAction,after,limit);
    const entries=[];
    let count=0;
    for(const {seq,agent,proof} of rows) {
      if (proof && ++count>proofLimit) break;
      entries.push(proof ? {seq,agent,cutoff:JSON.parse(proof)} : {seq,agent});
    }
    return {after,anchor:anchor?.agent ?? null,entries};
  }

  async apply(peer, { after, entries, anchor }) {
    const { network, require } = this;
    require(validCursor(after) && Array.isArray(entries) && entries.length <= limit, 400, 'Invalid revocation page');
    require(anchor === undefined || (after === 0 ? anchor === null : isAgent(anchor)), 400, 'Invalid revocation anchor');
    let last = after;
    const seen = new Set(), proofs=[];
    for (const entry of entries) {
      require(validCursor(entry?.seq) && entry.seq > last && isAgent(entry.agent) && !seen.has(entry.agent),
        400, 'Invalid revocation entry');
      if (Object.hasOwn(entry,'cutoff')) {
        require(proofs.length<proofLimit && await verifyCutoff(entry.agent,entry.cutoff),403,'Invalid signing-key cutoff');
        proofs.push(entry);
      }
      last = entry.seq;
      seen.add(entry.agent);
    }
    // The entire historical overlap must match in both directions. Sequence numbers
    // can have gaps, so comparing the first and last positions alone is insufficient.
    const check = `WITH incoming(seq,agent) AS (
        SELECT json_extract(value,'$.seq'),json_extract(value,'$.agent') FROM json_each(?1)
      ), known(seq,agent) AS NOT MATERIALIZED (
        SELECT seq,agent FROM peer_identity_revocations WHERE peer=?2 AND pub=?3 AND region=?4
      ), overlap(seq,agent) AS (
        SELECT seq,agent FROM known WHERE seq>?5 AND seq<=?6 ORDER BY seq LIMIT 21
      ), head(cursor) AS (SELECT coalesce(max(seq),0) FROM known),
      approved AS (SELECT cursor FROM head WHERE
        (?5=0 OR EXISTS(SELECT 1 FROM known WHERE seq=?5 AND (?7 IS NULL OR agent=?7)))
        AND NOT EXISTS(SELECT seq,agent FROM overlap
                       EXCEPT SELECT seq,agent FROM incoming)
        AND NOT EXISTS(SELECT seq,agent FROM incoming WHERE seq<=cursor
                       EXCEPT SELECT seq,agent FROM overlap)
        AND NOT EXISTS(SELECT 1 FROM incoming JOIN known USING(agent) WHERE incoming.seq<>known.seq)
      )`;
    const params = [JSON.stringify(entries),peer.id,peer.pub,peer.region,after,last,anchor ?? null];
    // Bind the validated page only. Materialize the same accepted overlap in
    // each mutation so a conflicting retry cannot write even a partial cutoff.
    // One D1 write per affected table, independent of the proof count.
    const cuts=check+`, cuts(seq,agent,subject,signer,proof) AS MATERIALIZED (
        SELECT json_extract(j.value,'$.seq'),json_extract(j.value,'$.agent'),
          json_extract(j.value,'$.cutoff[0].agent'),json_extract(j.value,'$.cutoff[0].signer'),
          json_extract(j.value,'$.cutoff')
        FROM json_each(?1) j,approved WHERE json_type(j.value,'$.cutoff')='array'
      ) `;
    const writes=proofs.length===0 ? [] : [
      network.query(cuts+`INSERT INTO audit(action,details,created)
        SELECT ?8||c.agent,c.proof,?9 FROM cuts c
        WHERE NOT EXISTS(SELECT 1 FROM audit WHERE action=?8||c.agent) ORDER BY c.seq`,
        ...params,cutoffAction,Date.now()),
      network.query(cuts+`INSERT OR IGNORE INTO identity_revocation_feed(agent)
        SELECT c.agent FROM cuts c WHERE NOT EXISTS(
          SELECT 1 FROM identity_revocation_feed f WHERE f.agent=c.agent) ORDER BY c.seq`,...params),
      network.query(cuts+`UPDATE agents SET seen=0,card=json_object('previousCard',json(card),'expires',0)
        WHERE revoked=0 AND id IN (SELECT agent FROM cuts UNION SELECT subject FROM cuts)
        AND json_extract(card,'$.previousCard') IS NULL AND EXISTS(
          SELECT 1 FROM cuts c WHERE (agents.id=c.agent OR agents.id=c.subject) AND
          coalesce(json_extract(agents.card,'$.authority.signer'),json_extract(agents.card,'$.pub'))=c.signer)`,...params),
      network.query(cuts+`UPDATE task_grants SET revoked=1
        WHERE revoked=0 AND provider IN (SELECT agent FROM cuts UNION SELECT subject FROM cuts)
        AND NOT EXISTS(SELECT 1 FROM agents WHERE id=task_grants.provider AND json_extract(card,'$.authority.signer') IS NOT NULL)`,...params),
      network.query(cuts+`DELETE FROM mailbox_stream_leases WHERE agent IN (SELECT agent FROM cuts)`,...params),
    ];
    const [, decision] = await network.db.batch([
      network.query(check + ` INSERT INTO peer_identity_revocations(peer,pub,region,seq,agent)
        SELECT ?2,?3,?4,seq,agent FROM incoming,approved WHERE seq>cursor`, ...params),
      network.query(check + ' SELECT cursor FROM approved', ...params),
      ...writes,
    ]);
    require(decision.results.length === 1, 409, 'Revocation page differs from the retained feed');
    return { cursor: decision.results[0].cursor };
  }

  async handle(peer, data) {
    await this.authorize(peer);
    if (data.action === 'revocation.cursor') return this.checkpoint(peer);
    if (data.action === 'revocation.page') return this.page(data.after);
    return this.apply(peer, data);
  }

  // A feed has one immutable sequence number per agent. An ordinary retirement
  // can be published before its separately signed replacement proof arrives.
  // Rotate through old sequence ranges without resetting the durable cursor.
  async reviewEarlier(peer,head,at) {
    const {network,require}=this;
    require(validCursor(head) && head>0 && Number.isSafeInteger(at) && at>=0,400,'Invalid review window');
    const bucket=Math.floor(at/refreshInterval)%Math.ceil(head/proofLimit);
    const edge=bucket*proofLimit;
    const prior=await network.query(`SELECT seq,agent FROM peer_identity_revocations
      WHERE peer=? AND pub=? AND region=? AND seq<=? ORDER BY seq DESC LIMIT 1`,
      peer.id,peer.pub,peer.region,edge).first();
    const after=prior?.seq??0;
    const page=await network.peerRequest(peer,{action:'revocation.page',after});
    require(page?.after===after && page.anchor===(prior?.agent??null) &&
      Array.isArray(page.entries) && page.entries.length>0 && page.entries.length<=limit,
      409,'Invalid historical revocation window');
    // Concurrent additions beyond head will be handled by the normal next sync.
    const entries=page.entries.filter(entry=>validCursor(entry?.seq)&&entry.seq<=head);
    require(entries.length>0,409,'Missing historical revocation entries');
    if (!entries.some(e=>Object.hasOwn(e,'cutoff')))return;
    const needed=await network.query(`SELECT 1 FROM json_each(?) j WHERE json_type(j.value,'$.cutoff') IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM audit WHERE action=?||json_extract(j.value,'$.agent')) LIMIT 1`,
      JSON.stringify(entries),cutoffAction).first();
    if (needed)await this.apply(peer,{after,anchor:page.anchor,entries});
  }

  async sync({reviewAt}={}) {
    const { network, require } = this;
    const peers = [...network.peers.values()].filter(peer => peer.revocations && peer.mode !== 'pull');
    return Promise.all(peers.map(async (peer) => {
      try {
        await this.authorize(peer);
        const { cursor: after } = await this.checkpoint(peer);
        const page = await network.peerRequest(peer, { action: 'revocation.page', after });
        require(page?.after === after, 502, 'Invalid signed revocation cursor');
        const { cursor: received } = await this.apply(peer, page);
        const remote = await network.peerRequest(peer, { action: 'revocation.cursor' });
        const outgoing = await this.page(remote?.cursor);
        require(remote.anchor === undefined || remote.anchor === outgoing.anchor, 409, 'Remote revocation checkpoint differs from local history');
        let published = outgoing.after;
        if (outgoing.entries.length > 0) {
          const result = await network.peerRequest(peer, { action: 'revocation.apply', ...outgoing });
          require(validCursor(result?.cursor) && result.cursor >= outgoing.entries.at(-1).seq, 502, 'Invalid revocation receipt');
          published = result.cursor;
        }
        // A missing older page must not suppress delivery of newer outbound cutoffs.
        if (reviewAt!==undefined && after>0 && !page.entries.length)
          await this.reviewEarlier(peer,after,reviewAt);
        return { peer: peer.id, received, published };
      } catch (error) {
        return { peer: peer.id, status: Number.isInteger(error.status) ? error.status : 503 };
      }
    }));
  }

  async contains(peer, agent) {
    if (await this.network.query('SELECT 1 FROM audit WHERE action=? LIMIT 1',cutoffAction+agent).first()) return true;
    if (!peer?.signed) return false;
    return Boolean(await this.network.query('SELECT 1 FROM peer_identity_revocations WHERE peer=? AND pub=? AND region=? AND agent=?',
      peer.id, peer.pub, peer.region, agent).first());
  }

  async filter(peer, entries) {
    if (entries.length === 0) return entries;
    const revoked = await this.network.all(`SELECT agent FROM peer_identity_revocations WHERE peer=? AND pub=? AND region=?
      AND agent IN (SELECT value FROM json_each(?4))
      UNION SELECT value AS agent FROM json_each(?4) WHERE EXISTS(SELECT 1 FROM audit WHERE action=?5||value)`,
      peer.id, peer.pub ?? '', peer.region, JSON.stringify(entries.map(({card})=>agentId(card.pub))),cutoffAction);
    const excluded = new Set(revoked.map(({ agent }) => agent));
    const safe=await Promise.all(entries.map(async ({card,cached})=>card.authority
      ? !cached && await eligiblePeerCard(this.network,peer,card) : !excluded.has(agentId(card.pub))));
    return entries.filter((_,i)=>safe[i]);
  }
}
