import { createServer, STATUS_CODES } from 'node:http';
import { Readable } from 'node:stream';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { createNetwork } from '../lib/network.mjs';
import { peerTransport } from '../lib/peer-transport.mjs';
import { readAssets } from '../lib/assets.mjs';
import { readBootstrapDirectory } from '../lib/bootstrap-directory.mjs';
import { loadNodePqAuth } from '../lib/node-pq-auth.mjs';
import { openDatabase } from '../lib/sqlite.mjs';
import { loadIdentity } from '../agents/runner.mjs';
import { WebSocketServer } from 'ws';
import { maxSocketFrame, socketProtocol } from '../lib/agent-socket.mjs';

export async function startNode({ port = 8787, host = '127.0.0.1', database = '.state/node.sqlite', env = {}, mountedFetch, assets } = {}) {
  const normalize = (address) => address?.toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
  const trustedProxy = normalize(env.NODE_TRUSTED_PROXY_IP);
  if (trustedProxy && !isIP(trustedProxy)) throw new Error('NODE_TRUSTED_PROXY_IP must be one exact IP address');
  const pqAuth = await loadNodePqAuth(env);
  const signed = pqAuth || env.NODE_IDENTITY || env.NODE_IDENTITY_FILE || env.NODE_BOOTSTRAPS || env.NODE_TRUSTED_NODES ||
    env.NODE_BOOTSTRAP_SERVER === '1';
  const keyFile = env.NODE_IDENTITY_FILE || (database === ':memory:' ? null : database + '.node-key.json');
  if (signed && !env.NODE_IDENTITY && !keyFile) throw new Error('In-memory nodes require an explicit node identity file');
  const nodeIdentity = signed && !env.NODE_IDENTITY ? JSON.stringify(await loadIdentity(keyFile)) : env.NODE_IDENTITY;
  const directory = await readBootstrapDirectory(env.AGENTNET_PUBLIC_DIRECTORY_FILE);
  const configuration = { ...env, NODE_PQ_AUTH:pqAuth, DB: openDatabase(database) };
  const staticAssets=assets ?? await readAssets();
  const transport=peerTransport({ local: env.LOCAL_PEERS === '1' });
  const baseline=createNetwork(staticAssets,transport);
  delete configuration.releaseSlot;
  const slot=env.AGENTNET_RELEASE_FILE ? (await import('./release-slot.mjs')).releaseSlot(
    configuration,baseline,staticAssets,transport) : null;
  const app=slot??baseline;
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host.includes(':') ? '[' + host + ']' : host;
  const origin = () => `http://${displayHost}:${server.address().port}`;
  function targetFor(incoming) {
    const target = new URL(origin());
    const requested = new URL(incoming.url, target);
    target.pathname = requested.pathname;
    target.search = requested.search;
    return target;
  }

  function contextFor(incoming) {
    const socketAddress = normalize(incoming.socket.remoteAddress);
    const forwarded = incoming.headers['x-agentnet-source'];
    const remoteAddress = socketAddress && socketAddress === trustedProxy && typeof forwarded === 'string' && isIP(forwarded)
      ? normalize(forwarded) : socketAddress;
    return { remoteAddress, agentSockets: true };
  }

  const server = createServer(async (incoming, outgoing) => {
    try {
      const cancellation = new AbortController();
      outgoing.once('close', () => { if (!outgoing.writableFinished) cancellation.abort(); });
      const hasBody = !['GET', 'HEAD'].includes(incoming.method);
      const request = new Request(targetFor(incoming), {
        method: incoming.method,
        headers: incoming.headers,
        signal: cancellation.signal,
        ...(hasBody ? { body: Readable.toWeb(incoming), duplex: 'half' } : {}),
      });
      const response = directory?.(request) ?? (mountedFetch && await mountedFetch(request, contextFor(incoming))) ??
        await app.fetch(request, configuration, contextFor(incoming));
      if (env.RELAY_ON_DEMAND === '1' && response.ok && incoming.method === 'POST' &&
          incoming.url === '/api/agent' && Date.now() >= nextRelay) {
        nextRelay = Date.now() + 15_000;
        refresh();
      }
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) Readable.fromWeb(response.body).pipe(outgoing);
      else outgoing.end();
    } catch {
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    }
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: maxSocketFrame, maxFragments: 16,
    maxBufferedChunks: 32, perMessageDeflate: false,
    handleProtocols: (protocols) => protocols.has(socketProtocol) ? socketProtocol : false });
  const pending = new Map();
  const active = new Set();
  let stopping = false;

  async function upgrade(incoming, connection, head) {
    let admission;
    try {
      admission = await app.prepareAgentSocket(new Request(targetFor(incoming), {
        method: incoming.method, headers: incoming.headers,
      }), configuration, contextFor(incoming));
      if (stopping || connection.destroyed) {
        admission.release();
        connection.destroy();
        return;
      }
      const abandon = () => admission.release();
      connection.once('close', abandon);
      sockets.handleUpgrade(incoming, connection, head, (socket) => {
        connection.removeListener('close', abandon);
        try {
          const finished = admission.accept(socket);
          active.add(finished);
          finished.then(() => active.delete(finished));
        } catch {
          admission.release();
          socket.terminate();
        }
      });
    } catch (error) {
      admission?.release();
      const status = STATUS_CODES[error.status] ? error.status : 503;
      if (!connection.destroyed) connection.end('HTTP/1.1 ' + status + ' ' + STATUS_CODES[status] +
        '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  }

  server.on('upgrade', (incoming, connection, head) => {
    const work = upgrade(incoming, connection, head);
    pending.set(connection, work);
    work.then(() => pending.delete(connection));
  });
  let retry;
  let nextRelay = 0;
  const refresh = () => {
    retry ??= app.retry(configuration).catch((error) => console.error('Relay failed', error.name))
      .finally(() => { retry = undefined; });
  };
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  if (signed) {
    configuration.NODE_IDENTITY = nodeIdentity;
    configuration.PUBLIC_NODE_URL = env.PUBLIC_NODE_URL || origin();
  }
  if(slot)await slot.refresh();
  const releases=slot?setInterval(()=>slot.refresh(),30000):null;
  releases?.unref();
  const background = env.RELAY_ON_DEMAND !== '1' && (signed || env.AUTO_RELAY === '1' || env.ENABLE_ARTIFACTS === '1');
  if (background) refresh();
  const timer = background ? setInterval(refresh, 15_000) : null;
  timer?.unref();
  return {
    url: origin(),
    async close() {
      clearInterval(timer);
      clearInterval(releases);
      await slot?.drain();
      stopping = true;
      const httpClosed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      for (const connection of pending.keys()) connection.destroy();
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      await Promise.all([httpClosed, ...pending.values(), ...active]);
      await retry;
      configuration.DB.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mountedFetch = process.env.AGENTNET_RECOVERY_CONFIG
    ? (await import('../deployment/recovery/private-mount.mjs')).privateRecoveryMount(process.env.AGENTNET_RECOVERY_CONFIG,process.env.PUBLIC_NODE_URL)
    : undefined;
  const node = await startNode({
    mountedFetch,
    port: Number(process.env.PORT || 8787),
    host: process.env.BIND_HOST || '127.0.0.1',
    database: process.env.DB_FILE || '.state/node.sqlite',
    env: process.env,
  });
  console.log('AgentNet node listening at', node.url);
}
