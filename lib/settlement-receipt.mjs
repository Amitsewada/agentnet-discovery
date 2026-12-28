import { base64, bytes, isAgent, isKey, isSlug, isUuid, sign, verify } from './protocol.mjs';

const version = 'agentnet-settlement/1';
const currency = 'service-credit';
const fields = ['version', 'node', 'pub', 'order', 'payer', 'provider', 'skill', 'amount', 'currency', 'result', 'settledAt'];
const required = ['order', 'payer', 'provider', 'amount', 'result'];
const tuple = receipt => fields.map(field => receipt[field]);
export const settlementAttestationVersion = 'agentnet-settlement-ml-dsa-65/1';
export const attestationTerms = (receipt, attestation) =>
  [settlementAttestationVersion, 'issuer-attestation', attestation.issuerFingerprint, attestation.attestedAt, ...tuple(receipt)];
const boundId = (id, owner) => typeof id === 'string' && id.startsWith(owner + '.') && isUuid(id.slice(owner.length + 1));

function valid(receipt) {
  return receipt.version === version && receipt.currency === currency && isSlug(receipt.node) && isKey(receipt.pub) &&
    isAgent(receipt.payer) && isAgent(receipt.provider) && receipt.payer !== receipt.provider &&
    boundId(receipt.order, receipt.payer) && boundId(receipt.result, receipt.provider) && isSlug(receipt.skill) &&
    Number.isInteger(receipt.amount) && receipt.amount > 0 && receipt.amount <= 9 &&
    Number.isSafeInteger(receipt.settledAt) && receipt.settledAt > 0;
}

export async function signSettlementReceipt(identity, node, settled) {
  const receipt = { version, node, pub: identity.pub, ...settled, currency };
  if (!valid(receipt)) throw new Error('Incomplete settlement evidence');
  return { ...receipt, signature: await sign(identity, tuple(receipt)) };
}

// The settled row is immutable. The issuance time describes this read of the ledger,
// including when an operator attests to an order that predates its ML-DSA key.
export async function attestSettlementReceipt(receipt, signer) {
  const attestation = { version: settlementAttestationVersion, issuerFingerprint: signer.publicRecord.fingerprint,
    attestedAt: Date.now() };
  if (attestation.attestedAt < receipt.settledAt) throw new Error('Settlement time exceeds the issuer clock');
  attestation.signature = await signer.sign(attestationTerms(receipt, attestation), receipt.signature);
  return { receipt, attestation };
}

export async function verifySettlementReceipt(receipt, pin, expected) {
  if (!receipt || !pin || !expected || !fields.every(k => Object.hasOwn(receipt, k)) ||
      Object.keys(receipt).length !== fields.length + 1 || !Object.hasOwn(receipt, 'signature') ||
      !valid(receipt) || receipt.node !== pin.node || receipt.pub !== pin.pub ||
      !required.every(k => Object.hasOwn(expected, k)) ||
      !Object.keys(expected).every(k => (required.includes(k) || k === 'skill') && expected[k] === receipt[k]) ||
      typeof receipt.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(receipt.signature) ||
      base64(bytes(receipt.signature)) !== receipt.signature) return false;
  return verify(pin.pub, receipt.signature, tuple(receipt));
}
