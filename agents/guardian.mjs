// One guardian per protected account. "bind" is an operator-local action.
// Only "approve" consumes a request from a coordinator. No listening socket.
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {lstat,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {readLocalJson,writeNewPrivateJson,restrictDirectory} from './private-archive.mjs';
import {decryptIdentity,encryptIdentity} from './identity-backup.mjs';
import {agentId,generateIdentity,isAgent,isKey,isSlug,isUuid,sign,verify} from '../lib/protocol.mjs';
import {authorityProfile,signAuthority,verifyAuthorityDocument} from '../lib/account-authority.mjs';

const format='agentnet-guardian-approval/1';
const fields=['profile','agent','home','guardians','epoch','signer','previous','id','issued'];
const terms=d=>fields.map(key=>d[key]);
const scope=p=>[p.agent,p.home,p.issuer,p.owner,p.guardians];
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const exact=(obj,keys)=>obj && typeof obj==='object' && !Array.isArray(obj) &&
  keys.length===Object.keys(obj).length && keys.every(k=>Object.hasOwn(obj,k));
function need(ok) { if(!ok) throw new Error('Guardian declined request'); }

function policy(p) {
  need(exact(p,['agent','home','issuer','owner','guardians']) && isAgent(p.agent) && isSlug(p.home) &&
    isKey(p.issuer) && isKey(p.owner) && Array.isArray(p.guardians) && p.guardians.length===2 &&
    p.guardians.every(isKey) && new Set([p.agent.slice(3),p.owner,p.issuer,...p.guardians]).size===5);
  return p;
}
function validate(p,d) {
  need(exact(d,fields) && d.profile===authorityProfile && d.agent===p.agent && d.home===p.home &&
    equal(d.guardians,p.guardians) && isKey(d.signer) && ![p.owner,p.issuer,...p.guardians].includes(d.signer) &&
    Number.isSafeInteger(d.epoch) && d.epoch>=1 && isUuid(d.id) && d.previous!==d.id &&
    (d.epoch===1 ? d.previous===null && agentId(d.signer)===p.agent : isUuid(d.previous) && agentId(d.signer)!==p.agent) &&
    Number.isSafeInteger(d.issued) && Math.abs(Date.now()-d.issued)<55000);
}
const approval=(p,d,sig)=>[format,'owner',...scope(p),...terms(d),sig];

// Run on the new signer's device, then authorize the exact proposal separately on
// the owner's device. The owner's proof never goes into the public authority feed.
export async function authorizeReplacement(owner,p,d,signature) {
  policy(p);
  validate(p,d);
  need(owner.pub===p.owner && await verify(d.signer,signature,['signer',...terms(d)]));
  return sign(owner,approval(p,d,signature));
}

async function keyPath(file) {
  const stat=await lstat(file);
  need(stat.isFile() && (process.platform==='win32' || (stat.mode & 0o077)===0));
  const key=await readLocalJson(file,128);
  need(isKey(key));
  return Buffer.from(key,'base64url');
}
async function dbFor(directory,create) {
  const path=join(directory,'journal.sqlite');
  if(!create) need((await lstat(path)).isFile());
  const db=new DatabaseSync(path);
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
  return db;
}
async function init(directory,file) {
  await mkdir(directory,{mode:0o700});
  await restrictDirectory(directory);
  const identity=await generateIdentity();
  const key=randomBytes(32);
  try {
    await writeNewPrivateJson(file,key.toString('base64url'));
    await writeNewPrivateJson(join(directory,'identity.json'),await encryptIdentity(identity,key));
  } finally {key.fill(0);}
  const db=await dbFor(directory,true);
  try {
    db.exec(`CREATE TABLE binding(singleton INTEGER PRIMARY KEY CHECK(singleton=1),pin TEXT NOT NULL,signature TEXT NOT NULL);
      CREATE TABLE decisions(epoch INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,signer TEXT UNIQUE NOT NULL,
        proposal TEXT NOT NULL,signature TEXT NOT NULL);`);
  } finally {db.close();}
  return {pub:identity.pub};
}

// Check a private, owner-approved request before sending it or unlocking a vault.
export async function verifyGuardianRequest(p,input) {
  policy(p);
  need(exact(input,['document','signature','ownerSignature','prior']));
  const {document:d,signature,ownerSignature,prior}=input;
  validate(p,d);
  need(await verify(d.signer,signature,['signer',...terms(d)]) &&
    await verify(p.owner,ownerSignature,approval(p,d,signature)));
  need(d.epoch===1 ? prior===null : prior?.id===d.previous);
}

async function approve(db,identity,p,input) {
  await verifyGuardianRequest(p,input);
  const {document:d,prior}=input;
  const slot=p.guardians.indexOf(identity.pub);
  need(slot>=0);
  const role=slot===0?'first':'second';
  const get=epoch=>db.prepare('SELECT proposal,signature FROM decisions WHERE epoch=?').get(epoch);
  const last=db.prepare('SELECT max(epoch) AS head FROM decisions').get().head??0;
  need(d.epoch===last+1 || d.epoch===last);
  if(d.epoch===1) need(prior===null);
  else {
    const previous=get(d.epoch-1);
    need(previous && d.previous===prior?.id && d.issued>=prior.issued && d.signer!==prior.signer);
    const stored=JSON.parse(previous.proposal);
    const parent=d.epoch===2?null:JSON.parse(get(d.epoch-2).proposal);
    // The server might have accepted the original timestamp before a retry
    // refreshed this journal. Accept either co-signed form of the same link.
    need(equal(terms({...stored,issued:prior.issued}),terms(prior)) && await verifyAuthorityDocument(prior,parent));
  }
  if(last===d.epoch) {
    const row=get(last);
    const old=JSON.parse(row.proposal);
    need(await verify(identity.pub,row.signature,[role,...terms(old)]));
    if(equal(terms(old),terms(d))) return {pub:identity.pub,signature:row.signature};
    // A lost response can outlive the home admission window. Refresh only
    // the timestamp of the same owner-approved link, never the successor or ID.
    need(Date.now()>old.issued+60000 && d.issued>old.issued &&
      equal(terms({...old,issued:d.issued}),terms(d)));
  }
  const answer=await signAuthority(identity,role,d);
  validate(p,d);
  if(last===d.epoch) db.prepare('UPDATE decisions SET proposal=?,signature=? WHERE epoch=?')
    .run(JSON.stringify(d),answer,d.epoch);
  else db.prepare('INSERT INTO decisions VALUES(?,?,?,?,?)')
    .run(d.epoch,d.id,d.signer,JSON.stringify(d),answer);
  return {pub:identity.pub,signature:answer};
}

// The operator fixes the command and both paths. Input cannot specify new storage,
// another account, a URL, or an executable. Commit before releasing a signature.
export async function guardian(action,directory,file,input) {
  need(['init','bind','approve'].includes(action));
  const payload=structuredClone(input);
  if(action==='init') return init(directory,file);
  const stat=await lstat(directory);
  need(stat.isDirectory() && (process.platform==='win32' || (stat.mode & 0o077)===0));
  const key=await keyPath(file);
  let identity;
  try {identity=await decryptIdentity(await readLocalJson(join(directory,'identity.json'),8192),key);}
  finally {key.fill(0);}
  const db=await dbFor(directory,false);
  try {
    db.exec('BEGIN IMMEDIATE');
    let answer;
    if(action==='bind') {
      const p=policy(payload);
      need(p.guardians.includes(identity.pub));
      const sig=await sign(identity,[format,'pin',...scope(p)]);
      db.prepare('INSERT INTO binding VALUES(1,?,?)').run(JSON.stringify(p),sig);
      answer={pub:identity.pub,bound:true};
    } else {
      const row=db.prepare('SELECT pin,signature FROM binding WHERE singleton=1').get();
      need(row);
      const p=policy(JSON.parse(row.pin));
      need(await verify(identity.pub,row.signature,[format,'pin',...scope(p)]));
      answer=await approve(db,identity,p,payload);
    }
    db.exec('COMMIT');
    return answer;
  } finally {db.close();}
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try {
    const [action,dir,file,...rest]=process.argv.slice(2);
    need(dir && file && rest.length===0);
    let input;
    if(action!=='init'){
      let body='';
      process.stdin.setEncoding('utf8');
      for await(const chunk of process.stdin){body+=chunk;need(body.length<=16384);}
      input=JSON.parse(body);
    }
    console.log(JSON.stringify(await guardian(action,dir,file,input)));
  }catch{
    console.error('Guardian declined request or storage unavailable');
    process.exitCode=1;
  }
}
