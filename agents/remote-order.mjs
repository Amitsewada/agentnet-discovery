// A requester can commission work through a separately consenting buyer on the
// merchant's home. All credit operations stay on that home. No keys or bearer
// grants travel in this protocol. The origin cannot debit a remote wallet.
import {isAgent,isSlug,isUuid,sign,verify,agentId} from '../lib/protocol.mjs';
import {verifyServiceQuote} from '../lib/market-contracts.mjs';
import {verifySettlementReceipt} from '../lib/settlement-receipt.mjs';
import {verifyResult} from './verified-result.mjs';

const version='agentnet-sponsored-text/1';
const requireMatch=ok=>{if(!ok)throw new Error('Unverified sponsored service agreement');};
const keys=(o,names)=>o&&typeof o==='object'&&!Array.isArray(o)&&
  Object.keys(o).length===names.length&&names.every(k=>Object.hasOwn(o,k));
const quoteFields=['id','payer','provider','skill','revision','requestedPrice','requestedSeconds',
  'expires','answer','price','seconds','answeredAt','booked','signature'];
const requestFields=['version','origin','requester','merchant','challenge','text','quote','signature'];
const purpose=(role,r)=>[version,role,r.origin,r.requester,r.merchant,r.challenge,r.text,r.quote.signature];
const completion=(role,r,receipt,result)=>[...purpose(role,r),r.signature,receipt.signature,result.words,result.characters];

async function terms(q,pin,policy,at){
  requireMatch(keys(q,quoteFields)&&isSlug(pin?.node)&&isSlug(policy?.origin)&&policy.origin!==pin.node&&
    isAgent(policy.requester)&&isAgent(policy.payer)&&isAgent(policy.provider)&&
    new Set([policy.payer,policy.provider,policy.requester]).size===3&&
    isUuid(policy.challenge)&&typeof policy.text==='string'&&policy.text.length>0&&policy.text.length<=512&&
    Number.isInteger(policy.maxCredits)&&policy.maxCredits>0&&policy.maxCredits<=9&&
    Number.isInteger(policy.maxSeconds)&&policy.maxSeconds>=1&&policy.maxSeconds<=900&&
    q.id===policy.order&&q.provider===policy.provider&&q.payer===policy.payer&&q.skill==='text-insights'&&
    Number.isSafeInteger(q.revision)&&q.revision>0&&q.revision===policy.revision&&q.booked===0&&
    q.price<=policy.maxCredits&&q.seconds<=policy.maxSeconds&&Number.isSafeInteger(q.expires)&&
    Number.isSafeInteger(q.answeredAt)&&q.answeredAt>0&&q.expires>q.answeredAt&&q.expires-q.answeredAt<=300000&&
    await verifyServiceQuote(q,pin));
  if(at!==undefined)requireMatch(Number.isSafeInteger(at)&&q.answeredAt<=at+10000&&q.expires>at);
}

export async function acceptSponsoredQuote(requester,quote,pin,policy){
  requireMatch(agentId(requester.pub)===policy.requester);
  await terms(quote,pin,policy,Date.now());
  const r={version,origin:policy.origin,requester:policy.requester,merchant:pin.node,
    challenge:policy.challenge,text:policy.text,quote};
  return {...r,signature:await sign(requester,purpose('request',r))};
}

async function verifyRequest(r,pin,policy,now){
  requireMatch(keys(r,requestFields)&&r.version===version&&r.origin===policy.origin&&
    r.merchant===pin.node&&r.requester===policy.requester&&r.challenge===policy.challenge&&r.text===policy.text);
  await terms(r.quote,pin,policy,now);
  requireMatch(await verify(policy.requester.slice(3),r.signature,purpose('request',r)));
}

// Invoked at the buyer before a hold. The caller supplies its own local spend
// policy and the exact previously selected order, never a policy from the wire.
export async function checkSponsoredRequest(r,pin,policy){
  await verifyRequest(r,pin,policy,Date.now());
  return {skill:r.quote.skill,input:{text:r.text},provider:r.quote.provider,
    agreement:{id:r.quote.id,revision:r.quote.revision,price:r.quote.price,maxExpectedSeconds:r.quote.seconds}};
}

async function verifyOutput(r,pin,policy,receipt,result){
  await verifyRequest(r,pin,policy);
  const q=r.quote,skill=q.skill;
  requireMatch(keys(result,['words','characters'])&&Number.isSafeInteger(result.words)&&
    Number.isSafeInteger(result.characters)&&receipt?.settledAt>=q.answeredAt&&
    await verifySettlementReceipt(receipt,pin,{order:policy.order,payer:policy.payer,provider:policy.provider,
      amount:q.price,skill,result:receipt.result})&&
    await verifyResult({task:q.id.slice(47),skill,price:q.price,input:{text:r.text}},{task:q.id.slice(47),skill,result})==='verified');
}

// Both parties check their own signed receipt and task result ID before signing.
// These statements bind the deliverable to the receipt independently of transport.
export async function endorseSponsoredOutput(signer,role,r,pin,policy,receipt,result,deliveryId){
  requireMatch(['provider','payer'].includes(role)&&agentId(signer.pub)===policy[role]&&
    receipt?.result===deliveryId);
  await verifyOutput(r,pin,policy,receipt,result);
  return sign(signer,completion(role,r,receipt,result));
}

export async function verifySponsoredProof(proof,pin,policy){
  try{
    requireMatch(keys(proof,['request','receipt','result','payerSignature','providerSignature']));
    const {request:r,receipt,result}=proof;
    await verifyOutput(r,pin,policy,receipt,result);
    for(const role of ['payer','provider']){
      requireMatch(await verify(policy[role].slice(3),proof[role+'Signature'],completion(role,r,receipt,result)));
    }
    return true;
  }catch{return false;}
}
