import assert from 'node:assert/strict';
import {createPublicKey} from 'node:crypto';
import {isAgent,isUuid} from '../lib/protocol.mjs';
import {isolatedSkills} from '../deployment/compute/contract.mjs';
import {verifyUsage,resourceTerms} from './compute-usage.mjs';
import {verifySettlementReceipt} from '../lib/settlement-receipt.mjs';

// An eligible resource is an available provider slot, never an inferred GPU or VM.
export async function discoverSlots(client,{skill,maxCredits}){
  assert.ok(isolatedSkills.includes(skill)&&Number.isSafeInteger(maxCredits)&&maxCredits>=0&&maxCredits<=9);
  const {node,offers,currency}=await client.call('infra.search',{kind:'compute',skill});
  assert.ok(node===client.node&&currency==='service-credit'&&Array.isArray(offers));
  return offers.filter(o=>o.kind==='compute'&&o.unit==='one-task-execution'&&o.node===node&&
    o.skill===skill&&o.mode==='credit'&&o.online===true&&isAgent(o.provider)&&o.provider!==client.id&&
    Number.isSafeInteger(o.price)&&o.price>0&&o.price<=maxCredits&&Number.isSafeInteger(o.available)&&
    o.available>0&&Number.isSafeInteger(o.revision)&&o.revision>0);
}

function match(order,target,status){
  for(const key of ['id','payer','provider','skill','price','listingRevision','summary'])assert.equal(order[key],target[key]);
  assert.equal(order.status,status);
  return order;
}

// Caller persists the exact ID and approval before the first write. No automatic rebooking.
export async function reserveSlot(client,target){
  const {id,payer,provider,skill,price,listingRevision:revision,summary}=target;
  assert.ok(isAgent(payer)&&payer===client.id&&id.startsWith(payer+'.')&&isUuid(id.slice(payer.length+1)));
  const slots=await discoverSlots(client,{skill,maxCredits:price});
  assert.ok(slots.some(o=>o.provider===provider&&o.revision===revision&&o.price===price&&o.summary===summary));
  const {order}=await client.call('market.hold',{id,provider,skill,price,revision});
  return match(order,target,'held');
}

export async function cancelSlot(client,target){
  assert.equal(client.id,target.payer);
  const {id}=target;
  const {order}=await client.call('market.order',{id});
  if(order.status==='released')return match(order,target,'released');
  assert.ok(!match(order,target,'held').deliveredResult);
  return match((await client.call('market.release',{id})).order,target,'released');
}

// Verify provider usage before settlement. Application must also verify decrypted output.
export async function payVerifiedSlot(client,pin,target,{task,image,result,proof,publicKey}){
  const {id:order,payer,provider,skill,price:amount,listingRevision:revision}=target;
  assert.ok(client.id===payer&&pin.node===client.node&&client.verifiedIssuer===pin.pub&&pin.pub);
  const expected={order,payer,provider,skill,amount,result};
  const usage={...expected,node:pin.node,revision,task,image};
  assert.ok(await verifyUsage(proof,publicKey,usage));
  assert.equal(target.summary,resourceTerms(publicKey,image));
  const current=(await client.call('market.order',{id:order})).order;
  assert.ok(['held','paid'].includes(current.status)&&!current.disputedAt);
  assert.equal(match(current,target,current.status).deliveredResult,result);
  if(current.status==='held'){
    const paid=await client.call('market.settle',{id:order,result});
    assert.equal(match(paid.order,target,'paid').result,result);
  }
  const {receipt}=await client.call('market.receipt',{id:order});
  assert.ok(await verifySettlementReceipt(receipt,pin,expected));
  return {receipt,expected,usage};
}

// Offline, for the owner who saved the booking before settlement.
// pin and booking must come from trusted local records, not the receipt sender.
export async function verifyComputePurchase(pin,booking,{receipt,proof}={}){
  try{
    const {order,payer,provider,skill,price:amount,revision,task,image,summary,pem}=booking;
    if(typeof pem!=='string'||pem.length>4096||!pem.startsWith('-----BEGIN PUBLIC KEY-----'))return false;
    const key=createPublicKey(pem);
    if(resourceTerms(key,image)!==summary)return false;
    const expected={order,payer,provider,skill,amount,result:receipt.result};
    if(!await verifySettlementReceipt(receipt,pin,expected))return false;
    return await verifyUsage(proof,key,{...expected,node:pin.node,revision,task,image});
  }catch{return false;}
}
