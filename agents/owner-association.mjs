import { createHash, randomBytes } from 'node:crypto';
import { agentId, checkCard, isAgent, isKey, isSlug, isUuid, sign, verify } from '../lib/protocol.mjs';

const profile = 'agentnet-private-owner/1';
export const maxOwnerAssociationLifetime = 86_400_000;
const fields = ['profile', 'agent', 'home', 'action', 'epoch', 'previous', 'owner', 'salt', 'issued', 'expires'];
const replacement='agentnet-private-owner/2';
const replacementFields=[...fields,'signer','issuer','authorityId'];
const hash = tuple => createHash('sha256').update(JSON.stringify(tuple), 'utf8').digest('hex');
const commitment = (owner, salt) => hash([profile, 'owner-commitment', owner, salt]);

function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}

function exact(record, keys) {
  return record && typeof record === 'object' && !Array.isArray(record) &&
    Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key));
}

function transcript(statement) {
  const successor=statement?.profile===replacement;
  const names=successor ? replacementFields : fields;
  requireValue(exact(statement,names) && (successor ?
    isKey(statement.signer) && isKey(statement.issuer) && isUuid(statement.authorityId) &&
      statement.signer!==statement.owner && agentId(statement.signer)!==statement.agent :
    statement.profile===profile) &&
    isAgent(statement.agent) && isSlug(statement.home) && isKey(statement.owner) &&
    agentId(statement.owner) !== statement.agent && isKey(statement.salt), 'Invalid owner association or key separation');
  const {action, epoch, previous, issued, expires} = statement;
  requireValue(['bind', 'renew', 'remove'].includes(action) && Number.isSafeInteger(epoch) && epoch > 0 &&
    (epoch === 1 ? previous === null && action === 'bind' : typeof previous === 'string' && /^[a-f0-9]{64}$/.test(previous)) &&
    Number.isSafeInteger(issued) && issued > 0 && Number.isSafeInteger(expires) &&
    (action === 'remove' ? expires === issued : expires > issued && expires - issued <= maxOwnerAssociationLifetime),
    'Invalid owner association sequence or validity');
  return names.map(field => statement[field]);
}

// Each participant can sign on its own device. Reuse the secret salt for renewal and withdrawal.
export function draftOwnerAssociation({agent, home, owner, authority, action = 'bind', prior = null,
  salt = randomBytes(32).toString('base64url'), issued = Date.now(), lifetime = maxOwnerAssociationLifetime}) {
  const statement = {profile, agent, home, action, epoch: (prior?.epoch ?? 0) + 1, previous: prior?.digest ?? null,
    owner, salt, issued, expires: action === 'remove' ? issued : issued + lifetime};
  if (authority) Object.assign(statement,{profile:replacement,signer:authority.signer,issuer:authority.issuer,authorityId:authority.id});
  transcript(statement);
  return statement;
}

export function signOwnerAssociation(identity, role, statement) {
  requireValue(role === 'root' ? identity.pub === (statement.signer ?? statement.agent.slice(3)) :
    role === 'owner' && identity.pub === statement.owner, 'Incorrect signer for owner association');
  return sign(identity, [role, ...transcript(statement)]);
}

export class OwnerAssociationVerifier {
  // Supply an operator-controlled, private SQLite database. One DB may hold several pinned pairs.
  constructor(db, {agent, home, issuer}) {
    requireValue(isAgent(agent) && isSlug(home), 'Expected a pinned agent and home');
    this.issuer=issuer;
    this.db = db;
    this.agent = agent;
    this.home = home;
    db.exec(`CREATE TABLE IF NOT EXISTS private_owner_heads (
      agent TEXT NOT NULL, home TEXT NOT NULL, epoch INTEGER NOT NULL, digest TEXT NOT NULL,
      commitment TEXT NOT NULL, action TEXT NOT NULL, issued INTEGER NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY(agent,home)
    )`);
    // Only the local verifier stores this marker. Existing rows are original-root bindings.
    if (!db.prepare('PRAGMA table_info(private_owner_heads)').all().some(c=>c.name==='authority')) {
      db.exec('ALTER TABLE private_owner_heads ADD COLUMN authority TEXT');
    }
  }

