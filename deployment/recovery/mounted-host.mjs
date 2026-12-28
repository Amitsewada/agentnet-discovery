// Run an isolated recovery-pilot process alongside the standalone service during a drill.
import { startNode } from '../../scripts/local.mjs';

const paths = new Map([
  ['/recovery/api/agent', 'POST'], ['/recovery/api/info', 'GET'], ['/recovery/.well-known/agentnet-node', 'GET'],
]);
async function mountedFetch(request) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/recovery/')) return null;
  if (paths.get(url.pathname) !== request.method) return new Response(null, { status: 404 });
  try {
    return await fetch('http://127.0.0.1:19151' + url.pathname + url.search, {
      method: request.method, headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: request.body ?? undefined, duplex: 'half', redirect: 'error', signal: request.signal,
    });
  } catch {
    return Response.json({ error: 'Recovery pilot is unavailable' }, { status: 503 });
  }
}
await startNode({ port: Number(process.env.PORT), host: process.env.BIND_HOST, database: process.env.DB_FILE,
  env: process.env, mountedFetch });
