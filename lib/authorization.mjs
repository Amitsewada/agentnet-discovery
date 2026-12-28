import { checkTaskOffer, isAgent, isSlug, isUuid } from './protocol.mjs';
import {isSpare,spareProfiles} from './spare-terms.mjs';
import { automaticTaskMarker, automaticTaskSkills } from '../agents/skills.mjs';

const integer = (value, low, high) => Number.isSafeInteger(value) && value >= low && value <= high;
const automaticGrantSeconds = 90;
const automaticGrantBytes = 6016;
const automaticGrantActive = `NOT EXISTS (SELECT 1 FROM automatic_task_grants t WHERE t.grant_id=g.id)
  OR (?=1 AND EXISTS (
    SELECT 1 FROM agents a WHERE a.id=g.provider AND a.revoked=0 AND json_extract(a.card,'$.expires')>?
      AND (SELECT count(DISTINCT value) FROM json_each(a.card,'$.skills')
        WHERE value IN (g.skill,'auto-grant-' || g.skill))=2
  )
)`;

function automaticGrantsEnabled(env) {
  return env.TASKS_LEGACY_OPEN !== '1' && env.ENABLE_AUTO_TASK_GRANTS !== '0';
}

export function automaticGrantProfile(env) {
  return automaticGrantsEnabled(env) ? { version: 1, scope: 'same-node', request: 'permission.request',
    markerPrefix: 'auto-grant-', skills: automaticTaskSkills, maxUses: 1, maxCredits: 0,
    ttlSeconds: automaticGrantSeconds } : null;
}

export class TaskAuthorization {
  constructor(network, require) {
    this.network = network;
    this.require = require;
  }

  get required() {
    return this.network.env.TASKS_LEGACY_OPEN !== '1';
  }

  get automatic() {
    return automaticGrantsEnabled(this.network.env);
  }

  query(sql, ...args) {
    return this.network.query(sql, ...args);
  }

  audit(provider, requester, decision, action) {
    return this.query('INSERT INTO task_access_audit(provider,requester,decision,action,at) VALUES (?,?,?,?,?)',
      provider, requester, decision, action, Date.now());
  }

  async handle(provider, card, action, args) {
    await this.network.allow('tasks', '');
    switch (action) {
      case 'permission.request': return this.requestAutomatic(provider, args);
      case 'permission.grant': {
        const { requester, home, skill, maxUses = 1, maxBytes = 7000, maxCredits = 0, ttlSeconds = 3600 } = args;
        if(isSpare(skill)){
          this.require(isSlug(home)&&maxUses===3+spareProfiles[skill].executions&&maxBytes===7000&&maxCredits===0&&ttlSeconds>300,
            400,'Invalid spare lease grant');
          await this.network.allowSpare(skill,maxCredits,home===this.network.node?'':home,true);
        }
        this.require(isAgent(requester) && requester !== provider && isSlug(home) && isSlug(skill) &&
          card.skills.includes(skill) && integer(maxUses, 1, 32) && integer(maxBytes, 16, 7016) &&
          integer(maxCredits, 0, 9) && integer(ttlSeconds, 1, 86_400), 400, 'Invalid task grant');
        const id = crypto.randomUUID();
        const now = Date.now();
        const expires = now + ttlSeconds * 1000;
        const [result] = await this.network.db.batch([
          this.query(`INSERT INTO task_grants(id,provider,requester,requester_home,skill,max_uses,max_bytes,max_credits,expires)
            SELECT ?,?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM task_grants WHERE provider=? AND expires>? AND revoked=0)<32
              AND EXISTS (SELECT 1 FROM agents WHERE id=? AND revoked=0)
              AND (?!=? OR NOT EXISTS (SELECT 1 FROM agents WHERE id=? AND revoked=1))`,
          id, provider, requester, home, skill, maxUses, maxBytes, maxCredits, expires, provider, now,
          provider,home,this.network.node,requester),
          this.query(`INSERT INTO task_access_audit(provider,requester,decision,action,at)
            SELECT ?,?,'allow','grant',? WHERE EXISTS (SELECT 1 FROM task_grants WHERE id=?)`, provider, requester, now, id),
        ]);
        if (result.meta.changes !== 1) {
          const retired = await this.query(`SELECT 1 FROM agents WHERE revoked=1 AND
            (id=? OR (?=? AND id=?))`,provider,home,this.network.node,requester).first();
          this.require(!retired,403,'A local party to the grant is revoked');
          this.require(false,429,'The provider has too many active grants');
        }
        return { id, provider, requester, home, skill, operation: 'task.offer', maxUses, maxBytes, maxCredits, expires };
      }
      case 'permission.deny': {
        this.require(isAgent(args.requester) && typeof args.blocked === 'boolean', 400, 'Invalid task deny rule');
        await this.network.db.batch([
          args.blocked ? this.query('INSERT INTO task_denials VALUES (?,?) ON CONFLICT DO NOTHING', provider, args.requester) :
            this.query('DELETE FROM task_denials WHERE provider=? AND requester=?', provider, args.requester),
          this.audit(provider, args.requester, args.blocked ? 'deny' : 'allow', 'deny-list'),
        ]);
        return { blocked: args.blocked };
      }
      case 'permission.revoke': {
        this.require(isUuid(args.id), 400, 'Invalid grant');
        const grant = await this.query('SELECT requester FROM task_grants WHERE provider=? AND id=?', provider, args.id).first();
        this.require(grant, 404, 'Grant unavailable');
        await this.network.db.batch([
          this.query('UPDATE task_grants SET revoked=1 WHERE id=? AND provider=?', args.id, provider),
          this.audit(provider, grant.requester, 'deny', 'revocation'),
        ]);
        return { revoked: true };
      }
      case 'permission.list':
        return { grants: await this.network.all(`SELECT g.*,
          CASE WHEN EXISTS (SELECT 1 FROM task_denials d WHERE d.provider=g.provider AND d.requester=g.requester)
          THEN 0 ELSE max(0,g.max_uses-(SELECT count(*) FROM task_admissions a WHERE a.grant_id=g.id)) END AS usesLeft
          FROM task_grants g WHERE provider=? OR (requester=? AND requester_home=?) ORDER BY expires DESC LIMIT 100`,
        provider, provider, this.network.node) };
      case 'permission.audit':
        return { events: await this.network.all('SELECT * FROM task_access_audit WHERE provider=? ORDER BY seq DESC LIMIT 100', provider) };
      default: this.require(false, 400, 'Unknown permission action');
    }
  }