  head() {
    return this.db.prepare('SELECT epoch,digest,commitment,action,issued,expires,authority FROM private_owner_heads WHERE agent=? AND home=?')
      .get(this.agent, this.home) ?? null;
  }

  async apply(proof, client) {
    requireValue(exact(proof, ['statement', 'rootSignature', 'ownerSignature']), 'Expected a private owner proof');
    const {statement, rootSignature, ownerSignature} = proof;
    const s = {...statement};
    const tuple = transcript(s);
    requireValue(s.agent === this.agent && s.home === this.home && s.issued <= Date.now(),
      'Owner association audience or issue time differs');
    const removal = s.action === 'remove';
    if (s.profile===replacement) {
      const card=await this.currentCard(client);
      requireValue(this.issuer===s.issuer && card.authority?.signer===s.signer &&
        card.authority.id===s.authorityId && await checkCard(card,this.home,Date.now(),this.issuer),
        'Current successor approval required');
    }
    requireValue((rootSignature !== null || ownerSignature !== null) &&
      (rootSignature === null ? removal : await verify(s.signer ?? this.agent.slice(3), rootSignature, ['root', ...tuple])) &&
      (ownerSignature === null ? removal : await verify(s.owner, ownerSignature, ['owner', ...tuple])),
      'Missing or invalid owner association signature');

    const digest = hash(tuple), boundOwner = commitment(s.owner, s.salt);
    const old = this.head();
    requireValue(!old?.authority || s.profile===replacement,'Original signer is retired');
    if (old?.digest === digest) return old;
    requireValue(s.epoch === (old?.epoch ?? 0) + 1 && s.previous === (old?.digest ?? null) &&
      (!old || s.issued >= old.issued), 'Conflicting or stale owner association');
    requireValue(s.action === 'bind' ? !old || old.action === 'remove' :
      old && old.action !== 'remove' && old.commitment === boundOwner, 'Owner change requires withdrawal before a new binding');

    this.db.prepare(`INSERT INTO private_owner_heads(agent,home,epoch,digest,commitment,action,issued,expires,authority)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(agent,home) DO UPDATE SET epoch=excluded.epoch,digest=excluded.digest,
        commitment=excluded.commitment,action=excluded.action,issued=excluded.issued,expires=excluded.expires,authority=excluded.authority
      WHERE private_owner_heads.digest=? AND private_owner_heads.epoch=?`)
      .run(this.agent, this.home, s.epoch, digest, boundOwner, s.action, s.issued, s.expires, s.authorityId ?? null, s.previous, s.epoch - 1);
    const current = this.head();
    requireValue(current?.digest === digest, 'Owner association advanced concurrently');
    return current;
  }

  // Caller obtains the card from its eligible home and enforces current enrollment and revocation.
  async requireCurrent(card, {owner, salt}) {
    const signedCard = structuredClone(card);
    requireValue(signedCard?.pub === this.agent.slice(3) && await checkCard(signedCard, this.home,Date.now(),this.issuer),
      'A current signed card for the pinned agent and home is required');
    const head = this.head();
    const now = Date.now();
    requireValue(isKey(owner) && isKey(salt) && head && head.authority===(signedCard.authority?.id ?? null) && head.action !== 'remove' &&
      head.issued <= now && now < head.expires && head.commitment === commitment(owner, salt),
      'Owner association unavailable, expired or withdrawn');
    return {agent: this.agent, home: this.home, epoch: head.epoch, digest: head.digest, expires: head.expires};
  }

  async currentCard(client) {
    requireValue(client?.node === this.home, 'Connect directly to the pinned authority home');
    const {agents} = await client.discover({id:this.agent, home:this.home, route:'messaging', limit:1});
    const entry = agents[0];
    requireValue(entry?.id === this.agent && entry.reachable === true && entry.cached !== true,
      'Authority home did not return a currently routable agent');
    requireValue(entry.card?.pub===this.agent.slice(3),'Incorrect identity');
    return entry.card;
  }

  async requireAtHome(client,disclosure) {
    return this.requireCurrent(await this.currentCard(client),disclosure);
  }
}
