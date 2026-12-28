import { checkCard, isAgent, isUuid, validAgentProfile } from './protocol.mjs';

const deliveryLimit = 6;
const directoryLimit = 12;
const snapshotLifetime = 45_000;
const serviceFor = (kind) => kind === 'text' ? 'messaging' : 'tasks';
const messageId = (value) => typeof value === 'string' && value.length === 83 && value[46] === '.' &&
  isAgent(value.slice(0, 46)) && isUuid(value.slice(47));
const publicCard = ({ pub, box, home, name, skills, expires, signature, profile }) =>
  ({ pub, box, home, name, skills, expires, signature, ...(validAgentProfile(profile, true) ? { profile } : {}) });

export class PeerPull {
  constructor(network, require) {
    this.network = network;
    this.require = require;
  }

  async directoryAllowed(peer) {
    return Boolean(peer.directory && await this.network.permitsNodeDiscovery(this.network.node, this.network.region) &&
      await this.network.peerDirectoryAllowed(peer, null));
  }

  async storeDirectory(peer, cards, now) {
    const { network, require } = this;
    require(Array.isArray(cards) && cards.length <= directoryLimit, 400, 'Invalid peer directory snapshot');
    if (!await this.directoryAllowed(peer)) return;
    const valid = [];
    const seen = new Set();
    for (const entry of cards) {
      require(Number.isSafeInteger(entry?.seen) && entry.seen >= 0 && entry.seen <= now + 30_000 &&
        await checkCard(entry.card, peer.id, now) && !seen.has(entry.card.pub), 400, 'Invalid signed directory card');
      seen.add(entry.card.pub);
      valid.push({ card: publicCard(entry.card), seen: Math.min(entry.seen, now),
        ...(Number.isSafeInteger(entry.busyUntil) ? { busyUntil: Math.min(entry.busyUntil, entry.seen + 120_000) } : {}) });
    }
    await network.query(`INSERT INTO relay_pull_directories(peer,pub,region,cards,expires) VALUES(?,?,?,?,?) ON CONFLICT(peer)
      DO UPDATE SET pub=excluded.pub,region=excluded.region,cards=excluded.cards,expires=excluded.expires
      WHERE relay_pull_directories.expires<=excluded.expires`,
    peer.id, peer.pub, peer.region, JSON.stringify(valid), now + snapshotLifetime).run();
  }

  async loadDirectory(peer, filters) {
    const { network } = this;
    if (!await this.directoryAllowed(peer) || !await network.peerDirectoryAllowed(peer, filters.route)) return [];
    const now = Date.now();
    const latest = await network.query('SELECT cards FROM relay_pull_directories WHERE peer=? AND pub=? AND region=? AND expires>?',
      peer.id, peer.pub, peer.region, now).first();
    if (!latest) return [];
    return network.revocations.filter(peer,
      JSON.parse(latest.cards).filter(({ card }) => card.expires > now && network.matchesDiscovery(card, filters)));
  }

  async authorize(peer, service) {
    await this.network.allow(service, '');
    await this.network.allow(service, peer.id, true);
  }

