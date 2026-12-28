import { isDeepStrictEqual } from 'node:util';
import { skills } from './skills.mjs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isAgent, isUuid, sign, verify } from '../lib/protocol.mjs';
import { encryptQuantumMessage, offerQuantumMessage, quantumFrames, requestPinnedMessage, strictSuite } from './pq-message.mjs';
import { verifyQuantumSettlementReceipt } from '../lib/quantum-settlement-verifier.mjs';

const version = 'agentnet-paid-hybrid-task/1';
const proofFormat = 'agentnet-settlement-ml-dsa-65/1';
export function validateQuantumPaidSkill(skill) {
  if (skill !== 'text-insights' && skill !== 'sha256') throw new Error('Unsupported quantum-paid task skill');
  return skill;
}
async function executeTask(skill,text) {
  const output = await skills[validateQuantumPaidSkill(skill)]({text});
  return skill === 'sha256' ? output.sha256 : output;
}
const price = 3;
function requireValue(value, reason) { if (!value) throw new Error(reason); }
const transcript = (scope,type,body) => [version,type,scope,body];
const terms = (task, requester, provider, payer, home, merchant, skill) =>
  [task, requester, provider, payer, home, merchant, skill, price];

async function until(label, probe, ms = 55_000) {
  const end = Date.now() + ms;
  do {
    const found = await probe();
    if (found) return found;
    await delay(600);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for ' + label);
}
async function discover(client, filter) {
  return until('one signed capability',async () => {
    const {agents} = await client.discover({...filter, onlineOnly:true,route:'tasks'});
    requireValue(agents.length <= 1, 'Ambiguous service capability');
    return agents[0];
  });
}
async function strictPeer(client,id) {
  const {peers} = await client.call('network.peers');
  const peer = peers.find(p=>p.id === id);
  requireValue(peer?.directory && peer.messages && peer.postQuantum?.algorithm === 'ML-DSA-65' &&
    peer.postQuantum.rpcTransport === 'TLSv1.3/X25519MLKEM768','A strict quantum federation route is required');
  return peer.postQuantum;
}
async function transmit(client, envelope) {
  async function submit() {
    const receipt = await client.call('send',envelope);
    requireValue(receipt.id === envelope.id && ['ready','forwarded','queued'].includes(receipt.state), 'Delivery refused');
    if (receipt.state === 'queued') await client.call('relay');
    return receipt;
  }
  // A dropped HTTP response can follow a committed insert. Keep the exact same signed envelope on a retry.
  try { return await submit(); } catch (error) {
    if (error.status && error.status < 500) throw error;
    return submit();
  }
}
async function read(client, peer, kind, predicate, label) {
  return until(label, async () => {
    const {messages} = await client.inbox({from:peer.id,kinds:[kind],waitMs:1000});
    for (const message of messages) {
      if (message.sender !== peer.id || message.senderCard?.home !== peer.card.home || message.room != null) continue;
      const body = await client.open(message);
      if (predicate(body,message)) return {body,message,ack:()=>client.call('ack',{id:message.id})};
    }
  });
}
function channel(client,peer,skill) {
  return {
    async send(type,task,value,kind='text',grant) {
      const envelope = await client.prepare(peer.card,kind,{protocol:version,type,task,value,
        ...(grant && {skill,price})},null,null,grant);
      await transmit(client,envelope);
      return envelope;
    },
    read(type,task,kind='text') {
      return read(client,peer,kind,b=>b?.protocol === version && b.type === type && (!task || b.task === task),type);
    },
  };
}
async function signControl(client,auth,scope,type,value) {
  const fields = transcript(scope,type,value);
  const classical = await sign(client.identity,fields);
  return {value,classical,quantum:auth.sign(fields,classical)};
}
async function checkControl(peer,auth,scope,type,proof) {
  const fields = transcript(scope,type,proof?.value);
  requireValue(await verify(peer.card.pub,proof?.classical,fields) && auth.verify(fields,proof.classical,proof.quantum),
    'Invalid dual signature on ' + type);
  return proof.value;
}
async function sendFrames(ch,type,task,body,kind='text',grant) {
  const [main, detached] = quantumFrames(body);
  if (detached) await ch.send(type+'-signature',task,detached);
  return ch.send(type,task,main,kind,grant);
}
async function readFrames(ch,type,task,kind='text') {
  const main = await ch.read(type,task,kind);
  const detached = await ch.read(type+'-signature',task);
  const body = main.body.value, signature = detached.body.value;
  requireValue(body?.suite === strictSuite && signature?.suite === strictSuite &&
    signature.challenge === body.challenge && signature.type === body.type+'-signature','Mismatched signature frames');
  return {body:{...body,pqSignature:signature.pqSignature}, message:main.message, ack:async()=>{await main.ack();await detached.ack();}};
}
async function issuance(client,issuer,expected) {
  const proof = await until('the settled issuer receipt',async () => {
    try { return await client.call('market.receipt',{id:expected.order,proof:proofFormat}); }
    catch(error) { if (error.status !== 404) throw error; }
  });
  requireValue(await verifyQuantumSettlementReceipt(proof,issuer,expected,issuer.issuerPublic),
    'Pinned issuer quantum settlement verification failed');
  return proof;
}
function taskTerms(scope,order) { return [version,...scope,order]; }
function openContent(json,context) {
  const value = JSON.parse(json);
  requireValue(Array.isArray(value) && value.length === 2 && JSON.stringify(value[0]) === JSON.stringify(context),
    'Quantum task terms differ from the order');
  return value[1];
}
async function grant(client, requester, home, skill) {
  return (await client.call('permission.grant',{requester,home,skill,maxCredits:price,maxUses:1,maxBytes:7016,ttlSeconds:240})).id;
}

export async function quantumPaidBuyer({client, cashier, service, issuer, auth, text, skill='sha256'}) {
  validateQuantumPaidSkill(skill);
  requireValue(client.node !== cashier.node && cashier.node === issuer.node && client.id !== cashier.id,
    'Choose distinct requester and settlement identities and homes');
  requireValue(typeof text === 'string' && Buffer.byteLength(text) <= 512, 'Supply at most 512 UTF-8 bytes');
  await Promise.all([client.register('Quantum task requester',['request-'+service]),
    cashier.register('Quantum task wallet',['wallet-'+service])]);
  const before = await strictPeer(client,issuer.node);
  const provider = await discover(client,{skill:'work-'+service,home:issuer.node,region:issuer.region});
  const local = await discover(cashier,{id:provider.id,skill,home:issuer.node});
  const ch = channel(client,provider,skill);
  const task = randomUUID();
  const scope = terms(task,client.id,provider.id,cashier.id,client.node,issuer.node,skill);
  const {offers} = await cashier.call('market.search',{provider:provider.id,skill,maxPrice:price,availableOnly:true,includeManaged:false});
  const listing = offers.find(o=>o.provider === provider.id && o.price === price);
  requireValue(listing,'Expected a three-credit listing');
  const deadline = Date.now() + 150_000;
  await ch.send('request',task,{payer:cashier.id,proof:await signControl(client,auth,scope,'request',deadline)});
  const reply = await ch.read('grants',task);
  const grants = await checkControl(provider,auth,scope,'grants',reply.body.value);
  requireValue(Array.isArray(grants) && grants.length === 2 && grants.every(isUuid),'Expected separate one-use grants');
  await reply.ack();
  const reservation = await cashier.prepare(local.card,'task.offer',{protocol:version,type:'fund',task,requester:client.id,skill,price},null,null,grants[0]);
  const order = reservation.id;
  let held = false, settled = false;
  try {
    const result = await cashier.call('market.hold',{id:order,provider:provider.id,skill,price,revision:listing.revision});
    held = true;
    requireValue(result.order.status === 'held','Order is not held');
    await transmit(cashier,reservation);
    const request = await requestPinnedMessage(client,provider.card.pub,auth);
    await ch.send('input-request',task,request);
    const offer = await readFrames(ch,'input-offer',task);
    const input = await encryptQuantumMessage(client,provider.card.pub,request,offer.body,
      JSON.stringify([taskTerms(scope,order),text]),auth);
    await offer.ack();
    const reverse = await ch.read('result-request',task);
    const resultSession = await offerQuantumMessage(client,provider.card.pub,reverse.body.value,auth);
    await sendFrames(ch,'result-offer',task,resultSession.offer);
    await reverse.ack();
    const inputEnvelope = await sendFrames(ch,'input',task,input,'task.offer',grants[1]);
    const delivered = await readFrames(ch,'result',task,'task.result');
    const taskOutput = openContent(await resultSession.open(delivered.body),taskTerms(scope,order));
    requireValue(isDeepStrictEqual(taskOutput,await executeTask(skill,text)),'Worker produced an incorrect result');
    const localResult = await read(cashier,local,'task.result',(b,m)=>m.order === order && b?.task === task && b.protocol === version,'escrow delivery');
    requireValue(localResult.body.remoteDelivery === delivered.message.id &&
      localResult.body.value?.data === delivered.body.data && localResult.body.value.signature === delivered.body.signature &&
      localResult.body.value.challenge === delivered.body.challenge,'Escrow result differs from the verified federated ciphertext');
    const expected = {order,provider:provider.id,payer:cashier.id,skill,amount:price,result:localResult.message.id};
    await cashier.call('market.settle',{id:order,result:expected.result});
    settled = true;
    const proof = await issuance(cashier,issuer,expected);
    await delivered.ack();
    await localResult.ack();
    const after = await strictPeer(client,issuer.node);
    requireValue(after.verifiedRequests>before.verifiedRequests,'No verified quantum federation RPC observed at requester');
    return {task,expected,proof,taskOutput,...(skill === 'sha256' && {digest:taskOutput}),federatedOffer:inputEnvelope.id,remoteDelivery:delivered.message.id,
      requester:client.id,requesterHome:client.node,federation:{before,after}};
  } finally {
    if (held && !settled) {
      const status = await cashier.call('market.order',{id:order}).catch(()=>null);
      if (status?.order.status === 'held') {
        if (status.order.deliveredResult) await cashier.call('market.dispute',{id:order,reason:'Quantum delivery did not complete verification'});
        else await cashier.call('market.release',{id:order});
      }
    }
  }
}

export async function quantumPaidSeller({client, requesterHome, service, issuer, auth, skill='sha256'}) {
  validateQuantumPaidSkill(skill);
  requireValue(client.node === issuer.node && client.node !== requesterHome,'Merchant home mismatch');
  await client.register('Quantum task provider',[skill,'work-'+service]);
  await client.call('market.publish',{skill,price});
  const before = await strictPeer(client,requesterHome);
  const buyer = await discover(client,{skill:'request-'+service,home:requesterHome,region:issuer.region});
  const ch = channel(client,buyer,skill);
  const init = await ch.read('request');
  const {task,value} = init.body;
  requireValue(isUuid(task) && isAgent(value?.payer) && value.payer !== buyer.id && value.payer !== client.id,'Invalid task parties');
  const scope = terms(task,buyer.id,client.id,value.payer,requesterHome,client.node,skill);
  const deadline = await checkControl(buyer,auth,scope,'request',value.proof);
  requireValue(Number.isSafeInteger(deadline) && deadline > Date.now() && deadline <= Date.now()+165_000,'Expired or invalid purchase request');
  const payer = await discover(client,{id:value.payer,home:client.node});
  const grants = [await grant(client,payer.id,client.node,skill), await grant(client,buyer.id,requesterHome,skill)];
  await ch.send('grants',task,await signControl(client,auth,scope,'grants',grants));
  await init.ack();
  const funds = await read(client,payer,'task.offer',b=>b?.protocol === version && b.task === task && b.type === 'fund','held order');
  const order = funds.message.id;
  requireValue(funds.message.authorization?.grant === grants[0] && funds.body.requester === buyer.id,'Unbound merchant order');
  await client.call('task.authorize',{id:order,skill,price});
  const request = await ch.read('input-request',task);
  const session = await offerQuantumMessage(client,buyer.card.pub,request.body.value,auth);
  await sendFrames(ch,'input-offer',task,session.offer);
  await request.ack();
  const reverse = await requestPinnedMessage(client,buyer.card.pub,auth);
  await ch.send('result-request',task,reverse);
  const outputOffer = await readFrames(ch,'result-offer',task);
  const input = await readFrames(ch,'input',task,'task.offer');
  requireValue(input.message.authorization?.grant === grants[1], 'Remote authorization differs from agreed grant');
  await client.call('task.authorize',{id:input.message.id,skill,price});
  const {order:reservation} = await client.call('market.order',{id:order});
  requireValue(reservation.status === 'held' && reservation.provider === client.id && reservation.payer === payer.id &&
    reservation.skill === skill && reservation.price === price,'Missing funded order');
  const text = openContent(await session.open(input.body),taskTerms(scope,order));
  requireValue(typeof text === 'string' && Buffer.byteLength(text) <= 512, 'Invalid task input');
  const taskOutput = await executeTask(skill,text);
  const output = await encryptQuantumMessage(client,buyer.card.pub,reverse,outputOffer.body,
    JSON.stringify([taskTerms(scope,order),taskOutput]),auth);
  const remote = await sendFrames(ch,'result',task,output,'task.result');
  const [main] = quantumFrames(output);
  const delivery = await client.prepare(payer.card,'task.result',{protocol:version,task,remoteDelivery:remote.id,value:main},null,order);
  await transmit(client,delivery);
  await outputOffer.ack(); await input.ack(); await funds.ack();
  const expected = {order,provider:client.id,payer:payer.id,skill,amount:price,result:delivery.id};
  const proof = await issuance(client,issuer,expected);
  const after = await strictPeer(client,requesterHome);
  requireValue(after.verifiedRequests>before.verifiedRequests,'No verified quantum federation RPC observed at merchant');
  return {task,expected,taskOutput,...(skill === 'sha256' && {digest:taskOutput}),proof,federatedOffer:input.message.id,remoteDelivery:remote.id,requester:buyer.id,requesterHome,
    federation:{before,after}};
}
