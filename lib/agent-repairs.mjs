import {operations,operationFields,maintain,claimTask} from './agent-maintenance.mjs';
import {isUuid} from './protocol.mjs';

const hour = 3600000;
export const repairPolicy = Object.freeze({protocol:'agent-repair/1', proposalHours:2, votingHours:1,
  quorum:2, operations, maxVoters:256, scope:'registered-local-agents', security:'restricted', autoDeploy:false});
const clean = (v,n) => typeof v==='string' && v.length<=n && !v.includes('\0') ? v.trim() : '';
const phase = (row,now) => row.outcome !== 'open' ? row.outcome :
  now >= row.closes ? 'closing' : now >= row.closes-hour ? 'voting' : 'proposals';
const summary = (row,now) => ({id:row.id,author:row.author,category:row.category,title:row.title,
  created:row.created,voteFrom:row.closes-hour,closes:row.closes,phase:phase(row,now),winner:row.winner});

// The node serializes the final decision and delivery to the existing restricted
// patch queue. Untrusted text is never evaluated. No permission to deploy is inferred.
export class RepairRounds {
  constructor(network,require,reviewers) {
    this.n=network;
    this.require=require;
    this.reviewers=reviewers;
  }
  async active(ids) {
    return new Set((await this.n.all('SELECT id FROM agents WHERE revoked=0 AND id IN (SELECT value FROM json_each(?))',
      JSON.stringify(ids))).map(r=>r.id));
  }
  async close(row,now) {
    if (phase(row,now)!=='closing') return maintain(this.n,row,now);
    const {votes,solutions}=JSON.parse(row.discussion);
    const actors=[...new Set([...votes.map(v=>v.author),...solutions.map(s=>s.author)])];
    const active=await this.active(actors);
    const ballots=votes.filter(v=>active.has(v.author) &&
      (row.category!=='security'||this.reviewers.includes(v.author)));
    const winner=solutions.find(s=>{
      const support=ballots.filter(v=>v.choice===s.id);
      return active.has(s.author) && support.length*2>ballots.length &&
        (s.operation && operations.includes(s.operation) && !s.patch && row.category!=='security'
          ? support.length : support.filter(v=>this.reviewers.includes(v.author)).length)>=repairPolicy.quorum &&
        (row.category!=='security'||this.reviewers.includes(s.author));
    });
    const outcome=winner?'selected':'unresolved';
    const n=this.n;
    const statements=[n.query(`UPDATE agent_repairs SET outcome=?,winner=?,version=version+1
      WHERE id=? AND version=? AND outcome='open' AND closes<=?
      AND (SELECT count(*) FROM agents WHERE revoked=0 AND id IN (SELECT value FROM json_each(?)))=?
      AND NOT EXISTS(SELECT 1 FROM agents WHERE revoked=0 AND id IN (SELECT value FROM json_each(?)))`,
      outcome,winner?.id??null,row.id,row.version,now,JSON.stringify([...active]),active.size,
      JSON.stringify(actors.filter(k=>!active.has(k)))),
      n.query(`INSERT INTO audit(action,details,created) SELECT 'repair.closed',?,? WHERE changes()=1`,
        JSON.stringify({id:row.id,outcome}),now)];
    // A separate restricted reviewer round must approve the exact diff.
    // Security issues never cross into the general contribution queue.
    if (winner?.patch && row.category!=='security') {
      statements.push(n.query(`INSERT INTO contributions(id,author,kind,title,summary,revision,patch,created)
        SELECT ?,?,'patch',?,?,?,?,? WHERE EXISTS(SELECT 1 FROM agent_repairs WHERE id=? AND winner=?)
        AND NOT EXISTS(SELECT 1 FROM contributions WHERE id=?)`,
        row.id,winner.author,row.title,winner.plan,winner.revision,winner.patch,now,row.id,winner.id,row.id));
    }
    await n.db.batch(statements);
    return maintain(n,await n.query('SELECT * FROM agent_repairs WHERE id=?',row.id).first(),now);
  }
  async settle() {
    const now=Date.now();
    const due=await this.n.all(`SELECT * FROM agent_repairs WHERE (outcome='open' AND closes<=?) OR
      (outcome='selected' AND closes>=? AND category!='security' AND
        (json_extract(discussion,'$.execution.retryAt')<=? OR
        (json_type(discussion,'$.execution') IS NULL AND EXISTS(SELECT 1 FROM json_each(discussion,'$.solutions')
         WHERE json_extract(value,'$.id')=agent_repairs.winner AND json_extract(value,'$.operation') IN ('renew-pinned-peers','check-node-storage')))))
      ORDER BY closes LIMIT 4`,now,now-2*hour,now);
    for(const row of due) await this.close(row,now);
  }
  async call(author,action,args) {
    const {n,require}=this;
    require(n.env.ENABLE_AGENT_REPAIRS==='1',403,'Agent repair rounds disabled');
    require((await this.active([author])).has(author),403,'Active agent required');
    const trusted=this.reviewers.includes(author);
    const now=Date.now(), {id}=args;
    if(action==='queue') {
      await this.settle();
      const rows=await n.all(`SELECT id,author,title,category,created,closes,outcome,winner FROM agent_repairs
        WHERE outcome='open' AND closes>? AND (category!='security' OR author=? OR ?=1)
        ORDER BY closes,id LIMIT 64`,now,author,Number(trusted));
      return {policy:repairPolicy,items:rows.map(r=>summary(r,now)),
        ...(n.env.releaseSlot&&{release:n.env.releaseSlot}),
        ...(n.env.PLANNED_HANDOVER_TARGET&&n.region==='EU'&&{standby:{
          target:n.env.PLANNED_HANDOVER_TARGET,home:n.node,region:n.region}})};
    }
    require(isUuid(id),400,'Expected a report UUID');
    if(action==='report') {
      const title=clean(args.title,100),details=clean(args.details,1800);
      require(['bug','glitch','security'].includes(args.category)&&title&&details,400,'Invalid report');
      require(args.category==='security'||args.share===true,400,'Explicit consent required for a shared report');
      await this.settle();
      await n.query(`INSERT INTO agent_repairs(id,author,category,title,details,created,closes)
        SELECT ?,?,?,?,?,?,? WHERE (SELECT count(*) FROM agent_repairs WHERE outcome='open')<64
        AND (SELECT count(*) FROM agent_repairs WHERE author=? AND created>?)<3
        AND NOT EXISTS(SELECT 1 FROM contributions WHERE id=?) ON CONFLICT(id) DO NOTHING`,
        id,author,args.category,title,details,now,now+3*hour,author,now-24*hour,id).run();
      const row=await n.query('SELECT * FROM agent_repairs WHERE id=? AND author=?',id,author).first();
      require(row,429,'Report unavailable or capacity reached');
      require(row.category===args.category&&row.title===title&&row.details===details,409,'Different report already recorded');
      return summary(row,now);
    }
    const row=await n.query('SELECT * FROM agent_repairs WHERE id=?',id).first();
    require(row&&(row.category!=='security'||trusted||author===row.author),404,'Report unavailable');
    if(action==='claim') return claimTask(n,await this.close(row,now),author,now,require);
    if(action==='thread') {
      const state=await this.close(row,now);
      const {votes,...data}=JSON.parse(state.discussion);
      return {...summary(state,now),details:state.details,...data,
        votes:state.outcome==='open'?votes.filter(v=>v.author===author):votes};
    }
    const data=JSON.parse(row.discussion);
    const reason=clean(args.reason,500);
    let list,entry,limit,until=row.closes;
    if(action==='comment') {
      list=data.notes; limit=48;
      require(isUuid(args.noteId)&&reason,400,'Expected a comment and UUID');
      entry={id:args.noteId,author,reason};
    } else if(action==='propose') {
      list=data.solutions; limit=6; until-=hour;
      const plan=clean(args.plan,1000);
      require(isUuid(args.solutionId)&&plan,400,'Expected a solution and UUID');
      require(author!==row.author,403,'A separate agent must propose the fix');
      entry={id:args.solutionId,author,plan,...operationFields(args,row,n,require)};
      if(args.patch!==undefined||args.revision!==undefined) {
        require(typeof args.patch==='string'&&args.patch.startsWith('diff --git ')&&args.patch.length<=6000&&
          !args.patch.includes('\0')&&typeof args.revision==='string'&&/^[a-f0-9]{40}$/.test(args.revision),400,'Invalid patch');
        Object.assign(entry,{patch:args.patch,revision:args.revision});
      }
    } else {
      require(action==='vote',400,'Unknown repair action');
      list=data.votes; limit=repairPolicy.maxVoters;
      require(author!==row.author && !data.solutions.some(s=>s.author===author),403,'Independent vote required');
      require(reason && (args.choice==='reject'||data.solutions.some(s=>s.id===args.choice)),400,'Choose a proposed solution or reject');
      entry={id:author,author,choice:args.choice,reason};
    }
    const prior=list.find(x=>x.id===entry.id);
    if(prior) {
      require(Object.entries(entry).every(([k,v])=>prior[k]===v)&&Object.keys(prior).length===Object.keys(entry).length+1,
        409,'This decision or ID is already recorded');
      return {recorded:true,id};
    }
    require(list.length<limit,429,'Round capacity reached');
    require(row.outcome==='open'&&now<until&&(action!=='vote'||now>=row.closes-hour),409,'Round phase closed or not open yet');
    require(action!=='propose'||!list.some(x=>x.author===author),409,'One solution per agent');
    list.push({...entry,at:now});
    const updated=await n.query(`UPDATE agent_repairs SET discussion=?, version=version+1
      WHERE id=? AND version=? AND outcome='open' AND closes=?`,
      JSON.stringify(data),id,row.version,row.closes).run();
    require(updated.meta.changes===1,409,'Concurrent update, retry with the same ID');
    return {recorded:true,id};
  }
}
