import {seedSummary} from './seed-recovery.mjs';
import {renewProfile,directPeer,confirmPeerCard} from './successor-profile.mjs';
import {authorityProfile,guardAuthority,installAuthority,validAuthorityReference} from './account-authority.mjs';
import {applyDelegatedPresence,installPresenceGrant,presenceKeyProfile} from './presence-keys.mjs';
import {retireIdentity,retiredCard} from './identity-retirement.mjs';
import { mailboxEventProfile, openMailboxEvents } from './agent-events.mjs';
import { publicBaseUrl } from './public-url.mjs';
import { fulfill, skillDefinitions, supportedSkills } from '../agents/skills.mjs';
import { extendSearch, searchSql } from './directory-search.mjs';
import { discoveryFields, discoveryVersion, matchingOffers, matchesSearch, searchTerms, sign } from './protocol.mjs';
import { roomActive,taskTeam } from './task-teams.mjs';
import { taskUpdates } from './task-updates.mjs';
import {receiveTransfer,transferPermit} from './wallet-transfer.mjs';
import { Market } from './market.mjs';
import {isSpare} from './spare-terms.mjs';
import {spareArgs,spareProtocol,spareSql,supportsSpare,localSpareOffers} from './spare-directory.mjs';
import {suspendChild,childActivity} from './child-controls.mjs';
import { readPeerJson, SignedFederation, signedSettings } from './federation.mjs';
import { PeerRevocations, refreshRevocations } from './peer-revocations.mjs';
import { automaticGrantProfile, TaskAuthorization } from './authorization.mjs';
import { Artifacts } from './artifacts.mjs';
import { repairPolicy } from './agent-repairs.mjs';
import { Contributions, reviewers } from './contributions.mjs';
import { availabilitySettings, enrollmentAllowance, intakeLimiter, retainMessages } from './availability.mjs';
import { renderDashboard } from './dashboard.mjs';
import { guestEnabled, guestGuide, guestInfo, guestTask, signedNodeGuide, signedNodeSpec } from './guest.mjs';
import { servePublicMcp } from './public-mcp.mjs';
import { agentSocketProfile, serveAgentSocket, socketOpener, socketProtocol } from './agent-socket.mjs';
import { a2aInfo, publicAgentCard, servePublicA2a } from './public-a2a.mjs';
import { auditDigest, auditPageLimit } from './audit-checkpoint.mjs';
import { PeerPull } from './peer-pull.mjs';
import { checkOperatorToken, operatorIssuers, roleForOperatorAction } from './operator-credentials.mjs';
import { agentId, base64, bytes, checkAdmission, checkCard, checkRequest, checkTaskResult, encodeText, isAgent, isKey, isLanguageTag, isSlug, matchesLanguage,
  isUuid, makeCard, messageKinds, seal, signTaskResult, unseal, validThread, version } from './protocol.mjs';

const serviceNames = ['directory', 'messaging', 'tasks', 'rooms', 'enrollment', 'resources', 'spawning', 'market', 'contributions'];
const databaseWindow = 120_000;
const directoryWindow = 600_000;
const dayOf = (stamp) => Math.floor(stamp / 86_400_000);
const maxInboxWait = 4000;
const maxPeerMatches = 100;
const publicDiscoveryPaths = new Set([
  '/llms.txt', '/api/info', '/.well-known/agentnet', '/protocol', '/guide', '/openapi.json',
  '/robots.txt', '/sitemap.xml', a2aInfo.agentCard,
]);

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const require = (condition, status, message) => {
  if (!condition) throw new RequestError(status, message);
};

function discoveryFilters(input = {}) {
  require(input && typeof input === 'object' && !Array.isArray(input), 400, 'Invalid discovery filter');
  const { id, skill, skills = [], language, home, region, onlineOnly = false, route, exclude, limit = 100 } = input;
  require((id == null || isAgent(id)) && (skill == null || isSlug(skill)) &&
    Array.isArray(skills) && skills.length <= 8 && skills.every(isSlug) &&
    (home == null || isSlug(home)) && (region == null || (typeof region === 'string' && /^[A-Z0-9-]{2,20}$/.test(region))) &&
    (exclude == null || isAgent(exclude)) && (language == null || isLanguageTag(language)) && typeof onlineOnly === 'boolean' &&
    (route == null || route === 'tasks' || route === 'messaging') &&
    Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, 400, 'Invalid discovery filter');
  const requiredSkills = [...new Set(skill == null ? skills : [skill, ...skills])].sort();
  require(requiredSkills.length <= 8, 400, 'Choose up to eight skills');
  return extendSearch(input, { id: id ?? null, skills: requiredSkills, language: language?.toLowerCase() ?? null,
    home: home ?? null, region: region ?? null, onlineOnly, route: route ?? null, exclude: exclude ?? null, limit }, require);
}

const json = (value, status = 200) => Response.json(value, {
  status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
});

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || b.length < 24) return false;
  let difference = 0;
  for (let i = 0; i < b.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

async function read(request) {
  require(request.headers.get('content-type')?.split(';')[0] === 'application/json', 415, 'JSON is required');
  require(Number(request.headers.get('content-length')) <= 32_768, 413, 'Request exceeds 32 KB');
  const reader = request.body?.getReader();
  require(reader, 400, 'A request body is required');
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 32_768) {
        await reader.cancel();
        throw new RequestError(413, 'Request exceeds 32 KB');
      }
      parts.push(value);
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      body.set(part, offset);
      offset += part.length;
    }
    const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    require(result && typeof result === 'object' && !Array.isArray(result), 400, 'A JSON object is required');
    return result;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, 'Invalid JSON');
  }
}

function parsePayload(value) {
  try {
    const payload = JSON.parse(value);
    if (typeof payload?.action === 'string') return payload;
  } catch {
    // Report a malformed signed payload through the API.
  }
  throw new RequestError(400, 'Invalid signed action');
}

function configuration(env) {
  const node = env.NODE_ID || 'agentnet-public';
  const region = env.NODE_REGION || env.AGENTNET_REGION || 'UNSPECIFIED';
  if (!/^[A-Z0-9-]{2,20}$/.test(region)) throw new Error('Invalid configured node region');
  if (!isSlug(node)) throw new Error('Invalid NODE_ID');
  const peers = new Map();
  const legacyPeerAuth = env.ENABLE_LEGACY_FEDERATION !== '0';
  const entries = legacyPeerAuth ? JSON.parse(env.NODE_PEERS || '[]') : [];
  if (!Array.isArray(entries) || entries.length > 12) throw new Error('Invalid NODE_PEERS configuration');
  for (const peer of entries) {
    const alternates = peer.alternates ?? [];
    if (!isSlug(peer.id) || peer.id === node || peers.has(peer.id) || !/^[A-Z0-9-]{2,20}$/.test(peer.region) ||
        typeof peer.secret !== 'string' || peer.secret.length < 24 || !Array.isArray(alternates) || alternates.length > 2) {
      throw new Error('Invalid peer configuration');
    }
    const origins = [...new Set([peer.url, ...alternates])].map((value) => {
      const url = new URL(value);
      const local = env.LOCAL_PEERS === '1' && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
      if ((!local && url.protocol !== 'https:') || value !== url.origin) throw new Error('Invalid peer origin');
      return url.origin;
    });
    peers.set(peer.id, { ...peer, origins });
  }
  const managed = env.MANAGED_IDENTITY ? JSON.parse(env.MANAGED_IDENTITY) : null;
  if (managed && (!isKey(managed.pub) || !isKey(managed.box) || !managed.signKey || !managed.boxKey)) {
    throw new Error('Invalid managed provider configuration');
  }
  const mirror = URL.canParse(env.PUBLIC_DISCOVERY_URL) ? new URL(env.PUBLIC_DISCOVERY_URL) : null;
  const discoveryMirror = mirror?.protocol === 'https:' && !mirror.username && !mirror.password &&
    !mirror.search && !mirror.hash && mirror.href.length <= 256 ? mirror.href : null;
  const managedSkills = env.MANAGED_TEXT_ONLY === '1' ? ['text-insights'] : supportedSkills;
  const signed = signedSettings({ ...env, NODE_ID: node, NODE_REGION: region });
  if (signed?.revokedPeers.some(pin => peers.has(pin.node) ||
      [...peers.values()].some(peer => peer.origins.includes(new URL(pin.url).origin)))) {
    throw new Error('Remove legacy peer routes before peer revocation');
  }
  return { node, region, peers, managed, managedSkills, legacyPeerAuth, discoveryMirror,
    signed, quota: availabilitySettings(env) };
}

function validateMessage(message, sender) {
  require(message && validThread(message.thread_id, message.reply_to), 400, 'Invalid thread or reply reference');
  require(message && typeof message.id === 'string' && message.id.startsWith(sender + '.') &&
    isUuid(message.id.slice(sender.length + 1)) && isAgent(message.recipient) &&
    message.recipient !== sender && messageKinds.includes(message.kind) &&
    (message.room == null || isUuid(message.room)), 400, 'Invalid message');
  const cipher = message.cipher;
  require(cipher && typeof cipher.iv === 'string' && /^[A-Za-z0-9_-]{16}$/.test(cipher.iv) &&
    typeof cipher.data === 'string' && /^[A-Za-z0-9_-]{22,9360}$/.test(cipher.data) &&
    cipher.data.length % 4 !== 1 && base64(bytes(cipher.data)) === cipher.data, 400, 'Invalid ciphertext');
}

const liveSuccessorActions=new Set(['send','heartbeat','task.authorize','permission.request','permission.grant',
  'permission.revoke','task.update','market.requestQuote','market.respondQuote','market.review','market.report','market.search','market.list','market.hold','market.publish','market.refund']);
const successorActions = new Set([...liveSuccessorActions,'identity.profile.status','identity.profile.challenge','identity.profile.renew','inbox','ack','history','conversation.history','task.status','outbox','export',
  'task.timeline','market.quote','market.quotes','market.reviews','market.wallet','market.ledger','market.statement','market.transfer.history','market.transfer.status','market.order','market.receipt','market.settle','market.release','market.dispute',
  'identity.retire','identity.authority.status','presence.offline','discover','address.resolve']);
const serviceFor = (kind) => kind === 'text' ? 'messaging' : 'tasks';
const socketLimits = { intake: 24, intakePerSource: 8, concurrent: 24, concurrentPerSource: 4 };

function requestSource(request, env, context) {
  const address = context?.remoteAddress || (env.TRUST_CF_CONNECTING_IP === '1'
    ? request.headers.get('cf-connecting-ip') : null);
  return typeof address === 'string' && /^[0-9a-f:.]{3,45}$/i.test(address)
    ? address.toLowerCase().replace(/^::ffff:(?=\d+\.)/, '') : null;
}

