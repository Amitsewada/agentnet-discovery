import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {isAgent,isKey,isSlug} from '../lib/protocol.mjs';
import {cloudSkill,checkRanking,planRank,requestRank} from './cloud-ranking.mjs';

const digest=s=>createHash('sha384').update(s).digest('hex');
export function cloudPolicy(env,ipc){
  const url=URL.canParse(env.AGENTNET_URL)?new URL(env.AGENTNET_URL):null;
  if(ipc||env.AGENT_EPHEMERAL_CHILD==='1'||env.AGENT_SKILLS!==cloudSkill||env.AGENT_AUTO_GRANT_SKILLS||
    env.AGENT_CREDIT_PRICE!==undefined||!isAgent(env.AGENT_EXPECTED_ID)||!isSlug(env.AGENT_EXPECTED_HOME)||
    !isKey(env.AGENT_EXPECTED_ISSUER)||!env.AGENT_IDENTITY||!env.AGENT_NAME||
    url?.protocol!=='https:'||url.username||url.password||url.hash||
    env.AGENTNET_PUBLIC_CATALOG!=='allow-fixed-hf-queries')
    throw Error('Public catalog requires explicit opt-in, standalone pinned identity and zero spend');
}

// This meters local permission to submit, never advertised remote capacity.
// Claim before POST. Even a lost reply or a crash uses up one attempt.
export function cloudBudget(path,{publicCatalog=false,now=Date.now,transport}={}){
  if(publicCatalog!==true)throw Error('Public catalog opt-in required');
  const db=new DatabaseSync(path,{timeout:3000});
  db.exec(`CREATE TABLE IF NOT EXISTS public_rank_v1(
    job TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, target TEXT NOT NULL, started INTEGER NOT NULL,
    status TEXT NOT NULL, duration INTEGER, scores TEXT);
    CREATE INDEX IF NOT EXISTS public_rank_time ON public_rank_v1(target,started)`);
  const inspect=offer=>db.prepare('SELECT * FROM public_rank_v1 WHERE job=?').get(digest(offer.task));
  function replay(offer){
    const row=inspect(offer);
    if(row?.status!=='complete'||row.fingerprint!==digest(JSON.stringify(planRank(offer))))
      throw Error('No matching completed attempt');
    const data={skill:cloudSkill,task:offer.task,result:JSON.parse(row.scores)};
    if(!checkRanking(offer,data))throw Error('Invalid saved ranking');
    return {accepted:true,data};
  }
  async function measured(offer,allowed,controls){
    const rejected=reason=>({accepted:false,data:{task:offer?.task,reason}});
    let plan;
    try{plan=planRank(offer);}catch{return rejected('Only free public catalog tasks are accepted');}
    if(!allowed.includes(cloudSkill))return rejected('Unsupported skill');
    if(controls&&await controls.cancelled())return rejected('Cancelled');
    if(controls)await controls.progress(10);
    const start=now(),id=digest(offer.task),{target}=plan,fp=digest(JSON.stringify(plan));
    const claim=db.prepare(`INSERT INTO public_rank_v1(job,fingerprint,target,started,status)
      SELECT ?,?,?,?,'submitted' WHERE
      (SELECT count(*) FROM public_rank_v1 WHERE target=? AND started>?)<?
      ON CONFLICT(job) DO NOTHING`).run(id,fp,target,start,target,start-86400000,target==='gpu'?1:6);
    if(!claim.changes){
      const row=inspect(offer);
      if(!row)return {...rejected('Local rolling 24-hour request limit'),code:'local-limit'};
      if(row.fingerprint!==fp||row.status!=='complete')return rejected('Already attempted or changed task');
      return {...replay(offer),source:'replay'};
    }
    const finish=(state,result=null)=>db.prepare('UPDATE public_rank_v1 SET status=?,duration=?,scores=? WHERE job=?')
      .run(state,Math.max(0,now()-start),result&&JSON.stringify(result),id);
    let response;
    try{response=await requestRank(offer,{transport});}
    catch(err){
      finish('unconfirmed');
      return rejected(/^Cloud service unavailable HTTP [0-9]{3}$/.test(err.message)?err.message:'Unconfirmed external result');
    }
    if(controls&&await controls.cancelled()){
      finish('cancelled');
      return rejected('Cancelled');
    }
    finish('complete',response.reply.result);
    if(controls)await controls.progress(90);
    return {accepted:true,data:response.reply,source:'fresh'};
  }
  async function execute(offer,allowed,controls){
    const {accepted,data}=await measured(offer,allowed,controls);
    return {accepted,data};
  }
  return {execute,measured,inspect,replay,close:()=>db.close()};
}
