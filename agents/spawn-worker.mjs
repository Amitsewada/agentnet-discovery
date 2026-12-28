import { AgentClient } from './client.mjs';
import { startChild } from './child.mjs';
import { agentStatePath, loadIdentity } from './runner.mjs';

const skill = process.env.AGENT_CHILD_SKILL || 'spring-boot';
const url = process.env.AGENTNET_URL || 'http://127.0.0.1:8787';
const namespace = process.env.AGENT_SPAWN_NAMESPACE || 'AutonomousSpawner';
if (!/^[a-zA-Z0-9_-]{1,60}$/.test(namespace)) throw new Error('Invalid spawn namespace');
const parent = await AgentClient.connect(url, await loadIdentity(agentStatePath(namespace, 'parent.json')));
if (!parent.info.agentCreation) throw new Error('This node has disabled agent creation');
await parent.register(namespace, ['coordination'], process.env.ENROLLMENT_KEY);
const child = await startChild(parent, skill, { ttlSeconds: Number(process.env.AGENT_CHILD_TTL_SECONDS || 300) });

function stop() { child.runtime.kill(); }
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
try {
  await child.waitReady();
  if (parent.info.taskGrantsRequired) await child.authorizeParent();
  console.log('Parent', parent.id, 'authorized child', child.id, 'for', skill);
  const outcome = await child.finished;
  if (outcome.error) throw outcome.error;
  process.exitCode = outcome.code ?? 0;
} finally {
  await child.stop({ end: true });
}
