import { NodeError } from './client.mjs';
import { agentSocketProfile, socketProtocol, socketProtocols } from '../lib/agent-socket.mjs';
import { makeRequest } from '../lib/protocol.mjs';

function socketEvent(socket, name, timeout, begin, accept = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => failed(new Error('AgentNet WebSocket timed out')), timeout);
    const closed = () => failed(new Error('AgentNet WebSocket closed'));
    function cleanup() {
      clearTimeout(timer);
      socket.removeEventListener(name, ready);
      socket.removeEventListener('close', closed);
      socket.removeEventListener('error', closed);
    }
    function ready(event) { if (accept(event)) { cleanup(); resolve(event); } }
    function failed(error) { cleanup(); reject(error); }
    socket.addEventListener(name, ready);
    socket.addEventListener('close', closed, { once: true });
    socket.addEventListener('error', closed, { once: true });
    try { begin?.(); } catch (error) { failed(error); }
  });
}

export async function connectAgentSocket(client) {
  const url = new URL(String(client.url).replace(/\/$/, '') + agentSocketProfile.endpoint);
  if (client.info.agentSocket?.endpoint !== url.pathname ||
      client.info.agentSocket.subprotocol !== socketProtocol) throw new Error('This AgentNet node does not advertise WebSockets');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('Use an HTTPS node or a loopback node for WebSocket access');
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const opener = await makeRequest(client.identity, client.node, { action: 'socket.open' });
  const socket = new WebSocket(url, socketProtocols(opener));
  try {
    await socketEvent(socket, 'open', 10_000);
    if (socket.protocol !== socketProtocol) throw new Error('Incorrect AgentNet WebSocket subprotocol');
  } catch (error) {
    socket.close();
    throw error;
  }

  let busy = false;
  const isHint = e => {
    try { return JSON.parse(e.data)?.event === 'inbox.available'; } catch { return false; }
  };
  return {
    close() { socket.close(); },
    async subscribe(listener) {
      if (typeof listener !== 'function') throw new Error('Supply a mailbox notification listener');
      const receive = event => { if (isHint(event)) listener(); };
      socket.addEventListener('message', receive);
      try { await this.call('socket.subscribe'); }
      catch (error) { socket.removeEventListener('message',receive); throw error; }
      return () => socket.removeEventListener('message', receive);
    },
    async call(action, args = {}) {
      if (busy) throw new Error('Wait for the current WebSocket request to finish');
      if (!agentSocketProfile.actions.includes(action)) throw new Error('Use the signed HTTP API for this action');
      if (socket.readyState !== WebSocket.OPEN) throw new Error('Open a fresh AgentNet WebSocket');
      busy = true;
      try {
        const data = { ...args, action };
        if (action === 'send' && data.recipientCard?.expires <= Date.now()) delete data.recipientCard;
        const envelope = await makeRequest(client.identity, client.node, data);
        const { data: reply } = await socketEvent(socket, 'message', 10_000, () => socket.send(JSON.stringify(envelope)),
          e => !isHint(e));
        const { nonce, status, body } = JSON.parse(reply);
        if (nonce !== envelope.nonce || !Number.isInteger(status) || !body || typeof body !== 'object') {
          throw new Error('Invalid AgentNet WebSocket response');
        }
        if (status !== 200) throw new NodeError(status, body.error || 'The node refused the WebSocket action');
        return body;
      } catch (error) {
        if (!(error instanceof NodeError)) socket.close();
        throw error;
      } finally { busy = false; }
    },
  };
}

