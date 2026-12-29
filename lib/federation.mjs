import {seedSchedule} from './seed-recovery.mjs';
import { isKey, isSlug, isUuid, sign, verify, version } from './protocol.mjs';

const documentLifetime = 300_000;
const clockWindow = 60_000;
const peerLimit = 24;
const connectedPeerLimit = 12;
const renewalWindow = 120_000;
const federationVersion = 'agentnet-federation/1';
const regionPattern = /^[A-Z0-9-]{2,20}$/;
const hostnamePattern = /^[a-z0-9]+(?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/;
const flags = ['directory', 'messages'];
const modes = ['direct', 'pull', 'poll'];
const documentTuple = (doc) => [federationVersion, 'identity', doc.node, doc.pub, doc.protocol, doc.url, doc.region,
  doc.capabilities, doc.revision, doc.issued, doc.expires, doc.challenge];
const requestTuple = (rpc) => [federationVersion, 'request', rpc.node, rpc.aud, rpc.audKey, rpc.at, rpc.nonce, rpc.body];
const responseTuple = (nonce, purpose, data) => [federationVersion, 'response', nonce, purpose, data];
const boundRpcResponse = (rpc, terms) => [federationVersion, 'bound-rpc-response', rpc.node, rpc.aud, rpc.audKey, rpc.sig, terms];

// Shared by pinned and legacy peers. Count received bytes even when the peer omits Content-Length.
export async function readPeerJson(response, require) {
  if (!response.ok) {
    await response.body?.cancel();
    require(false, response.status, 'Peer refused the request');
  }
  const reader = response.body?.getReader();
  require(reader, 502, 'Peer returned an empty response');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let data = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      require(size <= 524_288, 502, 'Peer response is too large');
      data += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(data + decoder.decode());
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function openNodeId(pub) {
  if (!isKey(pub)) throw new Error('Invalid node public key');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pub));
  return 'op-' + Array.from(new Uint8Array(digest).slice(0,16), n => n.toString(16).padStart(2,'0')).join('');
}

function endpointAllowed(value, settings) {
  if (typeof value !== 'string' || value.length > 180) return false;
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.origin !== value && (!/^\/[a-z0-9][a-z0-9-]{0,62}$/.test(parsed.pathname) ||
      value !== parsed.origin + parsed.pathname || !settings.mounted?.includes(value))) return false;
  if (settings.loopback && parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') return true;
  return parsed.protocol === 'https:' && !parsed.port && hostnamePattern.test(parsed.hostname) &&
    (settings.hosts.includes(parsed.hostname) || (settings.open && value === parsed.origin &&
      parsed.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))));
}

function overlaps(a, b) {
  return (a.node && a.node === b.node) || a.pub === b.pub || a.url === b.url;
}

// A withdrawn peer cannot return through a cached record or bootstrap.
function permittedPin(settings, card) {
  if (settings.revokedPeers?.some(pin => overlaps(pin, card)) ||
      settings.trustedNodes?.some(pin => pin.standby && pin.standby === card.url)) return false;
  return [...(settings.trustedNodes ?? []), ...(settings.bootstraps ?? [])].every(pin =>
    !overlaps(pin, card) || (pin.pub === card.pub && pin.url === card.url &&
      (!pin.node || pin.node === card.node) && (!pin.region || pin.region === card.region)));
}

function validWithdrawal(pin) {
  if (!isSlug(pin?.node) || !isKey(pin.pub) || typeof pin.url !== 'string' ||
      !URL.canParse(pin.url) || pin.url.length > 180) return false;
  const url = new URL(pin.url);
  return ['https:', 'http:'].includes(url.protocol) &&
    (url.pathname === '/' || /^\/[a-z0-9][a-z0-9-]{0,62}$/.test(url.pathname)) &&
    url.origin + (url.pathname === '/' ? '' : url.pathname) === pin.url;
}

