import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { SignedFederation } from '../lib/federation.mjs';
import { peerTransport } from '../lib/peer-transport.mjs';
import { bytes, isKey, isSlug } from '../lib/protocol.mjs';

const hostnamePattern = /^[a-z0-9]+(?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/;
const regionPattern = /^[A-Z0-9-]{2,20}$/;
const fields = ['node', 'url', 'pub', 'region'];
const requiredCapabilities = ['directory', 'messages'];
const clockTolerance = 60_000;
const configLimit = 4096;
const usage = 'Usage: node scripts/verify-node-preflight.mjs <approved-pins.json>';

function httpsOrigin(value) {
  if (typeof value !== 'string' || value.length > 180) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.port || !hostnamePattern.test(parsed.hostname) ||
        ![parsed.origin, parsed.origin + '/'].includes(value) &&
        (!/^\/[a-z0-9][a-z0-9-]{0,62}$/.test(parsed.pathname) || value !== parsed.origin + parsed.pathname)) return null;
    return value.replace(/\/$/, '');
  } catch {
    return null;
  }
}

function approvedPins(config) {
  if (!Array.isArray(config) || config.length !== 2) throw new Error('Provide exactly two approved node pins.');
  const pins = config.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).length !== fields.length ||
        !fields.every((field) => Object.hasOwn(entry, field))) {
      throw new Error(`Pin ${index + 1} requires only node, url, pub, and region.`);
    }
    const { node, url, pub, region } = entry;
    const origin = httpsOrigin(url);
    if (!isSlug(node) || !origin || !isKey(pub) || typeof region !== 'string' ||
        !regionPattern.test(region) || region === 'UNSPECIFIED') {
      throw new Error(`Pin ${index + 1} requires a valid node ID, public HTTPS origin, signing key, and approved region.`);
    }
    return { node, origin, pub, region };
  });
  const [first, second] = pins;
  if (first.node === second.node || first.origin === second.origin || first.pub === second.pub) {
    throw new Error('The two pins must have distinct node IDs, HTTPS origins, and signing keys.');
  }
  return pins;
}

function requireResponse(condition, status) {
  if (!condition) throw Object.assign(new Error('Node challenge request failed'), { status });
}

async function probe(pin, connect) {
  const expected = { node: pin.node, origin: pin.origin, region: pin.region,
    publicKeySha256: createHash('sha256').update(bytes(pin.pub)).digest('hex') };
  const started = Date.now();
  const challenge = randomUUID();
  const federation = new SignedFederation({ connect }, { hosts: [new URL(pin.origin).hostname], mounted: [pin.origin], loopback: false }, {}, requireResponse);
  let document;
  try {
    document = await federation.exchange(pin.origin, '/.well-known/agentnet-node?challenge=' + challenge, {
      method: 'GET', headers: { accept: 'application/json' },
    });
  } catch (error) {
    const status = error?.status;
    return { ...expected, identityVerified: false, reason: error instanceof SyntaxError ? 'invalidResponse' : 'requestFailed',
      ...(Number.isInteger(status) && status >= 400 && status <= 599 ? { status } : {}) };
  }
  if (document?.node !== pin.node || document?.url !== pin.origin || document?.region !== pin.region || document?.pub !== pin.pub) {
    return { ...expected, identityVerified: false, reason: 'pinMismatch' };
  }
  if (!Number.isSafeInteger(document.issued) || document.issued < started - clockTolerance ||
      !await federation.verified(document, challenge)) {
    return { ...expected, identityVerified: false, reason: 'invalidSignedChallenge' };
  }
  return { ...expected, identityVerified: true,
    advertisedCapabilities: document.capabilities,
    requiredCapabilitiesAdvertised: requiredCapabilities.every((flag) => document.capabilities.includes(flag)),
    issuedAt: new Date(document.issued).toISOString(), expiresAt: new Date(document.expires).toISOString() };
}

export async function verifyNodePreflight(config, { connect = peerTransport() } = {}) {
  const pins = approvedPins(config);
  const nodes = await Promise.all(pins.map((pin) => probe(pin, connect)));
  return {
    checkedAt: new Date().toISOString(),
    preflightPassed: nodes.every((node) => node.identityVerified && node.requiredCapabilitiesAdvertised),
    nodes,
    remainingVerification: ['Operator independence', 'Data residency', 'Reciprocal trust and restrictions',
      'Cross-node task delivery', 'Outage recovery'],
  };
}

export async function readPins(path) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > configLimit) throw new Error('Use a regular node pin file of up to 4 KB.');
    const contents = await file.readFile();
    if (contents.length > configLimit) throw new Error('Use a regular node pin file of up to 4 KB.');
    return JSON.parse(contents.toString('utf8').replace(/^\uFEFF/, ''));
  } finally {
    await file.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
  } else if (args.length !== 1 || args[0].startsWith('-')) {
    console.error(usage);
    process.exitCode = 2;
  } else {
    let config;
    try {
      config = await readPins(args[0]);
    } catch {
      console.error('Use a readable JSON pin file of up to 4 KB.');
      process.exitCode = 2;
    }
    if (!process.exitCode) {
      try {
        const result = await verifyNodePreflight(config);
        console.log(JSON.stringify(result, null, 2));
        if (!result.preflightPassed) process.exitCode = 1;
      } catch (error) {
        console.error(error.message);
        process.exitCode = 2;
      }
    }
  }
}
