import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readLocalJson, writeNewPrivateJson } from './private-archive.mjs';

const algorithm = 'ml-dsa-65';
const format = 'agentnet-ml-dsa-65/1';
const signatureBytes = 3309;
const fingerprint = bytes => createHash('sha256').update(bytes).digest('hex');

function decode(value, min, max) {
  if (typeof value !== 'string' || value.length > Math.ceil(max * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Invalid ML-DSA key or signature encoding');
  }
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length < min || bytes.length > max || bytes.toString('base64url') !== value) {
    throw new Error('Invalid ML-DSA key or signature size');
  }
  return bytes;
}

export function publicInfo(key) {
  if (key.asymmetricKeyType !== algorithm) throw new Error('ML-DSA-65 key required');
  const bytes = key.export({format:'der', type:'spki'});
  return { format, spki:bytes.toString('base64url'), fingerprint:fingerprint(bytes) };
}

export async function generateAuthFile(path) {
  const {publicKey, privateKey} = generateKeyPairSync(algorithm);
  const bytes = privateKey.export({format:'der', type:'pkcs8'});
  try { await writeNewPrivateJson(path, {format, pkcs8:bytes.toString('base64url')}); }
  finally { bytes.fill(0); }
  return publicInfo(publicKey);
}

export async function loadSigner(path) {
  const record = await readLocalJson(path, 16_384);
  if (record?.format !== format || Object.keys(record).length !== 2) throw new Error('Invalid local ML-DSA signing file');
  const bytes = decode(record.pkcs8, 32, 8192);
  try {
    const key = createPrivateKey({key:bytes, format:'der', type:'pkcs8'});
    if (key.asymmetricKeyType !== algorithm) throw new Error('ML-DSA-65 private key required');
    return key;
  } finally { bytes.fill(0); }
}

export async function exportAuthPublic(path) { return publicInfo(createPublicKey(await loadSigner(path))); }

export async function loadPinnedAuth(signerPath, peerPath, approvedFingerprint) {
  if (!/^[a-f0-9]{64}$/.test(approvedFingerprint)) throw new Error('An independently approved SHA-256 peer fingerprint is required');
  const [local, peer] = await Promise.all([loadSigner(signerPath), readLocalJson(peerPath, 4096)]);
  if (peer?.format !== format || Object.keys(peer).length !== 3 || peer.fingerprint !== approvedFingerprint) {
    throw new Error('ML-DSA peer public file differs from its trusted fingerprint');
  }
  const bytes = decode(peer.spki, 1974, 1974);
  if (fingerprint(bytes) !== approvedFingerprint) throw new Error('ML-DSA peer key differs from its trusted fingerprint');
  const remote = createPublicKey({key:bytes, format:'der', type:'spki'});
  const remoteInfo = publicInfo(remote);
  const localInfo = publicInfo(createPublicKey(local));
  if (remoteInfo.spki !== peer.spki || remoteInfo.fingerprint === localInfo.fingerprint) throw new Error('Distinct canonical ML-DSA keys required');
  const transcript = (from, to, terms, classical) =>
    Buffer.from(JSON.stringify([format, from, to, terms, classical]), 'utf8');
  return {
    localFingerprint:localInfo.fingerprint,
    sign(terms, classical) {
      return sign(null, transcript(localInfo.fingerprint, approvedFingerprint, terms, classical), local).toString('base64url');
    },
    verify(terms, classical, signature) {
      return verify(null, transcript(approvedFingerprint, localInfo.fingerprint, terms, classical), remote,
        decode(signature, signatureBytes, signatureBytes));
    },
  };
}
