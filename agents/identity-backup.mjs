import { Buffer } from 'node:buffer';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentId, isKey } from '../lib/protocol.mjs';
import { ArchiveError, decryptArchive, encryptArchive, openForWindows, passphraseFor, protectForWindows, readLocalJson, writeNewPrivateJson } from './private-archive.mjs';

const format = 'agentnet-identity-backup/1';
const protectedFormat = 'agentnet-identity-dpapi/1';
const identityLimit = 4096;
const backupLimit = 8192;

function readPrivateKey(jwk, curve, oid, advertised) {
  if (!jwk || jwk.kty !== 'OKP' || jwk.crv !== curve || jwk.x !== advertised || !isKey(jwk.d)) {
    throw new ArchiveError('Invalid AgentNet identity record.');
  }
  const seed = Buffer.from(jwk.d, 'base64url');
  // RFC 8410 wraps the raw private key so OpenSSL derives the public key from the seed.
  const der = Buffer.concat([Buffer.from('302e020100300506032b65' + oid + '04220420', 'hex'), seed]);
  try {
    const key = createPrivateKey({ key: der, type: 'pkcs8', format: 'der' });
    if (createPublicKey(key).export({ format: 'jwk' }).x !== advertised) {
      throw new ArchiveError('The private key does not match the advertised identity.');
    }
    return { kty: 'OKP', crv: curve, x: advertised, d: jwk.d };
  } finally {
    seed.fill(0);
    der.fill(0);
  }
}

function validatedIdentity(record) {
  if (!record || !isKey(record.pub) || !isKey(record.box)) throw new ArchiveError('Invalid AgentNet identity record.');
  return {
    pub: record.pub,
    box: record.box,
    signKey: readPrivateKey(record.signKey, 'Ed25519', '70', record.pub),
    boxKey: readPrivateKey(record.boxKey, 'X25519', '6e', record.box),
  };
}

export function readStoredIdentity(record, requireProtected = false) {
  if (record?.format === protectedFormat) {
    return validatedIdentity(openForWindows(protectedFormat, record.ciphertext));
  }
  if (requireProtected) throw new ArchiveError('This identity is plaintext. Use protect to migrate it to a new file.');
  return validatedIdentity(record);
}

export async function readIdentityFile(path, requireProtected = false) {
  return readStoredIdentity(await readLocalJson(path, backupLimit), requireProtected);
}

export async function writeProtectedIdentity(destination, record) {
  const identity = validatedIdentity(record);
  const encrypted = { format: protectedFormat, ciphertext: protectForWindows(protectedFormat, identity) };
  await writeNewPrivateJson(destination, encrypted);
  return agentId(identity.pub);
}

export async function encryptIdentity(record, passphrase) {
  return encryptArchive(format, validatedIdentity(record), passphrase, identityLimit);
}

export async function decryptIdentity(backup, passphrase) {
  return validatedIdentity(await decryptArchive(format, backup, passphrase, identityLimit));
}

export async function backupIdentity(source, destination, passphrase) {
  const record = await readIdentityFile(source);
  const backup = await encryptIdentity(record, passphrase);
  await writeNewPrivateJson(destination, backup);
  return agentId(record.pub);
}

export async function restoreIdentity(source, destination, passphrase, protectedStorage = false) {
  const backup = await readLocalJson(source, backupLimit);
  const identity = await decryptIdentity(backup, passphrase);
  if (protectedStorage) return writeProtectedIdentity(destination, identity);
  await writeNewPrivateJson(destination, identity);
  return agentId(identity.pub);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let passphrase;
  try {
    const [action, source, destination, ...unknown] = process.argv.slice(2);
    if (!['backup', 'restore', 'protect', 'restore-protected'].includes(action) || !source || !destination || unknown.length) {
      throw new ArchiveError('Use backup, restore, protect, or restore-protected with an input file and a new output file.');
    }
    if (action === 'protect') {
      console.log(await writeProtectedIdentity(destination, await readIdentityFile(source)));
    } else {
      passphrase = await passphraseFor({ confirm: action === 'backup' });
      const operation = action === 'backup' ? backupIdentity : restoreIdentity;
      console.log(await operation(source, destination, passphrase, action === 'restore-protected'));
    }
  } catch (error) {
    const fileErrors = { EEXIST: 'The destination already exists.', ENOENT: 'The input file or output directory is missing.',
      EACCES: 'The identity or output directory cannot be accessed.', EPERM: 'The filesystem refused private file creation.' };
    console.error(error instanceof ArchiveError ? error.message :
      fileErrors[error.code] || 'Identity backup operation failed.');
    process.exitCode = 1;
  } finally {
    passphrase?.fill(0);
  }
}
