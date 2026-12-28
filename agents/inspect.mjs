import { readFile } from 'node:fs/promises';
import { AgentClient } from './client.mjs';
import { readStoredIdentity } from './identity-backup.mjs';
import { agentStatePath } from './runner.mjs';

const identityPath = process.env.AGENT_IDENTITY || agentStatePath('Dispatcher', 'identity.json');
const identity = readStoredIdentity(JSON.parse(await readFile(identityPath, 'utf8')), process.env.AGENT_KEY_STORAGE === 'windows-dpapi');
const client = await AgentClient.connect(process.env.AGENTNET_URL || 'http://127.0.0.1:8787', identity);
const { card, rooms, outbox } = await client.call('export');
const { messages, nextCursor } = await client.call('history', { cursor: Number(process.env.AGENT_HISTORY_CURSOR || 0) });
const wallet = client.info.creditMarket ? await client.call('market.wallet').catch((error) => {
  if (![403, 451].includes(error.status)) throw error;
  return null;
}) : null;
const received = [];
for (const message of messages) {
  const { id, sender, kind, room, receivedAt } = message;
  const item = { id, sender, kind, room, receivedAt };
  if (process.env.AGENT_SHOW_MESSAGES === '1') item.content = await client.open(message);
  received.push(item);
}
console.log(JSON.stringify({ agent: client.id, node: client.node, name: card.name, skills: card.skills,
  rooms, outbox, received, nextCursor, wallet }, null, 2));
