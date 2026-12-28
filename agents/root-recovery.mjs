import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentId, generateIdentity, isAgent, isKey, isUuid, seal, sign, unseal, verify } from '../lib/protocol.mjs';
import { decryptIdentity, encryptIdentity, readIdentityFile, readStoredIdentity, writeProtectedIdentity } from './identity-backup.mjs';
import { readLocalJson, writeNewPrivateJson } from './private-archive.mjs';

const format = 'agentnet-offline-root-recovery/1';
const packetLimit = 2048;
const fileLimit = 32_768;

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function exact(record, fields) {
  return record && typeof record === 'object' && !Array.isArray(record) &&
    Object.keys(record).length === fields.length && fields.every(field => Object.hasOwn(record, field));
}

function publicKeys(record) {
  return { pub: record.pub, box: record.box };
}

function keyFields(record) {
  check(exact(record, ['pub','box']) && isKey(record.pub) && isKey(record.box), 'Expected public signing and encryption keys');
  return [record.pub, record.box];
}

function distinctKeys(records) {
  for (const record of records) keyFields(record);
  check(new Set(records.map(p => p.pub)).size === records.length &&
    new Set(records.map(p => p.box)).size === records.length, 'All recovery roles require distinct signing and encryption keys');
}

function packetFields(packet) {
  check(exact(packet, ['ephemeral','iv','data']) && typeof packet.iv === 'string' &&
    /^[A-Za-z0-9_-]{16}$/.test(packet.iv) && typeof packet.data === 'string' &&
    packet.data.length <= packetLimit && /^[A-Za-z0-9_-]+$/.test(packet.data), 'Invalid encrypted recovery packet');
  return [...keyFields(packet.ephemeral),packet.iv,packet.data];
}

function kitFields(kit) {
  check(kit?.format === format && isUuid(kit.id) && Array.isArray(kit.custodians) && kit.custodians.length === 2 &&
    Array.isArray(kit.deposits) && kit.deposits.length === 2, 'Invalid recovery kit');
  distinctKeys([kit.root,...kit.custodians]);
  const a = kit.archive;
  const fields = ['format','salt','iv','ciphertext','tag'];
  check(exact(a, fields) && fields.every(k => typeof a[k] === 'string' && a[k].length <= 8192),
    'Invalid encrypted identity archive');
  return [format,'kit',kit.id,keyFields(kit.root),kit.custodians.map(keyFields),
    fields.map(k => a[k]),kit.deposits.map(packetFields)];
}

function pinFor(kit, fields) {
  return {kit:kit.id, agent:agentId(kit.root.pub), box:kit.root.box,
    digest:createHash('sha256').update(JSON.stringify(fields),'utf8').digest('hex')};
}

export async function verifyRootRecoveryKit(kit, expected) {
  check(exact(kit,['format','id','root','custodians','archive','deposits','signature']) &&
    exact(expected,['kit','agent','box','digest']) && isAgent(expected.agent), 'An independently trusted kit pin is required');
  const fields=kitFields(kit), actual=pinFor(kit,fields);
  check(Object.keys(actual).every(k=>actual[k]===expected[k]) && await verify(kit.root.pub,kit.signature,fields),
    'Recovery kit failed its owner signature or pin check');
  return true;
}

function xor(left, right) {
  const result=Buffer.alloc(32);
  for (let i=0;i<result.length;i++) result[i]=left[i]^right[i];
  return result;
}

function context(id, kind, slot, ephemeral, recipient) {
  return {id, sender:agentId(ephemeral.pub), recipient:agentId(recipient.pub),
    kind:format+'/'+kind+'/'+slot, room:null};
}

async function encryptShare(id, kind, slot, recipient, share) {
  const ephemeral=await generateIdentity();
  const cipher=await seal(ephemeral,recipient,context(id,kind,slot,ephemeral,recipient),share.toString('base64url'));
  return {ephemeral:publicKeys(ephemeral), ...cipher};
}

async function openShare(id, kind, slot, identity, packet) {
  const encoded=await unseal(identity,{...context(id,kind,slot,packet.ephemeral,identity),
    senderCard:packet.ephemeral, cipher:{iv:packet.iv,data:packet.data}});
  check(isKey(encoded), 'Invalid recovery share');
  return Buffer.from(encoded,'base64url');
}

export async function createRootRecoveryKit(identity, custodians) {
  const root=readStoredIdentity(identity);
  check(Array.isArray(custodians) && custodians.length===2,'Two distinct custodian public records are required');
  distinctKeys([publicKeys(root),...custodians]);
  const kit={format,id:randomUUID(), root:publicKeys(root), custodians:custodians.map(publicKeys)};
  const key=randomBytes(32), first=randomBytes(32), second=xor(key,first);
  try {
    kit.archive=await encryptIdentity(root,key);
    kit.deposits=[
      await encryptShare(kit.id,'deposit',0,kit.custodians[0],first),
      await encryptShare(kit.id,'deposit',1,kit.custodians[1],second),
    ];
    const fields=kitFields(kit);
    kit.signature=await sign(root,fields);
    return {kit,pin:pinFor(kit,fields)};
  } finally {
    key.fill(0); first.fill(0); second.fill(0);
  }
}

