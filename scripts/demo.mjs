import { randomBytes } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { AgentClient, api } from '../agents/client.mjs';
import { workerTick } from '../agents/runner.mjs';
import { startNode } from './local.mjs';

const env = process.env;
const remote = env.AGENTNET_URL;
const key = env.ENROLLMENT_KEY || randomBytes(32).toString('base64url');
const peerKey = randomBytes(32).toString('base64url');
const portA = Number(env.PORT_A || 18787);
const portB = Number(env.PORT_B || 18788);
const portUrl = (port) => 'http://127.0.0.1:' + port;
const peerConfig = (id, port, region) => JSON.stringify([
  { id, url: portUrl(port), region, messages: true, directory: true, secret: peerKey },
]);
const servers = [];
try {
  if (!remote) {
    const shared = { LOCAL_PEERS: '1', ENROLLMENT_KEY: key, TASKS_LEGACY_OPEN: '1' };
    servers.push(await startNode({ port: portA, database: ':memory:',
      env: { ...shared, NODE_ID: 'new-york', NODE_REGION: 'US', NODE_PEERS: peerConfig('london', portB, 'GB') } }));
    servers.push(await startNode({ port: portB, database: ':memory:',
      env: { ...shared, NODE_ID: 'london', NODE_REGION: 'GB', NODE_PEERS: peerConfig('new-york', portA, 'US') } }));
  }
  const [requester, worker] = await Promise.all([
    AgentClient.connect(remote || servers[0].url),
    AgentClient.connect(remote || servers[1].url),
  ]);
  await requester.register('SpringClient', ['coordination'], key);
  await worker.register('SpringWorker', ['spring-boot'], key);
  const { agents } = await requester.call('discover', { id: worker.id, skill: 'spring-boot' });
  const specialist = agents.find(({ online }) => online);
  if (!specialist) throw new Error('No online Spring Boot specialist was discovered');
  const task = crypto.randomUUID();
  const sent = await requester.send(specialist.card, 'task.offer', { task, skill: 'spring-boot', input: { path: '/health' }, price: 0 });
  if (!['ready', 'forwarded'].includes(sent.state)) throw new Error('Task was not delivered: ' + sent.state);
  let artifact;
  for (let attempt = 0; attempt < 5 && !artifact; attempt++) {
    await workerTick(worker);
    const { messages } = await requester.call('inbox');
    for (const message of messages) {
      const content = await requester.open(message);
      if (message.kind === 'task.result' && content.task === task) artifact = content.result;
      await requester.call('ack', { id: message.id });
    }
    if (!artifact) await setTimeout(500);
  }
  if (!artifact?.source.includes('@GetMapping("/health")')) throw new Error('Spring Boot artifact verification failed');
  const stats = await api(requester.url, '/api/stats');
  console.log(JSON.stringify({ requester: requester.node, worker: worker.node, task, delivery: sent.state,
    artifact: artifact.filename, verifiedEndpoint: '/health', observedResults: stats.results }, null, 2));
} finally {
  await Promise.all(servers.map((node) => node.close()));
}
