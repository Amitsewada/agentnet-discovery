// Explicit bilateral one-use mandate. Service credits only. An interrupted
// delivery leaves a durable debit reservation until the peer signs an outcome.
import {isAgent,isSlug,isUuid,sign,verify} from './protocol.mjs';
import {directPeer} from './successor-profile.mjs';

export const transferVersion='agentnet-wallet-transfer/1';
const names=['id','from','to','sender','recipient','amount','expires'];
const exact=(o,keys)=>!!o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const valid=p=>exact(p,names)&&isUuid(p.id)&&isSlug(p.from)&&isSlug(p.to)&&p.from!==p.to&&
  isAgent(p.sender)&&isAgent(p.recipient)&&p.sender!==p.recipient&&Number.isSafeInteger(p.amount)&&
  p.amount>=1&&p.amount<=9&&Number.isSafeInteger(p.expires)&&p.expires>0;
const terms=p=>[transferVersion,'service-credit',...names.map(k=>p[k])];
const serial=p=>JSON.stringify(terms(p));
export function transferPermit(env){
  if(!env.WALLET_TRANSFER_PERMIT)return null;
  const p=JSON.parse(env.WALLET_TRANSFER_PERMIT);
  if(!valid(p)||![p.from,p.to].includes(env.NODE_ID))throw new Error('Invalid wallet permit');
  return p;
}
export async function consentToTransfer(identity,p,role){
  if(!valid(p)||!['sender','recipient'].includes(role)||p[role]!=='an_'+identity.pub||p.expires<=Date.now())
    throw new Error('Transfer outside approved role or time');
  return sign(identity,[...terms(p),role]);
}
const approved=async(p,auth)=>exact(auth,['sender','recipient'])&&
  await verify(p.sender.slice(3),auth.sender,[...terms(p),'sender'])&&
  await verify(p.recipient.slice(3),auth.recipient,[...terms(p),'recipient']);
const debit=(p,auth,at)=>[...terms(p),'debit',auth.sender,auth.recipient,at];
const outcome=(p,d,state,at)=>[...terms(p),'outcome',d,state,at];
const validDebit=async(p,d,pub)=>exact(d,['auth','at','signature'])&&Number.isSafeInteger(d.at)&&d.at>0&&
  d.at<p.expires&&await approved(p,d.auth)&&await verify(pub,d.signature,debit(p,d.auth,d.at));
export async function verifyTransferReceipt(receipt,p,source,destination){
  if(!valid(p)||source?.node!==p.from||destination?.node!==p.to||source.pub===destination.pub||
    !exact(receipt,['debit','state','at','signature'])||!['paid','refused'].includes(receipt.state)||
    !Number.isSafeInteger(receipt.at)||!await validDebit(p,receipt.debit,source.pub))return false;
  if(receipt.at<receipt.debit.at-10000||(receipt.state==='paid'&&receipt.at>=p.expires))return false;
  return verify(destination.pub,receipt.signature,outcome(p,receipt.debit.signature,receipt.state,receipt.at));
}

async function route(net,p,inbound,check){
  const id=inbound?p.from:p.to;
  const peer=net.peers.get(id);
  const own=net.signed?.settings;
  const pin=own?.trustedNodes.find(t=>t.node===id);
  check(net.env.ENABLE_MARKET==='1'&&net.node===(inbound?p.to:p.from)&&directPeer(peer)&&
    pin?.pub===peer.pub&&pin.region===net.region&&peer.region===net.region&&net.region!=='UNSPECIFIED'&&
    pin.url===peer.origins[0]&&pin.revocations===true&&pin.directory===true&&
    own.identity.pub!==peer.pub,403,'Transfer route unavailable');
  await net.allow('market','');
  await net.allow('market',id,inbound);
  await net.requireUnrevokedPeerIdentity(id,inbound?p.sender:p.recipient);
  return peer;
}

const active=`EXISTS(SELECT 1 FROM agents a WHERE a.id=w.agent AND a.revoked=0
  AND json_extract(a.card,'$.expires')>unixepoch('subsec')*1000
  AND NOT EXISTS(SELECT 1 FROM child_workers c WHERE c.child=a.id)
  AND NOT EXISTS(SELECT 1 FROM account_authority h WHERE h.agent=a.id AND h.epoch>1))`;
const enabled=`NOT EXISTS(SELECT 1 FROM policies WHERE restricted=1 AND service='market'
  AND target IN ('*',?,?,?))`;
