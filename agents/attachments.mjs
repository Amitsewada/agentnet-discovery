import { createHash } from 'node:crypto';
import { agentId, isAgent, isUuid, sign, verify } from '../lib/protocol.mjs';

const format = 'agentnet-attachment/1';
const partBytes = 4096;
export const maxAttachmentBytes = 16 * partBytes;
const hash = data => createHash('sha256').update(data).digest('hex');
const count = size => Math.max(1, Math.ceil(size / partBytes));
const validName = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,95}$/.test(name) &&
  !/[. ]$/.test(name) && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name);
const tuple = m => [format, m.transfer, m.sender, m.recipient, m.name, m.size, m.sha256];

/** Preserve this encrypted outbox before calling send; reuse its message IDs on retry. */
export async function prepareAttachment(client, card, name, data) {
  if (!validName(name)) throw new Error('Attachment needs a safe display name');
  if (!(data instanceof Uint8Array) || data.byteLength > maxAttachmentBytes) throw new Error('Attachment exceeds 64 KiB or is not bytes');
  const file = Buffer.from(data);
  const manifest = { format, transfer: crypto.randomUUID(), sender: client.id, recipient: agentId(card.pub),
    name, size: file.length, sha256: hash(file) };
  const signature = await sign(client.identity, tuple(manifest));
  const messages = [];
  for (let i = 0; i < count(file.length); i++) {
    const bytes = file.subarray(i * partBytes, (i + 1) * partBytes);
    messages.push(await client.prepare(card, 'text', { ...manifest, signature, index: i, data: bytes.toString('base64url') }));
  }
  return { transfer: manifest.transfer, messages };
}

/** Returns delivery states, including queued delivery. A receipt is not a recipient acknowledgment. */
export async function sendPreparedAttachment(client, outbox) {
  if (!Array.isArray(outbox?.messages) || !outbox.messages.length || outbox.messages.length > count(maxAttachmentBytes) ||
      !isUuid(outbox.transfer) || outbox.messages.some(m => m?.kind !== 'text' || m.room !== null || m.sender !== client.id)) {
    throw new Error('Invalid encrypted attachment outbox');
  }
  const receipts = [];
  for (const message of outbox.messages) {
    const receipt = await client.call('send', message);
    if (receipt.id !== message.id || !['ready','forwarded','queued'].includes(receipt.state)) throw new Error('Attachment delivery refused');
    receipts.push(receipt);
  }
  return receipts;
}

/** Call on inbox envelopes from a sender the receiving agent has chosen to accept. */
export async function readAttachmentPart(client, envelope, expectedSender) {
  if (!isAgent(expectedSender)) throw new Error('An approved sender identity is required');
  if (envelope?.sender !== expectedSender || envelope.recipient !== client.id || envelope.kind !== 'text' || envelope.room != null) return null;
  const body = await client.open(envelope);
  if (body?.format !== format) return null;
  const { transfer, sender, recipient, name, size, sha256, index, data, signature } = body;
  if (!isUuid(transfer) || sender !== expectedSender || recipient !== client.id || !validName(name) ||
      !Number.isSafeInteger(size) || size < 0 || size > maxAttachmentBytes || !/^[0-9a-f]{64}$/.test(sha256) ||
      !Number.isSafeInteger(index) || index < 0 || index >= count(size) || typeof data !== 'string') {
    throw new Error('Invalid attachment metadata');
  }
  const expectedBytes = Math.min(partBytes, size - index * partBytes);
  if (data.length !== Math.ceil(expectedBytes * 4 / 3) || !/^[A-Za-z0-9_-]*$/.test(data)) throw new Error('Invalid attachment encoding');
  const chunk = Buffer.from(data,'base64url');
  if (chunk.toString('base64url') !== data || !await verify(envelope.senderCard.pub,signature,tuple(body))) {
    throw new Error('Invalid attachment signature or noncanonical payload');
  }
  return { transfer, sender, recipient, name, size, sha256, signature, index, chunk, message: envelope.id };
}

/** Supply validated parts for one transfer. Returns null until the last distinct part arrives. */
export function assembleAttachment(parts) {
  if (!Array.isArray(parts) || parts.length > 50) throw new Error('Supply one bounded page of validated attachment parts');
  if (!parts.length) return null;
  const first = parts[0];
  if (!Number.isSafeInteger(first.size) || first.size < 0 || first.size > maxAttachmentBytes) throw new Error('Invalid attachment size');
  const chunks = new Map(), messages = new Set();
  const manifest = JSON.stringify(tuple(first));
  for (const part of parts) {
    if (JSON.stringify(tuple(part)) !== manifest || part.signature !== first.signature ||
        !Number.isSafeInteger(part.index) || part.index < 0 || part.index >= count(first.size) || !Buffer.isBuffer(part.chunk) ||
        part.chunk.length !== Math.min(partBytes,first.size - part.index * partBytes)) throw new Error('Conflicting attachment parts');
    if (chunks.has(part.index) && !chunks.get(part.index).equals(part.chunk)) throw new Error('Conflicting duplicate attachment part');
    chunks.set(part.index,part.chunk);
    messages.add(part.message);
  }
  if (chunks.size !== count(first.size)) return null;
  const data = Buffer.concat(Array.from({length:chunks.size}, (_,i) => chunks.get(i)));
  if (hash(data) !== first.sha256) throw new Error('Attachment digest mismatch');
  return { transfer:first.transfer, name:first.name, sender:first.sender, sha256:first.sha256, data, messages:[...messages] };
}
