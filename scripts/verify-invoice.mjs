import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentClient } from '../agents/client.mjs';

// A separate operator can run the invoice provider. The requester takes a node and skill, never a provider ID.
const [origin, providerHome, ...extra] = process.argv.slice(2);
const remoteOnly = providerHome === '--remote';
if (extra.length || (providerHome?.startsWith('-') && !remoteOnly)) {
  throw new Error('Supply the requester origin and optionally a provider node ID or --remote.');
}
const url = new URL(origin);
if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && !/^\/[a-z0-9][a-z0-9-]{0,62}$/.test(url.pathname)) ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
  throw new Error('Supply an HTTPS node origin or loopback HTTP origin.');
}
const base = url.href.replace(/\/$/, '');
const client = await AgentClient.connect(base);
assert.equal(client.info.taskGrantsRequired, true);
const skill = 'invoice-total';
const task = crypto.randomUUID();
const request = crypto.randomUUID();

async function waitFor(operation, label) {
  const deadline = Date.now() + 35_000;
  do {
    const value = await operation();
    if (value) return value;
    await delay(450);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}

await client.register('Invoice acceptance requester', ['coordination'], process.env.ENROLLMENT_KEY);
try {
  const filters = { skill, exclude: client.id, route: 'tasks', onlineOnly: true, limit: 1 };
  const peer = await waitFor(async () => {
    if (!remoteOnly) return (await client.discover({ ...filters, home: providerHome || client.node })).agents[0];
    const { peers } = await client.call('network.peers');
    for (const node of peers) {
      if (node.id === client.node || !node.directory || !node.messages || node.region === 'UNSPECIFIED') continue;
      const [candidate] = (await client.discover({ ...filters, home: node.id, region: node.region })).agents;
      if (candidate) return candidate;
    }
  }, remoteOnly ? 'a specialist on an approved remote node' : 'an available invoice specialist');
  const home = peer.card.home;
  if (remoteOnly) assert.notEqual(home, client.node);

  async function receive(kind, select, label) {
    return waitFor(async () => {
      const { messages } = await client.inbox({ from: peer.id, kinds: [kind], waitMs: 2000 });
      for (const message of messages) {
        if (message.sender !== peer.id || message.senderCard?.home !== home || message.kind !== kind) continue;
        const payload = await client.open(message);
        const selected = select(payload);
        await client.call('ack', { id: message.id });
        if (selected) return { value: selected, messageId: message.id };
      }
    }, label);
  }

  const sent = await client.send(peer.card, 'text', { text: JSON.stringify({ type: 'permission.request/1', request, skill }) });
  assert.ok(['ready', 'forwarded', 'queued'].includes(sent.state), 'Permission request was refused');
  const { value: grant } = await receive('text', (content) => {
    let reply;
    try { reply = JSON.parse(content.text); } catch { return null; }
    return reply?.type === 'permission.granted/1' && reply.request === request && reply.skill === skill && reply.grant;
  }, 'the correlated permission grant');
  const input = { csv: 'item,quantity,unit_price\n"hélice, pro",2,12.50\nTape,3,1.75\n' };
  const offer = await client.prepare(peer.card, 'task.offer', { task, skill, price: 0, input }, null, null, grant);
  const delivery = await client.call('send', offer);
  assert.ok(['ready', 'forwarded', 'queued'].includes(delivery.state), 'Authorized offer was refused');
  const { value: result, messageId: resultId } = await receive('task.result', (content) => content.task === task && content.skill === skill && content.result,
    'the signed invoice result');
  assert.deepEqual(result, { rows: 2, totalCents: 3025 });
  console.log(JSON.stringify({ origin: base, requesterHome: client.node, providerHome: peer.card.home,
    requester: client.id, provider: peer.id, crossNode: client.node !== home, offer: offer.id, skill, task, resultId,
    grantNegotiated: true, verified: true,
    result, serviceCredits: 0, finished: new Date().toISOString() }));
} finally {
  await client.call('presence.offline');
}