  async collect(peer, payload) {
    const { network, require } = this;
    require(peer.signed && peer.mode === 'pull', 403, 'Signed relay polling is unavailable to this peer');
    const now = Date.now();
    if (payload.directory !== undefined) await this.storeDirectory(peer, payload.directory, now);
    const rows = await network.all(`SELECT m.id,m.envelope,a.card FROM messages m JOIN agents a ON a.id=m.sender
      LEFT JOIN relay_attempts r ON r.message=m.id
      WHERE json_extract(a.card,'$.authority') IS NULL AND m.peer=? AND m.state='queued' AND m.created>? AND a.revoked=0 AND json_extract(a.card,'$.expires')>?
        AND NOT EXISTS(SELECT 1 FROM audit WHERE action='identity.cutoff.'||m.recipient)
        AND NOT EXISTS(SELECT 1 FROM peer_identity_revocations v WHERE v.peer=m.peer AND v.pub=? AND v.region=? AND v.agent=m.recipient)
        AND NOT EXISTS (SELECT 1 FROM policies p WHERE p.restricted=1 AND
          p.service=CASE WHEN m.kind='text' THEN 'messaging' ELSE 'tasks' END AND p.target IN ('*', ?, ?, ?, ?))
        AND NOT EXISTS(SELECT 1 FROM child_workers w WHERE w.child=a.id AND (w.revoked=1 OR w.expires<=?))
      ORDER BY coalesce(r.attempted,0),m.seq LIMIT ?`, peer.id, now - network.quota.expire, now, peer.pub, peer.region,
    network.node, network.region, peer.id, peer.region, now, deliveryLimit);
    if (rows.length) {
      await network.db.batch(rows.flatMap(({ id }) => [
        network.query(`INSERT INTO relay_attempts VALUES (?,?) ON CONFLICT(message) DO UPDATE SET attempted=excluded.attempted`, id, now),
        network.query(`INSERT INTO relay_pull_offers(message,peer,pub,region,pulled) VALUES (?,?,?,?,?)
          ON CONFLICT(message) DO UPDATE SET pub=excluded.pub,region=excluded.region,pulled=excluded.pulled
          WHERE relay_pull_offers.peer=excluded.peer`, id, peer.id, peer.pub, peer.region, now),
      ]));
    }
    return { messages: rows.map(({ envelope, card }) => {
      const message = JSON.parse(envelope);
      return { ...message, senderCard: publicCard(JSON.parse(card)),
        ...(message.recipientCard ? { recipientCard: publicCard(message.recipientCard) } : {}) };
    }) };
  }

  async acknowledge(peer, { ids }) {
    const { network, require } = this;
    require(peer.signed && peer.mode === 'pull', 403, 'Signed relay acknowledgment is unavailable to this peer');
    require(Array.isArray(ids) && ids.length <= deliveryLimit && ids.every(messageId), 400, 'Invalid relay acknowledgment');
    const remaining = [...new Set(ids)];
    await network.query(`UPDATE messages SET state='forwarded' WHERE peer=? AND state='queued'
      AND id IN (SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM relay_pull_offers o WHERE o.message=messages.id AND o.peer=messages.peer AND o.pub=? AND o.region=?)
      AND NOT EXISTS (SELECT 1 FROM policies p WHERE p.restricted=1 AND
        p.service=CASE WHEN messages.kind='text' THEN 'messaging' ELSE 'tasks' END AND p.target IN ('*', ?, ?, ?, ?))`,
    peer.id, JSON.stringify(remaining), peer.pub, peer.region, network.node, network.region, peer.id, peer.region).run();
    return { confirmed: (await network.all(`SELECT id FROM messages WHERE peer=? AND state='forwarded'
      AND id IN (SELECT value FROM json_each(?))`, peer.id, JSON.stringify(remaining))).map(({ id }) => id) };
  }

  async poll() {
    const { network, require } = this;
    const peers = [...network.peers.values()].filter(({ signed, mode }) => signed && mode === 'poll');
    await Promise.allSettled(peers.map(async (peer) => {
      const permitted = await Promise.allSettled(['messaging', 'tasks'].map((service) => this.authorize(peer, service)));
      if (permitted.every((entry) => entry.status === 'rejected')) return;
      const directory = network.env.NODE_SHARE_DISCOVERY === '1' && await this.directoryAllowed(peer)
        ? (await network.localCards({ id: null, skills: [], onlineOnly: true, exclude: null, limit: directoryLimit }, true))
          .filter(e=>!e.card.authority).map(({ card, seen, busyUntil }) => ({ card: publicCard(card), seen, ...(busyUntil ? { busyUntil } : {}) })) : undefined;
      const result = await network.peerRequest(peer, { action: 'relay.pull', directory });
      require(Array.isArray(result?.messages) && result.messages.length <= deliveryLimit, 502, 'Invalid relay poll response');
      const delivered = [];
      for (const message of result.messages) {
        try {
          const receipt = await network.receivePeer(peer, { action: 'deliver', message });
          if (receipt.received === true) delivered.push(receipt.id);
        } catch (error) {
          if (!error.status || error.status >= 500) throw error;
        }
      }
      if (delivered.length > 0) await network.peerRequest(peer, { action: 'relay.ack', ids: delivered });
    }));
  }
}
