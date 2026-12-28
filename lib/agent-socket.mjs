import { base64, bytes, decodeText, encodeText, isUuid } from './protocol.mjs';

export const socketProtocol = 'agentnet-v1';
export const maxSocketFrame = 32_768;
export const agentSocketProfile = Object.freeze({ endpoint: '/api/agent/socket', subprotocol: socketProtocol,
  actions: Object.freeze(['send', 'inbox', 'ack', 'heartbeat', 'presence.offline', 'socket.subscribe']),
  events:['inbox.available'], lifetimeMs: 45_000, maxRequests: 32 });

export function socketProtocols(opener) {
  return [socketProtocol, 'proof.' + base64(encodeText(JSON.stringify(opener)))];
}

export function socketOpener(header) {
  if (typeof header !== 'string' || header.length > 750) return null;
  const choices = header.split(',').map(item => item.trim());
  if (choices.length !== 2 || !choices.includes(socketProtocol)) return null;
  const encoded = choices.find(item => item !== socketProtocol);
  const match = /^proof\.([A-Za-z0-9_-]+)$/.exec(encoded);
  if (!match) return null;
  try {
    const raw = bytes(match[1]);
    return base64(raw) === match[1] ? JSON.parse(decodeText(raw)) : null;
  } catch { return null; }
}

export function serveAgentSocket(socket, pub, dispatch, release, mailboxHint) {
  const abort = new AbortController();
  let settle;
  const closed = new Promise(resolve => { settle = resolve; });
  let busy = false;
  let done = false;
  let requests = 0;
  let subscribed = false;
  let last = null;
  let watch;
  let watching;
  const expires = setTimeout(() => close(4000, 'Connection lifetime reached'), agentSocketProfile.lifetimeMs);

  function finish() {
    if (done) return;
    done = true;
    clearTimeout(expires);
    clearInterval(watch);
    release();
    abort.abort();
    if (!busy && !watching) settle();
  }

  function close(code, reason) {
    finish();
    if (socket.readyState === 1) {
      try { socket.close(code, reason); } catch { /* The transport already closed. */ }
    }
  }

  socket.addEventListener('close', finish, { once: true });
  socket.addEventListener('error', () => close(4007, 'Transport closed'), { once: true });
  function tick() {
    if (done || busy || watching) return;
    watching = (async()=>{
      try {
        const next = await mailboxHint();
        if (!done && next && next !== last && socket.readyState === 1) {
          if (socket.bufferedAmount > 1_048_576) return close(4008,'Socket response capacity is unavailable');
          socket.send(JSON.stringify({event:'inbox.available'}));
        }
        last = next;
      } catch { close(4003,'Subscription is unavailable'); }
      finally { watching = null; if (done && !busy) settle(); }
    })();
  }
  socket.addEventListener('message', async ({ data }) => {
    if (done) return;
    if (busy || typeof data !== 'string' || data.length > maxSocketFrame || encodeText(data).length > maxSocketFrame) {
      close(4008, 'Invalid or concurrent request');
      return;
    }
    let envelope;
    try { envelope = JSON.parse(data); } catch { /* The shape check below closes the socket. */ }
    if (envelope?.pub !== pub || !isUuid(envelope?.nonce) || typeof envelope?.data !== 'string') {
      close(4008, 'Invalid or mismatched identity');
      return;
    }
    requests++;
    busy = true;
    try {
      const result = await dispatch(envelope, abort.signal);
      if (!done && socket.readyState === 1) {
        const reply = JSON.stringify({ nonce: envelope.nonce, ...result });
        if (socket.bufferedAmount > 1_048_576 || reply.length > 1_048_576) {
          close(4008, 'Socket response capacity is unavailable');
          return;
        }
        socket.send(reply);
        if (!subscribed && result.status === 200 && result.body?.subscribed === true && mailboxHint) {
          subscribed = true;
          watch = setInterval(tick, 1500);
          watch.unref?.();
        }
        if (requests >= agentSocketProfile.maxRequests) close(1000, 'Request limit reached');
      }
    } catch {
      close(4007, 'Transport closed');
    } finally {
      busy = false;
      if (done && !watching) settle();
    }
  });
  return closed;
}