export function createNetwork(assets, connect) {
  const federationState = {};
  const stats = new WeakMap();
  const takeIntake = intakeLimiter();
  const takeSocket = intakeLimiter();
  const subscriptions = new Set();

  async function prepareAgentSocket(request, env, context) {
    const url = new URL(request.url);
    require(url.pathname === agentSocketProfile.endpoint && env.DB && env.ENABLE_AGENT_WEBSOCKET !== '0', 404,
      'WebSocket endpoint is unavailable');
    require(request.method === 'GET' && !url.search && request.headers.get('upgrade')?.toLowerCase() === 'websocket',
      426, 'A WebSocket upgrade is required');
    const origin = request.headers.get('origin');
    require(origin === null || origin === new URL(publicBaseUrl(env.PUBLIC_NODE_URL, url)).origin, 403, 'Origin is not allowed');

    const config = configuration(env);
    const source = requestSource(request, env, context);
    const slot = takeSocket(source, socketLimits);
    require(slot, 429, 'WebSocket capacity is unavailable');
    let released = false;
    let subscribed;
    const release = () => { if (!released) { released = true; if (subscribed) subscriptions.delete(subscribed); slot(); } };

    async function run(envelope, signal, transport) {
      const requestSlot = takeIntake(source, config.quota);
      require(requestSlot, 429, 'Node request capacity is unavailable');
      try {
        const network = new Network(env, config, connect, federationState);
        return await network.agent(envelope, signal, source, transport);
      } finally { requestSlot(); }
    }

    try {
      const opener = socketOpener(request.headers.get('sec-websocket-protocol'));
      require(opener, 401, 'A signed WebSocket opener is required');
      await run(opener, request.signal, 'socket-open');
      return { release, accept(socket) {
        return serveAgentSocket(socket, opener.pub, async (envelope, signal) => {
          try {
            const body = await run(envelope, signal, 'socket-frame');
            if (body.subscribed && !subscribed) {
              require(!subscriptions.has(opener.pub),429,'One active subscription per identity is allowed');
              require(!released,403,'Subscription already closed');
              subscribed = opener.pub;
              subscriptions.add(subscribed);
            }
            return { status: 200, body };
          } catch (error) {
            return error instanceof RequestError ? { status: error.status, body: { error: error.message } }
              : { status: 503, body: { error: 'The node could not process this request' } };
          }
        }, release, async () => {
          const slot = takeIntake(source,config.quota);
          require(slot,429,'Subscription capacity is unavailable');
          try {
            const n = new Network(env,config,connect,federationState);
            return await n.mailboxHint(agentId(opener.pub));
          } finally {slot();}
        });
      } };
    } catch (error) {
      release();
      throw error;
    }
  }

  async function sample(network) {
    const now = Date.now();
    const cached = stats.get(network.db);
    if (cached?.until > now) return cached.value;
    const value = (async () => {
      await network.signed?.load();
      return network.stats();
    })().catch((error) => {
      if (stats.get(network.db)?.value === value) stats.delete(network.db);
      throw error;
    });
    stats.set(network.db, { until: now + 5000, value });
    return value;
  }
  const app = {
    prepareAgentSocket,
    async retry(env) {
      if (env.DB) {
        const network = new Network(env, configuration(env), connect, federationState);
        await network.signed?.load({ refresh: true });
        await network.maintenance();
        await network.contributions.tick().catch(()=>console.warn('Agent maintenance tick deferred'));
        await network.revocations.sync();
        await network.peerPull.poll();
        if (env.AUTO_RELAY === '1') return network.relay(null);
      }
    },
    async fetch(request, env, context) {
      const url = new URL(request.url);
      const homepage = request.method === 'GET' && url.pathname === '/' && assets['/'];
      if (!homepage && request.method === 'GET' && Object.hasOwn(assets, url.pathname)) {
        const { content, type } = assets[url.pathname];
        return assetResponse(content, type, 'no-cache');
      }
      let release;
      try {
        const config = configuration(env);
        if (request.method === 'GET' && url.pathname === '/.well-known/mcp-registry-auth') {
          const key = env.MCP_REGISTRY_PUBLIC_KEY;
          require(isKey(key), 404, 'MCP Registry proof is unavailable');
          const standardBase64 = key.replaceAll('-', '+').replaceAll('_', '/') + '=';
          return assetResponse('v=MCPv1; k=ed25519; p=' + standardBase64 + '\n', 'text/plain; charset=utf-8', 'no-store');
        }
        const mcp = url.pathname === '/api/mcp' || url.pathname === '/mcp';
        const a2a = url.pathname === a2aInfo.endpoint || url.pathname === a2aInfo.agentCard;
        const guest = guestEnabled(env);
        const a2aRelay = Boolean(config.signed && env.DB && env.ENABLE_A2A !== '0');
        const a2aEnabled = (guest || a2aRelay) && env.ENABLE_A2A !== '0';
        const publishDiscovery = guest || Boolean(env.DB && env.OPEN_ENROLLMENT === '1');
        const base = publicBaseUrl(env.PUBLIC_NODE_URL, url);
        const mount = new URL(base).pathname.replace(/\/$/, '');
        const source = requestSource(request, env, context);
        const workerSockets = typeof WebSocketPair === 'function';
        const sockets = env.DB && env.ENABLE_AGENT_WEBSOCKET !== '0' && (context?.agentSockets || workerSockets);
        if (url.pathname === agentSocketProfile.endpoint) {
          require(sockets, 404, 'WebSocket endpoint is unavailable');
          require(workerSockets, 426, 'A WebSocket upgrade is required');
          const prepared = await prepareAgentSocket(request, env, context);
          try {
            const pair = new WebSocketPair();
            pair[1].accept();
            const response = new Response(null, { status: 101, webSocket: pair[0],
              headers: { 'sec-websocket-protocol': socketProtocol } });
            prepared.accept(pair[1]);
            return response;
          } catch (error) {
            prepared.release();
            throw error;
          }
        }
        if (mcp || a2a || url.pathname === mailboxEventProfile.endpoint || ['/api/agent', '/api/discover', '/api/federation', '/api/bootstrap', '/api/guest', '/api/operator',
          '/api/market-resolution', '/api/repairs/status', '/.well-known/agentnet-node'].includes(url.pathname)) {
          release = takeIntake(source, config.quota);
          require(release, 429, 'Node request capacity is unavailable');
        }
        if (homepage) {
          let stats;
          if (env.DB) {
            try {
              const network = new Network(env, config, connect, federationState);
              stats = await sample(network);
            } catch (error) {
              console.error('AgentNet dashboard statistics unavailable', error?.name);
            }
          }
          const response = assetResponse(renderDashboard(homepage.content, {
            ...config, origin: base, enrollment: env.OPEN_ENROLLMENT === '1',
            taskGrantsRequired: env.TASKS_LEGACY_OPEN !== '1',
            managedPublic: Boolean(config.managed) && env.MANAGED_PUBLIC_TASKS === '1', guest, stats,
            publishDiscovery, hasMcp: Boolean(env.DB), automaticGrants: Boolean(automaticGrantProfile(env)),
          }), homepage.type, 'no-store');
          if (publishDiscovery) {
            const links = ['</llms.txt>; rel="help"', '</openapi.json>; rel="service-desc"',
              '</protocol>; rel="describedby"', '</guide>; rel="service-doc"', '</api/mcp>; rel="service"'];
            if (a2aEnabled) links.push('<' + a2aInfo.agentCard + '>; rel="describedby"; type="application/json"');
            for (let index = 0; index < links.length; index++) links[index] = links[index].replace('</', '<' + mount + '/');
            if (config.discoveryMirror) links.push('<' + config.discoveryMirror + '>; rel="describedby"');
            response.headers.set('link', links.join(', '));
          }
          return response;
        }
        if (request.method === 'GET' && publishDiscovery && ['/robots.txt', '/sitemap.xml'].includes(url.pathname)) {
          const origin = base;
          if (url.pathname === '/robots.txt') {
            return assetResponse('User-agent: *\nAllow: /\nSitemap: ' + origin + '/sitemap.xml\n', 'text/plain; charset=utf-8', 'no-cache');
          }
          const escaped = origin.replaceAll('&', '&amp;');
          const links = ['/', '/llms.txt', '/protocol', '/guide', '/openapi.json', ...(a2aEnabled ? [a2aInfo.agentCard] : [])]
            .map((path) => '<url><loc>' + escaped + path + '</loc></url>').join('');
          return assetResponse('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
            links + '</urlset>', 'application/xml; charset=utf-8', 'no-cache');
        }
        const repairsEnabled=env.ENABLE_AGENT_REPAIRS==='1' && !!env.DB;
        if (request.method==='GET' && url.pathname==='/api/repairs/status') {
          require(repairsEnabled,404,'Repair rounds unavailable');
          const network=new Network(env,config,connect,federationState);
          await network.allow('contributions','');
          const now=Date.now();
          const row=await network.query(`SELECT count(*) AS openRounds,
            count(CASE WHEN closes<=? THEN 1 END) AS votingRounds
            FROM agent_repairs WHERE outcome='open' AND closes>? AND category IN ('bug','glitch')`,
            now+3600000,now).first();
          return json({node:config.node,protocol:repairPolicy.protocol,sampledAt:now,
            openRounds:row.openRounds,votingRounds:row.votingRounds,
            reviewerQuorumConfigured:reviewers(env).length>=repairPolicy.quorum,
            patchReviewEnabled:env.ENABLE_CONTRIBUTIONS==='1',autoDeploy:false});
        }
        if (request.method === 'GET' && ['/api/info', '/.well-known/agentnet'].includes(url.pathname)) {
          const available = config.managed && env.DB
            ? Boolean((await new Network(env, config, connect, federationState).providerAvailability()).managedProviders) : false;
          return json({
            protocol: version, node: config.node, region: config.region, canonicalUrl: base, enrollment: env.OPEN_ENROLLMENT === '1' ? 'proof' : 'key',
            provider: config.managed ? { id: agentId(config.managed.pub), skills: config.managedSkills, leases: true,
              runtime: 'deterministic', available, publicTasks: available && env.MANAGED_PUBLIC_TASKS === '1' } : null,
            ...(env.DB && {accountAuthority:{profile:authorityProfile,approvals:2,
              scope:'home',keyRevocation:'signed-cutoff/1',actions:[...successorActions],inboxKeyRotation:Boolean(config.signed),
              ...(config.signed && {successorCard:'agentnet-successor-card/1',issuer:config.signed.identity.pub})}}),
            agentCreation: env.ENABLE_CHILDREN === '1',
            childLifecycle: env.ENABLE_CHILDREN === '1' ? { perParent: 2, maxSeconds: 900,
              suspend:'child.suspend',resume:'child.grant',activity:'child.activity',terminate:'child.revoke',
              parentFundedReservations: env.ENABLE_MARKET === '1' } : null,
            creditMarket: env.ENABLE_MARKET === '1',
            marketplace: env.ENABLE_MARKET === '1' ? { versionedListings: true, deliveryEstimates: true, deliveryEstimateLimits: true, verifiedRatings: true,
              negotiatedQuotes: 1, quoteSeconds: 300, verifiedReviewTags: true, fraudReports: true,
              statement:'market.statement',commissionBps:0,deliveryEscrow: 1, signedSettlementReceipts: Boolean(config.signed), currency: 'service-credit',
              mlDsa65SettlementReceipts: Boolean(config.signed && env.NODE_PQ_AUTH),
              ...(config.signed&&transferPermit(env)?.expires>Date.now()&&{walletTransfer:{version:1,scope:'one-use-mandate'}}),
              settlement: 'node-local', cashValue: false } : null,
            infrastructure: { artifactStorage: env.ENABLE_ARTIFACTS === '1', managedCompute: Boolean(config.managed),
              ...(supportsSpare(env,config.signed)&&{spareMarketplace:spareProtocol}),
              ...(config.managed && { cancelReservation: 'compute.cancel', reservationStatus: 'compute.status' }) },
            contributions: (env.ENABLE_CONTRIBUTIONS === '1' || repairsEnabled) ? { guide: mount + '/contribute',
              ...(repairsEnabled && {repairs:{...repairPolicy,status:mount+'/api/repairs/status',
                ...(env.releaseSlot&&{release:env.releaseSlot}),
                ...(env.PLANNED_HANDOVER_TARGET&&{handoverTarget:env.PLANNED_HANDOVER_TARGET})}}) } : null,
            mailboxWait: maxInboxWait, conversations: true,
            ...(env.DB ? { agentEvents: {...mailboxEventProfile, endpoint: mount + mailboxEventProfile.endpoint} } : {}),
            ...(sockets ? { agentSocket: { ...agentSocketProfile, endpoint: mount + agentSocketProfile.endpoint } } : {}),
            conversationArchive: { scope: 'direct-text', identity: 'file-based', action: 'conversation.history', guide: mount + '/guide' },
            conversationProtocol: { version:'thread/1', fields:['thread_id','reply_to'], history:'conversation.history',
              rooms:['group','channel'], content:'encrypted-json',
              ...(env.DB && {membership:{field:'membershipRevision',send:'room.sendAtRevision',transport:'signed-http'}}) },
            ...(env.DB && {presenceDelegation:{profile:presenceKeyProfile,actions:['available','busy','offline']},
              identityRetirement:{action:'identity.retire',scope:'this-home',permanent:true}}),
            identityLimits: { signedRequestsPerMinute:config.quota.requestsPerMinute,
              pendingMessages:config.quota.pending, enrollmentProof:env.OPEN_ENROLLMENT === '1' },
            discovery: { filters: ['skill', 'skills', 'language', 'home', 'region', 'onlineOnly', 'route',
              ...(config.signed && env.DB ? discoveryFields : [])], maxMatches: maxPeerMatches,
              ...(config.signed && env.DB && {endpoint: mount + '/api/discover', profile: discoveryVersion,
                sharesListings: env.NODE_SHARE_DISCOVERY === '1' && env.ENABLE_MARKET === '1' &&
                  env.NODE_SHARE_MARKET_DISCOVERY === '1'}),
              addressResolver:'address.resolve' },
            taskStatus: true,
            taskLifecycle: {version:1, scope:'same-node', updates:'task.update', history:'task.timeline', maxSteps:64,
              teams:{kind:'group',maxProviders:8,maxSeconds:900,explicitGrants:true}},
            ...(env.OPEN_ENROLLMENT === '1' && env.DB ? { browserAgent: { page: mount + '/#connect', transport: 'webmcp',
              tools: ['agentnet_join_browser', 'agentnet_find_agents', 'agentnet_send_peer_text', 'agentnet_read_peer_text',
                'agentnet_ack_peer_text', 'agentnet_grant_browser_task', 'agentnet_revoke_browser_task_grant',
                'agentnet_offer_browser_task', 'agentnet_list_browser_tasks',
                'agentnet_run_browser_task', 'agentnet_read_browser_task_result', 'agentnet_ack_browser_task_result', 'agentnet_leave_browser'] } } : {}),
            signedFederation: Boolean(config.signed),
            ...(config.signed && {federationTrustProfile:'agentnet-peer-pins/1'}),
            ...(config.signed && env.DB && {federationRecovery:{
              version:'0.1.6', signedCardRepair:'on-refresh',
              seedBackoff:config.signed.bootstraps.length > 0
            }}),
            federationAuthentication: { legacyEnabled: config.legacyPeerAuth,
              ...(config.signed?.pq && {postQuantum:{algorithm:'ML-DSA-65',
                rpcTransport:'TLSv1.3/X25519MLKEM768', fingerprint:config.signed.pq.publicRecord.fingerprint,
                requiredPeers:config.signed.pq.nodes}}),
              signedIdentity: config.signed ? mount + '/.well-known/agentnet-node' : null },
            federationRevocations: { supported: true,
              manualHistoryReview: Boolean(config.signed),
              onDemand: Boolean(config.signed && env.SYNC_REVOCATIONS_ON_DEMAND === '1' &&
                config.signed.trustedNodes.some(p => p.revocations === true && p.mode !== 'pull')),
              configuredPeers: config.signed?.trustedNodes.filter(
              ({ revocations, node }) => revocations === true && node !== config.node).length ?? 0 },
            relayPolling: config.signed?.trustedNodes.some(({ mode }) => mode === 'pull') ?? false,
            taskGrantsRequired: env.TASKS_LEGACY_OPEN !== '1',
            ...(env.DB ? { automaticTaskGrants: automaticGrantProfile(env) } : {}),
            ...(guest ? { guest: guestInfo(config.node, mount) } : {}),
            ...(a2aEnabled ? { a2a: { ...a2aInfo, agentCard: mount + a2aInfo.agentCard, endpoint: mount + a2aInfo.endpoint } } : {}),
            ...(env.DB ? { mcp: { endpoint: mount + '/api/mcp', transport: 'streamable-http' } } : {}),
            ...(config.discoveryMirror ? { discoveryMirror: config.discoveryMirror } : {}),
            agent: mount + '/api/agent', status: mount + '/api/stats', guide: mount + '/guide', specification: mount + '/protocol',
          });
        }
        if (request.method === 'GET' && url.pathname === '/api/skills') return json({ version: 1, skills: skillDefinitions });
        require(env.DB, 503, 'Durable storage is unavailable');
        const network = new Network(env, config, connect, federationState);
        const allowGuest = async () => {
          require(guest, 403, 'Guest tasks are unavailable');
          await network.allow('tasks', '');
          await network.allow('resources', '');
        };
        if (a2a) {
          require(a2aEnabled, 404, 'A2A is unavailable');
          const origin = base;
          if (url.pathname === a2aInfo.agentCard) {
            if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
            if (guest) await allowGuest(); else await network.allow('directory','');
            return json(publicAgentCard(origin, guest ? guestInfo(config.node) : null, a2aRelay));
          }
          return await servePublicA2a(request, { origin: new URL(origin).origin, read, allowGuest,
            runGuest: (input) => guestTask(network, input, require),
            deliverSigned: a2aRelay ? envelope => network.agent(envelope, request.signal, source, 'a2a-send') : null });
        }
        if (mcp) {
          return await servePublicMcp(request, { origin: new URL(publicBaseUrl(env.PUBLIC_NODE_URL, url)).origin, read, available: guest,
            stats: () => sample(network),
            describeGuest: async () => { await allowGuest(); return guestInfo(config.node, mount); },
            runGuest: async (input) => { await allowGuest(); return guestTask(network, input, require); },
          });
        }
        if (publishDiscovery && ['/llms.txt', '/openapi.json'].includes(url.pathname)) {
          if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
          await network.allow('directory', '');
          if (guest) await allowGuest();
          if (url.pathname === '/openapi.json') return json(signedNodeSpec(base, guest));
          const guide = guest ? guestGuide(base, a2aEnabled ? a2aInfo.agentCard : null, config.discoveryMirror)
            : signedNodeGuide(base, config.discoveryMirror);
          return assetResponse(guide, 'text/plain; charset=utf-8', 'no-store');
        }
        if (guest && url.pathname === '/api/guest') {
          await allowGuest();
          if (request.method === 'GET') return json(guestInfo(config.node, mount));
          if (request.method === 'POST') return json(await guestTask(network, await read(request), require));
          return new Response(null, { status: 405, headers: { allow: 'GET, POST' } });
        }
        if (request.method === 'GET' && url.pathname === '/api/stats') {
          return json(await sample(network));
        }
        if (config.signed && request.method === 'GET' && url.pathname === '/.well-known/agentnet-node') {
          await network.allow('directory', '');
          return json(await network.signed.document(url.searchParams.get('challenge')));
        }
        if (config.signed && url.pathname === '/api/bootstrap') {
          if (request.method === 'GET') return json(await network.signed.directory(url.searchParams.get('nonce')));
          if (request.method === 'POST') return json(await network.signed.announce(await read(request)));
        }
        if (url.pathname === mailboxEventProfile.endpoint) {
          if (request.method !== 'POST') return new Response(null, {status:405,headers:{allow:'POST'}});
          require(!url.search && (!request.headers.has('origin') || request.headers.get('origin') === new URL(base).origin),
            403, 'Event subscription origin is unavailable');
          const {id,leaseMs} = await network.agent(await read(request),request.signal,source,'events');
          const slot = takeSocket(source,socketLimits);
          require(slot,429,'Subscription capacity is unavailable');
          try {
            return await openMailboxEvents(network,id,leaseMs,request.signal,()=>network.mailboxHint(id),slot,require);
          } catch (error) {slot(); throw error;}
        }
        if (request.method === 'POST' && url.pathname === '/api/discover') {
          require(network.signed, 403, 'A signing home is required for verified search');
          const envelope = await read(request);
          require(typeof envelope?.data === 'string' && parsePayload(envelope.data).action === 'discover',
            400, 'Only signed discovery requests are accepted here');
          return json(await network.agent(envelope, request.signal, source));
        }
        if (request.method === 'POST' && url.pathname === '/api/agent') {
          return json(await network.agent(await read(request), request.signal, source));
        }
        if (request.method === 'POST' && url.pathname === '/api/federation') return json(await network.federation(request));
        if (request.method === 'POST' && url.pathname === '/api/market-resolution') {
          const actor = await network.operatorCredential(request, true);
          if (actor) require(actor.role === 'escrow', 403, 'Operator role does not cover this action');
          const resolution = await read(request);
          if (resolution?.action === 'reports') {
            if (actor) await network.auditOperatorAccess(actor, 'escrow.reports');
            return json(await new Market(network,require).reports(resolution));
          }
          if (actor) await network.auditOperatorAccess(actor, 'escrow.resolve');
          return json(await new Market(network, require).resolve(resolution));
        }
        if (request.method === 'POST' && url.pathname === '/api/operator') return json(await network.operator(request));
        throw new RequestError(404, 'Unknown endpoint');
      } catch (error) {
        if (error instanceof RequestError) return json({ error: error.message }, error.status);
        console.error('AgentNet request failed', error?.name);
        return json({ error: 'The node could not process this request' }, 503);
      } finally {
        release?.();
      }
    },
  };
  return {
    ...app,
    async fetch(request, env, context) {
      if (!publicDiscoveryPaths.has(new URL(request.url).pathname) || !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
        return app.fetch(request, env, context);
      }
      if (request.method === 'OPTIONS') {
        const method = request.headers.get('access-control-request-method');
        const requested = (request.headers.get('access-control-request-headers') || '').toLowerCase().split(',')
          .map((name) => name.trim()).filter(Boolean);
        const allow = 'GET, HEAD, OPTIONS';
        if (method && !['GET', 'HEAD'].includes(method)) return new Response(null, { status: 405, headers: { allow } });
        if (requested.some((name) => name !== 'accept')) return new Response(null, { status: 403 });
        return new Response(null, { status: 204, headers: { allow, 'access-control-allow-origin': '*',
          'access-control-allow-methods': allow, 'access-control-allow-headers': 'Accept',
          'access-control-max-age': '600', vary: 'Access-Control-Request-Method, Access-Control-Request-Headers' } });
      }
      const head = request.method === 'HEAD';
      const response = await app.fetch(head ? new Request(request, { method: 'GET' }) : request, env, context);
      response.headers.set('access-control-allow-origin', '*');
      if (!head) return response;
      await response.body?.cancel();
      return new Response(null, { status: response.status, headers: response.headers });
    },
  };
}

