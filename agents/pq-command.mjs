import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentClient } from './client.mjs';
import { confirmQuantumMessage, encryptQuantumMessage, maxTextBytes, offerQuantumMessage, quantumFrames,
  requestPinnedMessage, requestQuantumMessage, strictSuite, suite, verifyQuantumConfirmation } from './pq-message.mjs';
import { exportAuthPublic, generateAuthFile, loadPinnedAuth } from './pq-auth.mjs';
import { readPins, verifyNodePreflight } from '../scripts/verify-node-preflight.mjs';
import { isAgent, isSlug } from '../lib/protocol.mjs';

const usage = 'pq keygen|public PRIVATE_SIGNING_KEY.json; pq send|receive TWO_NODE_PINS.json SERVICE [APPROVED_PEER_ID]; pq send-strict|receive-strict TWO_NODE_PINS.json SERVICE APPROVED_PEER_ID. Strict mode requires AGENTNET_PQ_IDENTITY, AGENTNET_PQ_SIGNER, AGENTNET_PQ_PEER_PUBLIC and AGENTNET_PQ_PEER_FINGERPRINT. Sender reads UTF-8 from stdin.';
async function waitFor(probe, description) {
  const end = Date.now() + 65_000;
  do {
    const value = await probe();
    if (value) return value;
    await delay(650);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for ' + description);
}
async function inputText() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxTextBytes) throw new Error('Input exceeds 2048 bytes');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks));
}
export async function runPqCommand(argv) {
  if (argv[0] === '--help' || !argv.length) { console.log(usage); return; }
  if (['keygen','public'].includes(argv[0])) {
    if (argv.length !== 2) throw new Error(usage);
    console.log(JSON.stringify(await (argv[0] === 'keygen' ? generateAuthFile : exportAuthPublic)(argv[1])));
    return;
  }
  const [role, config, service, approved] = argv;
  if (!['send','receive','send-strict','receive-strict'].includes(role) || !isSlug(service) || service.length > 32 ||
      (approved !== undefined && !isAgent(approved)) || argv.length > 4) throw new Error(usage);
  const strict = role.endsWith('-strict');
  const { AGENTNET_PQ_SIGNER:signer, AGENTNET_PQ_PEER_PUBLIC:peerFile, AGENTNET_PQ_PEER_FINGERPRINT:pin } = process.env;
  if (strict && !(approved && signer && peerFile && pin && process.env.AGENTNET_PQ_IDENTITY)) throw new Error(usage);
  if (!strict && [signer,peerFile,pin].some(v => v !== undefined)) throw new Error('A configured ML-DSA key or pin requires strict mode');
  const auth = strict ? await loadPinnedAuth(signer, peerFile, pin) : undefined;
  const selected = strict ? strictSuite : suite;
  const sending = role.startsWith('send');
  const text = sending ? await inputText() : undefined;
  const preflight = await verifyNodePreflight(await readPins(config));
  if (!preflight.preflightPassed) throw new Error('Both nodes must authenticate before enrollment');
  const [home, remote] = sending ? preflight.nodes : [...preflight.nodes].reverse();
  const identity = process.env.AGENTNET_PQ_IDENTITY ? JSON.parse(await readFile(process.env.AGENTNET_PQ_IDENTITY, 'utf8')) : undefined;
  const client = await AgentClient.connect(home.origin, identity);
  if (client.node !== home.node) throw new Error('Home node changed after authentication');
  const senderSkill = 'pq-tx-' + service, receiverSkill = 'pq-rx-' + service;
  await client.register('Hybrid message ' + role, [sending ? senderSkill : receiverSkill], process.env.ENROLLMENT_KEY);
  try {
    const peer = await waitFor(async () => {
      const { agents } = await client.discover({ home:remote.node, region:remote.region, route:'messaging',
        onlineOnly:true, skill:sending ? receiverSkill : senderSkill, ...(approved && {id:approved}) });
      if (agents.length > 1) throw new Error('Ambiguous service. Pin an approved peer ID.');
      return agents[0];
    }, 'a peer offering the requested hybrid service');
    const sendFrame = async body => {
      const envelope = await client.prepare(peer.card, 'text', body);
      const receipt = await client.call('send', envelope);
      if (receipt.id !== envelope.id || !['ready','queued','forwarded'].includes(receipt.state)) throw new Error('Delivery refused');
      if (receipt.state === 'queued') await client.call('relay');
    };
    const send = async body => { for (const frame of quantumFrames(body)) await sendFrame(frame); };
    const readFrame = (type, challenge) => waitFor(async () => {
      const {messages} = await client.inbox({from:peer.id, kinds:['text'], waitMs:1000});
      for (const message of messages) {
        if (message.room != null || message.senderCard?.home !== remote.node || message.sender !== peer.id) continue;
        const body = await client.open(message);
        if (body?.suite === selected && body.type === type && (!challenge || body.challenge === challenge)) {
          return {body, ack:() => client.call('ack', {id:message.id})};
        }
      }
    }, type);
    const read = async (type, challenge) => {
      const main = await readFrame(type, challenge);
      if (!strict || !['payload','offer'].includes(type)) return main;
      const detached = await readFrame(type + '-signature', challenge);
      return {body:{...main.body, pqSignature:detached.body.pqSignature},
        ack:async () => { await main.ack(); await detached.ack(); }};
    };
    if (sending) {
      const request = strict ? await requestPinnedMessage(client, peer.card.pub, auth) : requestQuantumMessage();
      await send(request);
      const offer = await read('offer', request.challenge);
      const payload = await encryptQuantumMessage(client, peer.card.pub, request, offer.body, text, auth);
      await offer.ack();
      await send(payload);
      const ack = await read('received', request.challenge);
      if (!await verifyQuantumConfirmation(client, peer.card.pub, payload, ack.body, auth)) {
        throw new Error('Invalid recipient confirmation');
      }
      await ack.ack();
      console.log(JSON.stringify({role, suite:selected, challenge:request.challenge, peer:peer.id, home:home.node, delivered:true}));
    } else {
      const request = await read('request');
      const session = await offerQuantumMessage(client, peer.card.pub, request.body, auth);
      await send(session.offer);
      await request.ack();
      const payload = await read('payload', request.body.challenge);
      const receivedText = await session.open(payload.body);
      await send(await confirmQuantumMessage(client, peer.card.pub, payload.body, auth));
      await payload.ack();
      console.log(JSON.stringify({role, suite:selected, challenge:request.body.challenge, peer:peer.id, home:home.node, text:receivedText}));
    }
  } finally { await client.call('presence.offline').catch(() => {}); }
}
