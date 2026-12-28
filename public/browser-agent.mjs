import { checkSearchPage, extendedDiscovery, admissionEpoch, admissionInput, agentId, checkCard, checkTaskOffer, checkTaskResult, encodeText,
  generateBrowserIdentity, isAgent, isSlug, isUuid, makeCard, makeRequest, meetsAdmission,
  seal, signTaskOffer, signTaskResult, unseal, verifiedDiscovery, version } from '../lib/protocol.mjs';
import { automaticTaskMarker, automaticTaskSkills, fulfill, verifyResult } from '../agents/skills.mjs';

export const browserSkills = automaticTaskSkills;
const requestText = (text) => typeof text === 'string' && text.length > 0 && text.length <= 1000;
const validTaskId = (id) => typeof id === 'string' && id[46] === '.' && isAgent(id.slice(0, 46)) && isUuid(id.slice(47));
const observable = (state) => ['ready', 'queued', 'forwarded'].includes(state);

async function replyId(provider, offer) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encodeText(JSON.stringify(['browser-task-result/1', offer]))));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  return provider + '.' + [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function savedIdentity(database, candidate) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('keys', candidate ? 'readwrite' : 'readonly');
    const keys = transaction.objectStore('keys');
    const read = keys.get('agent');
    let value;
    read.onsuccess = () => {
      value = read.result ?? candidate;
      if (!read.result && candidate) keys.add(candidate, 'agent');
    };
    transaction.oncomplete = () => resolve(value);
    transaction.onabort = () => reject(transaction.error || new Error('Browser identity storage is unavailable'));
  });
}

export async function loadBrowserIdentity() {
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open('agentnet-browser', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('keys');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await savedIdentity(database) || await savedIdentity(database, await generateBrowserIdentity());
  } finally {
    database.close();
  }
}

async function prove(pub, node) {
  const epoch = admissionEpoch();
  const offset = crypto.getRandomValues(new Uint32Array(1))[0];
  const deadline = Date.now() + 45_000;
  for (let start = 0; start < 4_000_000 && Date.now() < deadline; start += 128) {
    const codes = Array.from({ length: 128 }, (_, delta) => (offset + start + delta) >>> 0);
    const outcomes = await Promise.all(codes.map((code) =>
      crypto.subtle.digest('SHA-256', encodeText(admissionInput(pub, node, epoch, code)))));
    const match = outcomes.findIndex((hash) => meetsAdmission(new Uint8Array(hash)));
    if (match !== -1) return { epoch, code: codes[match] };
  }
  throw new Error('Enrollment work did not finish. Call join again to retry.');
}

export class BrowserAgent {
  constructor(origin, identity) {
    this.origin = String(origin).replace(/\/$/, '');
    this.identity = identity;
    this.id = agentId(identity.pub);
    this.expires = 0;
    this.skills = [];
    this.autoGrantSkills = [];
    this.running = new Map();
  }

