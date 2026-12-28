import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { SignedFederation, openNodeId } from '../lib/federation.mjs';
import { peerTransport } from '../lib/peer-transport.mjs';
import { isKey } from '../lib/protocol.mjs';
import { readPins } from './verify-node-preflight.mjs';

const seedFile = () => new URL('../deployment/standalone/public-nodes.json', import.meta.url);
const fields = ['node', 'pub', 'url', 'region'];
const matches = (card, pin) => fields.every(field => card?.[field] === pin[field]);

function requireProof(ok, status, reason) {
  if (!ok) throw Object.assign(new Error(reason), {status});
}

async function checkCandidate(pin, seeds) {
  if (!pin || Object.keys(pin).length !== fields.length || !fields.every(key => Object.hasOwn(pin, key)) ||
      !isKey(pin.pub) || pin.node !== await openNodeId(pin.pub) || !seeds.every(seed => pin.region === seed.region)) {
    throw new Error('Supply a public operator pin for the approved seed region');
  }
  const u = new URL(pin.url);
  if (u.protocol !== 'https:' || u.port || u.origin !== pin.url || u.hostname.length > 180 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(u.hostname)) {
    throw new Error('Supply a canonical public HTTPS operator origin');
  }
}

export async function inspectListing(candidate, {seeds, connect = peerTransport()} = {}) {
  seeds ??= await readPins(seedFile());
  if (candidate !== undefined) await checkCandidate(candidate, seeds);
  const settings = {open:true, hosts:[], trustedNodes:[], bootstraps:seeds, mounted:seeds.map(seed => seed.url)};
  const federation = new SignedFederation({connect}, settings, {}, requireProof);
  const observations = await Promise.all(seeds.map(async seed => {
    const nonce = randomUUID();
    const response = await federation.exchange(seed.url, '/api/bootstrap?nonce=' + nonce);
    const cards = await federation.openResponse(response, seed.pub, nonce, 'bootstrap');
    requireProof(Array.isArray(cards) && cards.length <= 25 && cards.some(card => matches(card, seed)), 403,
      'Seed returned an invalid signed directory');
    const operators = [];
    for (const card of cards) {
      // A regional seed can list statically pinned deployments at private mount paths.
      // This diagnostic checks only its own descriptor and the open operator namespace.
      if (!matches(card, seed) && !card?.node?.startsWith?.('op-')) continue;
      requireProof(card?.region === seed.region && await federation.verified(card), 403, 'Invalid or expired directory entry');
      if (card.node === await openNodeId(card.pub)) {
        operators.push(Object.fromEntries(fields.map(field => [field, card[field]])));
      }
    }
    return {seed:seed.node, nonce, response, operators};
  }));
  const report = {checkedAt:new Date().toISOString(), observations};
  if (candidate === undefined) return report;
  const listedBy = observations.filter(o => o.operators.some(card => matches(card, candidate))).map(o => o.seed);
  const candidateReport = {...report, candidate, listedBy};
  if (!listedBy.length) return {...candidateReport, status:'notListed'};
  // Open admission requires an actual DNS proof even if a seed already lists the card.
  if (!await connect.provesDomainKey(new URL(candidate.url).hostname, candidate.pub)) {
    return {...candidateReport, status:'domainProofUnavailable'};
  }
  const challenge = randomUUID();
  const descriptor = await federation.exchange(candidate.url, '/.well-known/agentnet-node?challenge=' + challenge);
  requireProof(matches(descriptor, candidate) && await federation.verified(descriptor, challenge), 403,
    'Candidate failed its fresh signed HTTPS challenge');
  return {...candidateReport, status:'verified', challenge, descriptor};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length > 3) throw new Error('Usage: node scripts/verify-operator-listing.mjs [public-pin.json]');
    const pin = process.argv[2] ? await readPins(process.argv[2]) : undefined;
    const report = await inspectListing(pin);
    console.log(JSON.stringify(report, null, 2));
    if (pin && report.status !== 'verified') process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