// Only an existing direct pin may name one additional public HTTPS origin.
// It serves the same canonical home, state and signing identity.
export function validateStandbys(settings) {
  if (!settings.trustedNodes.some(pin => pin.standby !== undefined)) return;
  const occupied = new Set([settings.url, ...settings.trustedNodes.map(p=>p.url),
    ...settings.bootstraps.map(p=>p.url), ...settings.revokedPeers.map(p=>p.url)]
    .map(value=>new URL(value).origin));
  for (const pin of settings.trustedNodes) {
    if (pin.standby === undefined) continue;
    const url = typeof pin.standby === 'string' && URL.canParse(pin.standby) && new URL(pin.standby);
    if (!url || (pin.mode ?? 'direct') !== 'direct' || url.protocol !== 'https:' ||
        !pin.url.startsWith('https://') || url.origin !== pin.standby || occupied.has(url.origin) ||
        !settings.hosts.includes(url.hostname) || !endpointAllowed(pin.standby, settings))
      throw new Error('Invalid signed peer standby');
    occupied.add(url.origin);
  }
}

export function signedSettings(env) {
  const revokedPeers = JSON.parse(env.NODE_REVOKED_PEERS ?? '[]');
  if (!Array.isArray(revokedPeers) || revokedPeers.length > 256 || (revokedPeers.length && !env.NODE_IDENTITY) ||
      !revokedPeers.every(validWithdrawal)) throw new Error('Invalid peer revocation configuration');
  if ((env.NODE_PQ_SIGNER_FILE || env.NODE_PQ_FEDERATION_PINS_FILE) && !env.NODE_PQ_AUTH) {
    throw new Error('Configured post-quantum federation requires an initialized node signing provider');
  }
  if (!env.NODE_IDENTITY) return null;
  const identity = JSON.parse(env.NODE_IDENTITY);
  const hosts = JSON.parse(env.NODE_DISCOVERY_HOSTS || '[]');
  const regions = JSON.parse(env.NODE_DISCOVERY_REGIONS || '[]');
  const bootstraps = JSON.parse(env.NODE_BOOTSTRAPS || '[]');
  const trustedNodes = JSON.parse(env.NODE_TRUSTED_NODES || '[]');
  const settings = { identity, hosts, regions, bootstraps, trustedNodes, revokedPeers, pq:env.NODE_PQ_AUTH,
    loopback: env.LOCAL_PEERS === '1', url: env.PUBLIC_NODE_URL,
    bootstrap: env.NODE_BOOTSTRAP_SERVER === '1', open: env.NODE_OPEN_FEDERATION === '1',
    mounted: [env.PUBLIC_NODE_URL, ...(Array.isArray(trustedNodes) ? trustedNodes.map((p) => p?.url) : []),
      ...(Array.isArray(bootstraps) ? bootstraps.map((p) => p?.url) : [])] };
  if (!isKey(identity?.pub) || identity?.signKey?.x !== identity.pub || !isKey(identity.signKey.d) ||
      !Array.isArray(hosts) || !hosts.every((host) => typeof host === 'string' && hostnamePattern.test(host)) ||
      !Array.isArray(regions) || !regions.every((region) => typeof region === 'string' && regionPattern.test(region) &&
        region !== 'UNSPECIFIED') ||
      !Array.isArray(bootstraps) || bootstraps.length > 3 || !bootstraps.every((bootstrap) =>
        isKey(bootstrap?.pub) && endpointAllowed(bootstrap.url, settings) &&
        (bootstrap.region == null || regions.includes(bootstrap.region))) ||
      !Array.isArray(trustedNodes) || trustedNodes.length > 3 || !trustedNodes.every((peer) =>
        isSlug(peer?.node) && isKey(peer.pub) && endpointAllowed(peer.url, settings) && regions.includes(peer.region) &&
        modes.includes(peer.mode ?? 'direct') && (peer.directory === undefined || typeof peer.directory === 'boolean') &&
        (peer.revocations === undefined || typeof peer.revocations === 'boolean') &&
        (peer.revocations !== true || peer.directory === true)) ||
      new Set(trustedNodes.map(({ node }) => node)).size !== trustedNodes.length ||
      new Set(trustedNodes.map(({ pub }) => pub)).size !== trustedNodes.length ||
      !endpointAllowed(settings.url, settings)) throw new Error('Invalid signed federation settings');
  validateStandbys(settings);
  if (revokedPeers.some(pin => identity.pub === pin.pub || pin.node === env.NODE_ID || pin.url === settings.url ||
      [...trustedNodes,...bootstraps].some(peer => overlaps(pin,peer)))) {
    throw new Error('Remove conflicting trusted or bootstrap pins before peer revocation');
  }
  if (settings.open && (settings.loopback || !regions.includes(env.NODE_REGION))) throw new Error('Open federation requires an approved home region');
  if (trustedNodes.some(({ mode, revocations }) => mode === 'pull' || mode === 'poll' || revocations) &&
      (!regionPattern.test(env.NODE_REGION || '') || env.NODE_REGION === 'UNSPECIFIED')) {
    throw new Error('Relay polling and revocation exchange require an approved local jurisdiction');
  }
  return settings;
}