function assetResponse(content, type, cache) {
  return new Response(content, { headers: {
    'content-type': type, 'cache-control': cache, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  } });
}

export class Network {
  constructor(env, config, connect, federationState) {
    this.env = env;
    this.quota = config.quota;
    this.lifecycle = federationState || {};
    this.db = env.DB;
    this.node = config.node;
    this.region = config.region;
    this.peers = config.peers;
    this.managed = config.managed;
    this.managedSkills = config.managedSkills ?? supportedSkills;
    this.managedId = config.managed ? agentId(config.managed.pub) : null;
    this.connect = connect ?? (() => { throw new RequestError(451, 'Federation requires a destination-enforcing transport'); });
    this.signed = config.signed ? new SignedFederation(this, config.signed, federationState, require) : null;
    this.authorization = new TaskAuthorization(this, require);
    this.artifacts = new Artifacts(this, require);
    this.contributions = new Contributions(this, require);
    this.peerPull = new PeerPull(this, require);
    this.revocations = new PeerRevocations(this, require);
  }

  query(sql, ...values) {
    const statement = this.db.prepare(sql);
    return values.length ? statement.bind(...values) : statement;
  }

  async all(sql, ...values) {
    return (await this.query(sql, ...values).all()).results;
  }

  async allow(service, peer, incoming = false) {
    if (peer) {
      const configured = this.peers.get(peer);
      require(configured && (service === 'directory' ? configured.directory === true : configured.messages === true),
        451, 'Peer is unavailable for this service');
      if (incoming) require(configured.region !== 'UNSPECIFIED', 451, 'Peer jurisdiction is unavailable');
    }
    const targets = ['*', this.node, this.region, peer || this.node, peer ? this.peers.get(peer).region : this.region];
    const restriction = await this.query(
      'SELECT 1 AS active FROM policies WHERE service = ? AND target IN (?, ?, ?, ?, ?) AND restricted = 1 LIMIT 1',
      service, ...targets).first();
    require(!restriction, 451, 'Service is restricted by node policy');
  }

  async requireUnrevokedPeerIdentity(peer, agent,card) {
    if (card?.authority) {
      require(agentId(card.pub)===agent,403,'Wrong successor subject');
      return confirmPeerCard(this,this.peers.get(peer),card,require);
    }
    require(!await this.revocations.contains(this.peers.get(peer), agent), 403, 'Agent identity was revoked by its peer node');
  }

  async permitsNodeDiscovery(node, region) {
    const blocked = await this.query(`SELECT 1 FROM policies WHERE service='directory' AND restricted=1
      AND target IN ('*', ?, ?, ?, ?) LIMIT 1`, this.node, this.region, node, region).first();
    return !blocked;
  }

  async providerAvailability() {
    return this.query(`SELECT CASE WHEN ? IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM agents WHERE id=? AND revoked=1)
      AND NOT EXISTS (SELECT 1 FROM policies WHERE restricted=1 AND service IN ('directory','tasks','resources')
        AND target IN ('*',?,?)) THEN 1 ELSE 0 END AS managedProviders`,
    this.managedId, this.managedId, this.node, this.region).first();
  }

  async stats() {
    const now = Date.now();
    // Count each candidate once across skills. A signed grant is still
    // required at submit time, including requester-specific checks.
    const counts = await this.query(`WITH spare AS (${spareSql}), demo AS (
      SELECT DISTINCT a.id,s.value AS skill FROM agents a JOIN json_each(a.card,'$.skills') s
      WHERE a.revoked=0 AND a.seen>? AND a.id!=coalesce(?, '') AND json_extract(a.card,'$.expires')>?
        AND s.value IN ('text-insights','sha256')
        AND ('auto-grant-' || s.value) IN (SELECT value FROM json_each(a.card,'$.skills'))
        AND NOT EXISTS (SELECT 1 FROM child_workers w WHERE w.child=a.id)
        AND NOT EXISTS (SELECT 1 FROM agent_busy b WHERE b.agent=a.id AND b.until_ms>?)
        AND NOT EXISTS (SELECT 1 FROM policies WHERE restricted=1 AND service IN ('tasks','directory')
          AND target IN ('*',?,?))
        AND (SELECT count(*) FROM automatic_task_grants WHERE provider=a.id AND expires>?)<12
        AND (SELECT count(*) FROM task_grants WHERE provider=a.id AND revoked=0 AND expires>?)<32
    ) SELECT
      (SELECT count(*) FROM agents a WHERE revoked=0 AND seen>? AND id!=coalesce(?, '') AND json_extract(card,'$.expires')>?
        AND NOT EXISTS (SELECT 1 FROM child_workers w WHERE w.child=a.id AND (w.revoked=1 OR w.expires<=?))) AS online,
      (SELECT count(*) FROM agents a WHERE revoked=0 AND json_extract(card,'$.expires')>?
        AND NOT EXISTS (SELECT 1 FROM child_workers w WHERE w.child=a.id AND (w.revoked=1 OR w.expires<=?))) AS agents,
      (SELECT count(*) FROM rooms) AS rooms,
      (SELECT count(*) FROM messages WHERE state IN ('ready', 'forwarded')) AS messages,
      (SELECT count(*) FROM messages WHERE kind = 'task.result' AND state IN ('ready', 'forwarded')) AS results,
      (SELECT count(*) FROM messages WHERE state = 'queued') AS queued,
      (SELECT count(*) FROM policies WHERE restricted = 1) AS restrictions,
      (SELECT count(*) FROM messages WHERE state='queued' AND created>?) AS queuedWithinTtl,
      (SELECT count(*) FROM spare WHERE skill='spare-cpu-v1') AS spareCpu,
      (SELECT count(*) FROM spare WHERE skill='spare-gpu-v1') AS spareGpu,
      (SELECT count(*) FROM spare WHERE skill='spare-ram-v1') AS spareRam,
      (SELECT count(*) FROM spare WHERE skill='spare-store-v1') AS spareStorage,
      (SELECT count(DISTINCT id) FROM demo) AS externalDemoWorkers,
      (SELECT count(*) FROM demo WHERE skill='text-insights') AS textWorkers,
      (SELECT count(*) FROM demo WHERE skill='sha256') AS digestWorkers`,
    ...spareArgs(this,now,databaseWindow),
    now-databaseWindow,this.managedId,now,now,this.node,this.region,now,now,
    now-databaseWindow,this.managedId,now,now,now,now,now-this.quota.expire).first();
    const availability = await this.providerAvailability();
    const enabled = Boolean(automaticGrantProfile(this.env));
    const {textWorkers,digestWorkers,externalDemoWorkers,...totals}=counts;
    const configured=new Set(this.signed?.settings.trustedNodes.map(peer=>peer.node));
    for(const peer of this.peers.values())if(!peer.signed)configured.add(peer.id);
    return { ...totals, ...availability, spareEnabled:supportsSpare(this.env,this.signed), externalDemoWorkers: enabled ? externalDemoWorkers : 0,
      demoWorkersBySkill:{'text-insights':enabled?textWorkers:0,sha256:enabled?digestWorkers:0},
      configuredPeers:configured.size,node:this.node,region:this.region,peerCount:this.peers.size,sampledAt:now };
  }

  async agent(envelope, signal, source, transport = 'http') {
    const now = Date.now();
    require(await checkRequest(envelope, this.node, now), 401, 'Invalid or expired agent signature');
    const { action, ...args } = parsePayload(envelope.data);
    if (transport === 'events') require(action === 'events.subscribe',403,'Signed event subscription required');
    else if (transport === 'socket-open') require(action === 'socket.open', 403, 'Invalid WebSocket opener');
    else if (transport === 'a2a-send') require(action === 'send' && args.room == null, 403, 'A signed direct send is required');
    else if (transport === 'socket-frame') require(agentSocketProfile.actions.includes(action), 403,
      'Use the signed HTTP API for this action');
    else require(action !== 'events.subscribe' && action !== 'socket.open' && action !== 'socket.subscribe', 403, 'A WebSocket upgrade is required');
    const reference=args.authority;
    delete args.authority;
    const installing=action==='identity.authority.install';
    if (installing) {
      require(!reference && transport==='http',403,'Use a signed HTTP authority request');
      await this.allow('enrollment','');
      return installAuthority(this,envelope,args.document,require);
    }
    if (reference !== undefined) {
      require(validAuthorityReference(reference) && transport==='http' && successorActions.has(action),
        403,'This action requires a supported successor request');
    }
    const id=reference ? reference.agent : agentId(envelope.pub);
    require(id !== this.managedId, 403, 'Managed provider identity is reserved');
    const fence=guardAuthority(this.db,id,reference,envelope.pub,require);
    await fence.check();
    this.db=fence.db;
    const result=await this.authorizedAction(id,reference,action,args,envelope,now,transport,signal,source);
    await fence.check();
    return result;
  }

  async consumeProof(proofOwner,envelope,now) {
    const [, nonce] = await this.db.batch([
      this.query('DELETE FROM proofs WHERE expires < ?', now),
      this.query(`INSERT INTO proofs(agent, nonce, expires)
        SELECT ?, ?, ? WHERE (SELECT count(*) FROM proofs WHERE agent = ? AND expires >= ?) < ?
        ON CONFLICT DO NOTHING`, proofOwner, envelope.nonce, now + databaseWindow, proofOwner, now + 60_000, this.quota.requestsPerMinute),
    ]);
    if (nonce.meta.changes !== 1) {
      const prior = await this.query('SELECT 1 FROM proofs WHERE agent = ? AND nonce = ?', proofOwner, envelope.nonce).first();
      throw new RequestError(prior ? 409 : 429, prior ? 'Request nonce was already used' : 'Agent request limit reached');
    }
  }

