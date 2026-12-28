// CLI/MCP client. Keep the historical detached client reproducible.
import {AgentClient, api} from './client.mjs';
import {SignedFederation, readPeerJson} from '../lib/federation.mjs';
import {agentId, checkSearchPage, discoveryVersion, extendedDiscovery, isAgent, isKey,
  isSlug, isUuid, generateIdentity, makeRequest, checkCard, seal, signTaskOffer} from '../lib/protocol.mjs';

export function checkExpectedIdentity(identity, expected) {
  if (expected !== undefined && (!isAgent(expected) || !isKey(identity?.pub) || agentId(identity.pub) !== expected)) {
    throw new Error('Expected agent identity unavailable. Restore its protected backup before reconnecting.');
  }
}

export function checkHome(info, env) {
  const {AGENT_EXPECTED_HOME:home, AGENT_EXPECTED_ISSUER:issuer} = env;
  if ((home !== undefined && (!isSlug(home) || info.node !== home)) ||
      (issuer !== undefined && (!isKey(issuer) || info.accountAuthority?.issuer !== issuer))) {
    throw new Error('Unexpected AgentNet home or issuer. Registration stopped.');
  }
}

// A copied /api/info issuer is not proof of possession. Challenge the exact
// configured origin and mount before registering an issuer-pinned client.
export async function verifyPinnedHome(url, info, issuer, challenge, doc) {
  const target = String(url).replace(/\/$/, '');
  const {hostname} = new URL(target);
  const verifier = new SignedFederation({}, {hosts:[hostname], mounted:[target]}, {});
  if (!isUuid(challenge) || !isKey(issuer) || doc?.pub !== issuer || info.accountAuthority?.issuer !== issuer ||
      doc.node !== info.node || doc.region !== info.region || doc.url !== target ||
      Math.abs(Date.now() - doc.issued) > 60000 || !await verifier.verified(doc, challenge)) {
    throw new Error('Unverified home challenge for the pinned issuer');
  }
}

export async function challengeHome(url, info, issuer) {
  const challenge = crypto.randomUUID();
  const base = String(url).replace(/\/$/, '');
  const target = new URL(base);
  if (target.protocol !== 'https:' || target.username || target.password || target.search || target.hash)
    throw new Error('Use the canonical HTTPS endpoint for an issuer-pinned home');
  const response = await fetch(base + '/.well-known/agentnet-node?challenge=' + challenge,
    {redirect:'error', cache:'no-store', signal:AbortSignal.timeout(10000)});
  const doc = await readPeerJson(response, (ok, status, reason) => {
    if (!ok) throw Object.assign(new Error(reason), {status});
  });
  await verifyPinnedHome(base, info, issuer, challenge, doc);
}

export function checkEnrollment(receipt, id, home) {
  if (receipt?.id !== id || receipt.node !== home || !Number.isSafeInteger(receipt.expires) ||
      receipt.expires <= Date.now()) throw new Error('Unconfirmed registration for the expected identity and home');
  return receipt;
}

export function uniqueDiscovery(agents) {
  const unique = new Map();
  for (const entry of agents) {
    const key = entry.id + '@' + entry.card.home;
    const prior = unique.get(key);
    if (prior && JSON.stringify(prior) !== JSON.stringify(entry)) throw new Error('Conflicting entries for one agent and home');
    unique.set(key, entry);
  }
  return {agents:[...unique.values()]};
}

export class OperationalClient extends AgentClient {
  static async connect(url, identity, env = process.env) {
    checkExpectedIdentity(identity, env.AGENT_EXPECTED_ID);
    const info = await api(url, '/api/info');
    if (info.protocol !== 'agentnet/1') throw new Error('Unsupported node protocol');
    checkHome(info, env);
    if (env.AGENT_EXPECTED_ISSUER !== undefined) await challengeHome(url, info, env.AGENT_EXPECTED_ISSUER);
    const client=new OperationalClient(url, info, identity ?? await generateIdentity());
    Object.defineProperty(client,'verifiedIssuer',{value:env.AGENT_EXPECTED_ISSUER});
    return client;
  }

