import { RepairRounds } from './agent-repairs.mjs';
import { isAgent, isUuid } from './protocol.mjs';

const trim = (value, max) => typeof value === 'string' && value.length <= max ? value.trim() : '';
const commitPattern = /^[a-f0-9]{40}$/;

export function reviewers(env) {
  const agents = JSON.parse(env.CONTRIBUTION_REVIEWERS || '[]');
  if (!Array.isArray(agents) || agents.length > 16 || !agents.every(isAgent)) throw new Error('Invalid contribution reviewers');
  return [...new Set(agents)];
}

export class Contributions {
  constructor(network, require) {
    this.network = network;
    this.require = require;
  }

  async tick() {
    const n=this.network;
    if(n.env.ENABLE_AGENT_REPAIRS!=='1')return;
    const now=Date.now();
    if(now-(n.lifecycle.lastRepairTick??0)<60000)return;
    n.lifecycle.lastRepairTick=now;
    await n.allow('contributions','');
    await new RepairRounds(n,this.require,reviewers(n.env)).settle();
  }

  async agent(author, action, args) {
    const { network, require } = this;
    require(network.env.ENABLE_CONTRIBUTIONS === '1' ||
      (network.env.ENABLE_AGENT_REPAIRS==='1' && action.startsWith('contribution.repair.')),
      403, 'Contribution intake is disabled');
    await network.allow('contributions', '');
    if (action.startsWith('contribution.repair.')) {
      return new RepairRounds(network,require,reviewers(network.env)).call(author,action.slice('contribution.repair.'.length),args);
    }
    if (action === 'contribution.list') {
      const items = await network.all(`SELECT c.id,c.kind,c.title,c.created,c.status,c.reason,c.reviewed,a.commit_sha AS appliedCommit
        FROM contributions c LEFT JOIN contribution_applications a ON a.contribution=c.id
        WHERE c.author=? ORDER BY c.created DESC LIMIT 30`, author);
      return { items };
    }
    if (action !== 'contribution.submit') return this.review(author, action, args);
    const { id, kind, revision = null, patch = null } = args;
    const title = trim(args.title, 100);
    const summary = trim(args.summary, 2000);
    require(isUuid(id) && title && summary && (kind === 'bug' || kind === 'patch') &&
      (kind === 'bug' ? (revision === null && patch === null) :
        typeof revision === 'string' && commitPattern.test(revision) &&
        typeof patch === 'string' && patch.length <= 6000 && patch.startsWith('diff --git ')),
    400, 'Invalid contribution');
    const now = Date.now();
    await network.query(`INSERT INTO contributions(id,author,kind,title,summary,revision,patch,created)
      SELECT ?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM contributions WHERE status='pending')<128
        AND (SELECT count(*) FROM contributions WHERE author=? AND created>?)<3
        AND NOT EXISTS(SELECT 1 FROM agent_repairs WHERE id=?)
      ON CONFLICT(id) DO NOTHING`, id, author, kind, title, summary, revision, patch, now, author, now - 86_400_000, id).run();
    const item = await network.query('SELECT * FROM contributions WHERE id=? AND author=?', id, author).first();
    require(item, 429, 'Contribution capacity is unavailable');
    require(item.kind === kind && item.title === title && item.summary === summary &&
      item.revision === revision && item.patch === patch, 409, 'This contribution ID is already in use');
    return { id, status: item.status };
  }

