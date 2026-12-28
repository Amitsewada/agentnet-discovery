import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ArchiveError, decryptArchive, encryptArchive, openForWindows, passphraseFor, protectForWindows, readLocalJson, writeNewPrivateJson } from '../agents/private-archive.mjs';
import { issueOperatorToken, operatorRoles } from '../lib/operator-credentials.mjs';
import { base64, isKey, isSlug } from '../lib/protocol.mjs';

const portableFormat = 'agentnet-operator-issuer/1';
const windowsFormat = 'agentnet-operator-issuer-dpapi/1';
const recordLimit = 4096;

function pin(signer) {
  return { id: signer.id, pub: signer.pub, roles: operatorRoles };
}

async function createIssuer(file, id, portable) {
  if (!isSlug(id)) throw new ArchiveError('Use a lowercase issuer ID.');
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const signer = { id, pub: base64(await crypto.subtle.exportKey('raw', pair.publicKey)),
    signKey: await crypto.subtle.exportKey('jwk', pair.privateKey) };
  let stored;
  if (process.platform === 'win32' && !portable) {
    stored = { format: windowsFormat, ciphertext: protectForWindows(portableFormat, signer) };
  } else {
    const passphrase = await passphraseFor({ confirm: true });
    try { stored = await encryptArchive(portableFormat, signer, passphrase, recordLimit); }
    finally { passphrase.fill(0); }
  }
  await writeNewPrivateJson(file, stored);
  return pin(signer);
}

export async function readOperatorIssuer(file) {
  const stored = await readLocalJson(file, 8192);
  let signer;
  if (stored?.format === windowsFormat && process.platform === 'win32') {
    signer = openForWindows(portableFormat, stored.ciphertext);
  } else if (stored?.format === portableFormat) {
    const passphrase = await passphraseFor();
    try { signer = await decryptArchive(portableFormat, stored, passphrase, recordLimit); }
    finally { passphrase.fill(0); }
  }
  if (!isSlug(signer?.id) || !isKey(signer.pub) || signer.signKey?.x !== signer.pub || !isKey(signer.signKey?.d)) {
    throw new ArchiveError('Invalid or unsupported protected operator issuer.');
  }
  return signer;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [action, file, ...args] = process.argv.slice(2);
    if (!file) throw new ArchiveError('Supply an operator issuer file.');
    if (action === 'init' && (args.length === 1 || (args.length === 2 && args[1] === '--portable'))) {
      console.log(JSON.stringify(await createIssuer(file, args[0], args[1] === '--portable')));
    } else if (action === 'pin' && args.length === 0) {
      console.log(JSON.stringify(pin(await readOperatorIssuer(file))));
    } else if (action === 'issue' && (args.length === 2 || args.length === 3)) {
      const [node, role, seconds = '600'] = args;
      console.log(await issueOperatorToken(await readOperatorIssuer(file), node, role, Number(seconds)));
    } else {
      throw new ArchiveError('Use init <file> <issuer-id> [--portable], pin <file>, or issue <file> <node> <role> [seconds].');
    }
  } catch (error) {
    const fileErrors = { EEXIST: 'The issuer file already exists.', ENOENT: 'The issuer file or directory was not found.' };
    console.error(error instanceof ArchiveError ? error.message : fileErrors[error.code] ?? 'The operator credential command failed.');
    process.exitCode = 1;
  }
}

