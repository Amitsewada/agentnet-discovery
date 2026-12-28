import {isDeepStrictEqual} from 'node:util';
import {openNodeId} from '../../lib/federation.mjs';
import {isKey,isSlug} from '../../lib/protocol.mjs';
import {verifyQuantumSettlementReceipt} from '../../lib/quantum-settlement-verifier.mjs';
import {verifySettlementReceipt} from '../../lib/settlement-receipt.mjs';
import {inspectListing} from '../../scripts/verify-operator-listing.mjs';

function origin(value) {
  let u;
  try { u = new URL(value); } catch { throw Error('Invalid operator origin'); }
  if (u.protocol !== 'https:' || u.port || u.origin !== value || value.length > 180 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(u.hostname))
    throw Error('Use a canonical HTTPS origin on a public domain');
  return u;
}

// Approval is explicit. A directory response never adds a trusted seed.
export async function validateSeeds(address, region, pins, candidate) {
  origin(address);
  if (region !== 'EU' || !Array.isArray(pins) || !pins.length || pins.length > 3)
    throw Error('Choose one to three approved EU discovery nodes');
  const entries = candidate ? [...pins,candidate] : pins;
  for (const pin of entries) {
    if (!pin || Object.keys(pin).sort().join() !== 'node,pub,region,url' || !isSlug(pin.node) ||
        !isKey(pin.pub) || pin.region !== region || (pin.node.startsWith('op-') && pin.node !== await openNodeId(pin.pub)))
      throw Error('Invalid public discovery pin');
    origin(pin.url);
  }
  if (pins.some(pin => pin.url === address) ||
      ['node','pub','url'].some(k => new Set(entries.map(pin=>pin[k])).size !== entries.length) ||
      (candidate && (candidate.url !== address || candidate.node !== await openNodeId(candidate.pub))))
    throw Error('Conflicting operator or discovery identities');
  return pins;
}

// Each observation requires its own signed listing, DNS binding and fresh HTTPS proof.
// Keep failure results visible even when a second approved directory succeeds.
export async function joinStatus(candidate, pins) {
  await validateSeeds(candidate?.url,candidate?.region,pins,candidate);
  const checks = await Promise.all(pins.map(async seed => {
    try {
      const report = await inspectListing(candidate,{seeds:[seed]});
      return {seed:seed.node,status:report.status};
    } catch (error) {
      return {seed:seed.node,status:'unverified',...(Number.isInteger(error.status) && {http:error.status})};
    }
  }));
  const verified = checks.filter(row=>row.status==='verified').length;
  return {checkedAt:new Date().toISOString(),node:candidate.node,checks,
    status:verified===pins.length?'verified':verified?'partial':'unverified'};
}

export async function verifyPair(buyer, seller, issuer, expected) {
  const a = buyer?.receipt ?? buyer, b = seller?.receipt ?? seller;
  if (!expected?.skill || !isDeepStrictEqual(a,b) || !await verifySettlementReceipt(a,issuer,expected))
    throw Error('Receipts differ or fail issuer and order verification');
  const strict = ['pqFingerprint','issuerPublic'].some(k=>Object.hasOwn(issuer,k)) ||
    [buyer,seller].some(proof=>Object.hasOwn(proof,'attestation'));
  if (strict) {
    for (const proof of [buyer,seller]) {
      if (!await verifyQuantumSettlementReceipt(proof,issuer,expected,issuer.issuerPublic))
        throw Error('Both receipts require valid ML-DSA-65 attestations and an approved issuer pin');
    }
  }
  return {verified:true,node:a.node,skill:a.skill,currency:a.currency,amount:a.amount,
    signatures:strict ? ['Ed25519','ML-DSA-65'] : ['Ed25519'],
    scope:'Matching issuer-signed credit receipts only'};
}
