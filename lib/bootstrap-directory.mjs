import { readFile } from 'node:fs/promises';
import { isKey, isSlug } from './protocol.mjs';

// Only public pins explicitly selected by this operator are published.
export async function readBootstrapDirectory(file) {
  if (!file) return null;
  const pins = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(pins) || pins.length < 1 || pins.length > 24) throw new Error('Invalid public node directory');
  for (const pin of pins) {
    if (!pin || Object.keys(pin).sort().join(',') !== 'node,pub,region,url' ||
        !isSlug(pin.node) || !isKey(pin.pub) || !/^[A-Z0-9-]{2,20}$/.test(pin.region) ||
        typeof pin.url !== 'string' || !/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}(?:\/[a-z0-9-]{1,63})?$/.test(pin.url)) {
      throw new Error('Invalid public node pin');
    }
  }
  for (const field of ['node', 'pub', 'url']) {
    if (new Set(pins.map(pin => pin[field])).size !== pins.length) throw new Error('Duplicate public node pin');
  }
  const body = JSON.stringify(pins);
  return request => {
    if (new URL(request.url).pathname !== '/.well-known/agentnet/nodes.json') return null;
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, {status: 405, headers: {allow: 'GET, HEAD'}});
    return new Response(request.method === 'GET' ? body : null, {headers: {
      'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=60',
      'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff',
    }});
  };
}
