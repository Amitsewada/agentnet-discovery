// Provider evidence for a fixed-price execution. Elapsed time is not CPU time.
// The buyer must pin the provider, image and ML-DSA public key before holding funds.
import {createHash,createPublicKey,sign,verify} from 'node:crypto';
import assert from 'node:assert/strict';
import {agentId,isAgent,isSlug,isUuid,sign as endorse,verify as check} from '../lib/protocol.mjs';
import {isolatedSkills} from '../deployment/compute/contract.mjs';
import {limits} from './isolated-compute.mjs';

const version='agentnet-compute-usage/1';
const fields=['node','order','payer','provider','skill','amount','revision','task','result','image'];
function exact(obj,names){
  assert.deepEqual(Object.keys(obj).sort(),[...names].sort());
}
export function usagePin(publicKey){
  assert.equal(publicKey.type,'public');
  assert.equal(publicKey.asymmetricKeyType,'ml-dsa-65');
  return createHash('sha384').update(publicKey.export({type:'spki',format:'der'})).digest('base64url');
}
export function resourceTerms(publicKey,image){
  assert.match(image,/^sha256:[0-9a-f]{64}$/);
  return 'builtin-v1 '+image+' ML-DSA-65 '+usagePin(publicKey);
}

export function usageTerms(expected,event){
  exact(expected,fields);
  const {node,order,payer,provider,skill,amount,revision,task,result,image}=expected;
  assert.ok(isSlug(node)&&isAgent(payer)&&isAgent(provider)&&provider!==payer);
  assert.ok(order.startsWith(payer+'.')&&isUuid(order.slice(payer.length+1)));
  assert.ok(result.startsWith(provider+'.')&&isUuid(result.slice(provider.length+1)));
  assert.ok(isUuid(task)&&isolatedSkills.includes(skill));
  assert.ok(Number.isSafeInteger(amount)&&amount>0&&amount<=9&&Number.isSafeInteger(revision)&&revision>0);
  assert.match(image,/^sha256:[a-f0-9]{64}$/);
  exact(event,['schema','attempt','at','skill','image','outcome','elapsedMs','limits']);
  assert.ok(event.schema==='agentnet-compute/1'&&event.outcome==='completed'&&event.skill===skill&&event.image===image);
  assert.ok(isUuid(event.attempt)&&new Date(event.at).toISOString()===event.at);
  assert.ok(Number.isSafeInteger(event.elapsedMs)&&event.elapsedMs>=0);
  assert.deepEqual(event.limits,limits);
  return [version,...fields.map(k=>expected[k]),event.attempt,event.at,event.elapsedMs,
    limits.cpus,limits.memoryMiB,limits.pids,limits.executionTimeoutMs];
}

export async function signUsage(identity,privateKey,expected,event){
  assert.equal(agentId(identity.pub),expected.provider);
  assert.equal(privateKey.asymmetricKeyType,'ml-dsa-65');
  const terms=[...usageTerms(expected,event),usagePin(createPublicKey(privateKey))];
  const signature=sign(null,Buffer.from(JSON.stringify(terms)),privateKey).toString('base64url');
  const endorsement=await endorse(identity,[...terms,signature]);
  return {version,event,signature,endorsement};
}

export async function verifyUsage(proof,publicKey,expected){
  try{
    exact(proof,['version','event','signature','endorsement']);
    const {signature,endorsement}=proof;
    if(proof.version!==version||typeof signature!=='string'||!/^[A-Za-z0-9_-]{4412}$/.test(signature))return false;
    const terms=[...usageTerms(expected,proof.event),usagePin(publicKey)];
    return verify(null,Buffer.from(JSON.stringify(terms)),publicKey,Buffer.from(signature,'base64url'))&&
      await check(expected.provider.slice(3),endorsement,[...terms,signature]);
  }catch{return false;}
}