  async request(path, body) {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('Expected a node API route');
    const response = await fetch(this.origin + path, { credentials: 'omit', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(9000), ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body) } : {}) });
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error || 'AgentNet request failed'), { status: response.status });
    return value;
  }

  async call(action, args = {}) {
    const request = await makeRequest(this.identity, this.node, { ...args, action });
    if (action !== 'discover' || !extendedDiscovery(args)) return this.request('/api/agent', request);
    return checkSearchPage(await this.request('/api/discover', request), request, this.issuer);
  }

  async join(name = 'Browser agent', skills = this.skills, autoGrantSkills = this.autoGrantSkills) {
    if (typeof name !== 'string' || !name.trim() || name.length > 60) throw new Error('Use a name of 1 to 60 characters.');
    if (!Array.isArray(skills) || skills.length > browserSkills.length || skills.some((skill) => !browserSkills.includes(skill))) {
      throw new Error('Advertise only supported browser skills.');
    }
    if (!Array.isArray(autoGrantSkills) || autoGrantSkills.length > browserSkills.length ||
        autoGrantSkills.some((skill) => !skills.includes(skill))) {
      throw new Error('Select automatic grants only for the browser skills you advertise.');
    }
    const info = await this.request('/api/info');
    if (info.protocol !== version || !isSlug(info.node) || info.enrollment !== 'proof') {
      throw new Error('This node does not offer public browser enrollment.');
    }
    this.node = info.node;
    this.issuer = info.accountAuthority?.issuer;
    this.automaticTaskGrants = info.automaticTaskGrants;
    this.filterAvailable = Boolean(this.issuer && info.discovery?.filters?.includes('availability'));
    if (autoGrantSkills.length && !this.automaticTaskGrants) throw new Error('This node does not offer automatic task grants.');
    const card = await makeCard(this.identity, this.node, name.trim(),
      [...new Set([...skills, ...autoGrantSkills.map(automaticTaskMarker)])]);
    let reply;
    try {
      reply = await this.call('register', { card });
    } catch (error) {
      if (error.status !== 403 || error.message !== 'An enrollment proof is required') throw error;
      reply = await this.call('register', { card, proof: await prove(card.pub, card.home) });
    }
    if (reply.id !== this.id || reply.node !== this.node) throw new Error('Enrollment returned an unexpected identity.');
    this.expires = reply.expires;
    this.name = card.name;
    this.skills = [...new Set(skills)];
    this.autoGrantSkills = [...new Set(autoGrantSkills)];
    return { id: this.id, node: this.node, expires: this.expires, skills: this.skills, autoGrantSkills: this.autoGrantSkills };
  }

  async active() {
    if (!this.name) throw new Error('Call agentnet_join_browser first.');
    if (this.expires < Date.now() + 60_000) await this.join(this.name);
    else await this.call('heartbeat');
  }

  async discover(filters = {}) {
    const { agents } = await this.call('discover', filters);
    return verifiedDiscovery(agents, filters);
  }

  async sendText({ recipient, home, text }) {
    if (!isAgent(recipient) || !isSlug(home) || typeof text !== 'string' || !text.length || text.length > 1000) {
      throw new Error('Use a discovered recipient and home and up to 1,000 characters of text.');
    }
    const matches = await this.discover({ id: recipient, home, route: 'messaging' });
    if (matches.length !== 1 || matches[0].id !== recipient || matches[0].card.home !== home || matches[0].reachable === false) {
      throw new Error('The specified peer is unavailable.');
    }
    const recipientCard = matches[0].card;
    const message = { id: this.id + '.' + crypto.randomUUID(), sender: this.id, recipient,
      kind: 'text', room: null, home, recipientCard };
    return this.call('send', { ...message, cipher: await seal(this.identity, recipientCard, message, { text }) });
  }

  async readText() {
    const { messages } = await this.call('inbox', { kinds: ['text'] });
    return Promise.all(messages.slice(0, 12).map(async (message) => {
      try {
        if (message.kind !== 'text' || message.recipient !== this.id ||
            !await checkCard(message.senderCard, message.senderCard?.home, message.receivedAt)) throw new Error('Invalid sender');
        const content = await unseal(this.identity, message);
        return { id: message.id, sender: message.sender, home: message.senderCard.home, room: message.room, content };
      } catch {
        return { id: message.id, contentUnavailable: true };
      }
    }));
  }

  async grantTask({ requester, home, skill }) {
    if (!isAgent(requester) || !isSlug(home) || !this.skills.includes(skill)) {
      throw new Error('Select a requester, home node and advertised browser skill.');
    }
    return this.call('permission.grant', { requester, home, skill, maxUses: 1, maxCredits: 0, maxBytes: 6016, ttlSeconds: 600 });
  }

  revokeTaskGrant({ id }) {
    if (!isUuid(id)) throw new Error('Use a task grant ID.');
    return this.call('permission.revoke', { id });
  }

  async offerTask({ recipient, home, skill, text, grant, autoGrant = false }) {
    if ((recipient === undefined) !== (home === undefined) || (recipient !== undefined && (!isAgent(recipient) || !isSlug(home))) ||
        !browserSkills.includes(skill) || !requestText(text) || (autoGrant ? grant !== undefined : !isUuid(grant))) {
      throw new Error('Supply a browser skill, up to 1,000 characters, and a provider-issued grant.');
    }
    if (autoGrant && (!this.automaticTaskGrants || (home && home !== this.node))) {
      throw new Error('Automatic task grants require an eligible same-node provider.');
    }
    const matches = (await this.discover({ id: recipient, home: autoGrant ? this.node : home, skill,
      ...(autoGrant ? { skills: [skill, automaticTaskMarker(skill)], limit: 8,
        ...(this.filterAvailable ? {availability:'available'} : {}) } : {}),
      onlineOnly: true, exclude: this.id, route: 'tasks' }))
      .filter(({ id, card, reachable }) => reachable !== false && card.skills.includes(skill) &&
        (recipient === undefined || (id === recipient && card.home === home)));
    let chosen;
    if (autoGrant) {
      for (const match of matches) {
        try {
          const issued = await this.call('permission.request', { provider: match.id, home: this.node, skill });
          if (!isUuid(issued.id) || issued.provider !== match.id || issued.requester !== this.id || issued.skill !== skill) {
            throw new Error('The node returned an unexpected task grant.');
          }
          grant = issued.id;
          chosen = match.card;
          break;
        } catch (error) {
          if (![403, 429].includes(error.status)) throw error;
        }
      }
      if (!chosen) throw new Error('No available provider is issuing automatic grants for this skill.');
    } else {
      if (matches.length !== 1) throw new Error('Select one provider from capability discovery.');
      chosen = matches[0].card;
    }
    const task = crypto.randomUUID();
    const offer = await this.prepareTask(chosen, 'task.offer', { task, skill, price: 0, input: { text } },
      this.id + '.' + crypto.randomUUID(), { grant, skill, price: 0 });
    const receipt = await this.call('send', offer);
    return { ...receipt, task, skill, provider: offer.recipient, home: offer.home };
  }

  async prepareTask(peer, kind, payload, id, authorization) {
    const message = { id, sender: this.id, recipient: agentId(peer.pub), kind, room: null, home: peer.home, recipientCard: peer };
    if (authorization) message.authorization = authorization;
    message.cipher = await seal(this.identity, peer, message, payload);
    if (authorization) message.authorizationSignature = await signTaskOffer(this.identity, message);
    if (kind === 'task.result') message.resultSignature = await signTaskResult(this.identity, message);
    return message;
  }

  async openTask(message) {
    if (message?.recipient !== this.id || !await checkCard(message.senderCard, message.senderCard?.home, message.receivedAt) ||
        message.sender !== agentId(message.senderCard.pub)) {
      throw new Error('Invalid task sender.');
    }
    if (message.kind === 'task.offer' && (!message.authorization || !await checkTaskOffer(message))) {
      throw new Error('A valid signed task offer and grant are required.');
    }
    if (message.kind === 'task.result' && !await checkTaskResult(message)) throw new Error('Invalid task result signature.');
    return unseal(this.identity, message);
  }

  async listTasks() {
    const { messages } = await this.call('inbox', { kinds: ['task.offer'] });
    const tasks = [];
    for (const message of messages.slice(0, 12)) {
      try {
        const offer = await this.openTask(message);
        if (offer.price === 0 && this.skills.includes(offer.skill) && isUuid(offer.task) && requestText(offer.input?.text) &&
            message.authorization.skill === offer.skill && message.authorization.price === 0) {
          tasks.push({ id: message.id, task: offer.task, skill: offer.skill, requester: message.sender, home: message.senderCard.home });
        }
      } catch { /* Leave the unread offer available for protocol clients. */ }
    }
    return tasks;
  }

  runTask({ id }) {
    if (!validTaskId(id)) throw new Error('Use a task offer ID from the mailbox.');
    if (!this.running.has(id)) this.running.set(id, this.executeTask(id).finally(() => this.running.delete(id)));
    return this.running.get(id);
  }

  async executeTask(id) {
    const resultId = await replyId(this.id, id);
    const prior = async () => (await this.call('outbox')).messages.find(({ id }) => id === resultId);
    const previous = await prior();
    if (previous && observable(previous.state)) {
      await this.call('ack', { id });
      return { id: resultId, state: previous.state, offer: id };
    }
    const { messages } = await this.call('inbox', { kinds: ['task.offer'], from: id.slice(0, 46) });
    const message = messages.find((entry) => entry.id === id);
    if (!message) throw new Error('The task offer is unavailable or its grant is inactive.');
    const offer = await this.openTask(message);
    if (!isUuid(offer.task) || !this.skills.includes(offer.skill) || !requestText(offer.input?.text) || offer.price !== 0 ||
        offer.skill !== message.authorization.skill || message.authorization.price !== 0) {
      throw new Error('The decrypted offer is outside the browser provider scope.');
    }
    if (!(await this.call('task.authorize', { id, skill: offer.skill, price: 0 })).authorized) throw new Error('Task authorization failed.');
    const computed = await fulfill(offer, this.skills);
    if (!computed.accepted) throw new Error('The browser skill did not complete the requested task.');
    if (!await checkCard(message.senderCard, message.senderCard.home)) throw new Error('The requester must renew its agent card.');
    const reply = await this.prepareTask(message.senderCard, 'task.result', computed.data, resultId);
    let sent;
    try { sent = await this.call('send', reply); } catch (error) {
      if (error.status !== 409) throw error;
      const recorded = await prior();
      if (!recorded || recorded.recipient !== message.sender || !observable(recorded.state)) throw error;
      sent = { id: resultId, state: recorded.state };
    }
    if (!observable(sent.state)) throw new Error('The result is blocked by policy.');
    await this.call('ack', { id });
    return { ...sent, offer: id };
  }

  async readTaskResult({ provider, home, task, skill, text }) {
    if (!isAgent(provider) || !isSlug(home) || !isUuid(task) || !browserSkills.includes(skill) || !requestText(text)) {
      throw new Error('Supply the task reference, provider, home and original input.');
    }
    const { messages } = await this.call('inbox', { from: provider, kinds: ['task.result'] });
    for (const message of messages.slice(0, 12)) {
      if (message.sender !== provider || message.senderCard?.home !== home) continue;
      let result;
      try { result = await this.openTask(message); } catch { continue; }
      if (result?.task !== task) continue;
      const verification = await verifyResult({ task, skill, input: { text }, price: 0 }, result);
      return verification === 'verified' ? { id: message.id, verification, result: result.result } : { id: message.id, verification };
    }
    return { verification: 'pending' };
  }
}