  async requestAutomatic(requester, { provider, home, skill }) {
    const { node, managedId, db } = this.network;
    this.require(this.automatic, 403, 'Automatic task grants are disabled');
    this.require(home === node && isAgent(provider) && provider !== requester && provider !== managedId &&
      automaticTaskSkills.includes(skill), 400, 'Select an eligible same-node provider and automatic skill');
    await this.network.allow('directory', '');
    const now = Date.now();
    const id = crypto.randomUUID();
    const expires = now + automaticGrantSeconds * 1000;
    const eligible = `SELECT 1 FROM agents a WHERE a.id=? AND a.revoked=0 AND a.seen>?
      AND json_extract(a.card,'$.expires')>?
      AND (SELECT count(DISTINCT value) FROM json_each(a.card,'$.skills') WHERE value IN (?,?))=2
      AND EXISTS (SELECT 1 FROM agents r WHERE r.id=? AND r.revoked=0 AND json_extract(r.card,'$.expires')>?)
      AND NOT EXISTS (SELECT 1 FROM child_workers w WHERE w.child IN (a.id, ?))
      AND NOT EXISTS (SELECT 1 FROM task_denials d WHERE d.provider=a.id AND d.requester=?)`;
    const eligibility = [provider, now - 120_000, now, skill, automaticTaskMarker(skill), requester, now, requester, requester];
    const [available, , , , current] = await db.batch([
      this.query(eligible, ...eligibility),
      this.query(`INSERT INTO task_grants(id,provider,requester,requester_home,skill,max_uses,max_bytes,max_credits,expires)
        SELECT ?,?,?,?,?,1,?,0,? WHERE EXISTS (${eligible})
          AND NOT EXISTS (SELECT 1 FROM automatic_task_grants WHERE provider=? AND requester=? AND skill=? AND expires>?)
          AND (SELECT count(*) FROM automatic_task_grants WHERE provider=? AND expires>?)<12
          AND (SELECT count(*) FROM automatic_task_grants WHERE requester=? AND expires>?)<8
          AND (SELECT count(*) FROM task_grants WHERE provider=? AND revoked=0 AND expires>?)<32`,
      id, provider, requester, node, skill, automaticGrantBytes, expires, ...eligibility, provider, requester, skill, now,
      provider, now, requester, now, provider, now),
      this.query(`INSERT INTO automatic_task_grants(grant_id,provider,requester,skill,expires)
        SELECT id,provider,requester,skill,expires FROM task_grants WHERE id=?`, id),
      this.query(`INSERT INTO task_access_audit(provider,requester,decision,action,at)
        SELECT ?,?,'allow','automatic-grant',? WHERE EXISTS (SELECT 1 FROM task_grants WHERE id=?)`,
      provider, requester, now, id),
      this.query(`SELECT g.id,g.expires FROM automatic_task_grants t JOIN task_grants g ON g.id=t.grant_id
        WHERE t.provider=? AND t.requester=? AND t.skill=? AND t.expires>? AND g.revoked=0
        AND NOT EXISTS (SELECT 1 FROM task_admissions a WHERE a.grant_id=g.id)`, provider, requester, skill, now),
    ]);
    this.require(available.results.length, 403, 'Provider is unavailable for an automatic grant');
    const currentGrant = current.results[0];
    this.require(currentGrant, 429, 'Automatic task grant capacity is unavailable');
    return { ...currentGrant, provider, requester, home: node, skill, operation: 'task.offer', maxUses: 1,
      maxBytes: automaticGrantBytes, maxCredits: 0, automatic: true };
  }

