import { createPublicKey, sign, verify } from 'node:crypto';
import { loadSigner, publicInfo } from '../agents/pq-auth.mjs';
import { readLocalJson } from '../agents/private-archive.mjs';
import { isKey, isSlug } from './protocol.mjs';

const domain = 'agentnet-node-ml-dsa-65/1';
const transcript = (fingerprint, terms, classical) =>
  Buffer.from(JSON.stringify([domain, fingerprint, terms, classical]), 'utf8');

function peerKey(record) {
  if (record?.format !== 'agentnet-ml-dsa-65/1' || typeof record.spki !== 'string' ||
      record.spki.length !== 2632 || !/^[a-f0-9]{64}$/.test(record.fingerprint)) {
    throw new Error('Invalid ML-DSA-65 node public record');
  }
  const key = createPublicKey({key:Buffer.from(record.spki,'base64url'), format:'der', type:'spki'});
  const expected = publicInfo(key);
  if (expected.spki !== record.spki || expected.fingerprint !== record.fingerprint) throw new Error('Node pin mismatch');
  return key;
}

function verifyWith(key, fingerprint, terms, classical, signature) {
  if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{4412}$/.test(signature)) return false;
  return verify(null, transcript(fingerprint, terms, classical), key, Buffer.from(signature,'base64url'));
}

export function verifyNodePqSignature(publicRecord, terms, classicalSignature, signature) {
  try { return verifyWith(peerKey(publicRecord), publicRecord.fingerprint, terms, classicalSignature, signature); }
  catch { return false; }
}

// Load private material only in the standalone runtime. The edge runtime receives no filesystem dependency.
export async function loadNodePqAuth(env) {
  if (!env.NODE_PQ_SIGNER_FILE && !env.NODE_PQ_FEDERATION_PINS_FILE) return null;
  if (!env.NODE_PQ_SIGNER_FILE) throw new Error('Federation pins require a local node signing key');
  const localKey = await loadSigner(env.NODE_PQ_SIGNER_FILE);
  const publicRecord = publicInfo(createPublicKey(localKey));
  const entries = env.NODE_PQ_FEDERATION_PINS_FILE ? await readLocalJson(env.NODE_PQ_FEDERATION_PINS_FILE, 98_304) : [];
  if (!Array.isArray(entries) || entries.length > 24 || (env.NODE_PQ_FEDERATION_PINS_FILE && !entries.length)) {
    throw new Error('Configure one to 24 trusted federation peer pins');
  }
  const byNode = new Map();
  const byPub = new Map();
  const fingerprints = new Set([publicRecord.fingerprint]);
  const legacy = env.ENABLE_LEGACY_FEDERATION === '0' ? [] : JSON.parse(env.NODE_PEERS || '[]');
  for (const entry of entries) {
    if (!isSlug(entry?.node) || !isKey(entry.pub) || entry.node === env.NODE_ID || byNode.has(entry.node) ||
        byPub.has(entry.pub) || fingerprints.has(entry.fingerprint) || legacy.some(p => p.id === entry.node)) {
      throw new Error('Duplicate, legacy, local or invalid required federation peer');
    }
    const key = peerKey({...entry,format:'agentnet-ml-dsa-65/1'});
    const pin = {node:entry.node, pub:entry.pub, fingerprint:entry.fingerprint,
      verify:(terms, classical, signature) => verifyWith(key, entry.fingerprint, terms, classical, signature)};
    byNode.set(entry.node,pin);
    byPub.set(entry.pub,pin);
    fingerprints.add(entry.fingerprint);
  }
  return {publicRecord, nodes:[...byNode.keys()],
    lookup:(node, pub) => byNode.get(node) ?? byPub.get(pub),
    sign:(terms, classical) => sign(null, transcript(publicRecord.fingerprint, terms, classical), localKey).toString('base64url'),
  };
}