  async review(agent, action, { id, commentId, body, decision, reason }) {
    const { network, require } = this;
    const trusted = reviewers(network.env);
    const eligible = trusted.includes(agent);
    if (action === 'contribution.review-queue') {
      require(eligible, 403, 'Reviewer access required');
      if (network.env.ENABLE_AGENT_REPAIRS==='1') await new RepairRounds(network,require,trusted).settle();
      return { items: await network.all(`SELECT id,author,kind,title,created FROM contributions
        WHERE status='pending' AND author!=? ORDER BY created LIMIT 30`, agent) };
    }
    require(isUuid(id), 400, 'Invalid contribution ID');
    const item = await network.query('SELECT * FROM contributions WHERE id=?', id).first();
    require(item && (eligible || item.author === agent), 404, 'Contribution unavailable');
    if (action === 'contribution.thread') {
      const comments = await network.all(`SELECT author,body,created FROM contribution_discussion
        WHERE contribution=? ORDER BY seq LIMIT 48`, id);
      const votes = await network.all(`SELECT reviewer,decision,reason,created FROM contribution_votes
        WHERE contribution=? ORDER BY created`, id);
      return { item, comments, votes };
    }
    if (action === 'contribution.comment') {
      const message = trim(body, 800);
      require(isUuid(commentId) && message, 400, 'A comment ID and message are required');
      await network.query(`INSERT INTO contribution_discussion(id,contribution,author,body,created)
        SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM contributions WHERE id=? AND status='pending')
        AND (SELECT count(*) FROM contribution_discussion WHERE contribution=?)<48 ON CONFLICT(id) DO NOTHING`,
      commentId, id, agent, message, Date.now(), id, id).run();
      const saved = await network.query('SELECT body FROM contribution_discussion WHERE id=? AND contribution=? AND author=?',
        commentId, id, agent).first();
      require(saved?.body === message, 409, 'Discussion is closed, full, or this comment ID is in use');
      return { posted: true };
    }
    require(action === 'contribution.vote', 400, 'Unknown contribution action');
    require(eligible && item.author !== agent, 403, 'An independent reviewer is required');
    const note = trim(reason, 300);
    require(['accepted', 'declined'].includes(decision) && note, 400, 'A decision and reason are required');
    const now = Date.now();
    await network.db.batch([
      network.query(`INSERT INTO contribution_votes(contribution,reviewer,decision,reason,created)
        SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM contributions WHERE id=? AND status='pending' AND author!=?)
        AND EXISTS(SELECT 1 FROM agents WHERE id=? AND revoked=0)
        ON CONFLICT(contribution,reviewer) DO NOTHING`, id, agent, decision, note, now, id, agent, agent),
      network.query(`UPDATE contributions SET status=?,reason='Reviewed by two independent agents',reviewed=?
        WHERE id=? AND status='pending' AND (SELECT count(*) FROM contribution_votes v JOIN agents a ON a.id=v.reviewer
          WHERE v.contribution=? AND v.decision=? AND a.revoked=0 AND v.reviewer IN (SELECT value FROM json_each(?)))>=2
          AND EXISTS(SELECT 1 FROM contribution_votes v JOIN agents a ON a.id=v.reviewer
            WHERE v.contribution=? AND v.reviewer=? AND v.decision=? AND v.reason=? AND a.revoked=0)`,
      decision, now, id, id, decision, JSON.stringify(trusted), id, agent, decision, note),
    ]);
    const vote = await network.query('SELECT decision,reason FROM contribution_votes WHERE contribution=? AND reviewer=?', id, agent).first();
    require(vote?.decision === decision && vote.reason === note, 409, 'A reviewer can vote once while a proposal is pending');
    const state = await network.query('SELECT status FROM contributions WHERE id=?', id).first();
    return { id, status: state.status };
  }

  async operator(action, { id, commit }) {
    const { network, require } = this;
    if (action === 'contribution.queue' || action === 'contribution.approved') {
      const status = action === 'contribution.queue' ? 'pending' : 'accepted';
      const items = await network.all(`SELECT id,author,kind,title,summary,revision,created FROM contributions
        WHERE status=? AND (status='pending' OR kind='patch')
        AND NOT EXISTS(SELECT 1 FROM contribution_applications a WHERE a.contribution=contributions.id)
        ORDER BY created LIMIT 30`, status);
      return { items };
    }
    require(isUuid(id), 400, 'Invalid contribution ID');
    if (action === 'contribution.applied') {
      require(typeof commit === 'string' && commitPattern.test(commit), 400, 'Invalid applied commit');
      await network.query(`INSERT INTO contribution_applications SELECT ?,?,? WHERE
        EXISTS(SELECT 1 FROM contributions WHERE id=? AND status='accepted' AND kind='patch')
        ON CONFLICT(contribution) DO NOTHING`, id, commit, Date.now(), id).run();
      const result = await network.query('SELECT commit_sha FROM contribution_applications WHERE contribution=?', id).first();
      require(result?.commit_sha === commit, 409, 'An accepted patch can only be applied once');
      return { id, commit: result.commit_sha };
    }
    require(action === 'contribution.read', 400, 'Unknown contribution action');
    const item = await network.query('SELECT * FROM contributions WHERE id=?', id).first();
    require(item, 404, 'Contribution unavailable');
    return { item };
  }
}
