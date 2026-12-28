import { attestationTerms, settlementAttestationVersion, verifySettlementReceipt } from './settlement-receipt.mjs';
import { verifyNodePqSignature } from './node-pq-auth.mjs';

/** The caller supplies the trusted classical node pin and the separately approved ML-DSA key. */
export async function verifyQuantumSettlementReceipt(document, pin, expected, issuerPublic) {
  const receipt = document?.receipt, attestation = document?.attestation;
  if (!receipt || !attestation || Object.keys(document).length !== 2 ||
      !['version','issuerFingerprint','attestedAt','signature'].every(k => Object.hasOwn(attestation,k)) ||
      Object.keys(attestation).length !== 4 || attestation.version !== settlementAttestationVersion ||
      typeof pin?.pqFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(pin.pqFingerprint) ||
      pin.pqFingerprint !== attestation.issuerFingerprint || issuerPublic?.fingerprint !== pin.pqFingerprint ||
      !Number.isSafeInteger(attestation.attestedAt) || attestation.attestedAt < receipt.settledAt ||
      attestation.attestedAt > Date.now() + 60_000 || !await verifySettlementReceipt(receipt, pin, expected)) return false;
  try {
    return await verifyNodePqSignature(issuerPublic, attestationTerms(receipt, attestation),
      receipt.signature, attestation.signature);
  } catch { return false; }
}
