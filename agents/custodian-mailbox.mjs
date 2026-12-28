// Private CLI. Accept only operator-local paths. Never accept network instructions to bind or launch programs.
import {randomBytes} from 'node:crypto';
import {lstat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {generateIdentity,isKey} from '../lib/protocol.mjs';
import {readLocalJson,writeNewPrivateJson} from './private-archive.mjs';
import {encryptIdentity,decryptIdentity} from './identity-backup.mjs';
import {connectMailbox,requestApprovals,serveApproval,verifyDecisionPair} from './custodian-session.mjs';

function requireValue(value){if(!value) throw new Error('Invalid local configuration');}
async function privateFile(path,limit){
  const s=await lstat(path);
  requireValue(s.isFile() && (process.platform==='win32' || (s.uid===process.getuid() && (s.mode&0o077)===0)));
  return readLocalJson(path,limit);
}
async function proposal(){
  const chunks=[];
  let n=0;
  for await(const chunk of process.stdin){
    n+=chunk.length;
    requireValue(n<=16384);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export async function mailbox([mode,...args]){
  if(mode==='init'){
    requireValue(args.length===2 && resolve(args[0])!==resolve(args[1]));
    const key=randomBytes(32);
    try{
      const identity=await generateIdentity();
      await writeNewPrivateJson(args[1],key.toString('base64url'));
      await writeNewPrivateJson(args[0],await encryptIdentity(identity,key));
      return {pub:identity.pub,box:identity.box};
    } finally {key.fill(0);}
  }
  const [config,path,secret,dir,unlock]=args;
  const {home,pin,route}=await privateFile(config,12288);
  requireValue(home.node===pin.home && home.pub===pin.issuer);
  if(mode==='verify'){
    requireValue(args.length===2);
    const history=await readLocalJson(path,1024*1024);
    requireValue(Array.isArray(history) && history.length>0);
    let prior=null;
    const ids=new Set();
    for(const record of history){
      requireValue(!ids.has(record.id) && await verifyDecisionPair(pin,route,record,prior));
      ids.add(record.id);
      prior=record.document;
    }
    return {verifiedEpochs:history.length,agent:pin.agent,home:pin.home,administration:'unverified'};
  }
  requireValue((mode==='serve' && args.length===5) || (['enroll','request'].includes(mode) && args.length===3));
  const encoded=await privateFile(secret,128);
  requireValue(isKey(encoded));
  const key=Buffer.from(encoded,'base64url');
  let identity;
  try{identity=await decryptIdentity(await privateFile(path,8192),key);}
  finally{key.fill(0);}
  const candidates=mode==='request'?[route.coordinator]:mode==='serve'?route.custodians:[route.coordinator,...route.custodians];
  requireValue(candidates.some(c=>c.pub===identity.pub && c.box===identity.box));
  const client=await connectMailbox(home,identity);
  if(mode==='enroll')return client.register('Custody mailbox',[]);
  if(mode==='request')return requestApprovals(client,pin,route,await proposal());
  return {answered:await serveApproval(client,pin,route,dir,unlock)};
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{ console.log(JSON.stringify(await mailbox(process.argv.slice(2)))); }
  catch{ console.error('Mailbox request declined or unavailable'); process.exitCode=1; }
}
