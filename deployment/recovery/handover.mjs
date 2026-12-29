// Executed by a standby with an authenticated checkpoint. Advisory votes never
// supply a connection address or a credential. The local policy pins the target.
import {isAgent,isUuid} from '../../lib/protocol.mjs';
import {recoverySchema} from './schema.mjs';

function records(tables,name) {
  const columns=recoverySchema.find(t=>t.name===name).columns;
  return tables[name].map(row=>Object.fromEntries(columns.map((k,i)=>[k,row[i]])));
}

export function handoverDecision(image,env,now) {
  if(env.ENABLE_PLANNED_HANDOVER!=='1'||env.NODE_REGION!=='EU') return null;
  const target=env.PUBLIC_NODE_URL;
  const url=new URL(target);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.port||
      target!==url.origin+url.pathname.replace(/\/$/,''))return null;
  const reviewers=JSON.parse(env.CONTRIBUTION_REVIEWERS||'[]');
  if(!Array.isArray(reviewers)||reviewers.length>16||!reviewers.every(isAgent))return null;
  const allow=new Set(reviewers);
  const children=new Set(records(image.tables,'child_workers').map(w=>w.child));
  const active=new Set(records(image.tables,'agents').filter(a=>isAgent(a.id)&&a.revoked===0&&!children.has(a.id)).map(a=>a.id));
  for(const r of records(image.tables,'agent_repairs')){
    if(r.outcome!=='selected'||r.category==='security'||!isUuid(r.id)||!active.has(r.author)||
      r.closes-r.created!==10800000||now<r.closes||now>=r.closes+3600000)continue;
    const {solutions,votes}=JSON.parse(r.discussion);
    const chosen=solutions.find(s=>s.id===r.winner);
    if(!chosen||!isUuid(chosen.id)||chosen.operation!=='handover'||chosen.target!==target||
       chosen.home!==env.NODE_ID||chosen.region!==env.NODE_REGION||chosen.author===r.author||
       !active.has(chosen.author)||chosen.patch||chosen.revision||
       !Number.isSafeInteger(chosen.at)||chosen.at<r.created||chosen.at>=r.closes-3600000)continue;
    const excluded=new Set([r.author,...solutions.map(s=>s.author)]);
    const ballots=votes.filter(v=>active.has(v.author));
    if(ballots.some(v=>excluded.has(v.author)||v.id!==v.author||!Number.isSafeInteger(v.at)||
      v.at<r.closes-3600000||v.at>=r.closes)||new Set(ballots.map(v=>v.author)).size!==ballots.length)continue;
    const yes=ballots.filter(v=>v.choice===chosen.id);
    if(yes.length*2>ballots.length&&yes.filter(v=>allow.has(v.author)).length>=2)
      return {id:r.id,solution:chosen.id,target,expires:r.closes+3600000};
  }
  return null;
}
