import { base64, bytes, decodeText, encodeText, isKey, isSlug, isUuid, sign, verify } from './protocol.mjs';

const format = 'agentnet-operator/1';
const prefix = 'anop1';
const maxLifetime = 15 * 60_000;
const clockTolerance = 5_000;

const actions = {
  audit: 'audit',
  'audit.digest': 'audit',
  policy: 'policy',
  revoke: 'identity',
  maintain: 'maintenance',
  relay: 'maintenance',
  'sync-revocations': 'maintenance',
  'grant-managed': 'managed',
  'revoke-managed-grant': 'managed',
  'contribution.queue': 'contributions',
  'contribution.approved': 'contributions',
  'contribution.read': 'contributions',
  'contribution.applied': 'contributions',
};
export const operatorRoles = Object.freeze([...new Set(Object.values(actions)), 'escrow']);
export const roleForOperatorAction = (value) =>
  typeof value === 'string' && Object.hasOwn(actions, value) ? actions[value] : null;

export function operatorIssuers(setting) {
  if (setting === undefined) return new Map();
  const values = JSON.parse(setting);
  if (!Array.isArray(values) || values.length > 8 || !values.every(entry => isSlug(entry?.id) && isKey(entry.pub) &&
      Array.isArray(entry.roles) && entry.roles.length > 0 && new Set(entry.roles).size === entry.roles.length &&
      entry.roles.every(role => operatorRoles.includes(role))) || new Set(values.map(entry => entry.id)).size !== values.length) {
    throw new Error('Invalid operator issuer configuration');
  }
  return new Map(values.map(({ id, pub, roles }) => [id, { pub, roles }]));
}

export async function issueOperatorToken(signer, audience, role, lifetimeSeconds = 600, now = Date.now()) {
  if (!isSlug(signer?.id) || !isSlug(audience) || !operatorRoles.includes(role) ||
      !Number.isSafeInteger(lifetimeSeconds) || lifetimeSeconds < 1 || lifetimeSeconds * 1000 > maxLifetime) {
    throw new Error('Use a known operator role and a lifetime of 1 to 900 seconds');
  }
  const claims = [signer.id, audience, role, now, now + lifetimeSeconds * 1000, crypto.randomUUID()];
  const signature = await sign(signer, [format, ...claims]);
  return prefix + '.' + base64(encodeText(JSON.stringify(claims))) + '.' + signature;
}

export async function checkOperatorToken(authorization, audience, issuers, now = Date.now()) {
  if (typeof authorization !== 'string' || authorization.length > 600) return null;
  const match = /^Bearer anop1\.([A-Za-z0-9_-]{1,400})\.([A-Za-z0-9_-]{86})$/.exec(authorization);
  if (!match) return null;
  const [, payload, signature] = match;
  let claims;
  try {
    const raw = bytes(payload);
    if (base64(raw) !== payload) return null;
    claims = JSON.parse(decodeText(raw));
    if (!Array.isArray(claims) || claims.length !== 6 || base64(encodeText(JSON.stringify(claims))) !== payload) return null;
  } catch {
    return null;
  }
  const [issuer, target, role, issued, expires, credentialId] = claims;
  if (!isSlug(issuer) || target !== audience || !operatorRoles.includes(role) || !isUuid(credentialId) ||
      !Number.isSafeInteger(issued) || !Number.isSafeInteger(expires) || issued <= 0 || issued > now + clockTolerance ||
      expires <= now || expires <= issued || expires - issued > maxLifetime) return null;
  const trusted = issuers.get(issuer);
  if (!trusted?.roles.includes(role) || !await verify(trusted.pub, signature, [format, ...claims])) return null;
  return { issuer, role, credentialId };
}

