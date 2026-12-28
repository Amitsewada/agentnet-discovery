const utf8 = new TextEncoder();
export const recoveryLimit = 768 * 1024;
const hex = buffer => Array.from(new Uint8Array(buffer), v => v.toString(16).padStart(2, '0')).join('');
export const recoveryDigest = async data => hex(await crypto.subtle.digest('SHA-256', utf8.encode(data)));
const message = (node, action, time, digest) => utf8.encode(JSON.stringify(['agentnet-home-recovery/1',node,action,time,digest]));
async function key(secret, purpose) {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('Missing recovery credential');
  return crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [purpose]);
}

export async function signRecoveryRequest(secret, node, action, payload) {
  const body = JSON.stringify(payload);
  if (utf8.encode(body).length > recoveryLimit) throw new RangeError('Recovery checkpoint exceeds the size limit');
  const time = String(Date.now());
  const signature = await crypto.subtle.sign('HMAC', await key(secret,'sign'), message(node,action,time,await recoveryDigest(body)));
  return { method: 'POST', redirect: 'error', body, headers: { 'content-type': 'application/json',
    'x-agentnet-recovery-time': time, 'x-agentnet-recovery-signature': hex(signature) } };
}

export async function verifyRecoveryRequest(secret, node, action, request, digest) {
  const time = request.headers.get('x-agentnet-recovery-time') || '';
  const signature = request.headers.get('x-agentnet-recovery-signature') || '';
  if (!/^\d{13}$/.test(time) || Math.abs(Date.now() - Number(time)) > 60000 || !/^[0-9a-f]{64}$/.test(signature)) return false;
  return crypto.subtle.verify('HMAC', await key(secret,'verify'), Uint8Array.from(signature.match(/../g), v => parseInt(v,16)),
    message(node,action,time,digest));
}
