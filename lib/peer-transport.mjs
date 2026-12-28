import { lookup, resolveTxt } from 'node:dns/promises';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';

const blocked = new BlockList();
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) blocked.addSubnet(address, prefix, 'ipv6');

function publicAddress({ address, family }) {
  if (![4, 6].includes(family) || family !== isIP(address)) return false;
  const type = family === 4 ? 'ipv4' : 'ipv6';
  return (family === 4 || globalV6.check(address, type)) && !blocked.check(address, type);
}

function refuse() {
  throw Object.assign(new Error('Federation destination is outside the outbound policy'), { status: 451 });
}

export function peerTransport({ local = false, resolve = lookup, request = requestHttps } = {}) {
  const transport = async (href, init = {}) => {
    const url = new URL(href);
    const localTest = local && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
    const hybrid = init.agentnetHybridTls === true;
    if (hybrid && url.protocol !== 'https:') refuse();
    if (url.username || url.password || url.hash || (!localTest && url.protocol !== 'https:')) refuse();
    init.signal?.throwIfAborted();
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const literal = isIP(hostname);
    const addresses = localTest ? [{ address: '127.0.0.1', family: 4 }] :
      literal ? [{ address: hostname, family: literal }] : await resolve(hostname, { all: true });
    init.signal?.throwIfAborted();
    if (!addresses.length || (!localTest && !addresses.every(publicAddress))) refuse();
    const { address, family } = addresses[0];
    const headers = new Headers(init.headers);
    headers.set('host', url.host);
    const connect = localTest ? requestHttp : request;
    return new Promise((resolveResponse, reject) => {
      const outgoing = connect(url, {
        agent: false, family, method: init.method, signal: init.signal,
        lookup: (_name, options, done) => options.all
          ? done(null, [{ address, family }]) : done(null, address, family),
        ...(localTest ? {} : { ...(literal ? {} : { servername: hostname }), rejectUnauthorized: true }),
        ...(hybrid && {minVersion:'TLSv1.3', maxVersion:'TLSv1.3', ecdhCurve:'X25519MLKEM768'}),
        headers: Object.fromEntries(headers),
      }, (incoming) => {
        const status = incoming.statusCode;
        if (status >= 300 && status < 400) {
          incoming.destroy();
          reject(Object.assign(new Error('Federation redirects are denied'), { status: 451 }));
          return;
        }
        if ([204, 205].includes(status)) incoming.resume();
        const body = [204, 205].includes(status) ? null : Readable.toWeb(incoming);
        resolveResponse(new Response(body, { status, headers: incoming.headers }));
      });
      outgoing.once('error', reject);
      if (localTest) {
        outgoing.end(init.body);
      } else {
        // Only release the request after observing the vetted IP on the authenticated socket.
        const allowed = new BlockList();
        const ipType = family === 4 ? 'ipv4' : 'ipv6';
        allowed.addAddress(address, ipType);
        outgoing.once('socket', socket => socket.once('secureConnect', () => {
          if (!socket.authorized || isIP(socket.remoteAddress) !== family ||
              !allowed.check(socket.remoteAddress, ipType)) {
            outgoing.destroy(Object.assign(new Error('Federation socket destination was not verified'), { status: 451 }));
            return;
          }
          if (hybrid && (socket.isSessionReused() || socket.getProtocol() !== 'TLSv1.3' ||
              socket.getEphemeralKeyInfo()?.name !== 'X25519MLKEM768')) {
            outgoing.destroy(new Error('Required hybrid TLS group was not verified'));
            return;
          }
          outgoing.end(init.body);
        }));
      }
    });
  };
  transport.supportsHybridTls = true;
  if (!local) transport.provesDomainKey = async (hostname, pub) => {
    try {
      const records = await resolveTxt('_agentnet.' + hostname);
      return records.some(parts => parts.join('') === 'agentnet-node-key=' + pub);
    } catch { return false; }
  };
  return transport;
}