export class SignedFederation {
  constructor(network, settings, state, require) {
    if (settings.open && typeof network.connect?.provesDomainKey !== 'function') throw new Error('Open federation requires a public HTTPS transport with DNS verification');
    this.network = network;
    this.settings = settings;
    this.state = state;
    this.require = require;
  }

  async operatorProof(card) {
    if (!permittedPin(this.settings, card)) return false;
    if (!this.settings.open) return true;
    if (card.url === this.settings.url) return card.node === this.network.node && card.pub === this.settings.identity.pub;
    const known = [...this.settings.trustedNodes, ...this.settings.bootstraps].find(p =>
      p.url === card.url || p.node === card.node || p.pub === card.pub);
    if (known) return known.url === card.url && known.pub === card.pub && (!known.node || known.node === card.node) &&
      (!known.region || known.region === card.region);
    if (card.node !== await openNodeId(card.pub) || card.node === this.network.node || !endpointAllowed(card.url, this.settings)) return false;
    const url = new URL(card.url);
    if (card.url !== url.origin || url.protocol !== 'https:') return false;
    return this.network.connect.provesDomainKey(url.hostname, card.pub);
  }

  async document(challenge = null) {
    this.require(challenge === null || isUuid(challenge), 400, 'Invalid node challenge');
    const { identity, url } = this.settings;
    const issued = Date.now();
    const doc = { node: this.network.node, pub: identity.pub, protocol: version, url, region: this.network.region,
      capabilities: flags, revision: 1, issued, expires: issued + documentLifetime, challenge };
    const terms = documentTuple(doc);
    const signature = await sign(identity, terms);
    return { ...doc, signature, ...this.coSignature(terms, signature) };
  }

  coSignature(terms, classical) {
    return this.settings.pq ? { pqSig:this.settings.pq.sign(terms, classical) } : {};
  }

  checkCoSignature(node, pub, terms, classical, signature) {
    const pin = this.settings.pq?.lookup(node, pub);
    return !pin || ((node == null || node === pin.node) && pub === pin.pub && pin.verify(terms, classical, signature));
  }

  async verified(doc, challenge = null) {
    const now = Date.now();
    return Boolean(doc && isSlug(doc.node) && isKey(doc.pub) && doc.protocol === version &&
      endpointAllowed(doc.url, this.settings) && doc.challenge === challenge && Number.isSafeInteger(doc.revision) &&
      doc.revision >= 1 && Number.isSafeInteger(doc.issued) && Number.isSafeInteger(doc.expires) &&
      doc.issued <= now + clockWindow && doc.expires > now && doc.expires > doc.issued &&
      doc.expires - doc.issued <= documentLifetime && typeof doc.region === 'string' && regionPattern.test(doc.region) &&
      Array.isArray(doc.capabilities) && doc.capabilities.length <= flags.length &&
      doc.capabilities.every((capability) => flags.includes(capability)) &&
      await verify(doc.pub, doc.signature, documentTuple(doc)) &&
      this.checkCoSignature(doc.node, doc.pub, documentTuple(doc), doc.signature, doc.pqSig));
  }

  async exchange(origin, path, init = {}) {
    const response = await this.network.connect(origin + path, {
      ...init, redirect: 'error', signal: AbortSignal.timeout(2500),
    });
    return readPeerJson(response, this.require);
  }

  peerExchange(peer, origin, path, init = {}) {
    if (this.settings.pq?.lookup(peer.id ?? peer.node, peer.pub)) {
      this.require(this.network.connect.supportsHybridTls === true, 503, 'Hybrid federation transport is unavailable');
      return this.exchange(origin, path, {...init, agentnetHybridTls:true});
    }
    return this.exchange(origin, path, init);
  }

