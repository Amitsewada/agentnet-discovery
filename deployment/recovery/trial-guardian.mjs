// One-use signer for an isolated recovery trial. Provision the role and exact public
// sequence before signing. No filesystem, private key export, reconfiguration or network.
import {createInterface} from 'node:readline';
import {strict as assert} from 'node:assert';
const fields=['profile','agent','home','guardians','epoch','signer','previous','id','issued'];
const roles=['signer','first','second'];
const publicKey=s=>typeof s==='string' && /^[A-Za-z0-9_-]{43}$/.test(s) && Buffer.from(s,'base64url').toString('base64url')===s;
const uuid=s=>typeof s==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);
const terms=(role,doc)=>Buffer.from(JSON.stringify([role,...fields.map(k=>doc[k])]));
const pair=await crypto.subtle.generateKey('Ed25519',false,['sign','verify']);
const pub=Buffer.from(await crypto.subtle.exportKey('raw',pair.publicKey)).toString('base64url');
async function valid(key,role,doc,sig){
  const k=await crypto.subtle.importKey('raw',Buffer.from(key,'base64url'),'Ed25519',false,['verify']);
  return crypto.subtle.verify('Ed25519',k,Buffer.from(sig,'base64url'),terms(role,doc));
}
// Regular-home trials require a specific command-line audience. Without one
// the signer remains restricted to disposable recovery issuers.
const audience=process.argv[2];
if(audience!==undefined) assert.ok(['agentnet-orbit','agentnet-vibe-charlie','agentnet-vibe-delta',
  'agentnet-w7s-alpha','agentnet-w7s-bravo'].includes(audience));
let policy,last;
async function handle(message){
  if(!policy){
    const {role,home,keys,guardians}=message;
    assert.ok(['first','second'].includes(role) && (audience===undefined ? /^recovery-[0-9a-f]{12}$/.test(home) : home===audience));
    assert.ok(Array.isArray(keys) && keys.length===3 && Array.isArray(guardians) && guardians.length===2);
    assert.ok([...keys,...guardians].every(publicKey) && new Set([...keys,...guardians]).size===5);
    assert.equal(guardians[roles.indexOf(role)-1],pub);
    policy={role,home,keys,guardians};
    return {ready:true};
  }
  const {role,home,keys,guardians}=policy;
  const {doc,prior,signature}=message;
  assert.deepEqual(Object.keys(doc).sort(),[...fields].sort());
  assert.equal(doc.profile,'agentnet-account-authority/1');
  assert.equal(doc.agent,'an_'+keys[0]);
  assert.deepEqual(doc.guardians,guardians);
  assert.equal(doc.home,home);
  assert.ok(uuid(doc.id) && Number.isSafeInteger(doc.issued) && Math.abs(Date.now()-doc.issued)<55000);
  assert.equal(doc.epoch,(last?.epoch??0)+1);
  assert.equal(doc.signer,keys[doc.epoch-1]);
  assert.equal(doc.previous,last?.id??null);
  if(last){
    assert.ok(doc.id!==last.id && doc.issued>=last.issued);
    assert.deepEqual(terms(role,prior),terms(role,last));
    assert.equal(prior.signatures.length,3);
    for(const [i,key] of [last.signer,...guardians].entries())
      assert.ok(await valid(key,roles[i],last,prior.signatures[i]));
  }else assert.equal(prior,null);
  assert.ok(await valid(doc.signer,'signer',doc,signature));
  const result=await crypto.subtle.sign('Ed25519',pair.privateKey,terms(role,doc));
  last=doc;
  return {signature:Buffer.from(result).toString('base64url')};
}
console.log(JSON.stringify({pub}));
const input=createInterface({input:process.stdin,crlfDelay:Infinity});
for await(const line of input){
  try{assert.ok(line.length<=8192);console.log(JSON.stringify(await handle(JSON.parse(line))));}
  catch{console.log('{"denied":true}');}
}
