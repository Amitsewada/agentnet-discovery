import {isAgent} from './protocol.mjs';
import {automaticTaskSkills} from '../agents/skills.mjs';

export const operations=Object.freeze(['recommend','renew-pinned-peers','check-node-storage','request-free-task']);
const lifetime=3600000;
export function operationFields(args,row,network,require) {
  const {operation,provider,skill}=args;
  if(operation===undefined) {
    require(provider===undefined&&skill===undefined,400,'An operation is required');
    return {};
  }
  if(operation==='release'){
    const slot=network.env.releaseSlot;
    require(slot?.active===false&&slot.node===network.node&&slot.region===network.region&&
      args.target===slot.digest&&row.category!=='security'&&
      ![args.patch,args.revision,skill,provider].some(x=>x!==undefined),
      403,'Only a staged release may be proposed');
    return {operation,target:slot.digest,base:slot.base,home:slot.node,region:slot.region};
  }
  if(operation==='handover'){
    require(typeof network.env.PLANNED_HANDOVER_TARGET==='string'&&network.region==='EU'&&
      args.target===network.env.PLANNED_HANDOVER_TARGET&&row.category!=='security'&&
      ![args.patch,args.revision,skill,provider].some(x=>x!==undefined),
      403,'Only the configured standby can be proposed');
    return {operation,target:args.target,home:network.node,region:network.region};
  }
  require(operations.includes(operation)&&row.category!=='security'&&args.patch===undefined&&args.revision===undefined,
    400,'Only fixed non-security operations are available');
  if(operation==='request-free-task') {
    require(isAgent(provider)&&automaticTaskSkills.includes(skill)&&network.authorization?.automatic,
      400,'Only an opted-in local free service is eligible');
    return {operation,provider,skill};
  }
  require(provider===undefined&&skill===undefined,400,'Unexpected service parameters');
  if(operation==='renew-pinned-peers')require(network.signed?.settings.trustedNodes.length,403,'No configured peer');
  return {operation};
}

// Only the proposer can request a grant for itself. All normal authorization,
// denial, budget and expiry checks run at use time, even after a unanimous vote.
export async function claimTask(n,row,author,now,require) {
  const data=JSON.parse(row.discussion);
  const win=data.solutions.find(s=>s.id===row.winner);
  require(row.category!=='security'&&row.outcome==='selected'&&win?.operation==='request-free-task'&&
    win.author===author&&!win.patch&&now>=row.closes&&now<row.closes+lifetime,403,'No active mandate');
  const supporters=data.votes.filter(v=>v.choice===win.id).map(v=>v.author);
  const ids=[...new Set(supporters)].filter(id=>id!==row.author&&id!==author);
  const claimed=await n.query(`UPDATE agent_repairs SET version=version+1,discussion=json_set(discussion,'$.claimedAt',?)
    WHERE id=? AND version=? AND outcome='selected' AND json_extract(discussion,'$.claimedAt') IS NULL
    AND (SELECT count(*) FROM agents WHERE revoked=0 AND id IN (SELECT value FROM json_each(?)))>=2`,
    now,row.id,row.version,JSON.stringify(ids)).run();
  require(claimed.meta.changes===1,409,'Mandate already attempted or quorum lost');
  return n.authorization.handle(author,null,'permission.request',{home:n.node,provider:win.provider,skill:win.skill});
}

// This is an idempotent, policy-checked identity refresh. Never consume a URL,
// path, credential, executable or command supplied in a ballot.
export async function maintain(n,row,now) {
  if(row.category==='security'||row.outcome!=='selected')return row;
  const data=JSON.parse(row.discussion);
  const win=data.solutions.find(s=>s.id===row.winner);
  if(!['check-node-storage','renew-pinned-peers'].includes(win?.operation)||win.patch||
      n.env.ENABLE_AGENT_REPAIRS!=='1')return row;
  const prev=data.execution;
  if(prev && (!prev.retryAt||now<prev.retryAt))return row;
  const tries=(prev?.tries??0)+1;
  const overdue=now>=row.closes+lifetime||tries>3;
  const state=overdue?{state:'expired',tries:tries-1}:{state:'running',tries,retryAt:now+120000};
  const fetchRow=()=>n.query('SELECT * FROM agent_repairs WHERE id=?',row.id).first();
  const update=(execution,version)=>n.query(`UPDATE agent_repairs SET version=version+1,
    discussion=json_set(discussion,'$.execution',json(?)) WHERE id=? AND outcome='selected' AND version=?`,
    JSON.stringify(execution),row.id,version);
  const audit=execution=>n.query(`INSERT INTO audit(action,details,created) SELECT 'repair.maintenance',?,?
    WHERE changes()=1`,JSON.stringify({id:row.id,...execution}),now);
  const [claim]=await n.db.batch([update(state,row.version),audit(state)]);
  if(claim.meta.changes!==1||overdue)return fetchRow();
  let result={state:'restricted',tries};
  try{
    const supporters=new Set(data.votes.filter(v=>v.choice===win.id&&v.author!==row.author&&v.author!==win.author).map(v=>v.author));
    const active=await n.all('SELECT id FROM agents WHERE revoked=0 AND id IN (SELECT value FROM json_each(?))',
      JSON.stringify([...supporters,win.author]));
    const quorum=active.some(r=>r.id===win.author)&&active.filter(r=>supporters.has(r.id)).length>=2;
    if(quorum&&win.operation==='check-node-storage'){
      // Bounded round-trip through the same DB binding. No row data leaves the node.
      const check=await n.query(`SELECT
        EXISTS(SELECT 1 FROM agent_repairs WHERE id=? AND winner=? AND version=?
          AND json_extract(discussion,'$.execution.state')='running') AS lease,
        (SELECT count(*) FROM (SELECT id FROM agents LIMIT 1)) AS registrations,
        (SELECT count(*) FROM (SELECT node FROM federation_nodes LIMIT 1)) AS peerTable,
        (SELECT count(*) FROM (SELECT action FROM audit LIMIT 1)) AS auditTable`,row.id,win.id,row.version+1).first();
      result={state:check?.lease===1&&check.registrations===1&&check.auditTable===1&&
        [0,1].includes(check.peerTable)?'verified':'unconfirmed',tries,scope:'storage-readback'};
    }else if(quorum&&n.signed&&await n.permitsNodeDiscovery(n.node,n.region)){
      const checks=await n.signed.renewPinned(now,{pinnedOnly:true});
      const verified=checks.filter(c=>c.outcome==='verified').length;
      const failures=checks.filter(c=>c.outcome==='unavailable');
      const transient=failures.length&&failures.every(c=>!c.status||c.status>=500||c.status===429);
      const retry=transient&&tries<3&&checks.every(c=>['verified','unavailable'].includes(c.outcome));
      result={state:retry?'retry':!checks.length?'no-work':verified===checks.length?'verified':'incomplete',
        tries,checked:checks.length,verified,...(retry&&{retryAt:now+120000})};
    }
  }catch{result={state:'unconfirmed',tries}}
  await n.db.batch([update(result,row.version+1),audit(result)]);
  return fetchRow();
}