  async selectEndpoint(peer) {
    const {node, pub, url, region} = peer;
    this.require(permittedPin(this.settings, peer), 403, 'Peer trust denied');
    const pin = this.settings.trustedNodes?.find(p => p.node === node && p.pub === pub &&
      p.url === url && p.region === region);
    if (!pin?.standby) return url;
    this.require(await this.network.permitsNodeDiscovery(node,region),451,'Node discovery is restricted');
    // Select before signing an RPC. Never repeat a POST, even on an ambiguous network failure.
    const prove = async origin => {
      const nonce = crypto.randomUUID();
      const doc = await this.peerExchange(peer, origin, '/.well-known/agentnet-node?challenge=' + nonce);
      this.require(doc?.node === node && doc.pub === pub && doc.url === url && doc.region === region &&
        Math.abs(Date.now()-doc.issued) <= clockWindow && await this.verified(doc, nonce),
        403, 'Peer endpoint failed identity verification');
      return origin;
    };
    try { return await prove(url); }
    catch (error) {
      // No retry for HTTP responses, certificate/DNS failures, malformed proofs or policy decisions.
      if (error?.status || !['ECONNREFUSED','ETIMEDOUT','EHOSTUNREACH','ENETUNREACH'].includes(error?.code)) throw error;
      this.require(await this.network.permitsNodeDiscovery(node,region),451,'Node discovery is restricted');
      return prove(pin.standby);
    }
  }

  async store(card) {
    this.require(permittedPin(this.settings, card), 403, 'Peer trust denied');
    const db = this.network;
    await db.query(`INSERT INTO federation_nodes(node,pub,endpoint,region,revision,issued,expires,card)
      SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM federation_nodes WHERE node=?)
        OR (SELECT count(*) FROM federation_nodes) < ?
      ON CONFLICT(node) DO UPDATE SET region=excluded.region, revision=excluded.revision, issued=excluded.issued,
        expires=excluded.expires, card=excluded.card
      WHERE federation_nodes.pub=excluded.pub AND federation_nodes.endpoint=excluded.endpoint
        AND federation_nodes.region=excluded.region AND excluded.revision>=federation_nodes.revision
        AND excluded.issued>federation_nodes.issued
      ON CONFLICT DO NOTHING`, card.node, card.pub, card.url, card.region, card.revision, card.issued, card.expires,
    JSON.stringify(card), card.node, peerLimit).run();
    const pinned = await db.query('SELECT pub, endpoint, region FROM federation_nodes WHERE node=?', card.node).first();
    this.require(pinned?.pub === card.pub && pinned.endpoint === card.url && pinned.region === card.region,
      409, 'The node pin conflicts or the registry is full');
  }

  async announce(card) {
    this.require(this.settings.bootstrap, 404, 'Bootstrap service is disabled');
    await this.network.allow('directory', '');
    this.require(await this.verified(card) && this.settings.regions.includes(card.region), 400, 'Invalid node announcement');
    this.require(await this.network.permitsNodeDiscovery(card.node, card.region), 451, 'Node discovery is restricted');
    this.require(permittedPin(this.settings, card), 403, 'Peer trust denied');
    if (this.settings.open) {
      const now = Date.now();
      const intake = this.state.openIntake;
      if (!intake || now - intake.since >= 60_000) this.state.openIntake = {since: now, count: 0};
      this.require(++this.state.openIntake.count <= 24, 429, 'Operator announcement limit');
      this.require(await this.operatorProof(card), 403, 'Domain proof or operator identity rejected');
      await this.network.query("DELETE FROM federation_nodes WHERE node GLOB 'op-*' AND expires<?", now - documentLifetime).run();
    }
    const challenge = crypto.randomUUID();
    const proof = await this.peerExchange(card, card.url, '/.well-known/agentnet-node?challenge=' + challenge);
    this.require(await this.verified(proof, challenge) && proof.pub === card.pub && proof.node === card.node &&
      proof.url === card.url && proof.region === card.region, 403, 'Node endpoint verification failed');
    await this.store(card);
    return { recorded: true };
  }

  async cachedCard(row) {
    try {
      const card = JSON.parse(row.card);
      if (card?.node !== row.node || card.pub !== row.pub || card.url !== row.endpoint ||
          card.region !== row.region || card.expires !== row.expires || card.issued !== row.issued ||
          card.revision !== row.revision || !this.settings.regions.includes(row.region) ||
          !permittedPin(this.settings, card) || !await this.verified(card)) return null;
      return card;
    } catch {
      // A malformed stored record must not disable healthy peers.
      return null;
    }
  }