function releaseFields(kit,pin,slot,device,packet) {
  return [format,'approve',kit.id,pin.digest,pin.agent,pin.box,slot,keyFields(device),packetFields(packet)];
}

export async function approveRootRecovery(kit,pin,custodianIdentity,devicePublic) {
  await verifyRootRecoveryKit(kit,pin);
  distinctKeys([kit.root,...kit.custodians,devicePublic]);
  const custodian=readStoredIdentity(custodianIdentity);
  const slot=kit.custodians.findIndex(keys=>keys.pub===custodian.pub && keys.box===custodian.box);
  check(slot>=0,'Identity is not an approved custodian for this kit');
  const share=await openShare(kit.id,'deposit',slot,custodian,kit.deposits[slot]);
  try {
    const packet=await encryptShare(kit.id,'release',slot,devicePublic,share);
    const signature=await sign(custodian,releaseFields(kit,pin,slot,devicePublic,packet));
    return {slot,device:publicKeys(devicePublic),packet,signature};
  } finally {
    share.fill(0);
  }
}

export async function recoverRootIdentity(kit,pin,releases,deviceIdentity) {
  await verifyRootRecoveryKit(kit,pin);
  const device=readStoredIdentity(deviceIdentity), recipient=publicKeys(device);
  distinctKeys([kit.root,...kit.custodians,recipient]);
  check(Array.isArray(releases) && releases.length===2,'Two separately approved releases are required');
  const shares=[];
  let key;
  try {
    for (const release of releases) {
      check(exact(release,['slot','device','packet','signature']) && [0,1].includes(release.slot) &&
        !shares[release.slot] && exact(release.device,['pub','box']) &&
        release.device.pub===device.pub && release.device.box===device.box,'Duplicate or misaddressed recovery release');
      const {slot,packet,signature}=release;
      check(await verify(kit.custodians[slot].pub,signature,releaseFields(kit,pin,slot,recipient,packet)),
        'Custodian approval signature failed');
      shares[slot]=await openShare(kit.id,'release',slot,device,packet);
    }
    key=xor(shares[0],shares[1]);
    const restored=await decryptIdentity(kit.archive,key);
    check(agentId(restored.pub)===pin.agent && restored.box===pin.box,'Restored identity differs from trusted key pin');
    return restored;
  } finally {
    for (const share of shares) share?.fill(0);
    key?.fill(0);
  }
}

export async function recoverRootToFile(destination,kit,pin,releases,device,{protectedStorage=false}={}) {
  const restored=await recoverRootIdentity(kit,pin,releases,device);
  if (protectedStorage) return writeProtectedIdentity(destination,restored);
  await writeNewPrivateJson(destination,restored);
  return agentId(restored.pub);
}

async function run([action,...files]) {
  const read=path=>readLocalJson(path,fileLimit);
  if (action==='public' && files.length===1) return publicKeys(await readIdentityFile(files[0]));
  if (action==='create' && files.length===4) {
    const [identity,a,b,destination]=files;
    const {kit,pin}=await createRootRecoveryKit(await readIdentityFile(identity),await Promise.all([read(a),read(b)]));
    await writeNewPrivateJson(destination,kit);
    return pin;
  }
  if (action==='approve' && files.length===5) {
    const [kit,pin,custodian,device,destination]=files;
    const approval=await approveRootRecovery(await read(kit),await read(pin),await readIdentityFile(custodian),await read(device));
    await writeNewPrivateJson(destination,approval);
    return {approved:true,slot:approval.slot};
  }
  if (action==='restore' && files.length===6) {
    const [kit,pin,a,b,device,destination]=files;
    const storage=process.env.AGENT_KEY_STORAGE || 'plaintext';
    check(['plaintext','windows-dpapi'].includes(storage),'Invalid AGENT_KEY_STORAGE');
    return {agent:await recoverRootToFile(destination,await read(kit),await read(pin),await Promise.all([read(a),read(b)]),
      await readIdentityFile(device),{protectedStorage:storage==='windows-dpapi'})};
  }
  throw new Error('Use public IDENTITY | create ROOT CUSTODIAN_A_PUBLIC CUSTODIAN_B_PUBLIC NEW_KIT | approve KIT PIN CUSTODIAN DEVICE_PUBLIC NEW_RELEASE | restore KIT PIN RELEASE_A RELEASE_B DEVICE NEW_IDENTITY');
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {console.log(JSON.stringify(await run(process.argv.slice(2))));}
  catch(error) {console.error(error.message); process.exitCode=1;}
}
