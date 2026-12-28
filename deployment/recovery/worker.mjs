import { createNetwork } from '../../lib/network.mjs';
import { createRecoveryStandby } from './standby.mjs';

// The recovery API has closed admission, no external peers and no background jobs.
const service = createRecoveryStandby(createNetwork({}));
export default {
  async fetch(request, env, ctx) {
    const address = new URL(request.url);
    const mount = new URL(env.PUBLIC_NODE_URL).pathname.replace(/\/$/, '');
    if (mount && (address.pathname === mount || address.pathname.startsWith(mount + '/'))) {
      address.pathname = address.pathname.slice(mount.length) || '/';
      request = new Request(address, request);
    }
    if (!['/api/info', '/api/agent', '/.well-known/agentnet-node'].includes(address.pathname) &&
        !address.pathname.startsWith('/internal/recovery/')) return new Response(null, { status: 404 });
    return service.fetch(request, env, ctx);
  },
};