  async directory(nonce) {
    this.require(this.settings.bootstrap, 404, 'Bootstrap service is disabled');
    await this.network.allow('directory', '');
    this.require(isUuid(nonce), 400, 'A bootstrap nonce is required');
    const entries = await this.network.all(`SELECT n.* FROM federation_nodes n WHERE expires>?
      AND NOT EXISTS (SELECT 1 FROM policies p WHERE p.service='directory' AND p.restricted=1
        AND p.target IN (n.node,n.region)) ORDER BY node LIMIT ?`, Date.now(), peerLimit);
    const cards = (await Promise.all(entries.filter(row => row.node !== this.network.node)
      .map(row => this.cachedCard(row)))).filter(Boolean);
    cards.push(await this.document());
    return this.signedResponse(nonce, 'bootstrap', cards);
  }

  async renewPinned(now, {pinnedOnly=false}={}) {
    const saved = await this.network.all(`SELECT node,pub,endpoint,endpoint AS url,region,revision,issued,expires,card FROM federation_nodes
      WHERE node!=? ORDER BY node LIMIT ?`, this.network.node, peerLimit);
    const known = new Set(saved.map(({ node }) => node));
    const due = [];
    for (const row of saved) {
      if (!permittedPin(this.settings,row)) continue;
      if (pinnedOnly && !this.settings.trustedNodes.some(p=>p.node===row.node &&
        p.pub===row.pub && p.url===row.url && p.region===row.region)) continue;
      // A damaged signed card can be unusable long before its scheduled expiry.
      // Only repair the original pinned route with a newer verified document.
      if (row.expires <= now + renewalWindow || !await this.cachedCard(row)) due.push(row);
    }
    const offset = (this.state.renewOffset || 0) % (due.length || 1);
    const configured = new Set(this.settings.trustedNodes.filter(({ mode }) => mode === 'pull' || mode === 'poll').map(({ node }) => node));
    const initial = this.settings.trustedNodes.filter(({ node }) => !known.has(node) && !configured.has(node));
    const candidates = [...initial, ...due.slice(offset), ...due.slice(0, offset)].slice(0, connectedPeerLimit);
    this.state.renewOffset = offset + candidates.length - initial.length;
    const stages = new Map();
    const checks = await Promise.allSettled(candidates.map(async (peer) => {
      stages.set(peer.node, 'policy');
      if (peer.node === this.network.node || configured.has(peer.node) || !endpointAllowed(peer.url, this.settings) ||
          !this.settings.regions.includes(peer.region) || !await this.network.permitsNodeDiscovery(peer.node, peer.region)) return 'ineligible';
      stages.set(peer.node, 'identityRequest');
      if (!await this.operatorProof(peer)) return 'ineligible';
      const endpoint = await this.selectEndpoint(peer);
      const doc = await this.peerExchange(peer, endpoint, '/.well-known/agentnet-node');
      stages.set(peer.node, 'signature');
      if (doc?.node !== peer.node || doc.pub !== peer.pub || doc.url !== peer.url || doc.region !== peer.region ||
          !await this.verified(doc)) return 'identityMismatch';
      if (this.settings.pq?.lookup(peer.node, peer.pub)) {
        const nonce = crypto.randomUUID();
        const proof = await this.peerExchange(peer, endpoint, '/.well-known/agentnet-node?challenge=' + nonce);
        if (proof?.node !== peer.node || proof.pub !== peer.pub || proof.url !== peer.url ||
            proof.region !== peer.region || !await this.verified(proof, nonce)) return 'identityMismatch';
      }
      stages.set(peer.node, 'storage');
      if (!await this.network.permitsNodeDiscovery(peer.node,peer.region)) return 'ineligible';
      await this.store(doc);
      const stored=await this.network.query('SELECT * FROM federation_nodes WHERE node=?',peer.node).first();
      return stored && await this.cachedCard(stored) ? 'verified' : 'unavailable';
    }));
    const report = checks.map((check, index) => ({
      node: candidates[index].node, checkedAt: now,
      outcome: check.status === 'fulfilled' ? check.value : 'unavailable',
      ...(check.status === 'rejected' ? { stage: stages.get(candidates[index].node),
        error: ['TypeError', 'SyntaxError', 'TimeoutError', 'AbortError'].includes(check.reason?.name)
          ? check.reason.name : 'Error' } : {}),
      ...(Number.isInteger(check.reason?.status) ? { status: check.reason.status } : {}),
    }));
    if(report.length)this.state.lastPeerChecks=report;
    return report;
  }