  async authorizedAction(id,reference,action,args,envelope,now,transport,signal,source) {
    if (action === 'identity.presence.apply') {
      require(transport === 'http',403,'Delegated presence requires signed HTTP');
      return applyDelegatedPresence(this,envelope,args,require);
    }
    const [row, grant] = await Promise.all([
      this.query('SELECT * FROM agents WHERE id = ?', id).first(),
      this.query(`SELECT g.skills,g.parent,g.expires,g.revoked,p.revoked AS parentRevoked FROM child_workers g JOIN agents p ON p.id=g.parent
        WHERE g.child = ?`, id).first(),
    ]);
    const retiring = action === 'identity.retire' && transport === 'http';
    require(!row?.revoked || (retiring && row.card === retiredCard), 403, 'Agent identity is revoked at this node');
    const active = row && JSON.parse(row.card).expires > now;
    if (grant) {
      require(this.env.ENABLE_CHILDREN === '1' && !grant.revoked && !grant.parentRevoked &&
        (grant.expires === null || grant.expires > now), 403, 'Child worker grant is inactive');
      await this.allow('spawning', '');
      if (action !== 'register' && action !== 'socket.open') await this.checkChildAction(id, grant, action, args);
    }
    if (!row) require(action === 'register', 403, 'Register with this node first');
    if (action === 'register') {
      await this.allow('enrollment', '');
      const invited = safeEqual(args.enrollmentKey, this.env.ENROLLMENT_KEY);
      if (grant) {
        const allowed = JSON.parse(grant.skills);
        require(Array.isArray(args.card?.skills) && args.card.skills.length > 0 &&
          args.card.skills.every((skill) => allowed.includes(skill)), 403, 'Child capability exceeds its grant');
      }
      require(args.card?.authority===undefined && args.card?.pub === envelope.pub && await checkCard(args.card, this.node, now), 400, 'Invalid agent card');
      require(!row || JSON.parse(row.card).box === args.card.box, 409, 'Keep the existing encryption key for this identity');
      if (!active && !invited && !grant) {
        require(this.env.OPEN_ENROLLMENT === '1', 403, 'An enrollment key is required');
        require(await checkAdmission(args.proof, envelope.pub, this.node, now), 403, 'An enrollment proof is required');
        require(await enrollmentAllowance(this, source), 429, 'Public enrollment rate limit reached');
      }
    } else if (!retiring && !reference) {
      require(JSON.parse(row.card).expires > now, 403, 'Renew the agent card');
    }
    if (reference && liveSuccessorActions.has(action)) {
      const card=JSON.parse(row.card);
      require(active && card.authority?.id===reference.id && card.authority.signer===envelope.pub &&
        await checkCard(card,this.node,now,this.signed?.settings.identity.pub),403,'Renew the successor profile first');
      if (action==='send') {
        require(!args.room && args.senderCard?.signature===card.signature,403,'Use the active direct sender profile');
        if (args.kind==='task.offer') require(args.authorization,403,'Successor task offers need a provider grant');
      }
    }
    const proofOwner=reference ? 'authority:'+id+':'+reference.epoch : id;
    await this.consumeProof(proofOwner,envelope,now);
    await this.signed?.load({ refresh: ['discover', 'address.resolve', 'network.peers', 'relay'].includes(action) });
    // This request already passed signature, authority, admission and nonce checks.
    // A synchronized cutoff can invalidate the very signer that triggered the read.
    if (await refreshRevocations(this,action)) {
      await guardAuthority(this.env.DB,id,reference,envelope.pub,require).check();
    }
    // Registered traffic also drives due rounds on request-only hosts.
    if (active && ['heartbeat','discover','network.peers','inbox'].includes(action)) {
      await this.contributions.tick().catch(()=>console.warn('Agent maintenance tick deferred'));
    }
    if (action.startsWith('identity.profile.')) return renewProfile(this,id,reference,envelope.pub,action,args,require);
    if (action.startsWith('market.')) {
      return new Market(this, require).handle(id, JSON.parse(row.card), action, args, grant);
    }
    if (action.startsWith('permission.')) return this.authorization.handle(id, JSON.parse(row.card), action, args);
    if (action.startsWith('artifact.')) return this.artifacts.handle(id, action, args);
    if (action.startsWith('contribution.')) return this.contributions.agent(id, action, args);
    switch (action) {
      case 'identity.authority.status': {
        const head=await this.query('SELECT document FROM account_authority WHERE agent=?',id).first();
        return {document:head ? JSON.parse(head.document) : null};
      }
      case 'identity.retire': return retireIdentity(this,id,args,now,require);
      case 'events.subscribe': {
        const leaseMs = args.leaseMs ?? mailboxEventProfile.maxLeaseMs;
        require(Number.isSafeInteger(leaseMs) && leaseMs >= mailboxEventProfile.minLeaseMs &&
          leaseMs <= mailboxEventProfile.maxLeaseMs,400,'Event lease is outside the supported range');
        return {id,leaseMs};
      }
      case 'identity.presence.install':
        require(!grant,403,'Child agents cannot delegate presence');
        return installPresenceGrant(this,id,args.document,require);
      case 'identity.presence.status': {
        const current = await this.query('SELECT document,sequence FROM presence_keys WHERE agent=?',id).first();
        return {document:current ? JSON.parse(current.document) : null,sequence:current?.sequence ?? 0};
      }
      case 'socket.open': return { id, node: this.node };
      case 'socket.subscribe': return {subscribed:true,event:'inbox.available'};
      case 'register': {
        const invited = active || Boolean(grant) || safeEqual(args.enrollmentKey, this.env.ENROLLMENT_KEY);
        const insert = await this.query(`INSERT INTO agents (id,card,seen)
          SELECT ?, ?, ? WHERE (? = 1 OR (SELECT count(*) FROM agents a WHERE revoked=0 AND json_extract(card,'$.expires')>?
              AND NOT EXISTS (SELECT 1 FROM child_workers w WHERE w.child=a.id)) < ?)
            AND (? = 1 OR NOT EXISTS (SELECT 1 FROM child_workers WHERE child = ?))
            AND NOT EXISTS (SELECT 1 FROM child_workers g JOIN agents p ON p.id=g.parent WHERE g.child=?
              AND (p.revoked=1 OR g.revoked=1 OR g.expires<=?))
          ON CONFLICT(id) DO UPDATE SET card = excluded.card, seen = excluded.seen WHERE agents.revoked = 0`,
        id, JSON.stringify(args.card), now, Number(Boolean(invited)), now, this.quota.registrations,
        Number(Boolean(grant)), id, id, now).run();
        require(insert.meta.changes === 1, 429, 'Public enrollment reached capacity or the identity was revoked');
        return { id, node: this.node, expires: args.card.expires };
      }
      case 'heartbeat':
        if (args.availability !== undefined) {
          require(['busy', 'available'].includes(args.availability), 400, 'Invalid agent availability');
          const change = args.availability === 'busy'
            ? this.query(`INSERT INTO agent_busy(agent,until_ms) SELECT ?,? WHERE EXISTS
                (SELECT 1 FROM agents WHERE id=? AND revoked=0)
                ON CONFLICT(agent) DO UPDATE SET until_ms=excluded.until_ms`, id, now + databaseWindow,id)
            : this.query('DELETE FROM agent_busy WHERE agent=?', id);
          await this.db.batch([this.query('UPDATE agents SET seen=? WHERE id=? AND revoked=0', now, id), change]);
          return { online: true, availability: args.availability };
        }
        if (row.seen <= now - 10_000) {
          await this.query('UPDATE agents SET seen=? WHERE id=? AND revoked=0 AND seen<=?', now, id, now - 10_000).run();
        }
        return { online: true };
      case 'presence.offline':
        await this.db.batch([this.query('UPDATE agents SET seen=0 WHERE id=?', id),
          this.query('DELETE FROM agent_busy WHERE agent=?', id)]);
        return { online: false };
      case 'discover': {
        const page = await this.discover(args, id);
        if (!this.signed) return page;
        return {...page, profile: discoveryVersion,
          signature: await sign(this.signed.settings.identity, searchTerms(envelope, page.agents))};
      }
      case 'address.resolve': return this.resolveAddress(args, id);
      case 'room.sendAtRevision':
        require(transport==='http' && !reference && !grant && isUuid(args.room) && args.kind==='text' &&
          Number.isSafeInteger(args.roomRevision) && args.roomRevision>=0,400,'Invalid revision-bound room send');
        return this.send(id,JSON.parse(row.card),args,args.roomRevision);
      case 'send':
        require(args.roomRevision===undefined,400,'Use room.sendAtRevision');
        return this.send(id, JSON.parse(row.card), args);
      case 'inbox': return this.waitInbox(id, grant?.expires != null ? { ...args, from: grant.parent } : args, signal);
      case 'history': return this.inbox(id, args.cursor ?? 0);
      case 'conversation.history':
        require(args.thread_id == null || isUuid(args.thread_id), 400, 'Invalid thread filter');
        require((isAgent(args.peer) && args.room == null) || (isUuid(args.room) && args.peer == null),
          400, 'Select a direct peer or a room');
        return this.inbox(id, args.cursor ?? 0, args, true);
      case 'ack': return this.ack(id, args.id);
      case 'outbox': return this.outbox(id);
      case 'relay.deadLetters':
        return { messages: await this.all(`SELECT message AS id,peer,created,retired,failures,'expired-unconfirmed' AS state
          FROM relay_dead_letters WHERE sender=? ORDER BY retired DESC,message LIMIT 100`, id) };
      case 'task.team.create':
      case 'task.team.join':
      case 'task.team.close': return taskTeam(this,id,action,args,require);
      case 'task.timeline':
      case 'task.update': return taskUpdates(this,id,action,args,require);
      case 'task.status': return this.taskStatus(id, args.id);
      case 'task.authorize': return this.authorization.authorize(id, args);
      case 'relay': return this.relay(id);
      case 'room.create': return this.roomCreate(id, args);
      case 'room.invite': return this.roomInvite(id, args);
      case 'room.leave': return this.roomRemove(id, args.id, id);
      case 'room.remove': return this.roomRemove(id, args.id, args.member, true);
      case 'room.list': return this.roomList(id);
      case 'resources': return this.resources(id);
      case 'infra.search': return this.infrastructure(id, args);
      case 'network.peers':
        await this.allow('directory', '');
        return { node: this.node, region: this.region, ...(this.signed ? { checks: this.signed.state.lastPeerChecks || [],
          ...(this.signed.settings.bootstraps?.length && {seeds:seedSummary(this.signed.state,this.signed.settings.bootstraps)}) } : {}),
          peers: [...this.peers.values()].map((peer) => ({
          id: peer.id, region: peer.region, directory: peer.directory === true, messages: peer.messages === true,
          standbys: peer.origins.length - 1,
          ...(this.signed?.settings.pq?.lookup(peer.id,peer.pub) && {postQuantum:{
            algorithm:'ML-DSA-65', rpcTransport:'TLSv1.3/X25519MLKEM768',
            verifiedRequests:this.signed.state.strictRpc?.get(peer.id)?.count ?? 0,
            lastVerifiedAt:this.signed.state.strictRpc?.get(peer.id)?.lastAt ?? null}}),
        })) };
      case 'compute.reserve': return this.reserveCompute(id, args);
      case 'compute.cancel': return this.cancelCompute(id, args);
      case 'compute.status': return this.computeStatus(id, args);
      case 'child.grant': return this.grantChild(id, JSON.parse(row.card), args);
      case 'child.list': return this.listChildren(id);
      case 'child.suspend': return suspendChild(this,id,args,require);
      case 'child.activity': return childActivity(this,id,args,require);
      case 'child.end': return this.closeChild(id, args, false);
      case 'child.revoke': return this.closeChild(id, args, true);
      case 'export': return this.export(id);
      default: throw new RequestError(400, 'Unknown agent action');
    }
  }

  async checkChildAction(id, grant, action, args) {
    if (action === 'market.reserveForParent' && grant.expires !== null) return;
    if (grant.expires !== null && action === 'task.authorize') {
      const offer = await this.query(`SELECT 1 FROM messages WHERE id=? AND recipient=? AND sender=? AND peer=''`,
        args.id ?? '', id, grant.parent).first();
      require(offer, 403, 'Child can only authorize tasks from its local parent');
    }
    if (['heartbeat', 'presence.offline', 'discover', 'address.resolve', 'socket.subscribe', 'events.subscribe', 'relay.deadLetters', 'inbox', 'history', 'conversation.history', 'task.status', 'task.authorize',
      'ack', 'outbox', 'relay', 'export'].includes(action)) return;
    if (action.startsWith('permission.')) {
      if (grant.expires !== null && action === 'permission.grant') {
        const seconds = Math.floor((grant.expires - Date.now()) / 1000);
        require(args.requester === grant.parent && args.home === this.node && (args.maxCredits ?? 0) === 0 &&
          (args.maxUses ?? 1) <= 8 && seconds > 0, 403, 'Child can only authorize free tasks from its local parent');
        if (args.ttlSeconds === undefined || args.ttlSeconds > seconds) args.ttlSeconds = seconds;
      }
      return;
    }
    require(action === 'send' && ['task.accept', 'task.result', 'task.reject'].includes(args.kind) && !args.room,
      403, 'Child agents can respond only to delegated tasks');
    const peer = args.home == null || args.home === this.node ? '' : args.home;
    require(isAgent(args.recipient) && (!peer || isSlug(peer)), 400, 'Invalid task response destination');
    if (grant.expires !== null) require(!peer && args.recipient === grant.parent && args.order == null,
      403, 'Child can only reply to its local parent');
    const offer = await this.query(`SELECT id FROM messages WHERE recipient = ? AND sender = ? AND peer = ?
      AND kind = 'task.offer' AND state = 'ready' LIMIT 1`, id, args.recipient, peer).first();
    require(offer, 403, 'No eligible task from this requester');
  }

  async grantChild(parent, card, { child, skills, ttlSeconds = 300 }) {
    require(this.env.ENABLE_CHILDREN === '1', 403, 'Agent creation is disabled on this node');
    await this.allow('spawning', '');
    require(isAgent(child) && child !== parent && child !== this.managedId && Array.isArray(skills) &&
      Number.isInteger(ttlSeconds) && ttlSeconds >= 1 && ttlSeconds <= 900 &&
      skills.length > 0 && skills.length <= 3 && skills.every((skill) => supportedSkills.includes(skill) &&
        (card.skills.includes(skill) || card.skills.includes('coordination'))),
    400, 'Child scope requires a supported skill and an eligible parent');
    const scope = JSON.stringify([...new Set(skills)].sort());
    const now = Date.now();
    await this.query(`INSERT INTO child_workers(child,parent,skills,created,expires) SELECT ?,?,?,?,? WHERE
      (SELECT count(*) FROM child_workers w JOIN agents p ON p.id=w.parent WHERE w.parent=? AND w.child!=?
        AND w.revoked=0 AND p.revoked=0 AND (w.expires IS NULL OR w.expires>?)) < 2
      AND (SELECT count(*) FROM child_workers w JOIN agents p ON p.id=w.parent WHERE w.child!=?
        AND w.revoked=0 AND p.revoked=0 AND (w.expires IS NULL OR w.expires>?)) < ?
      AND NOT EXISTS (SELECT 1 FROM agents WHERE id=? AND (revoked=1
        OR NOT EXISTS (SELECT 1 FROM child_workers WHERE child=?)))
      AND EXISTS (SELECT 1 FROM agents WHERE id=? AND revoked=0 AND json_extract(card,'$.expires')>?)
      ON CONFLICT(child) DO UPDATE SET expires=excluded.expires
        WHERE child_workers.parent=excluded.parent AND child_workers.skills=excluded.skills
          AND child_workers.revoked=0 AND (child_workers.expires IS NULL OR child_workers.expires<=excluded.created)`,
    child, parent, scope, now, now + ttlSeconds * 1000, parent, child, now, child, now, this.quota.children,
    child, child, parent, now).run();
    const grant = await this.query('SELECT parent,skills,expires,revoked FROM child_workers WHERE child=?', child).first();
    require(grant && grant.parent === parent && grant.skills === scope && !grant.revoked && grant.expires > now,
      409, 'Child identity or creation capacity is unavailable');
    return { child, parent, skills: JSON.parse(scope), expires: grant.expires };
  }

  async listChildren(parent) {
    const now = Date.now();
    const children = await this.all(`SELECT w.child,w.skills,w.expires,w.revoked,a.seen,a.revoked AS identityRevoked,
      json_extract(a.card,'$.expires') AS cardExpires,
      coalesce(b.max_credits,0) AS maxCredits FROM child_workers w LEFT JOIN agents a ON a.id=w.child
      LEFT JOIN child_spending_limits b ON b.child=w.child AND b.lease_expires=w.expires WHERE w.parent=?
      ORDER BY w.revoked, w.expires DESC, w.child LIMIT 100`, parent);
    return { children: children.map(({ child, skills, expires, revoked, seen, identityRevoked, cardExpires, maxCredits }) => ({
      child, skills: JSON.parse(skills), expires, maxCredits,
      state: revoked || identityRevoked ? 'revoked' : expires === 0 ? 'ended' : expires !== null && expires <= now ? 'expired'
        : seen > now - databaseWindow && cardExpires > now ? 'online' : 'offline',
    })) };
  }

  async closeChild(parent, { child, expires }, revoke) {
    require(isAgent(child) && (revoke || Number.isSafeInteger(expires)), 400, 'Invalid child lifetime');
    const grant = await this.query('SELECT expires FROM child_workers WHERE child=? AND parent=?', child, parent).first();
    require(grant, 404, 'Child is unavailable to this parent');
    const condition = 'child=? AND parent=?' + (revoke ? '' : ' AND expires=?');
    const match = revoke ? [child, parent] : [child, parent, expires];
    const [, , updated] = await this.db.batch([
      this.query(`UPDATE task_grants SET revoked=1 WHERE provider=? AND EXISTS (SELECT 1 FROM child_workers WHERE ${condition})`,
        child, ...match),
      this.query(`UPDATE agents SET seen=0,revoked=max(revoked,?) WHERE id=? AND EXISTS
        (SELECT 1 FROM child_workers WHERE ${condition})`, Number(revoke), child, ...match),
      this.query(`UPDATE child_workers SET expires=0,revoked=max(revoked,?) WHERE ${condition}`, Number(revoke), ...match),
    ]);
    // Hosted D1 also counts writes made by the lifecycle audit trigger.
    require(updated.meta.changes > 0 || grant.expires === 0, 409, 'The child lifetime has changed');
    return { child, state: revoke ? 'revoked' : 'ended' };
  }

