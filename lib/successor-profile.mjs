import {agentId,certificateTuple,checkCard,checkSuccessorClaim,generateIdentity,isUuid,
  renewalProfile,seal,sign,verify} from './protocol.mjs';

export const renewalAction='identity.renew.';
const proofTerms=(card,expires,nonce)=>[renewalProfile,'inbox-possession',card.signature,expires,nonce];

export async function profileState(n,agent) {
  const row=await n.query('SELECT card FROM agents WHERE id=? AND revoked=0',agent).first();
  const card=row && JSON.parse(row.card);
  const last=await n.query('SELECT details FROM audit WHERE action=? ORDER BY id DESC LIMIT 1',renewalAction+agent).first();
  return {revision:last ? JSON.parse(last.details).revision : 0,card:card?.authority ? card : null};
}

export async function renewProfile(n,agent,ref,signer,action,args,require) {
  const issuer=n.signed?.settings.identity;
  require(ref && issuer,403,'A signed home and active successor are required');
  await n.allow('enrollment','');
  const state=await profileState(n,agent);
  if (action==='identity.profile.status') return state;
  const card=args.card;
  require(card?.pub===agent.slice(3) && !Object.hasOwn(card,'certificate') &&
    card.authority?.epoch===ref.epoch && card.authority.id===ref.id && card.authority.signer===signer &&
    await checkSuccessorClaim(card,n.node,issuer.pub),403,'Invalid successor profile');
  const {revision}=card.authority;
  if (state.card?.signature===card.signature) return {card:state.card};
  require(revision===state.revision+1,409,'Profile revision is stale');
  const current=await n.query('SELECT card FROM agents WHERE id=? AND revoked=0',agent).first();
  require(current,403,'Account unavailable');
  const prior=JSON.parse(current.card);
  const activeBox=prior.previousCard?.box ?? prior.box;
  const key=renewalAction+agent;
  if (card.box!==activeBox) {
    require(!await n.query(`SELECT 1 FROM audit WHERE action=? AND
      (json_extract(details,'$.oldBox')=? OR json_extract(details,'$.box')=?) LIMIT 1`,key,card.box,card.box).first(),
      409,'A retired inbox key cannot be reused');
  }
  if (action==='identity.profile.challenge') {
    const ephemeral=await generateIdentity();
    const nonce=crypto.randomUUID(), expires=Date.now()+60_000;
    const challenge={id:crypto.randomUUID(),kind:'inbox-proof',sender:agentId(ephemeral.pub),
      senderCard:{pub:ephemeral.pub,box:ephemeral.box},recipient:agent};
    try {challenge.cipher=await seal(ephemeral,card,challenge,{nonce});}
    catch {require(false,400,'Invalid inbox public key');}
    return {challenge,expires,signature:await sign(issuer,proofTerms(card,expires,nonce))};
  }
  const {nonce,expires,signature}=args.proof ?? {};
  require(action==='identity.profile.renew' && isUuid(nonce) && Number.isSafeInteger(expires) &&
    expires>Date.now() && expires<=Date.now()+60_000 &&
    await verify(issuer.pub,signature,proofTerms(card,expires,nonce)),403,'Inbox possession proof required');
  const accepted={...card,certificate:await sign(issuer,certificateTuple(card))};
  const encoded=JSON.stringify(accepted), now=Date.now();
  const record=JSON.stringify({revision,epoch:ref.epoch,id:ref.id,signer,box:card.box,oldBox:activeBox,signature:card.signature});
  const matches='EXISTS(SELECT 1 FROM agents WHERE id=? AND card=? AND revoked=0)';
  const committed=await n.db.batch([
    n.query(`UPDATE agents SET card=?,seen=? WHERE id=? AND card=? AND revoked=0
      AND COALESCE((SELECT json_extract(details,'$.revision') FROM audit WHERE action=? ORDER BY id DESC LIMIT 1),0)=?`,
      encoded,now,agent,current.card,key,revision-1),
    n.query(`INSERT INTO audit(action,details,created) SELECT ?,?,? WHERE ${matches}
      AND NOT EXISTS(SELECT 1 FROM audit WHERE action=? AND details=?)`,key,record,now,agent,encoded,key,record),
    n.query(`DELETE FROM agent_busy WHERE agent=? AND ${matches}`,agent,agent,encoded),
    n.query('SELECT card FROM agents WHERE id=? AND revoked=0',agent)
  ]);
  require(committed.at(-1).results[0]?.card===encoded,409,'Competing profile update');
  return {card:accepted};
}

export function directPeer(peer) {
  return Boolean(peer?.signed && peer.directory && peer.revocations && !['pull','poll'].includes(peer.mode));
}

// An old root withdrawal remains permanent. Only an exact signed successor
// accepted by the original pinned home can use the stable address.
export async function eligiblePeerCard(n,peer,card) {
  if (!directPeer(peer) || !card?.authority || !await checkCard(card,peer.id,Date.now(),peer.pub)) return false;
  const a=card.authority;
  if (await n.revocations.contains(peer,agentId(a.signer))) return false;
  const proof=await n.query(`SELECT 1 FROM audit WHERE action LIKE 'identity.cutoff.%'
    AND json_extract(details,'$[1].home')=? AND json_extract(details,'$[1].agent')=?
    AND json_extract(details,'$[1].epoch')=? AND json_extract(details,'$[1].id')=?
    AND json_extract(details,'$[1].signer')=? LIMIT 1`,peer.id,agentId(card.pub),a.epoch,a.id,a.signer).first();
  return Boolean(proof);
}

export async function confirmPeerCard(n,peer,card,require) {
  require(await eligiblePeerCard(n,peer,card),403,'Successor is unverified or revoked at this peer');
  await n.allow('directory','');
  await n.allow('directory',peer.id);
  const result=await n.peerRequest(peer,{action:'identity.profile.current',agent:agentId(card.pub),signature:card.signature});
  require(result?.current===true,403,'Profile is no longer current at its home');
}