  async refresh() {
    if (!await this.network.permitsNodeDiscovery(this.network.node, this.network.region)) return;
    if (this.state.pending) return this.state.pending;
    if (Date.now() - (this.state.checked || 0) < 5000) return;
    this.state.checked = Date.now();
    this.state.pending = (async () => {
      const own = await this.document();
      const checkSeed=seedSchedule(this.state,this.settings.bootstraps);
      await Promise.allSettled([this.renewPinned(Date.now()), ...this.settings.bootstraps.map(bootstrap => checkSeed(bootstrap,async () => {
        const pinned = await this.network.query('SELECT node,region FROM federation_nodes WHERE endpoint=?', bootstrap.url).first();
        if (pinned && ((bootstrap.node && pinned.node!==bootstrap.node) ||
            (bootstrap.region && pinned.region!==bootstrap.region))) return false;
        const allowed=()=>this.network.permitsNodeDiscovery(bootstrap.node ?? pinned?.node ?? '', bootstrap.region ?? pinned?.region ?? '');
        if (!await allowed()) return false;
        const nonce = crypto.randomUUID();
        const snapshot = await this.peerExchange(bootstrap, bootstrap.url, '/api/bootstrap?nonce=' + nonce);
        const cards = await this.openResponse(snapshot, bootstrap.pub, nonce, 'bootstrap');
        this.require(Array.isArray(cards) && cards.length <= peerLimit + 1, 403, 'Invalid bootstrap directory');
        if (!await allowed() || !await this.network.permitsNodeDiscovery(this.network.node,this.network.region)) return false;
        const receipt=await this.peerExchange(bootstrap, bootstrap.url, '/api/bootstrap', { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(own) });
        this.require(receipt?.recorded===true,502,'Unconfirmed bootstrap announcement');
        for (const card of cards) {
          if (card.node === this.network.node || !this.settings.regions.includes(card.region) || !await this.verified(card)) continue;
          if (!await this.network.permitsNodeDiscovery(card.node, card.region)) continue;
          if (!await this.operatorProof(card)) continue;
          try { await this.store(card); } catch (error) { if (error.status !== 409) throw error; }
        }
        return true;
      }))]);
    })().finally(() => { this.state.pending = undefined; });
    return this.state.pending;
  }

  async load({ refresh = false } = {}) {
    if (refresh) await this.refresh();
    for (const [id, peer] of this.network.peers) if (peer.signed) this.network.peers.delete(id);
    for (const entry of this.settings.trustedNodes) {
      if (!['pull', 'poll'].includes(entry.mode) || entry.node === this.network.node || this.network.peers.has(entry.node) ||
          this.network.peers.size >= connectedPeerLimit) continue;
      this.network.peers.set(entry.node, { id: entry.node, pub: entry.pub, region: entry.region, origins: [entry.url],
        signed: true, mode: entry.mode, directory: entry.directory === true, messages: true,
        revocations: entry.revocations === true });
    }
    const rows = await this.network.all('SELECT * FROM federation_nodes WHERE expires>? ORDER BY node LIMIT ?', Date.now(), peerLimit);
    // Reserve route capacity for explicit trust before accepting learned directory entries.
    const priority = new Set(this.settings.trustedNodes.map(pin => pin.node));
    rows.sort((a,b) => Number(priority.has(b.node)) - Number(priority.has(a.node)));
    for (const row of rows) {
      if (this.network.peers.size >= connectedPeerLimit) break;
      if (row.node === this.network.node || this.network.peers.has(row.node) ||
          !this.settings.regions.includes(row.region) || !endpointAllowed(row.endpoint, this.settings)) continue;
      const card = await this.cachedCard(row);
      if (!card) continue;
      const trust = this.settings.trustedNodes.find(entry => entry.node === row.node && entry.pub === row.pub &&
        entry.region === row.region && entry.url === row.endpoint);
      this.network.peers.set(row.node, { id: row.node, signed: true, pub: row.pub, region: row.region,
        origins: trust?.standby ? [row.endpoint, trust.standby] : [row.endpoint],
        directory: trust?.directory !== false && card.capabilities.includes('directory'), messages: card.capabilities.includes('messages'),
        revocations: trust?.revocations === true });
    }
  }