const find=(net,id)=>net.query('SELECT * FROM wallet_transfers WHERE id=?',id).first();
function view(row){
  return {id:row.id,side:row.side,state:row.state,peer:row.peer,amount:row.amount,
    created:row.created,receipt:row.receipt?JSON.parse(row.receipt):null};
}
function wallet(net,id){
  return net.query(`INSERT INTO market_wallets(agent,granted) SELECT id,12 FROM agents
    WHERE id=? ON CONFLICT DO NOTHING`,id);
}

export async function initiateTransfer(net,agent,args,check,available){
  const p=transferPermit(net.env);
  check(p&&agent===p.sender&&exact(args,['permit','auth'])&&valid(args.permit)&&
    serial(p)===serial(args.permit)&&await approved(p,args.auth),403,'Exact wallet mandate required');
  const peer=await route(net,p,false,check);
  const now=Date.now(), encoded=serial(p);
  await net.db.batch([wallet(net,agent),net.query(`INSERT INTO wallet_transfers
    (id,side,local_agent,peer,terms,amount,state,created)
    SELECT ?,'out',w.agent,?,?,?,'pending',? FROM market_wallets w
    WHERE w.agent=? AND ? > unixepoch('subsec')*1000 AND ?>? AND ${active} AND ${enabled}
    AND (${available})>=? ON CONFLICT DO NOTHING`,
    p.id,p.to,encoded,p.amount,now,agent,p.expires,p.expires,now,net.node,peer.id,net.region,now,p.amount)]);
  const row=await find(net,p.id);
  check(row?.side==='out'&&row.terms===encoded,409,'Transfer unavailable or insufficient balance');
  if(row.state!=='pending')return view(row);
  const identity=net.signed.settings.identity;
  const d={auth:args.auth,at:row.created,signature:await sign(identity,debit(p,args.auth,row.created))};
  // No timeout refund. Only the destination's immutable refusal releases a hold.
  const receipt=await net.peerRequest(peer,{action:'wallet.credit',permit:p,debit:d});
  check(receipt?.debit?.signature===d.signature&&await verifyTransferReceipt(receipt,p,
    {node:net.node,pub:identity.pub},{node:peer.id,pub:peer.pub}),502,'Unverified peer wallet receipt');
  await net.query(`UPDATE wallet_transfers SET state=?,receipt=?,finished=?
    WHERE id=? AND side='out' AND terms=? AND state='pending'`,
    receipt.state,JSON.stringify(receipt),Date.now(),p.id,encoded).run();
  const done=await find(net,p.id);
  check(done?.state===receipt.state&&done.terms===encoded,409,'Settlement reconciliation required');
  return view(done);
}

export async function receiveTransfer(net,peer,data,check){
  const p=transferPermit(net.env);
  check(p&&peer?.signed&&peer.id===p.from&&valid(data.permit)&&serial(data.permit)===serial(p)&&
    peer.pub===net.peers.get(peer.id)?.pub,403,'Unexpected wallet origin');
  await route(net,p,true,check);
  const d=data.debit,at=Date.now();
  check(await validDebit(p,d,peer.pub)&&d.at<=at+10000,403,'Invalid debit evidence');
  const prior=await find(net,p.id);
  const code=serial(p);
  if(!prior){
    const state=at<p.expires?'paid':'refused';
    const receipt={debit:d,state,at,signature:await sign(net.signed.settings.identity,outcome(p,d.signature,state,at))};
    await net.db.batch([wallet(net,p.recipient),net.query(`INSERT INTO wallet_transfers
      (id,side,local_agent,peer,terms,amount,state,created,finished,receipt)
      SELECT ?,'in',w.agent,?,?,?,?,?,?,? FROM market_wallets w
      WHERE w.agent=? AND ${enabled} AND (?='refused' OR (${active} AND ?>unixepoch('subsec')*1000))
      ON CONFLICT DO NOTHING`,p.id,p.from,code,p.amount,state,at,at,JSON.stringify(receipt),
      p.recipient,net.node,peer.id,net.region,state,p.expires)]);
  }
  const final=prior??await find(net,p.id);
  check(final?.side==='in'&&final.terms===code&&final.receipt,409,'Recipient unavailable or transfer conflict');
  const receipt=JSON.parse(final.receipt);
  check(receipt.debit.signature===d.signature,409,'Conflicting debit');
  return receipt;
}

export async function transferStatus(net,agent,id,check){
  check(isUuid(id),400,'Transfer ID required');
  const row=await find(net,id);
  check(row?.local_agent===agent,404,'Transfer unavailable');
  return view(row);
}