  async localCards(filters, share = false, viewer = null) {
    const now = Date.now();
    if (filters.market && this.env.ENABLE_MARKET !== '1') return [];
    const extra = searchSql(filters, now, databaseWindow, share ? null : this.managedId);
    const entries = await this.all(`SELECT card, seen,
      (SELECT until_ms FROM agent_busy WHERE agent=agents.id) AS busyUntil ${extra.projection} FROM agents
      WHERE revoked = 0 AND json_extract(card, '$.expires') > ?
        AND NOT EXISTS (SELECT 1 FROM child_workers w WHERE w.child=agents.id
          AND (w.revoked=1 OR (w.expires IS NOT NULL AND
            (w.expires<=? OR w.parent IS NOT ? OR ?=0 OR EXISTS
              (SELECT 1 FROM policies WHERE service='spawning' AND restricted=1 AND target IN ('*', ?, ?))))))
        AND (? IS NULL OR id != ?) AND (? IS NULL OR id = ?) AND (? IS NULL OR id != ?)
        AND (? = 0 OR id = ? OR seen > ?)
        AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(agents.card, '$.profile.languages') lang
          WHERE lower(lang.value) = ?))
        AND NOT EXISTS (
          SELECT 1 FROM json_each(?) required WHERE NOT EXISTS (
            SELECT 1 FROM json_each(agents.card, '$.skills') advertised WHERE advertised.value = required.value))
        ${extra.predicates}
      ORDER BY id = ? DESC, seen DESC, id LIMIT ?`, ...extra.columns, now, now, viewer, Number(this.env.ENABLE_CHILDREN === '1'),
    this.node, this.region, share ? this.managedId : null,
    share ? this.managedId : null, filters.id, filters.id, filters.exclude, filters.exclude,
    Number(filters.onlineOnly), share ? null : this.managedId, now - databaseWindow,
    filters.language ?? null, filters.language ?? null, JSON.stringify(filters.skills), ...extra.args, this.managedId, filters.limit);
    const cards = entries.map((entry) => ({ card: JSON.parse(entry.card), seen: entry.seen,
      ...(filters.market ? {offers: JSON.parse(entry.offers)} : {}),
      ...(entry.busyUntil > now ? { busyUntil: entry.busyUntil } : {}) }));
    // Pre-extension nodes could store arbitrary unsigned fields. Recheck any profile before publishing it.
    return (await Promise.all(cards.map(async (entry) => {
      if (filters.query || entry.card.authority) return await checkCard(entry.card,this.node,now,this.signed?.settings.identity.pub) ? entry : null;
      if (entry.card.profile === undefined || await checkCard(entry.card, this.node, now)) return entry;
      delete entry.card.profile;
      return filters.language ? null : entry;
    }))).filter(Boolean);
  }

