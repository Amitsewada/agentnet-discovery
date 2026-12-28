import { createHash, createPublicKey } from 'node:crypto';
export function validateIssuerRecord(issuer,merchant) {
  if (!issuer || !merchant || !['node','url','pub','region'].every(k=>issuer[k] === merchant[k]) ||
      issuer.issuerPublic?.format !== 'agentnet-ml-dsa-65/1' || !/^[a-f0-9]{64}$/.test(issuer.pqFingerprint) ||
      issuer.issuerPublic.fingerprint !== issuer.pqFingerprint || typeof issuer.issuerPublic.spki !== 'string') {
    throw new Error('Expected a separately approved quantum issuer pin for this merchant');
  }
  const raw = Buffer.from(issuer.issuerPublic.spki,'base64url');
  if (raw.length !== 1974 || raw.toString('base64url') !== issuer.issuerPublic.spki ||
      createHash('sha256').update(raw).digest('hex') !== issuer.pqFingerprint ||
      createPublicKey({format:'der',type:'spki',key:raw}).asymmetricKeyType !== 'ml-dsa-65') {
    throw new Error('Invalid quantum issuer public key');
  }
}