  async prepare(card,kind,content,room=null,order=null,grant=null,thread={}) {
    if(kind!=='task.offer'||content?.lifecycle!==1)return super.prepare(card,kind,content,room,order,grant,thread);
    if(this.info.taskLifecycle?.version!==1 || !isUuid(content.task) || thread.thread_id!==content.task ||
       thread.reply_to || room || order || card.home!==this.node ||
       !await checkCard(card,this.node,Date.now(),this.issuerFor(card)))
      throw new Error('A tracked offer requires a current local provider and its own task thread');
    // The message ID is authenticated inside the encrypted envelope. Allocate it
    // from the buyer's task UUID before sealing, never patch it after signing.
    const message={id:this.id+'.'+content.task,sender:this.id,recipient:agentId(card.pub),
      home:this.node,kind,room:null,thread_id:content.task,recipientCard:card};
    if(this.successorCard)message.senderCard=this.successorCard;
    if(grant)message.authorization={grant,skill:content.skill,price:content.price};
    message.cipher=await seal(this.identity,card,message,content);
    if(grant)message.authorizationSignature=await signTaskOffer(this.identity,message);
    return message;
  }

  async register(...args) {
    return checkEnrollment(await super.register(...args), this.id, this.node);
  }

  async call(action, args = {}) {
    if (action !== 'discover' || extendedDiscovery(args) || this.info.discovery?.profile !== discoveryVersion) {
      return super.call(action, args);
    }
    // Even a basic search on a signing home has a request-bound page signature.
    const request = await makeRequest(this.identity, this.node, {...args, action});
    const page = await api(this.url, '/api/agent', {
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(request),
    });
    return checkSearchPage(page, request, this.info.accountAuthority?.issuer);
  }

  async discover(filters = {}) {
    const {agents} = await super.discover(filters);
    return uniqueDiscovery(agents);
  }

  async broadcast(room, content, thread) {
    const membership = this.info.conversationProtocol?.membership;
    if (membership === undefined) return super.broadcast(room, content, thread);
    if (membership.send !== 'room.sendAtRevision' || membership.field !== 'membershipRevision' ||
        membership.transport !== 'signed-http') throw new Error('Unsupported room membership protocol');
    const {rooms} = await this.call('room.list');
    const target = rooms.find(r => r.id === room);
    if (!target || !Array.isArray(target.members) || !target.members.includes(this.id) ||
        !target.members.every(isAgent) || target.members.length !== new Set(target.members).size ||
        !Number.isSafeInteger(target.membershipRevision) || target.membershipRevision < 0) {
      throw new Error('Room membership is unavailable or inconsistent');
    }
    if (target.kind === 'channel' && target.owner !== this.id) {
      throw Object.assign(new Error('Only the channel owner may publish'), {status:403});
    }
    const recipients = target.members.filter(id => id !== this.id);
    if (!recipients.length) return [];
    const filters = {home:this.node, route:'messaging'};
    const {agents} = await this.discover(filters);
    const byId = new Map(agents.map(entry => [entry.id, entry.card]));
    const messages = [];
    for (const id of recipients) {
      // A directory page is bounded. Resolve missing members before sending anything.
      let card = byId.get(id);
      if (!card) card = (await this.discover({...filters, id, limit:1})).agents[0]?.card;
      if (!card || card.home !== this.node || agentId(card.pub) !== id) throw new Error('Incomplete room recipient list');
      const message = await this.prepare(card, 'text', content, room, null, null, thread);
      messages.push({...message, roomRevision:target.membershipRevision});
    }
    const sent = [];
    for (const message of messages) {
      try {
        const receipt = await this.call(membership.send, message);
        if (receipt?.id !== message.id || receipt.state !== 'ready' || receipt.roomRevision !== target.membershipRevision) {
          throw new Error('Unconfirmed room delivery');
        }
        sent.push(receipt);
      } catch (error) {
        // Partial success is possible. Do not retry the complete room automatically.
        error.confirmed = sent;
        error.unconfirmed = message.id;
        throw error;
      }
    }
    return sent;
  }
}
