import { base64, encodeText, isKey, isSlug, sign, verify } from './protocol.mjs';

const pageProfile = 'agentnet-audit-page/1';
const checkpointProfile = 'agentnet-audit-checkpoint/1';
export const auditPageLimit = 100;

export async function auditDigest(node, after, rows) {
  const through = rows.at(-1)?.id ?? after;
  const fields = rows.map(({ id, action, details, created }) => [id, action, details, created]);
  const digest = await crypto.subtle.digest('SHA-256', encodeText(JSON.stringify([pageProfile, node, after, through, fields])));
  return { node, after, through, events: rows.length, hash: base64(digest) };
}

function checkpointFields(checkpoint) {
  const { node, after, through, events, hash, issuer, capturedAt } = checkpoint ?? {};
  if (checkpoint?.format !== checkpointProfile || !isSlug(node) || !isSlug(issuer) || !isKey(hash) ||
      ![after, through, events, capturedAt].every(Number.isSafeInteger) ||
      after < 0 || through < after || events < 0 || events > auditPageLimit || events > through - after ||
      (events === 0 ? through !== after : through <= after) || capturedAt <= 0) return null;
  return [checkpointProfile, node, after, through, events, hash, issuer, capturedAt];
}

export async function signAuditCheckpoint(signer, digest) {
  const { node, after, through, events, hash } = digest;
  const record = { format: checkpointProfile, node, after, through, events, hash, issuer: signer.id, capturedAt: Date.now() };
  const fields = checkpointFields(record);
  if (!fields) throw new Error('Invalid audit digest');
  return { ...record, signature: await sign(signer, fields) };
}

export function verifyAuditCheckpoint(record, publicKey) {
  const fields = record && Object.keys(record).length === 9 ? checkpointFields(record) : null;
  return fields ? verify(publicKey, record.signature, fields) : false;
}