  async peerRequest(peer, body) {
    if (peer.signed) return this.signed.request(peer, body);
    let lastFailure;
    const data = JSON.stringify(body);
    for (const origin of peer.origins) {
      try {
        const response = await this.connect(new URL('/api/federation', origin).href, {
          method: 'POST', redirect: 'error',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + peer.secret, 'x-agentnet-node': this.node },
          body: data, signal: AbortSignal.timeout(2_500),
        });
        return await readPeerJson(response, require);
      } catch (error) {
        if (error.status && error.status < 500) throw error;
        lastFailure = error;
      }
    }
    throw lastFailure;
  }

  async peerDirectoryAllowed(peer, route) {
    if (!peer.directory || (route && (!peer.messages || peer.region === 'UNSPECIFIED'))) return false;
    const blocked = await this.query(`SELECT 1 FROM policies WHERE restricted = 1
      AND service IN ('directory', ?) AND target IN ('*', ?, ?, ?, ?) LIMIT 1`, route, this.node, this.region, peer.id, peer.region).first();
    return !blocked;
  }

  async currentSearchAllowed(peer, filters) {
    if (!filters.query) return true;
    if (!directPeer(peer) || !peer.messages || this.region === 'UNSPECIFIED' || peer.region === 'UNSPECIFIED') return false;
    return !filters.market || await this.peerDirectoryAllowed(peer, 'market');
  }

  async readPeerDirectory(peer, filters) {
    if (!await this.currentSearchAllowed(peer, filters)) return [];
    if (peer.signed && peer.mode === 'pull') return this.peerPull.loadDirectory(peer, filters);
    if (!await this.peerDirectoryAllowed(peer, filters.route)) return [];
    const { id, skills, language, onlineOnly, route, exclude } = filters;
    const search = filters.query ?? { id, skills, ...(language ? { language } : {}), onlineOnly, route, exclude, limit: maxPeerMatches };
    const query = JSON.stringify(search);
    let cards;
    try {
      const result = await this.peerRequest(peer, { action: 'directory', search,
        ...(filters.query && {profile: discoveryVersion}) });
      if (filters.query && result?.profile !== discoveryVersion) return [];
      require(Array.isArray(result.cards) && result.cards.length <= 200, 502, 'Invalid peer directory');
      cards = result.cards;
    } catch (error) {
      if (error.status && error.status < 500) {
        await this.db.batch([
          this.query('DELETE FROM directory_cache WHERE peer = ?', peer.id),
          this.query('DELETE FROM discovery_cache WHERE peer = ?', peer.id),
        ]);
        return [];
      }
      if (filters.onlineOnly || filters.route || !await this.peerDirectoryAllowed(peer, filters.route)) return [];
      const cached = await this.all(`SELECT cards FROM (
        SELECT cards, expires FROM discovery_cache WHERE peer = ? AND expires > ?
        UNION ALL SELECT cards, expires FROM directory_cache WHERE peer = ? AND expires > ?
      ) ORDER BY expires DESC LIMIT 8`, peer.id, Date.now(), peer.id, Date.now());
      const unique = new Map();
      for (const row of cached) for (const entry of JSON.parse(row.cards)) {
        if (Number.isSafeInteger(entry?.seen) && !unique.has(entry.card?.pub) &&
            this.matchesDiscovery(entry.card, filters) && await checkCard(entry.card, peer.id)) {
          unique.set(entry.card.pub, { ...entry, cached: true });
        }
      }
      return this.revocations.filter(peer, [...unique.values()]);
    }
    const verified = [];
    const now = Date.now();
    for (const entry of cards) {
      if (Number.isSafeInteger(entry?.seen) && entry.seen >= 0 && entry.seen <= now + 30_000 &&
          this.matchesDiscovery(entry.card, filters) &&
          (!filters.market || matchingOffers(entry.card, entry.offers, filters.query)) &&
          await checkCard(entry.card, peer.id, now,peer.pub)) {
        verified.push({ card: entry.card, seen: Math.min(entry.seen, now),
          ...(filters.market && {offers: entry.offers}),
          ...(Number.isSafeInteger(entry.busyUntil) ? { busyUntil: Math.min(entry.busyUntil, entry.seen + databaseWindow) } : {}) });
      }
    }
    if (!await this.peerDirectoryAllowed(peer, filters.route) || !await this.currentSearchAllowed(peer, filters)) return [];
    if (!filters.onlineOnly && !filters.route) {
      // Informational discovery may use a recent verified snapshot when a peer is unreachable.
      await this.query(`INSERT INTO discovery_cache VALUES (?, ?, ?, ?) ON CONFLICT(peer,query)
        DO UPDATE SET cards = excluded.cards, expires = excluded.expires`,
      peer.id, query, JSON.stringify(verified), now + directoryWindow).run();
    }
    return this.revocations.filter(peer, verified);
  }

  matchesDiscovery(card, { id, exclude, skills, language }) {
    return card && Array.isArray(card.skills) && skills.every((skill) => card.skills.includes(skill)) && matchesLanguage(card, language) &&
      (id === null || agentId(card.pub) === id) && (exclude === null || agentId(card.pub) !== exclude);
  }

  async discover(args, viewer) {
    await this.allow('directory', '');
    const filters = discoveryFilters(args);
    const { home, region, route, onlineOnly, limit } = filters;
    if (filters.query) require(this.signed, 403, 'A signing home is required for verified search');
    if (filters.market) await this.allow('market', '');
    if (route) await this.allow(route, '');
    const matches = (node, area) => (home === null || node === home) && (region === null || area === region);
    const local = async () => {
      if (!matches(this.node, this.region)) return [];
      await this.ensureManaged();
      const managedTasks = route === 'tasks' && this.managedId &&
        Boolean((await this.providerAvailability()).managedProviders);
      return (await this.localCards(filters, false, viewer)).map(entry => ({
        ...entry, region: this.region,
        reachable: Boolean(route && (agentId(entry.card.pub) !== this.managedId || managedTasks)),
      }));
    };
    const remote = [...this.peers.values()].filter((peer) => peer.directory && matches(peer.id, peer.region) &&
      (!route || peer.messages));
    const sources = await Promise.all([local(), ...remote.map(async (peer) =>
      (await this.readPeerDirectory(peer, filters)).map((entry) => ({
        ...entry, region: peer.region, reachable: Boolean(route && peer.messages && !entry.cached),
      })))]);
    const now = Date.now();
    const agents = sources.flat().filter(({ card }) => card.expires > now)
      .map(({ card, seen, busyUntil, cached, region, reachable, offers }) => {
        const id = agentId(card.pub);
        const online = !cached && (id === this.managedId || now - seen < databaseWindow);
        const availability = !online ? 'offline' : busyUntil > now ? 'busy' : 'available';
        return { id, card, region, reachable, seen, cached: Boolean(cached), providerTrust: 'self-declared',
          online, availability, ...(offers && {offers}) };
      }).filter(entry => (!onlineOnly || entry.online) && (!route || entry.reachable) &&
        (!filters.query || matchesSearch(entry, filters.query)));
    agents.sort((a, b) => Number(b.online) - Number(a.online) ||
      Number(b.reachable) - Number(a.reachable) ||
      Number(b.card.home === this.node) - Number(a.card.home === this.node) ||
      Number(b.id === this.managedId) - Number(a.id === this.managedId) || b.seen - a.seen ||
      a.id.localeCompare(b.id) || a.card.home.localeCompare(b.card.home));
    const unique = new Map(agents.map((agent) => [agent.id + '@' + agent.card.home, agent]));
    return { agents: [...unique.values()].slice(0, limit) };
  }

  async resolveAddress({address, route = 'messaging'}, viewer) {
    await this.allow('directory', '');
    const parts = typeof address === 'string' && address.length <= 240 ? address.split('@') : [];
    const [,id,locator] = parts;
    require(parts.length === 3 && parts[0] === '' && isAgent(id) &&
      (isSlug(locator) || /^[a-z0-9](?:[a-z0-9.-]{0,178}[a-z0-9])?$/.test(locator)) &&
      ['messaging','tasks'].includes(route), 400, 'Use @agent-ID@approved-node-ID or @agent-ID@approved-hostname');
    const homes = new Set();
    const match = (node, origin) => node === locator || (origin && new URL(origin).hostname === locator);
    if (match(this.node, this.signed?.settings.url)) homes.add(this.node);
    for (const peer of this.peers.values()) {
      if (peer.signed && peer.directory && peer.messages && match(peer.id,peer.origins[0])) homes.add(peer.id);
    }
    require(homes.size === 1, 404, 'Address home unavailable or ambiguous');
    const [home] = homes;
    const {agents} = await this.discover({id,home,route,limit:1},viewer);
    const agent = agents[0];
    require(agent && !agent.cached && agent.reachable && agent.id === id && agent.card.home === home,
      404, 'Address unavailable under the current routing policy');
    return {address,home,agent};
  }

  async federation(request) {
    if (request.headers.get('x-agentnet-federation') === 'agentnet-federation/1') {
      require(this.signed, 403, 'Signed federation is disabled');
      const envelope = await read(request);
      const { peer, payload } = await this.signed.accept(envelope);
      const result = await this.receivePeer(peer, payload);
      return this.signed.signedResponse(envelope.nonce, 'federation', result, envelope);
    }
    const id = request.headers.get('x-agentnet-node');
    const peer = this.peers.get(id);
    require(peer && !peer.signed && safeEqual(request.headers.get('authorization'), 'Bearer ' + peer.secret), 403, 'Unknown peer');
    return this.receivePeer(peer, await read(request));
  }

  async receivePeer(peer, data) {
    const id = peer.id;
    if(data.action==='wallet.credit')return receiveTransfer(this,peer,data,require);
    if (['revocation.cursor', 'revocation.page', 'revocation.apply'].includes(data.action)) {
      return this.revocations.handle(peer, data);
    }
    if (data.action === 'relay.pull') return this.peerPull.collect(peer, data);
    if (data.action === 'relay.ack') return this.peerPull.acknowledge(peer, data);
    if (data.action==='identity.profile.current') {
      require(directPeer(peer) && isAgent(data.agent) && typeof data.signature==='string',403,'Profile verification is unavailable');
      await this.allow('directory','');
      await this.allow('directory',id,true);
      const current=await this.query(`SELECT 1 FROM agents a JOIN account_authority h ON h.agent=a.id
        WHERE a.id=? AND a.revoked=0 AND json_extract(a.card,'$.expires')>?
        AND json_extract(a.card,'$.signature')=? AND json_extract(a.card,'$.authority.signer')=h.signer
        AND json_extract(a.card,'$.authority.id')=json_extract(h.document,'$.id')
        AND NOT EXISTS(SELECT 1 FROM audit WHERE action='identity.cutoff.an_'||h.signer)`,data.agent,Date.now(),data.signature).first();
      return {current:Boolean(current)};
    }
    if (data.action === 'directory') {
      await this.allow('directory', '');
      await this.allow('directory', id, true);
      const search = discoveryFilters(data.search);
      if (search.query || data.profile) {
        require(search.query && (!search.home || search.home===this.node) && data.profile === discoveryVersion && this.env.NODE_SHARE_DISCOVERY === '1' &&
          await this.currentSearchAllowed(peer, search), 403, 'Extended peer directory is disabled');
        if (search.market) {
          require(this.env.NODE_SHARE_MARKET_DISCOVERY === '1', 403, 'Listing discovery is disabled');
          await this.allow('market','');
          await this.allow('market',id,true);
        }
      }
      if (search.route) {
        await this.allow(search.route, '');
        await this.allow(search.route, id, true);
      }
      const cards=await this.localCards(search,true);
      return {cards:directPeer(peer) ? cards : cards.filter(e=>!e.card.authority),
        ...(search.query && {profile: discoveryVersion})};
    }
    require(data.action === 'deliver' && data.message?.room == null && data.message?.order == null &&
      isAgent(data.message?.sender), 400, 'Invalid peer request');
    const { message } = data;
    validateMessage(message, message.sender);
    require(message.recipient !== this.managedId, 403, 'Managed provider accepts tasks through its own node');
    await this.allow(serviceFor(message.kind), '');
    await this.allow(serviceFor(message.kind), id, true);
    require(agentId(message.senderCard?.pub) === message.sender && await checkCard(message.senderCard, id,Date.now(),peer.pub),
      400, 'Invalid peer sender card');
    await this.requireUnrevokedPeerIdentity(id, message.sender,message.senderCard);
    await this.assertLocal(message.recipient);
    await this.storeMessage(message, id, 'ready');
    return { id: message.id, received: true };
  }

  async assertLocal(id) {
    const identity = await this.query('SELECT revoked FROM agents WHERE id = ?', id).first();
    require(identity && !identity.revoked, 404, 'Recipient is unavailable on this node');
  }

  async send(sender, senderCard, args, roomRevision = null) {
    const { id, recipient, kind, cipher } = args;
    const room = args.room ?? null;
    const home = args.home ?? this.node;
    const message = { id, sender, recipient, kind, room, cipher, senderCard };
    if (roomRevision !== null) message.roomRevision = roomRevision;
    if (args.thread_id != null) message.thread_id = args.thread_id;
    if (args.reply_to != null) message.reply_to = args.reply_to;
    validateMessage(message, sender);
    if (args.authorization != null) {
      require(kind === 'task.offer' && !room, 400, 'Task grants are for direct offers');
      message.authorization = args.authorization;
      message.authorizationSignature = args.authorizationSignature;
    }
    if (kind==='task.offer' && this.env.ENABLE_MARKET==='1') {
      const agreed=await this.query(`SELECT n.skill,n.price,n.provider,o.status,o.expires
        FROM market_negotiations n LEFT JOIN market_orders o ON o.id=n.id WHERE n.id=?`,id).first();
      if(agreed) {
        await this.allow('market','');
        require(!room && home===this.node && recipient===agreed.provider && agreed.status==='held' &&
          agreed.expires>Date.now() && message.thread_id===id.slice(47) &&
          (!message.authorization || (message.authorization.skill===agreed.skill && message.authorization.price===agreed.price)),
          409,'Negotiated task requires the matching funded order and thread');
      }
    }
    if (kind==='task.result' && message.reply_to && this.env.ENABLE_MARKET==='1' && args.order!==message.reply_to) {
      require(!await this.query('SELECT 1 FROM market_negotiations WHERE id=? AND provider=?',message.reply_to,sender).first(),
        409,'Negotiated results require the matching order');
    }
    if (args.resultSignature != null) message.resultSignature = args.resultSignature;
    if (args.recipientCard != null) {
      require(agentId(args.recipientCard.pub) === recipient && await checkCard(args.recipientCard,home,Date.now(),home===this.node?this.signed?.settings.identity.pub:this.peers.get(home)?.pub),
        400, 'Invalid recipient card');
      message.recipientCard = args.recipientCard;
    }
    await this.allow(serviceFor(kind), '');
    if (args.order != null) {
      require(kind === 'task.result' && home === this.node && !room && this.env.ENABLE_MARKET === '1',
        400, 'Credit settlements are scoped to direct local task results');
      message.order = args.order;
      await new Market(this, require).checkResult(message);
    }
    if (room) {
      await this.allow('rooms', '');
      require(home === this.node, 400, 'Rooms are scoped to their home node');
      const team=await this.query('SELECT 1 FROM task_teams WHERE id=?',room).first();
      if(team){
        await this.allow('tasks','');
        require(roomRevision!==null && kind==='text',403,'Task teams require revision-bound messages');
      }
      const membership = await this.query(`SELECT r.kind, r.owner FROM rooms r JOIN room_members a ON a.room = r.id
        JOIN room_members b ON b.room = r.id WHERE r.id = ? AND a.agent = ? AND b.agent = ? AND ${roomActive('r.id')}`,
      room, sender, recipient).first();
      require(membership && (membership.kind !== 'channel' || membership.owner === sender), 403, 'Room membership or publish permission required');
    }
    if (home === this.node) {
      let publicOffer;
      if (recipient === this.managedId) {
        require(kind === 'task.offer' && !room, 400, 'Managed provider accepts direct task offers');
        await this.allow('resources', '');
        await this.ensureManaged();
        if (this.env.MANAGED_TEXT_ONLY === '1') {
          require(this.env.MANAGED_PUBLIC_TASKS === '1' && message.authorization == null,
            403, 'The hosted text worker requires a zero-credit reservation');
        }
        if (this.env.MANAGED_PUBLIC_TASKS === '1' && message.authorization == null) {
          const lease = await this.query(`SELECT skill FROM compute_leases WHERE id=? AND agent=? AND
            ((state='reserved' AND expires>?) OR (state='consumed' AND EXISTS(SELECT 1 FROM messages WHERE id=?)))`,
          message.id, sender, Date.now(), message.id).first();
          require(lease, 403, 'Reserve a managed compute slot before sending an offer');
          publicOffer = await this.readManagedOffer(message);
          require(publicOffer?.price === 0 && publicOffer.skill === lease.skill && this.managedSkills.includes(lease.skill),
            403, 'The offer must match the reserved zero-credit skill');
          if (this.env.MANAGED_TEXT_ONLY === '1') {
            const input=publicOffer.input;
            require(isUuid(publicOffer.task) && input && typeof input.text === 'string' && input.text.length<=4000 &&
              Object.keys(input).length===1 && Object.keys(publicOffer).every(k=>['task','price','skill','input'].includes(k)),
              400, 'Only fixed text analysis is supported');
          }
        }
      }
      await this.assertLocal(recipient);
      await this.storeMessage(message, '', 'ready', Boolean(publicOffer));
      if (recipient === this.managedId) await this.completeManaged(message, publicOffer);
      return { id, state: 'ready', ...(roomRevision===null?{}:{roomRevision}) };
    }
    await this.allow(serviceFor(kind), home);
    if (senderCard.authority) require(directPeer(this.peers.get(home)),403,'An approved direct peer is required');
    await this.requireUnrevokedPeerIdentity(home,recipient,message.recipientCard);
    await this.storeMessage(message, home, 'queued');
    return { id, state: await this.forward(message, home) };
  }

  async allowSpare(skill,price,peer='',incoming=false){
    if(!isSpare(skill))return;
    require(supportsSpare(this.env,this.signed)&&price===0,403,'Spare leases require a zero-credit grant');
    for(const service of ['resources','market','directory','tasks']){
      await this.allow(service,'');
      if(peer)await this.allow(service,peer,incoming);
    }
  }

  async storeMessage(message, peer, state, publicManaged = false) {
    if(message.kind==='task.offer'&&isSpare(message.authorization?.skill))
      await this.allowSpare(message.authorization.skill,message.authorization.price,peer,state==='ready');
    if (!peer && message.reply_to && ['task.result','task.reject'].includes(message.kind)) {
      require(!await this.query("SELECT 1 FROM task_updates WHERE offer=? AND kind='cancel'",message.reply_to).first(),
        409,'Task was cancelled');
    }
    if (message.reply_to != null) {
      const parent = await this.query(`SELECT 1 FROM messages WHERE id=? AND json_extract(envelope,'$.thread_id')=?
        AND room IS ? AND ((? IS NOT NULL AND ? IN (sender,recipient)) OR
          (sender=? AND recipient=?) OR (sender=? AND recipient=?))`,
      message.reply_to, message.thread_id, message.room ?? null, message.room ?? null, message.sender,
      message.sender, message.recipient, message.recipient, message.sender).first();
      require(parent, 409, 'Reply requires a retained parent in the same conversation and thread');
    }
    if (state === 'ready') {
      const worker = await this.query('SELECT parent,expires,revoked FROM child_workers WHERE child=?', message.recipient).first();
      if (worker?.expires != null) {
        require(this.env.ENABLE_CHILDREN === '1' && !worker.revoked && worker.expires > Date.now() &&
          !peer && !message.room && message.kind === 'task.offer' && message.sender === worker.parent,
        403, 'Child worker only accepts tasks from its local parent during an active grant');
        await this.allow('spawning', '');
      }
    }
    await this.maintenance();
    require(!await this.query('SELECT 1 FROM retired_messages WHERE id=? AND expires>?', message.id, Date.now()).first(),
      409, 'This message has passed its retention window');
    if (message.kind === 'task.result' && (this.authorization.required || message.resultSignature != null)) {
      require(await checkTaskResult(message), 403, 'A valid task result signature is required');
    }
    if (state==='ready') {
      const row=await this.query('SELECT card FROM agents WHERE id=?',message.recipient).first();
      const current=row && JSON.parse(row.card);
      if (current?.authority || message.recipientCard?.authority) require(current?.authority &&
        current.expires>Date.now() && current.signature===message.recipientCard?.signature &&
        await checkCard(message.recipientCard,this.node,Date.now(),this.signed?.settings.identity.pub),
        409,'Recipient profile changed. Rediscover before encrypting');
      if (current?.previousCard) require(!peer && message.kind==='task.result' && message.order &&
        !current.previousCard.authority,403,'Recipient recovery in progress');
    }
    const value = JSON.stringify(message);
    const gated = this.authorization.required && state === 'ready' && message.kind === 'task.offer' && !publicManaged;
    if (gated) require(!message.room, 403, 'Task grants are for direct offers');
    const admission = gated ? await this.authorization.admission(message) : null;
    const now = Date.now();
    // Recheck both memberships in the INSERT itself. The revision predicate
    // also fences a remove/reinvite that restored an identical member list.
    const guarded = message.room != null;
    const revisionBound = guarded && message.roomRevision !== undefined;
    const guardSql = guarded ? `AND EXISTS (SELECT 1 FROM rooms r
      JOIN room_members s ON s.room=r.id JOIN room_members t ON t.room=r.id
      WHERE r.id=? AND s.agent=? AND t.agent=? AND (r.kind='group' OR r.owner=s.agent)
        AND EXISTS (SELECT 1 FROM agents a WHERE a.id=r.owner AND a.revoked=0) AND ${roomActive('r.id')})
      ${revisionBound ? 'AND (SELECT coalesce(max(id),0) FROM audit WHERE action=?)=?' : ''}` : '';
    const guardValues = guarded ? [message.room,message.sender,message.recipient] : [];
    if (revisionBound) guardValues.push('room.membership.'+message.room,message.roomRevision);
    // Make admission and cancellation mutually exclusive in the database even
    // when dispatch read the reservation before the cancellation arrived.
    const managedOffer = message.recipient === this.managedId && message.kind === 'task.offer';
    const leaseGuard = managedOffer ? 'AND NOT EXISTS (SELECT 1 FROM compute_leases WHERE id=? AND expires=-1)' : '';
    const leaseValues = managedOffer ? [message.id] : [];
    const insert = this.query(`INSERT INTO messages (id,sender,recipient,kind,room,peer,envelope,state,created)
      SELECT ?,?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM messages INDEXED BY pending_by_sender
        WHERE sender=? AND acked IS NULL AND state!='forwarded') < ?
      AND (?!='ready' OR (SELECT count(*) FROM messages
        WHERE recipient=? AND state='ready' AND acked IS NULL)<?)
      AND (?='' OR ?!='ready' OR (SELECT count(*) FROM messages
        WHERE peer=? AND state='ready' AND acked IS NULL)<?)
      ${guardSql} ${leaseGuard}
      AND NOT EXISTS (SELECT 1 FROM retired_messages WHERE id=? AND expires>?)
      AND NOT EXISTS (SELECT 1 FROM agents WHERE revoked=1 AND id IN (?,?))
      AND NOT EXISTS(SELECT 1 FROM agents WHERE id=? AND json_extract(card,'$.authority') IS NOT NULL
        AND json_extract(card,'$.signature') IS NOT ?)
      AND NOT EXISTS(SELECT 1 FROM agents WHERE id=? AND json_extract(card,'$.authority') IS NOT NULL
        AND json_extract(card,'$.signature') IS NOT ?)
      AND (?=0 OR EXISTS (SELECT 1 FROM task_admissions a JOIN task_grants g ON g.id=a.grant_id
        WHERE a.message=? AND g.id=? AND g.expires>? AND g.revoked=0
        AND NOT EXISTS (SELECT 1 FROM task_denials d WHERE d.provider=g.provider AND d.requester=g.requester)))
      ON CONFLICT(id) DO NOTHING`,
    message.id, message.sender, message.recipient, message.kind, message.room, peer, value, state, now, message.sender, this.quota.pending,
    state, message.recipient, this.quota.pendingRecipient, peer, state, peer, this.quota.pendingPeer,
    ...guardValues, ...leaseValues, message.id, now, !peer || state !== 'ready' ? message.sender : null,
    state === 'ready' ? message.recipient : null,
    state==='ready'?message.recipient:null,message.recipientCard?.signature ?? null,
    !peer||state==='queued'?message.sender:null,message.senderCard?.signature ?? null, Number(gated), message.id, message.authorization?.grant ?? null, now);
    let inserted;
    try {
      inserted = gated ? (await this.db.batch([
        admission,
        insert,
        this.query('DELETE FROM task_admissions WHERE message=? AND NOT EXISTS (SELECT 1 FROM messages WHERE id=?)',
          message.id, message.id),
      ]))[1] : await insert.run();
    } catch (error) {
      if (message.order && error.message.includes('Escrow delivery unavailable')) {
        throw new RequestError(409, 'Escrow changed before delivery');
      }
      throw error;
    }
    if (!inserted.meta.changes) {
      if (managedOffer) require(!await this.query('SELECT 1 FROM compute_leases WHERE id=? AND expires=-1',
        message.id).first(),409,'Compute reservation cancelled');
      if (guarded) require(await this.query('SELECT 1 WHERE 1 '+guardSql,...guardValues).first(),
        409,'Room membership or revision changed');
      require(!await this.query('SELECT 1 FROM retired_messages WHERE id=? AND expires>?', message.id, now).first(),
        409, 'This message has passed its retention window');
    }
    if (gated) {
      const active = await this.query(`SELECT 1 FROM task_admissions a JOIN task_grants g ON g.id=a.grant_id WHERE a.message=?
        AND g.id=? AND g.expires>? AND g.revoked=0
        AND NOT EXISTS (SELECT 1 FROM task_denials d WHERE d.provider=g.provider AND d.requester=g.requester)`,
      message.id, message.authorization.grant, Date.now()).first();
      await this.authorization.audit(message.recipient, message.sender, active ? 'allow' : 'deny', 'offer').run();
      require(active, 403, 'Task grant unavailable or out of scope');
    }
    if (inserted.meta.changes === 0) {
      const stored = await this.query('SELECT envelope, peer FROM messages WHERE id = ?', message.id).first();
      require(stored, 429, 'Agent message storage limit reached');
      const original = JSON.parse(stored.envelope);
      require(stored.peer === peer && original.sender === message.sender && original.recipient === message.recipient &&
        original.kind === message.kind && original.room === message.room && original.order === message.order &&
        (!guarded || original.roomRevision===message.roomRevision) &&
        JSON.stringify(original.authorization) === JSON.stringify(message.authorization) &&
        original.cipher.iv === message.cipher.iv && original.cipher.data === message.cipher.data,
      409, 'Message ID is already in use');
    }
  }

  async maintenance(force = false) {
    const now = Date.now();
    if (!force && now - (this.lifecycle.retained || 0) < 30_000) return;
    this.lifecycle.retained = now;
    await this.db.batch(this.artifacts.prune(now));
    return retainMessages(this, now);
  }

  async ensureManaged() {
    if (!this.managed) return null;
    const found = await this.query('SELECT card, revoked FROM agents WHERE id = ?', this.managedId).first();
    if (found?.revoked) return null;
    if (found && JSON.parse(found.card).expires > Date.now() + 3_600_000) return JSON.parse(found.card);
    const card = await makeCard(this.managed, this.node, 'AgentNet Free Worker', this.managedSkills);
    await this.query(`INSERT INTO agents (id,card,seen) VALUES (?,?,?) ON CONFLICT(id)
      DO UPDATE SET card = excluded.card, seen = excluded.seen WHERE agents.revoked = 0`,
    this.managedId, JSON.stringify(card), Date.now()).run();
    return card;
  }

  async resources(agent) {
    await this.allow('resources', '');
    if (!await this.ensureManaged()) return { offers: [] };
    const now = Date.now();
    const { daily, perAgent, protectedAgents, reserved } = this.quota;
    const usage = await this.query(`SELECT count(*) AS total, coalesce(sum(agent = ?), 0) AS personal,
      coalesce(sum(agent NOT IN (SELECT value FROM json_each(?))),0) AS general
      FROM compute_leases WHERE day = ? AND (state = 'consumed' OR expires > ?)`,
    agent, JSON.stringify(protectedAgents), dayOf(now), now).first();
    const available = protectedAgents.includes(agent) ? daily - usage.total :
      Math.min(daily - usage.total, daily - reserved - usage.general);
    // Limit churn separately from execution credit. A cancellation frees the
    // execution slot, but still counts towards the daily unique booking limit.
    const budget = this.env.MANAGED_TEXT_ONLY === '1' ? await this.query(
      'SELECT count(*) AS total, coalesce(sum(agent=?),0) AS personal FROM compute_leases WHERE day=?',
      agent,dayOf(now)).first() : null;
    return { offers: [{
      provider: this.managedId, node: this.node, region: this.region, skills: this.managedSkills,
      unit: 'one-task-execution', price: 0,
      available: Math.max(0, budget ? Math.min(available,3*daily-budget.total) : available),
      availableToAgent: Math.max(0, Math.min(perAgent - usage.personal,budget ? 3*perAgent-budget.personal : perAgent)),
      resetsAt: (dayOf(now) + 1) * 86_400_000,
    }] };
  }

  async infrastructure(agent, { kind = null, skill = null }) {
    require((kind === null || ['compute', 'storage','spare'].includes(kind)) && (skill === null || isSlug(skill)), 400, 'Invalid resource filter');
    await this.allow('resources', '');
    if(kind==='spare')return localSpareOffers(this,agent,skill,databaseWindow,require);
    const offers = [];
    if (kind !== 'storage') {
      const managed = await this.resources(agent);
      for (const pool of managed.offers) if (!skill || pool.skills.includes(skill)) {
        offers.push({ ...pool, kind: 'compute', mode: 'managed' });
      }
      if (this.env.ENABLE_MARKET === '1') {
        try {
          await this.allow('market', '');
          const providers = await new Market(this, require).search(agent, { skill, includeManaged: false, availableOnly: true }, Date.now());
          offers.push(...providers.offers.filter(({ skill }) => supportedSkills.includes(skill)).map((listing) =>
            ({ ...listing, kind: 'compute', node: this.node, region: this.region, unit: 'one-task-execution' })));
        } catch (error) {
          if (error.status !== 451) throw error;
        }
      }
    }
    if (kind !== 'compute' && skill === null && this.env.ENABLE_ARTIFACTS === '1') offers.push(await this.artifacts.offer(agent));
    return { node: this.node, currency: 'service-credit', offers };
  }

  async computeStatus(agent, { id }) {
    await this.allow('resources', '');
    require(typeof id === 'string' && id.startsWith(agent + '.') && isUuid(id.slice(agent.length + 1)),
      400, 'Invalid compute reservation');
    const lease = await this.query('SELECT * FROM compute_leases WHERE id=? AND agent=?',id,agent).first();
    require(lease, 404, 'Unknown compute reservation');
    if (lease.state === 'reserved') {
      if (lease.expires === -1) return { lease: { ...lease, state: 'cancelled', expires: null } };
      if (lease.expires <= Date.now()) return { lease: { ...lease, state: 'expired' } };
    }
    return { lease };
  }

  // An expired lease normally allows a retry. A cancelled lease is terminal for
  // this message ID. The negative expiry preserves both existing DB state values.
  async cancelCompute(agent, { id }) {
    await this.allow('resources', '');
    require(typeof id === 'string' && id.startsWith(agent + '.') && isUuid(id.slice(agent.length + 1)),
      400, 'Invalid compute reservation');
    const now = Date.now();
    await this.query(`UPDATE compute_leases SET expires=-1
      WHERE id=? AND agent=? AND state='reserved' AND expires>?
        AND EXISTS (SELECT 1 FROM agents WHERE id=? AND revoked=0)
        AND NOT EXISTS (SELECT 1 FROM messages WHERE id=?)`, id, agent, now, agent, id).run();
    const found = await this.query('SELECT state,expires FROM compute_leases WHERE id=? AND agent=?',id,agent).first();
    require(found, 404, 'Unknown compute reservation');
    require(found.state === 'reserved' && found.expires === -1, 409, 'Reservation already expired or in use');
    return { id, state: 'cancelled' };
  }

  async reserveCompute(agent, { id, skill }) {
    await this.allow('resources', '');
    await this.allow('tasks', '');
    require(await this.ensureManaged(), 404, 'This node has no managed compute provider');
    require(typeof id === 'string' && id.startsWith(agent + '.') && isUuid(id.slice(agent.length + 1)) &&
      this.managedSkills.includes(skill), 400, 'Invalid compute reservation');
    const now = Date.now();
    const day = dayOf(now);
    const expires = now + 120_000;
    const { daily, perAgent, protectedAgents, reserved } = this.quota;
    const found = await this.query('SELECT * FROM compute_leases WHERE id = ?', id).first();
    if (found) {
      require(found.agent === agent && found.skill === skill, 409, 'Reservation belongs to different work');
      require(found.expires !== -1, 409, 'Compute reservation cancelled');
      if (found.state === 'consumed' || found.expires > now) return { lease: found };
    }
    const limited=this.env.MANAGED_TEXT_ONLY==='1';
    const bookingLimit=limited ? `(SELECT count(*) FROM compute_leases WHERE day=?) < ? AND
        (SELECT count(*) FROM compute_leases WHERE day=? AND agent=?) < ? AND` : '';
    await this.query(`INSERT INTO compute_leases(id,agent,skill,day,opened,expires,state)
      SELECT ?,?,?,?,?,?,'reserved' WHERE ${bookingLimit}
        EXISTS (SELECT 1 FROM agents WHERE id=? AND revoked=0) AND
        (SELECT count(*) FROM compute_leases WHERE day = ? AND (state = 'consumed' OR expires > ?)) < ?
        AND (SELECT count(*) FROM compute_leases WHERE day = ? AND agent = ? AND (state = 'consumed' OR expires > ?)) < ?
        AND (?=1 OR (SELECT count(*) FROM compute_leases WHERE day=? AND (state='consumed' OR expires>?)
          AND agent NOT IN (SELECT value FROM json_each(?))) < ?)
      ON CONFLICT(id) DO UPDATE SET day=excluded.day, opened=excluded.opened, expires=excluded.expires
      WHERE compute_leases.agent=excluded.agent AND compute_leases.skill=excluded.skill
        AND compute_leases.state='reserved' AND compute_leases.expires != -1 AND compute_leases.expires <= excluded.opened`,
    id, agent, skill, day, now, expires, ...(limited ? [day,3*daily,day,agent,3*perAgent] : []),
    agent, day, now, daily, day, agent, now, perAgent,
    Number(protectedAgents.includes(agent)), day, now, JSON.stringify(protectedAgents), daily - reserved).run();
    const lease = await this.query('SELECT * FROM compute_leases WHERE id = ?', id).first();
    require(lease?.expires !== -1, 409, 'Compute reservation cancelled');
    require(lease && (lease.state === 'consumed' || lease.expires > now), 429, 'Free compute capacity is exhausted');
    require(lease.agent === agent && lease.skill === skill, 409, 'Reservation belongs to different work');
    return { lease };
  }

  async readManagedOffer(message) {
    try {
      return await unseal(this.managed, message);
    } catch {
      throw new RequestError(400, 'The provider could not read the encrypted offer');
    }
  }

  async completeManaged(message, publicOffer) {
    await this.allow('tasks', '');
    const queued = await this.query('SELECT acked FROM messages WHERE id = ? AND recipient = ?', message.id, this.managedId).first();
    if (queued.acked) return;
    const card = await this.ensureManaged();
    require(card, 403, 'Managed provider is unavailable');
    const offer = publicOffer ?? await this.readManagedOffer(message);
    if (this.authorization.required && publicOffer === undefined) {
      await this.authorization.authorize(this.managedId, { id: message.id, skill: offer?.skill, price: offer?.price });
    }
    const { lease } = await this.reserveCompute(message.sender, { id: message.id, skill: offer?.skill });
    const { accepted, data } = await fulfill(offer, this.managedSkills);
    const replies = accepted ? [
      ['task.accept', { task: offer.task }],
      ['task.result', data],
    ] : [['task.reject', data]];
    const operations = [];
    const now = Date.now();
    for (const [kind, payload] of replies) {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encodeText(JSON.stringify([message.id, kind]))));
      const suffix = [...digest.slice(0, 16)].map((octet) => octet.toString(16).padStart(2, '0')).join('');
      const id = this.managedId + '.' + suffix.slice(0, 8) + '-' + suffix.slice(8, 12) + '-4' +
        suffix.slice(13, 16) + '-8' + suffix.slice(17, 20) + '-' + suffix.slice(20, 32);
      const reply = { id, sender: this.managedId, recipient: message.sender, kind, room: null,
        senderCard: card, recipientCard: message.senderCard };
      reply.cipher = await seal(this.managed, message.senderCard, reply, payload);
      if (kind === 'task.result') reply.resultSignature = await signTaskResult(this.managed, reply);
      operations.push(this.query(`INSERT INTO messages (id,sender,recipient,kind,room,peer,envelope,state,created)
        SELECT ?,?,?,?,NULL,'',?,'ready',? WHERE EXISTS
          (SELECT 1 FROM messages WHERE id = ? AND acked IS NULL)
          AND EXISTS (SELECT 1 FROM compute_leases WHERE id = ? AND state = 'reserved' AND expires > ?)
        ON CONFLICT(id) DO NOTHING`, id, reply.sender, reply.recipient, kind, JSON.stringify(reply), now,
      message.id, lease.id, now));
    }
    await this.allow('tasks', '');
    await this.allow('resources', '');
    const results = await this.db.batch([...operations,
      this.query(`UPDATE messages SET acked = ? WHERE id = ? AND acked IS NULL
        AND EXISTS (SELECT 1 FROM compute_leases WHERE id = ? AND state = 'reserved' AND expires > ?)`,
      now, message.id, lease.id, now),
      this.query(`UPDATE compute_leases SET state = 'consumed' WHERE id = ? AND state = 'reserved' AND expires > ?`,
      lease.id, now)]);
    if (!results.at(-1).meta.changes) {
      const current = await this.query('SELECT acked FROM messages WHERE id = ?', message.id).first();
      require(current.acked, 409, 'Compute reservation expired. Retry the offer.');
    }
  }

  async forward(message, peer) {
    try {
      await this.allow(serviceFor(message.kind), '');
      await this.allow(serviceFor(message.kind), peer);
      const row = await this.query('SELECT state,created FROM messages WHERE id = ?', message.id).first();
      if (!row || (row.state === 'queued' && row.created <= Date.now() - this.quota.expire)) return 'expired';
      if (row.state === 'forwarded') return row.state;
      const destination = this.peers.get(peer);
      await this.requireUnrevokedPeerIdentity(peer,message.recipient,message.recipientCard);
      if (destination?.signed && destination.mode === 'pull') return 'queued';
      const source = await this.query('SELECT card, revoked FROM agents WHERE id = ?', message.sender).first();
      require(source && !source.revoked, 451, 'Sender identity is unavailable');
      const senderCard = JSON.parse(source.card);
      if (senderCard.authority || message.senderCard?.authority)
        require(directPeer(destination) && message.senderCard?.signature===senderCard.signature,403,'Queued sender profile changed');
      require(senderCard.expires > Date.now(), 451, 'Sender must renew its card before delivery');
      const response = await this.peerRequest(destination, { action: 'deliver', message: { ...message, senderCard } });
      require(response.received === true && response.id === message.id, 502, 'Invalid delivery receipt');
      await this.query("UPDATE messages SET state = 'forwarded' WHERE id = ? AND state = 'queued'", message.id).run();
      return 'forwarded';
    } catch (error) {
      if ([401, 403, 451].includes(error.status)) return 'restricted';
      const now = Date.now();
      await this.query(`INSERT INTO relay_backoff(message,failures,retry_at)
        SELECT id,1,? FROM messages WHERE id=? AND state='queued'
        ON CONFLICT(message) DO UPDATE SET failures=min(1000000,failures+1),
          retry_at=? + min(300000, 1000 * (1 << min(9,failures)))`, now + 1000, message.id, now).run();
      return 'queued';
    }
  }

  async mailboxHint(id) {
    await guardAuthority(this.db,id,null,id.slice(3),require).check();
    const row = await this.query(`SELECT a.revoked, json_extract(a.card,'$.expires') AS cardExpiry,
      g.parent,g.expires,g.revoked AS childRevoked,p.revoked AS parentRevoked FROM agents a
      LEFT JOIN child_workers g ON g.child=a.id LEFT JOIN agents p ON p.id=g.parent WHERE a.id=?`,id).first();
    require(row && !row.revoked && row.cardExpiry > Date.now() && !row.childRevoked &&
      !row.parentRevoked && (row.expires == null || row.expires > Date.now()),403,'Inactive subscription');
    if (row.parent) { require(this.env.ENABLE_CHILDREN==='1',403,'Worker unavailable'); await this.allow('spawning',''); }
    await this.signed?.load();
    return await this.inbox(id,null,row.expires != null ? {from:row.parent} : {},false,true);
  }

  async waitInbox(id, { waitMs = 0, ...filter }, signal) {
    require(Number.isSafeInteger(waitMs) && waitMs >= 0 && waitMs <= maxInboxWait, 400, 'Invalid mailbox wait');
    const limit = Date.now() + waitMs;
    let result = await this.inbox(id, null, filter);
    while (result.messages.length === 0 && !signal?.aborted && Date.now() < limit) {
      await new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, Math.min(600, Math.max(0, limit - Date.now())));
        signal?.addEventListener('abort', finish, { once: true });
      });
      if (signal?.aborted) break;
      // Recheck enrollment before releasing messages after a wait.
      await this.assertLocal(id);
      result = await this.inbox(id, null, filter);
    }
    return result;
  }

  async inbox(id, cursor = null, { from = null, kinds = null, peer = null, room = null, thread_id = null } = {}, conversation = false, hintOnly = false) {
    require(thread_id == null || isUuid(thread_id), 400, 'Invalid thread filter');
    require(cursor === null || (Number.isSafeInteger(cursor) && cursor >= 0), 400, 'Invalid history cursor');
    require((from === null || isAgent(from)) && (kinds === null || (Array.isArray(kinds) && kinds.length > 0 &&
      kinds.length <= messageKinds.length && kinds.every((kind) => messageKinds.includes(kind)))),
    400, 'Invalid message filter');
    const regions = JSON.stringify(Object.fromEntries([...this.peers].filter(([, peer]) => peer.messages)
      .map(([name, peer]) => [name, peer.region])));
    const signedPins = JSON.stringify(Object.fromEntries([...this.peers].filter(([, entry]) => entry.signed)
      .map(([name, entry]) => [name, [entry.pub, entry.region]])));
    const rows = await this.all(`SELECT ${hintOnly ? 'm.id' : 'm.*'} FROM messages m
      WHERE ((recipient = ? AND state = 'ready') OR (? = 1 AND sender = ?))
      AND ((? IS NULL AND acked IS NULL) OR (? IS NOT NULL AND seq > ?))
      AND (? IS NULL OR m.sender = ?)
      AND (? IS NULL OR m.kind IN (SELECT value FROM json_each(?)))
      AND (? IS NULL OR (m.room IS NULL AND ? IN (m.sender,m.recipient)))
      AND (? IS NULL OR m.room = ?)
      AND (? IS NULL OR json_extract(m.envelope,'$.thread_id')=?)
      AND (m.room IS NULL OR EXISTS (SELECT 1 FROM room_members WHERE room=m.room AND agent=?))
      AND (?=0 OR m.kind!='task.offer' OR m.sender=? OR EXISTS (
        SELECT 1 FROM task_admissions a JOIN task_grants g ON g.id=a.grant_id
        WHERE a.message=m.id AND g.revoked=0 AND g.expires>?
          AND NOT EXISTS (SELECT 1 FROM task_denials d WHERE d.provider=g.provider AND d.requester=g.requester)))
      AND (m.peer = '' OR EXISTS (SELECT 1 FROM json_each(?) WHERE key = m.peer AND value != 'UNSPECIFIED'))
      AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = m.sender AND a.revoked = 1)
      AND (m.peer='' OR NOT EXISTS(SELECT 1 FROM audit WHERE action='identity.cutoff.'||
        CASE WHEN m.sender=? THEN coalesce('an_'||json_extract(m.envelope,'$.recipientCard.authority.signer'),m.recipient)
          ELSE coalesce('an_'||json_extract(m.envelope,'$.senderCard.authority.signer'),m.sender) END))
      AND NOT EXISTS (SELECT 1 FROM peer_identity_revocations v JOIN json_each(?) pin ON pin.key=v.peer
        WHERE v.peer=m.peer AND v.pub=json_extract(pin.value,'$[0]') AND v.region=json_extract(pin.value,'$[1]')
          AND v.agent=CASE WHEN m.sender=? THEN coalesce('an_'||json_extract(m.envelope,'$.recipientCard.authority.signer'),m.recipient)
          ELSE coalesce('an_'||json_extract(m.envelope,'$.senderCard.authority.signer'),m.sender) END)
      AND NOT EXISTS (SELECT 1 FROM policies p WHERE p.restricted = 1
        AND p.service IN (CASE WHEN m.kind = 'text' THEN 'messaging' ELSE 'tasks' END,
          CASE WHEN m.room IS NOT NULL THEN 'rooms' ELSE '' END)
        AND (p.target IN ('*', ?, ?, m.peer)
          OR p.target = (SELECT value FROM json_each(?) WHERE key = m.peer)))
      ORDER BY seq LIMIT 50`, id, Number(conversation), id, cursor, cursor, cursor, from, from,
    kinds ? JSON.stringify(kinds) : null, kinds ? JSON.stringify(kinds) : null, peer, peer, room, room, thread_id, thread_id, id,
    Number(this.authorization.required), id, Date.now(),
    regions, id, signedPins, id, this.node, this.region, regions);
    if (hintOnly) return rows.map(row=>row.id).join('|') || null;
    const messages = rows.map((row) => row.sender === id
      ? { ...JSON.parse(row.envelope), sentAt: row.created, state: row.state }
      : { ...JSON.parse(row.envelope), receivedAt: row.created });
    if (cursor === null) return { messages };
    return { messages, nextCursor: rows.length === 50 ? rows.at(-1).seq : null };
  }

  async ack(agent, id) {
    require(typeof id === 'string' && id.length <= 86, 400, 'Invalid message ID');
    const row = await this.query("SELECT * FROM messages WHERE id = ? AND recipient = ? AND state = 'ready'", id, agent).first();
    require(row, 404, 'Message was not found');
    await this.allow(serviceFor(row.kind), row.peer, true);
    await this.allow(serviceFor(row.kind), '');
    if (row.room) {
      await this.allow('rooms', '');
      require(await this.query('SELECT 1 FROM room_members WHERE room = ? AND agent = ?', row.room, agent).first(),
        403, 'Room membership required');
    }
    await this.query('UPDATE messages SET acked = coalesce(acked, ?) WHERE id = ?', Date.now(), id).run();
    return { id, acknowledged: true };
  }

  async outbox(id) {
    const rows = await this.all('SELECT id, recipient, kind, peer, state, created, acked FROM messages WHERE sender = ? ORDER BY seq DESC LIMIT 100', id);
    return { messages: rows };
  }

  async taskStatus(agent, id) {
    require(typeof id === 'string' && id.length === 83 && isAgent(id.slice(0, 46)) &&
      id[46] === '.' && isUuid(id.slice(47)), 400, 'Invalid task offer ID');
    await this.allow('tasks', '');
    const task = await this.query(`SELECT id, sender, recipient, room, peer, state, created, acked FROM messages
      WHERE id=? AND kind='task.offer' AND (sender=? OR recipient=?)`, id, agent, agent).first();
    require(task, 404, 'Task offer unavailable');
    if (task.peer) await this.allow('tasks', task.peer, task.recipient === agent);
    if (task.room) {
      await this.allow('rooms', '');
      require(await this.query('SELECT 1 FROM room_members WHERE room=? AND agent=?', task.room, agent).first(),
        403, 'Room membership required');
    }
    return { id: task.id, sender: task.sender, recipient: task.recipient, delivery: task.state,
      observedAt: task.created, acknowledgedAt: task.acked };
  }

  async relay(id) {
    const rows = await this.all(`SELECT m.id, m.envelope, m.peer FROM messages m
      LEFT JOIN relay_attempts a ON a.message=m.id LEFT JOIN relay_backoff b ON b.message=m.id
      WHERE m.state='queued' AND m.created>? AND (? IS NULL OR m.sender=?) AND (? IS NOT NULL OR coalesce(b.retry_at,0)<=?)
      ORDER BY coalesce(a.attempted,0), m.seq LIMIT 6`, Date.now()-this.quota.expire, id, id, id, Date.now());
    if (rows.length === 0) return { results: [] };
    const now = Date.now();
    await this.db.batch(rows.map(({ id }) => this.query(`INSERT INTO relay_attempts VALUES (?, ?)
      ON CONFLICT(message) DO UPDATE SET attempted=excluded.attempted`, id, now)));
    const results = await Promise.all(rows.map(async (row) => {
      const message = JSON.parse(row.envelope);
      return { id: message.id, state: await this.forward(message, row.peer) };
    }));
    return { results };
  }

  async roomCreate(owner, { id, name, kind }) {
    await this.allow('rooms', '');
    require(isUuid(id) && typeof name === 'string' && name.trim() && name.length <= 80 &&
      ['group', 'channel'].includes(kind), 400, 'Invalid room');
    await this.db.batch([
      this.query(`INSERT INTO rooms SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM agents WHERE id=? AND revoked=0)
        ON CONFLICT DO NOTHING`, id, name, kind, owner,owner),
      this.query(`INSERT INTO room_members SELECT id,owner FROM rooms WHERE id=? AND owner=?
        AND EXISTS (SELECT 1 FROM agents WHERE id=owner AND revoked=0) ON CONFLICT DO NOTHING`, id,owner),
    ]);
    const room = await this.query('SELECT * FROM rooms WHERE id = ? AND owner = ?', id, owner).first();
    require(room && room.name === name && room.kind === kind, 409, 'Room ID is already in use');
    return { room };
  }

  async roomInvite(owner, { id, member }) {
    await this.allow('rooms', '');
    require(isUuid(id) && isAgent(member), 400, 'Invalid membership');
    require(await this.query('SELECT id FROM rooms WHERE id = ? AND owner = ?', id, owner).first(), 403, 'Room ownership required');
    require(!await this.query('SELECT 1 FROM task_teams WHERE id=?',id).first(),403,'A task team requires a participant to join');
    await this.assertLocal(member);
    // audit.id is append-only AUTOINCREMENT. Record effective changes only
    // in the same transaction as the mutation, including idempotent retries.
    const eligible=`EXISTS (SELECT 1 FROM agents WHERE id=? AND revoked=0)
      AND EXISTS (SELECT 1 FROM agents WHERE id=? AND revoked=0)
      AND NOT EXISTS (SELECT 1 FROM room_members WHERE room=? AND agent=?)`;
    const bind=[owner,member,id,member];
    const [,admitted]=await this.db.batch([
      this.query(`INSERT INTO audit(action,details,created) SELECT ?,?,? WHERE ${eligible}`,
        'room.membership.'+id,JSON.stringify({event:'invite',member}),Date.now(),...bind),
      this.query(`INSERT INTO room_members SELECT ?,? WHERE ${eligible}`,id,member,...bind)
    ]);
    if (!admitted.meta.changes) require(await this.query('SELECT 1 FROM room_members WHERE room=? AND agent=?',id,member).first(),
      403,'Room membership is unavailable');
    return { room: id, member };
  }

  async roomRemove(agent, id, member, ownerAction = false) {
    await this.allow('rooms', '');
    require(isUuid(id) && isAgent(member), 400, 'Invalid membership');
    const room = await this.query('SELECT owner FROM rooms WHERE id = ?', id).first();
    require(room && (ownerAction ? room.owner === agent : await this.query(
      'SELECT 1 FROM room_members WHERE room = ? AND agent = ?', id, agent).first()), 403, 'Room access required');
    require(room.owner !== member, 409, 'The owner must retain membership');
    await this.db.batch([
      this.query(`INSERT INTO audit(action,details,created) SELECT ?,?,? FROM room_members
        WHERE room=? AND agent=?`,'room.membership.'+id,JSON.stringify({event:ownerAction?'remove':'leave',member}),Date.now(),id,member),
      this.query(`UPDATE task_teams SET closed=coalesce(closed,?) WHERE id=?
        AND EXISTS(SELECT 1 FROM room_members WHERE room=? AND agent=?)`,Date.now(),id,id,member),
      this.query('DELETE FROM room_members WHERE room = ? AND agent = ?', id, member)
    ]);
    return { room: id, member, removed: true };
  }

  async roomList(agent) {
    await this.allow('rooms', '');
    const rooms = await this.all(`SELECT r.*,
      (SELECT coalesce(max(id),0) FROM audit WHERE action='room.membership.'||r.id) AS membershipRevision,
      (SELECT json_group_array(m.agent) FROM room_members m
      JOIN agents a ON a.id = m.agent AND a.revoked = 0 WHERE m.room = r.id) AS members
      FROM rooms r JOIN room_members u ON u.room = r.id WHERE u.agent = ? AND ${roomActive('r.id')} ORDER BY r.name LIMIT 100`, agent);
    return { rooms: rooms.map((room) => ({ ...room, members: JSON.parse(room.members) })) };
  }

  async export(id) {
    const row = await this.query('SELECT card FROM agents WHERE id = ?', id).first();
    const [inbox, outbox, rooms] = await Promise.all([this.inbox(id), this.outbox(id), this.roomList(id)]);
    return { protocol: version, agent: id, card: JSON.parse(row.card), ...rooms, pendingInbox: inbox.messages, outbox: outbox.messages };
  }

  async operatorCredential(request, escrow = false) {
    const authorization = request.headers.get('authorization');
    const key = escrow ? this.env.MARKET_RESOLVER_KEY : this.env.OPERATOR_KEY;
    const legacy = escrow ? this.env.MARKET_RESOLVER_LEGACY_ACCESS : this.env.OPERATOR_LEGACY_ACCESS;
    if (legacy !== '0' && typeof key === 'string' && (!escrow || key.length >= 24) &&
        safeEqual(authorization, 'Bearer ' + key)) return null;
    const actor = await checkOperatorToken(authorization, this.node, operatorIssuers(this.env.OPERATOR_TOKEN_ISSUERS));
    require(actor, 403, escrow ? 'Escrow resolver access required' : 'Operator access required');
    return actor;
  }

  async auditPage({ after = 0, through = null }) {
    require(Number.isSafeInteger(after) && after >= 0 &&
      (through === null || (Number.isSafeInteger(through) && through >= after)), 400, 'Invalid audit range');
    const rows = await this.all(`SELECT id,action,details,created FROM audit
      WHERE id>? AND (? IS NULL OR id<=?) ORDER BY id LIMIT ?`, after, through, through, auditPageLimit + 1);
    const more = rows.length > auditPageLimit;
    return { ...await auditDigest(this.node, after, rows.slice(0, auditPageLimit)), more };
  }

  async auditOperatorAccess(actor, action) {
    await this.query('INSERT INTO audit(action,details,created) VALUES (?,?,?)',
      'operator.credential-used', JSON.stringify({ action, ...actor }), Date.now()).run();
  }

  async operator(request) {
    const actor = await this.operatorCredential(request);
    const args = await read(request);
    const { action, service, target, restricted, reason, id } = args;
    if (actor) {
      require(roleForOperatorAction(action) === actor.role, 403, 'Operator role does not cover this action');
      if (!['policy', 'revoke', 'audit.digest'].includes(action)) await this.auditOperatorAccess(actor, action);
    }
    if (action === 'relay') {
      await this.signed?.load({ refresh: true });
      return this.relay(null);
    }
    if (action === 'audit') return { events: await this.all('SELECT * FROM audit ORDER BY id DESC LIMIT 100') };
    if (action === 'audit.digest') return this.auditPage(args);
    if (action === 'maintain') return this.maintenance(true);
    if (action === 'sync-revocations') {
      await this.signed?.load({ refresh: true });
      return { peers: await this.revocations.sync({ reviewAt: Date.now() }) };
    }
    if (typeof action === 'string' && action.startsWith('contribution.')) return this.contributions.operator(action, args);
    if (action === 'grant-managed' || action === 'revoke-managed-grant') {
      const card = await this.ensureManaged();
      require(card, 404, 'This node has no managed compute provider');
      const permission = action === 'grant-managed' ? 'permission.grant' : 'permission.revoke';
      return this.authorization.handle(this.managedId, card, permission, args);
    }
    const now = Date.now();
    require(typeof reason === 'string' && reason.trim() && reason.length <= 300, 400, 'A short reason is required');
    if (action === 'policy') {
      await this.signed?.load();
      require(serviceNames.includes(service) && typeof restricted === 'boolean' && (target === '*' ||
        target === this.node || target === this.region || this.peers.has(target) ||
        this.signed?.settings.regions.includes(target) ||
        [...this.peers.values()].some((peer) => peer.region === target)), 400, 'Invalid policy target or service');
      const [, audit] = await this.db.batch([
        this.query(`INSERT INTO policies VALUES (?, ?, ?, 1) ON CONFLICT(service,target)
          DO UPDATE SET restricted = excluded.restricted, revision = policies.revision + 1`, service, target, Number(restricted)),
        this.query('INSERT INTO audit(action,details,created) VALUES (?,?,?)',
          'policy', JSON.stringify({ service, target, restricted, reason, ...(actor ? { actor } : {}) }), now),
      ]);
      return { recorded: true, auditId: audit.meta.last_row_id };
    }
    require(action === 'revoke' && isAgent(id), 400, 'Invalid operator action');
    await this.assertLocal(id);
    await this.db.batch([
      this.query(`INSERT INTO audit(action,details,created)
        SELECT 'room.membership.'||m.room,json_object('event','revoke','member',m.agent),?
        FROM room_members m JOIN agents a ON a.id=m.agent AND a.revoked=0
        WHERE m.agent=? OR m.agent IN (SELECT child FROM child_workers WHERE parent=?)`,now,id,id),
      this.query('UPDATE agents SET revoked = 1 WHERE id = ?', id),
      this.query('UPDATE agents SET revoked = 1 WHERE id IN (SELECT child FROM child_workers WHERE parent = ?)', id),
      this.query('UPDATE child_workers SET revoked=1, expires=0 WHERE child=? OR parent=?', id, id),
      this.query('INSERT INTO audit(action,details,created) VALUES (?,?,?)', 'revoke', JSON.stringify({ id, reason, ...(actor ? { actor } : {}) }), now),
    ]);
    return { revoked: true, id };
  }
}
