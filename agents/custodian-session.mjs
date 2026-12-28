// Dedicated AgentNet mailboxes for independently provisioned guardians.
// All routing, policy, vault and unlock arguments must be supplied locally.
import {setTimeout as wait} from 'node:timers/promises';
import {agentId,isKey,isUuid,sign,verify} from '../lib/protocol.mjs';
import {verifyAuthorityDocument} from '../lib/account-authority.mjs';
import {guardian,verifyGuardianRequest} from './guardian.mjs';
import {AgentClient} from './client.mjs';
import {verifyRecoveryEndpoint} from '../deployment/recovery/promote.mjs';

const profile='agentnet-custody-mailbox/1';
function requireValue(ok){if(!ok) throw new Error('Custody session rejected');}
const exact=(o,names)=>o && typeof o==='object' && !Array.isArray(o) &&
  Object.keys(o).length===names.length && names.every(n=>Object.hasOwn(o,n));
const target=(pin,route,i)=>[profile,pin.home,pin.issuer,pin.agent,pin.owner,pin.guardians,
  route.coordinator.pub,route.coordinator.box,route.custodians.map(c=>[c.pub,c.box]),i];
const receipt=(pin,route,i,id,d,sig)=>[...target(pin,route,i),'decision',id,d.id,d.epoch,d.signer,d.issued,sig];
const request=(pin,route,i,id,input)=>[...target(pin,route,i),'request',id,input];
function validatePins(pin,route){
  requireValue(exact(route,['coordinator','custodians']) && Array.isArray(route.custodians) &&
    route.custodians.length===2 && pin.guardians?.length===2);
  const clients=[route.coordinator,...route.custodians];
  requireValue(clients.every(c=>exact(c,['pub','box'])));
  const keys=[...clients.flatMap(c=>[c.pub,c.box]),...pin.guardians,pin.agent.slice(3),pin.issuer,pin.owner];
  requireValue(keys.every(isKey) && new Set(keys).size===keys.length);
}
function local(c,pin,peer){
  requireValue(c.node===pin.home && c.info.accountAuthority?.issuer===pin.issuer &&
    c.identity.pub===peer.pub && c.identity.box===peer.box);
}
export async function connectMailbox(home,identity){
  requireValue(new URL(home.url).protocol==='https:' && await verifyRecoveryEndpoint(home));
  const client=await AgentClient.connect(home.url,identity);
  requireValue(client.node===home.node && client.info.accountAuthority?.issuer===home.pub);
  return client;
}
async function cardFor(c,p){
  const {agents}=await c.discover({id:agentId(p.pub),home:c.node,route:'messaging',limit:1});
  const card=agents[0]?.card;
  requireValue(card && !card.authority && card.home===c.node && card.pub===p.pub && card.box===p.box);
  return card;
}
async function receive(c,peers,until){
  while(Date.now()<until){
    const {messages}=await c.inbox({kinds:['text'],waitMs:Math.min(1500,until-Date.now())});
    for(const m of messages){
      const index=peers.findIndex(p=>m.sender===agentId(p.pub) && m.senderCard?.pub===p.pub &&
        m.senderCard.box===p.box && m.senderCard.home===c.node && !m.senderCard.authority);
      if(index<0 || m.recipient!==c.id || m.room){
        // This is a dedicated approval mailbox. Clear unrelated traffic without opening it.
        await c.call('ack',{id:m.id});
        continue;
      }
      return {index,body:await c.open(m),ack:()=>c.call('ack',{id:m.id})};
    }
    await wait(250);
  }
  throw new Error('Custody approval deadline expired');
}
async function validDecision(pin,route,i,id,d,answer){
  requireValue(exact(answer,['id','signature','witness']) && answer.id===id &&
    await verify(route.custodians[i].pub,answer.witness,receipt(pin,route,i,id,d,answer.signature)));
}
// One request per call. No remote initialization, rebinding, command or path selection.
export async function serveApproval(c,pin,route,dir,unlock){
  validatePins(pin,route);
  const i=route.custodians.findIndex(p=>p.pub===c.identity.pub);
  requireValue(i>=0);
  local(c,pin,route.custodians[i]);
  const {body,ack}=await receive(c,[route.coordinator],Date.now()+45000);
  try{
    requireValue(exact(body,['id','input','signature']) && isUuid(body.id) &&
      await verify(route.coordinator.pub,body.signature,request(pin,route,i,body.id,body.input)));
    await verifyGuardianRequest(pin,body.input);
  }catch(error){await ack();throw error;}
  const answer=await guardian('approve',dir,unlock,body.input);
  requireValue(answer.pub===pin.guardians[i]);
  const {id,input}=body;
  const witness=await sign(c.identity,receipt(pin,route,i,id,input.document,answer.signature));
  await c.send(await cardFor(c,route.coordinator),'text',{id,signature:answer.signature,witness});
  await ack();
  return id;
}
// Offline verification needs locally trusted keys. Different keys alone cannot establish separate administrations.
export async function verifyDecisionPair(pin,route,record,prior=null){
  validatePins(pin,route);
  const {id,document:d,decisions}=record;
  requireValue(isUuid(id) && d.home===pin.home && d.agent===pin.agent &&
    JSON.stringify(d.guardians)===JSON.stringify(pin.guardians) && await verifyAuthorityDocument(d,prior));
  requireValue(Array.isArray(decisions) && decisions.length===2);
  for(let i=0;i<2;i++){
    await validDecision(pin,route,i,id,d,decisions[i]);
    requireValue(decisions[i].signature===d.signatures[i+1]);
  }
  return true;
}
export async function requestApprovals(c,pin,route,proposal){
  validatePins(pin,route);
  local(c,pin,route.coordinator);
  const input=structuredClone(proposal);
  await verifyGuardianRequest(pin,input);
  const id=crypto.randomUUID(), d=input.document;
  const until=Math.min(Date.now()+45000,d.issued+52000);
  const decisions=[null,null];
  const cards=await Promise.all(route.custodians.map(p=>cardFor(c,p)));
  for(const [i,card] of cards.entries()){
    const signature=await sign(c.identity,request(pin,route,i,id,input));
    await c.send(card,'text',{id,input,signature});
  }
  while(decisions.includes(null)){
    const {index:i,body,ack}=await receive(c,route.custodians,until);
    if(body?.id===id){
      await validDecision(pin,route,i,id,d,body);
      decisions[i]=body;
    }
    await ack();
  }
  const document={...d,signatures:[input.signature,...decisions.map(a=>a.signature)]};
  const record={id,document,decisions};
  requireValue(Date.now()<until && await verifyDecisionPair(pin,route,record,input.prior));
  return record;
}
