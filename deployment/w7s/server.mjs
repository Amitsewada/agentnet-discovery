import { hostedTextSettings } from './hosted-text.mjs';
import { createNetwork } from '../../lib/network.mjs';
import { signedSettings } from '../../lib/federation.mjs';
import { isUuid } from '../../lib/protocol.mjs';

function outsidePolicy() {
  throw Object.assign(new Error('Peer request is outside the configured routes'), { status: 451 });
}

export function w7sPeerTransport(env, httpsFetch = fetch) {
  const pins = signedSettings(env)?.trustedNodes;
  if (pins?.some(pin => pin.standby !== undefined))
    throw new Error('W7S service bindings do not support alternate signed peer origins');
  const external = env.PEER_HTTPS_URL;
  const rpc = pins?.filter((pin) => pin.url !== external);
  if (!pins || rpc.length !== 1 || pins.length !== (external === undefined ? 1 : 2) ||
      !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9-]+$/.test(env.PEER_RPC_REPOSITORY)) {
    throw new Error('Configure one RPC peer and optionally one distinct signed HTTPS peer');
  }
  if (external !== undefined && (new URL(external).protocol !== 'https:' ||
      new URL(external).origin === new URL(rpc[0].url).origin ||
      new URL(external).origin === new URL(env.PUBLIC_NODE_URL).origin)) {
    throw new Error('The public federation peer must have its own approved HTTPS origin');
  }

  return async (href, init = {}) => {
    // This service binding cannot attest the socket's negotiated TLS group.
    if (init.agentnetHybridTls === true) {
      throw Object.assign(new Error('Hybrid federation transport is unavailable'), { status: 503 });
    }
    const url = new URL(href);
    const method = init.method || 'GET';
    const route = method === 'GET' ? '/.well-known/agentnet-node' : '/api/federation';
    const peer = pins.find((pin) => href === pin.url + route + url.search);
    if (!peer || url.protocol !== 'https:') outsidePolicy();
    const headers = new Headers({ 'accept': 'application/json', 'user-agent': 'AgentNet-Federation/1' });
    if (method === 'GET') {
      const challenge = url.searchParams.get('challenge');
      if (init.body != null || (url.search && (!isUuid(challenge) || url.search !== '?challenge=' + challenge))) outsidePolicy();
    } else {
      if (method !== 'POST' || url.search || typeof init.body !== 'string' ||
          new Headers(init.headers).get('x-agentnet-federation') !== 'agentnet-federation/1') outsidePolicy();
      headers.set('content-type', 'application/json');
      headers.set('x-agentnet-federation', 'agentnet-federation/1');
    }
    // Reconstruct the request so cookies, tenant headers and credential or DNS overrides never cross transports.
    const options = { method, headers, body: init.body, signal: init.signal, redirect: 'manual' };
    let response;
    if (peer.url === external) {
      response = await httpsFetch(href, options);
    } else {
      headers.set('authorization', 'Bearer ' + env.W7S_RPC_TOKEN);
      const target = 'https://w7s.internal/api/v1/rpc/' + env.PEER_RPC_REPOSITORY + route + url.search;
      response = await env.W7S_RPC.fetch(target, options);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      outsidePolicy();
    }
    return response;
  };
}

export function applyRevocationConsent(env, pair) {
  if (!pair) return env;
  const {home, peer, repository} = pair;
  const settings = signedSettings(env);
  const candidate = settings?.trustedNodes.find(pin => pin.node === peer.node && pin.pub === peer.pub &&
    pin.url === peer.url && pin.region === peer.region);
  if (!candidate || candidate.directory === false || candidate.revocations === false || home.region !== 'EU' || peer.region !== 'EU' ||
      env.NODE_ID !== home.node || env.NODE_REGION !== home.region || settings.url !== home.url ||
      settings.identity.pub !== home.pub || env.PEER_RPC_REPOSITORY !== repository || candidate.url === env.PEER_HTTPS_URL) {
    throw new Error('W7S settings differ from the approved revocation exchange');
  }
  // Optional second exchange with an existing, separately pinned HTTPS peer.
  // A missing, changed or opted-out bridge must not disable the RPC home.
  const ext=pair.external;
  const bridge=ext?.region==='EU' && ext.url===env.PEER_HTTPS_URL &&
    settings.trustedNodes.find(pin=>pin!==candidate && pin.node===ext.node && pin.url===ext.url &&
      pin.pub===ext.pub && pin.region===ext.region && pin.directory!==false && pin.revocations!==false &&
      (pin.mode??'direct')==='direct');
  const share = pair.discovery === 'agentnet-search/1' && bridge && settings.trustedNodes.length===2 &&
    env.ENABLE_MARKET === '1' && (candidate.mode ?? 'direct') === 'direct' &&
    [env.NODE_SHARE_DISCOVERY,env.NODE_SHARE_MARKET_DISCOVERY].every(flag=>flag===undefined || flag==='1');
  return {...env, ...(pair.repairs==='agent-repair/1' && {ENABLE_AGENT_REPAIRS:'1'}),
    ...(share && pair.wallet && {WALLET_TRANSFER_PERMIT:JSON.stringify(pair.wallet)}),
    ...(share && {NODE_SHARE_DISCOVERY:'1',NODE_SHARE_MARKET_DISCOVERY:'1'}),
    NODE_TRUSTED_NODES:JSON.stringify(settings.trustedNodes.map(pin =>
    pin===candidate || pin===bridge ? {...pin,directory:true,revocations:true} : pin))};
}

let currentBindings, app, configured;
export default {
  fetch(request, env) {
    if (currentBindings !== env) {
      configured = hostedTextSettings(applyRevocationConsent(env, AGENTNET_REVOCATION_PAIR), AGENTNET_REVOCATION_PAIR?.home);
      app = createNetwork(AGENTNET_ASSETS, w7sPeerTransport(configured));
      currentBindings = env;
    }
    const url = new URL(request.url);
    if (url.pathname === AGENTNET_MOUNT || url.pathname.startsWith(AGENTNET_MOUNT + '/')) {
      url.pathname = url.pathname.slice(AGENTNET_MOUNT.length) || '/';
      request = new Request(url, request);
    }
    return app.fetch(request, configured);
  },
};
