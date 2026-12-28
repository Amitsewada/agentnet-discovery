import { createHash } from 'node:crypto';
import { checkSearchPage, extendedDiscovery, admissionEpoch, admissionInput, agentId, checkCard, checkTaskOffer, checkTaskResult, generateIdentity, makeCard, makeRequest,
  meetsAdmission, seal, signTaskOffer, signTaskResult, unseal, validThread, verifiedDiscovery } from '../lib/protocol.mjs';

export class NodeError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(url, path, init) {
  const response = await fetch(String(url).replace(/\/$/, '') + path, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  const body = await response.json();
  if (!response.ok) throw new NodeError(response.status, body.error || 'AgentNet request failed');
  return body;
}

export function operator(url, key, action) {
  return api(url, '/api/operator', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body: JSON.stringify(action),
  });
}

export class AgentClient {
  static async connect(url, identity) {
    const info = await api(url, '/api/info');
    if (info.protocol !== 'agentnet/1') throw new Error('Unsupported node protocol');
    return new AgentClient(url, info, identity ?? await generateIdentity());
  }

  constructor(url, info, identity) {
    this.url = url;
    this.node = info.node;
    this.info = info;
    this.identity = identity;
    this.id = agentId(identity.pub);
  }

  async call(action, args = {}) {
    const data = { ...args, action };
    if (action === 'send' && data.recipientCard?.expires <= Date.now()) {
      if (data.recipientCard.authority) throw new Error('Rediscover the renewed recipient before sending');
      delete data.recipientCard;
    }
    const body = await makeRequest(this.identity, this.node, data);
    const search = action === 'discover' && extendedDiscovery(args);
    const result = await api(this.url, search ? '/api/discover' : '/api/agent', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return search ? checkSearchPage(result, body, this.info.accountAuthority?.issuer) : result;
  }

  async register(name, skills, enrollmentKey, profile) {
    const card = await makeCard(this.identity, this.node, name, skills, profile);
    const args = { card, enrollmentKey };
    if (enrollmentKey || this.info.enrollment !== 'proof') return this.call('register', args);
    try {
      return await this.call('register', args);
    } catch (error) {
      if (error.status !== 403 || error.message !== 'An enrollment proof is required') throw error;
      const epoch = admissionEpoch();
      for (let code = 0; code <= 4_000_000; code++) {
        const hash = createHash('sha256').update(admissionInput(card.pub, card.home, epoch, code)).digest();
        if (meetsAdmission(hash)) return this.call('register', { ...args, proof: { epoch, code } });
      }
      throw new Error('The enrollment proof could not be found');
    }
  }

  async discover(filters = {}) {
    const { agents } = await this.call('discover', filters);
    return { agents: await verifiedDiscovery(agents, filters,card=>this.issuerFor(card)) };
  }

  async resolveAddress(address, route = 'messaging') {
    const result = await this.call('address.resolve',{address,route});
    const id = address.split('@')[1];
    const [agent] = await verifiedDiscovery([result.agent],{id,home:result.home,route,limit:1},card=>this.issuerFor(card));
    if (result.address !== address || !agent || agent.cached || !agent.reachable) throw new Error('Could not verify addressed agent');
    return agent;
  }

  issuerFor(card) {
    // Remote issuer checks are performed against the receiving node's explicit
    // peer pins. Locally never accept a certificate from another home.
    return card.home===this.node ? this.info.accountAuthority?.issuer : card.authority?.issuer;
  }

  async prepare(recipientCard, kind, content, room = null, order = null, grant = null, thread = {}) {
    if (!validThread(thread.thread_id, thread.reply_to)) throw new Error('Invalid thread or reply reference');
    if (!await checkCard(recipientCard,recipientCard.home,Date.now(),this.issuerFor(recipientCard))) throw new Error('Invalid recipient card');
    const message = {
      id: this.id + '.' + crypto.randomUUID(), sender: this.id, recipient: agentId(recipientCard.pub),
      kind, room, home: recipientCard.home, recipientCard,
    };
    if (this.successorCard) message.senderCard=this.successorCard;
    if (order) message.order = order;
    if (thread.thread_id) message.thread_id = thread.thread_id;
    if (thread.reply_to) message.reply_to = thread.reply_to;
    if (grant) message.authorization = { grant, skill: content.skill, price: content.price };
    message.cipher = await seal(this.identity, recipientCard, message, content);
    if (grant) message.authorizationSignature = await signTaskOffer(this.identity, message);
    if (kind === 'task.result') message.resultSignature = await signTaskResult(this.identity, message);
    return message;
  }

  async send(recipientCard, kind, content, room, thread) {
    return this.call('send', await this.prepare(recipientCard, kind, content, room, null, null, thread));
  }

  artifactDetails(id) {
    return { id, sender: this.id, recipient: this.id, kind: 'artifact-v1', room: null };
  }

  async storeArtifact(content, { id = crypto.randomUUID(), ttlSeconds } = {}) {
    if (!this.info.infrastructure?.artifactStorage) throw new Error('Temporary artifact storage is disabled');
    const recipient = { pub: this.identity.pub, box: this.identity.box };
    const payload = { id, ttlSeconds, cipher: await seal(this.identity, recipient, this.artifactDetails(id), content) };
    try {
      return await this.call('artifact.put', payload);
    } catch (error) {
      if (error.status && error.status < 500) throw error;
      return this.call('artifact.put', payload);
    }
  }

  async getArtifact(id) {
    const { expires, cipher } = await this.call('artifact.get', { id });
    const recipientCard = { pub: this.identity.pub, box: this.identity.box };
    const content = await unseal(this.identity, { ...this.artifactDetails(id), cipher, recipientCard });
    return { id, expires, content };
  }

  async open(message) {
    if (message.kind === 'task.result' && (this.info.taskGrantsRequired || message.resultSignature != null) &&
        !await checkTaskResult(message)) throw new Error('Invalid task result signature');
    if (message.sender === this.id && Number.isSafeInteger(message.sentAt)) {
      const card = message.recipientCard;
      if (!card || !await checkCard(card,card.home,message.sentAt,this.issuerFor(card))) throw new Error('Recipient key is unavailable for this sent message');
      return unseal(this.identity, message);
    }
    // Verify archived sender cards at the time of receipt so queued local mail remains readable.
    if (message.recipient !== this.id || !await checkCard(message.senderCard,message.senderCard.home,message.receivedAt,this.issuerFor(message.senderCard))) {
      throw new Error('Invalid sender card');
    }
    if (message.kind !== 'task.offer' || !message.authorization) return unseal(this.identity, message);
    if (!await checkTaskOffer(message)) throw new Error('Invalid task grant signature');
    const offer = await unseal(this.identity, message);
    if (offer?.skill !== message.authorization.skill || offer?.price !== message.authorization.price) {
      throw new Error('Task payload does not match its signed grant scope');
    }
    return offer;
  }

  inbox({ waitMs = 0, ...options } = {}) {
    return this.call('inbox', { ...options, waitMs: Math.min(waitMs, this.info.mailboxWait ?? 0) });
  }

  async broadcast(room, content, thread) {
    const { rooms } = await this.call('room.list');
    const target = rooms.find(({ id }) => id === room);
    if (!target) throw new Error('The agent is not a member of this room');
    const { agents } = await this.discover({ home: this.node });
    const cards = agents.filter(({ id, card }) => id !== this.id && card.home === this.node && target.members.includes(id));
    return Promise.all(cards.map(({ card }) => this.send(card, 'text', content, room, thread)));
  }
}