  async request(peer, payload) {
    const endpoint = await this.selectEndpoint({node:peer.id,pub:peer.pub,url:peer.origins[0],region:peer.region});
    const { identity } = this.settings;
    const rpc = { node: this.network.node, aud: peer.id, audKey: peer.pub,
      at: Date.now(), nonce: crypto.randomUUID(), body: JSON.stringify(payload) };
    const terms = requestTuple(rpc);
    rpc.sig = await sign(identity, terms);
    Object.assign(rpc, this.coSignature(terms, rpc.sig));
    const strict = Boolean(this.settings.pq?.lookup(peer.id, peer.pub));
    const response = await this.peerExchange(peer, endpoint, '/api/federation', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agentnet-federation': federationVersion },
      body: JSON.stringify(rpc) });
    const result = await this.openResponse(response, peer.pub, rpc.nonce, 'federation', peer.id, rpc);
    if (strict) {
      this.state.strictRpc ??= new Map();
      const prior = this.state.strictRpc.get(peer.id)?.count ?? 0;
      this.state.strictRpc.set(peer.id, {count:prior + 1, lastAt:Date.now()});
    }
    return result;
  }

  async accept(rpc) {
    await this.load();
    if (!this.network.peers.get(rpc.node)?.signed) await this.load({ refresh: true });
    const peer = this.network.peers.get(rpc.node);
    const now = Date.now();
    this.require(peer?.signed && rpc.aud === this.network.node && rpc.audKey === this.settings.identity.pub &&
      Number.isSafeInteger(rpc.at) && Math.abs(now - rpc.at) <= clockWindow && isUuid(rpc.nonce) &&
      typeof rpc.body === 'string' && await verify(peer.pub, rpc.sig, requestTuple(rpc)) &&
      this.checkCoSignature(peer.id, peer.pub, requestTuple(rpc), rpc.sig, rpc.pqSig),
    403, 'Signed federation authentication failed');
    const [, added] = await this.network.db.batch([
      this.network.query('DELETE FROM federation_nonces WHERE expires<=?', now),
      this.network.query(`INSERT INTO federation_nonces(node,nonce,expires)
        SELECT ?,?,? WHERE (SELECT count(*) FROM federation_nonces WHERE node=?) < 240 ON CONFLICT DO NOTHING`,
      peer.id, rpc.nonce, now + 2 * clockWindow, peer.id),
    ]);
    this.require(added.meta.changes === 1, 409, 'Federation replay or rate limit');
    let payload;
    try { payload = JSON.parse(rpc.body); } catch { this.require(false, 400, 'Invalid signed federation body'); }
    this.require(payload && typeof payload === 'object' && !Array.isArray(payload), 400, 'Invalid signed federation body');
    return { peer, payload };
  }

  async signedResponse(nonce, purpose, value, rpc) {
    const data = JSON.stringify(value);
    const terms = responseTuple(nonce, purpose, data);
    const sig = await sign(this.settings.identity, terms);
    return { data, sig, ...this.coSignature(purpose === 'federation' && rpc ? boundRpcResponse(rpc, terms) : terms, sig) };
  }

  async openResponse(response, pub, nonce, purpose, node = null, rpc) {
    const terms = responseTuple(nonce, purpose, response?.data);
    if (purpose === 'federation' && this.settings.pq?.lookup(node, pub)) {
      this.require(rpc && rpc.aud === node && rpc.audKey === pub && rpc.node === this.network.node && rpc.nonce === nonce,
        403, 'Missing authenticated request context for peer response');
    }
    this.require(typeof response?.data === 'string' && response.data.length <= 524_288 &&
      await verify(pub, response.sig, terms) &&
      this.checkCoSignature(node, pub, purpose === 'federation' && rpc ? boundRpcResponse(rpc, terms) : terms,
        response.sig, response.pqSig),
    403, 'Invalid signed peer response');
    return JSON.parse(response.data);
  }
}
