import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentId, isAgent, isSlug, isUuid } from '../lib/protocol.mjs';
import { AgentClient } from './client.mjs';
import { readIdentityFile } from './identity-backup.mjs';
import { ArchiveError, decryptArchive, encryptArchive, passphraseFor, readLocalJson, writeNewPrivateJson } from './private-archive.mjs';

const format = 'agentnet-conversation-backup/1';
const maxPages = 5;
const pageSize = 50;
const plaintextLimit = 3 * 1024 ** 2;
const archiveLimit = Math.ceil(plaintextLimit * 4 / 3) + 512;

function cursorValue(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function archiveScope(id, peer, cursor) {
  if (!isAgent(id) || !isAgent(peer) || peer === id || !cursorValue(cursor)) {
    throw new ArchiveError('Select a different direct peer and a valid history cursor.');
  }
}

function cardFields(card) {
  if (!card || typeof card !== 'object') return null;
  const { pub, box, home, name, skills, expires, signature } = card;
  return { pub, box, home, name, skills, expires, signature };
}

function textEnvelope(message, owner, peer) {
  const { id, sender, recipient, room, kind, cipher, senderCard, recipientCard, sentAt, receivedAt, state } = message ?? {};
  const outgoing = sender === owner && recipient === peer;
  const timestamp = outgoing ? sentAt : receivedAt;
  if ((!outgoing && !(recipient === owner && sender === peer)) || room !== null || kind !== 'text' ||
      typeof id !== 'string' || id.length !== 83 || !id.startsWith(sender + '.') || !isUuid(id.slice(47)) ||
      !Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > Date.now() + 60_000 ||
      (outgoing && !['ready', 'queued', 'forwarded'].includes(state)) ||
      typeof cipher?.iv !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(cipher.iv) ||
      typeof cipher?.data !== 'string' || !/^[A-Za-z0-9_-]{22,9355}$/.test(cipher.data)) {
    throw new ArchiveError('The node or archive returned an invalid direct text message.');
  }
  return { id, sender, recipient, kind, room, cipher: { iv: cipher.iv, data: cipher.data },
    ...(outgoing ? { recipientCard: cardFields(recipientCard), sentAt, state } : { senderCard: cardFields(senderCard), receivedAt }) };
}

async function openMessages(messages, client, peer, includeContent) {
  const ids = new Set();
  const evidence = [];
  for (const item of messages) {
    const message = textEnvelope(item, client.id, peer);
    if (ids.has(message.id)) throw new ArchiveError('The conversation contains a duplicate message.');
    ids.add(message.id);
    const { id, sender, recipient, sentAt, receivedAt, state } = message;
    const details = { id, sender, recipient, ...(sentAt === undefined ? { receivedAt } : { sentAt, state }) };
    if (sentAt !== undefined && message.recipientCard === null) {
      evidence.push({ ...details, contentUnavailable: 'recipient-key-not-retained' });
      continue;
    }
    let content;
    try { content = await client.open(message); } catch {
      throw new ArchiveError('A conversation message failed authentication with this identity.');
    }
    evidence.push(includeContent ? { ...details, content } : details);
  }
  return evidence;
}

export async function backupConversation(client, { peer, cursor = 0, destination, passphrase }) {
  archiveScope(client.id, peer, cursor);
  if (!isSlug(client.node)) throw new ArchiveError('The node returned an invalid ID.');
  const messages = [];
  let nextCursor = cursor;
  for (let page = 0; page < maxPages && nextCursor !== null; page++) {
    const batch = await client.call('conversation.history', { peer, kinds: ['text'], cursor: nextCursor });
    if (!Array.isArray(batch?.messages) || batch.messages.length > pageSize ||
        (batch.nextCursor !== null && (!cursorValue(batch.nextCursor) || batch.nextCursor <= nextCursor || !batch.messages.length))) {
      throw new ArchiveError('The node returned invalid conversation pagination.');
    }
    messages.push(...batch.messages.map(message => textEnvelope(message, client.id, peer)));
    nextCursor = batch.nextCursor;
  }
  const evidence = await openMessages(messages, client, peer, false);
  const body = { owner: client.id, node: client.node, peer, cursor, nextCursor, exportedAt: Date.now(), messages };
  await writeNewPrivateJson(destination, await encryptArchive(format, body, passphrase, plaintextLimit));
  return { agent: client.id, node: client.node, messages: messages.length, nextCursor,
    unavailable: evidence.filter(item => item.contentUnavailable).length };
}

export async function openConversation(identity, { source, passphrase, includeContent = false }) {
  const body = await decryptArchive(format, await readLocalJson(source, archiveLimit), passphrase, plaintextLimit);
  const owner = agentId(identity.pub);
  if (body?.owner !== owner) throw new ArchiveError('This archive belongs to another agent.');
  archiveScope(owner, body.peer, body.cursor);
  if (!isSlug(body.node) || !cursorValue(body.exportedAt) ||
      (body.nextCursor !== null && (!cursorValue(body.nextCursor) || body.nextCursor <= body.cursor)) ||
      !Array.isArray(body.messages) || body.messages.length > pageSize * maxPages) {
    throw new ArchiveError('Invalid conversation archive contents.');
  }
  const offline = new AgentClient(null, { node: body.node }, identity);
  const messages = await openMessages(body.messages, offline, body.peer, includeContent);
  return { agent: owner, node: body.node, peer: body.peer, exportedAt: body.exportedAt,
    cursor: body.cursor, nextCursor: body.nextCursor, messages };
}

function sourceOrigin(input) {
  const url = new URL(input);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ArchiveError('Use the approved node HTTPS origin or a local loopback node.');
  }
  return url.origin;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let passphrase;
  try {
    const [action, path, peerOrShow, cursor, ...extra] = process.argv.slice(2);
    const identityPath = process.env.AGENT_IDENTITY;
    if (!identityPath || !path || extra.length ||
        (action === 'backup' ? !isAgent(peerOrShow) || (cursor !== undefined && !/^(0|[1-9][0-9]{0,15})$/.test(cursor))
          : action !== 'open' || (peerOrShow && peerOrShow !== '--show-messages') || cursor !== undefined)) {
      throw new ArchiveError('Set AGENT_IDENTITY, then use backup <new-archive> <direct-peer-id> [cursor] or open <archive> [--show-messages].');
    }
    const identity = await readIdentityFile(identityPath);
    passphrase = await passphraseFor({ confirm: action === 'backup' });
    if (action === 'backup') {
      const origin = sourceOrigin(process.env.AGENTNET_URL || 'http://127.0.0.1:8787');
      const client = await AgentClient.connect(origin, identity);
      console.log(JSON.stringify(await backupConversation(client, { peer: peerOrShow, cursor: Number(cursor ?? 0),
        destination: path, passphrase })));
    } else {
      console.log(JSON.stringify(await openConversation(identity, {
        source: path, passphrase, includeContent: peerOrShow === '--show-messages',
      }), null, 2));
    }
  } catch (error) {
    const fileErrors = { EEXIST: 'The destination already exists.', ENOENT: 'The input file or output directory is missing.',
      EACCES: 'The identity or output directory cannot be accessed.', EPERM: 'The filesystem refused private file creation.' };
    console.error(error instanceof ArchiveError ? error.message : fileErrors[error.code] ||
      (Number.isInteger(error.status) ? 'The node rejected the history request (HTTP ' + error.status + ').' : 'Conversation archive operation failed.'));
    process.exitCode = 1;
  } finally {
    passphrase?.fill(0);
  }
}