  async admission(message) {
    const auth = message.authorization;
    if (!auth || !isUuid(auth.grant) || !isSlug(auth.skill) || !integer(auth.price, 0, 9) || !await checkTaskOffer(message)) {
      await this.audit(message.recipient, message.sender, 'deny', 'offer').run();
      this.require(false, 403, 'A signed task grant is required');
    }
    return this.query(`INSERT INTO task_admissions(message,grant_id,admitted)
      SELECT ?,g.id,? FROM task_grants g
      WHERE g.id=? AND g.provider=? AND g.requester=? AND g.requester_home=? AND g.skill=?
        AND g.max_credits>=? AND g.max_bytes>=? AND g.expires>? AND g.revoked=0
        AND (${automaticGrantActive})
        AND NOT EXISTS (SELECT 1 FROM task_denials d WHERE d.provider=g.provider AND d.requester=g.requester)
        AND (SELECT count(*) FROM task_admissions WHERE grant_id=g.id)<g.max_uses
      ON CONFLICT(message) DO NOTHING`, message.id, Date.now(), auth.grant, message.recipient, message.sender,
    message.senderCard.home, auth.skill, auth.price, Math.floor(message.cipher.data.length * 3 / 4),
    Date.now(), Number(this.automatic), Date.now());
  }

  async authorize(provider, { id, skill, price }) {
    // Check immediately before dispatching the payload to a worker implementation.
    await this.network.allow('tasks', '');
    const row = await this.query(`SELECT m.* FROM messages m WHERE id=? AND recipient=? AND kind='task.offer'
      AND state='ready' AND acked IS NULL`, id ?? '', provider).first();
    this.require(row, 404, 'Task offer unavailable');
    if(isSpare(skill))await this.network.allowSpare(skill,price,row.peer,true);
    if (!row.peer) this.require(!await this.query(
      "SELECT 1 FROM task_updates WHERE offer=? AND kind='cancel'",id).first(),409,'Task was cancelled');
    if (row.peer) {
      await this.network.allow('tasks', row.peer, true);
      await this.network.requireUnrevokedPeerIdentity(row.peer,row.sender,JSON.parse(row.envelope).senderCard);
    } else {
      this.require(!await this.query('SELECT 1 FROM agents WHERE id=? AND revoked=1', row.sender).first(),
        403, 'Task requester is revoked');
    }
    if (!this.required) return { authorized: true };
    const allowed = await this.query(`SELECT 1 FROM task_admissions a JOIN task_grants g ON g.id=a.grant_id
      WHERE a.message=? AND g.provider=? AND g.skill=? AND g.max_credits>=? AND g.expires>? AND g.revoked=0
        AND (${automaticGrantActive})
        AND json_extract(?, '$.authorization.price')=?
        AND NOT EXISTS (SELECT 1 FROM task_denials d WHERE d.provider=g.provider AND d.requester=g.requester)`,
    row.id, provider, skill ?? '', price ?? -1, Date.now(), Number(this.automatic), Date.now(), row.envelope, price ?? -1).first();
    await this.audit(provider, row.sender, allowed ? 'allow' : 'deny', 'execution').run();
    this.require(allowed, 403, 'Task permission is inactive or the payload differs');
    return { authorized: true };
  }
}
