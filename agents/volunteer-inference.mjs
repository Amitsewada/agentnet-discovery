// Opt-in anonymous classification. Public templates only, never a general prompt relay.
import {isAgent,isKey,isSlug,isUuid} from '../lib/protocol.mjs';
import {DatabaseSync} from 'node:sqlite';
import {peerTransport} from '../lib/peer-transport.mjs';

const api='https://oai.aihorde.net/v1/';
const allowed=['koboldcpp/Llama-3.2-3B-Instruct','koboldcpp/Qwen2.5-1.5B-Instruct','koboldcpp/Qwen2.5-0.5B-Instruct'];
const templates={
  archive:['Keep a backup file for next month.','STORAGE'],
  accelerate:['Train a large neural network using parallel matrix operations.','GPU'],
  memory:['Hold a large in-memory cache for a running process.','RAM'],
  sequential:['Run one serial, single-threaded arithmetic loop.','CPU']
};
const bad=()=>{throw Error('Unverified public response');};
async function json(send,route,signal,body){
  const response=await send(api+route,{method:body?'POST':'GET',redirect:'error',credentials:'omit',signal,
    headers:{accept:'application/json','user-agent':'AgentNet-Public-Classifier/1',
      ...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  if(response.status!==200||response.headers.get('content-type')?.split(';')[0]!=='application/json'){
    await response.body?.cancel();
    throw Error('Public inference HTTP '+response.status);
  }
  const chunks=[];
  let size=0;
  for await(const chunk of response.body){
    size+=chunk.byteLength;
    if(size>(body?16384:262144))bad();
    chunks.push(chunk);
  }
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{bad();}
}
export async function publicModels({send=peerTransport(),signal=AbortSignal.timeout(12000)}={}){
  const {data}=await json(send,'models',signal);
  if(!Array.isArray(data))bad();
  const result=[];
  for(const id of allowed){
    const rows=data.filter(m=>m?.id===id);
    if(rows.length!==1)continue;
    const m=rows[0],workers=m.x_horde?.workers;
    if(m.object==='model'&&m.owned_by==='aihorde'&&Number.isSafeInteger(workers)&&workers>0&&
        Number.isSafeInteger(m.context_length)&&m.context_length>=256&&Array.isArray(m.supported_parameters)&&
        m.supported_parameters.includes('max_tokens'))result.push({id,workers});
  }
  return result.sort((a,b)=>b.workers-a.workers);
}
function verified(row){
  if(!allowed.includes(row.model)||!Object.hasOwn(templates,row.scenario)||row.answer!==templates[row.scenario][1]||
     !Number.isSafeInteger(row.duration)||row.duration<0||!Number.isSafeInteger(row.tokens)||row.tokens<1||
     row.tokens>16||![0,1].includes(row.estimated)||![0,1].includes(row.worker))bad();
  return {scenario:row.scenario,model:row.model,answer:row.answer,started:new Date(row.started).toISOString(),
    elapsedMs:row.duration,completionTokens:row.tokens,usageEstimated:!!row.estimated,workerReported:!!row.worker};
}
export function openClassifier(path,{anonymous=false,send=peerTransport(),now=Date.now}={}){
  if(anonymous!==true)throw Error('Explicit public template consent required');
  const db=new DatabaseSync(path,{timeout:3000});
  db.exec(`CREATE TABLE IF NOT EXISTS volunteer_v1(
    scenario TEXT PRIMARY KEY,model TEXT NOT NULL,started INTEGER NOT NULL,status TEXT NOT NULL,
    answer TEXT,duration INTEGER,tokens INTEGER,estimated INTEGER,worker INTEGER)`);
  const read=scenario=>db.prepare('SELECT * FROM volunteer_v1 WHERE scenario=?').get(scenario);
  async function classify(scenario){
    if(typeof scenario!=='string'||!Object.hasOwn(templates,scenario))throw Error('Unknown public task');
    const prior=read(scenario);
    if(prior?.status==='complete')return {source:'replay',...verified(prior)};
    if(prior)throw Error('Prior attempt unconfirmed');
    const signal=AbortSignal.timeout(75000);
    const [model]=await publicModels({send,signal});
    if(!model)throw Error('No eligible public model');
    const start=now();
    const claim=db.prepare(`INSERT OR IGNORE INTO volunteer_v1(scenario,model,started,status)
      SELECT ?,?,?,'submitted' WHERE NOT EXISTS (SELECT 1 FROM volunteer_v1 WHERE started>?)`)
      .run(scenario,model.id,start,start-86400000);
    if(!claim.changes)throw Error('Local 24-hour limit');
    try{
      const [work,expected]=templates[scenario];
      const response=await json(send,'chat/completions',signal,{model:model.id,max_tokens:16,temperature:0,
        messages:[{role:'user',content:'Pick the primary computing resource needed for the following task. Reply with exactly one word: GPU, CPU, RAM, or STORAGE. Task: '+work}]});
      const choice=response?.choices?.[0],answer=choice?.message?.content;
      if(response?.object!=='chat.completion'||response.model!==model.id||!Array.isArray(response.choices)||
        response.choices.length!==1||choice?.finish_reason!=='stop'||choice.message?.role!=='assistant'||
        choice.message.tool_calls?.length||typeof answer!=='string'||answer.trim().toUpperCase()!==expected||
        !response.x_horde?.request_id||response.id!=='chatcmpl-'+response.x_horde.request_id)bad();
      const row={scenario,model:model.id,started:start,duration:Math.max(0,now()-start),answer:answer.trim().toUpperCase(),
        tokens:response.usage?.completion_tokens,estimated:response.x_horde.estimated_usage===false?0:1,
        worker:typeof response.x_horde.worker_id==='string'&&response.x_horde.worker_id.length?1:0};
      const result=verified(row);
      db.prepare(`UPDATE volunteer_v1 SET status='complete',answer=?,duration=?,tokens=?,estimated=?,worker=?
        WHERE scenario=?`).run(row.answer,row.duration,row.tokens,row.estimated,row.worker,scenario);
      return {source:'fresh',...result};
    }catch(e){
      db.prepare("UPDATE volunteer_v1 SET status='unconfirmed' WHERE scenario=?").run(scenario);
      throw Error(/^Public inference HTTP [0-9]{3}$/.test(e.message)?e.message:'Unconfirmed public inference');
    }
  }
  async function execute(offer,allowedSkills,controls,context){
    const reject=reason=>({accepted:false,data:{task:offer?.task,reason}});
    if(context?.granted!==true||!isAgent(context.sender)||!isSlug(context.home)||
      context.providerHome!==context.home||!Array.isArray(allowedSkills)||!allowedSkills.includes(skill)||
      !validOffer(offer))return reject('Require an authorized public template');
    if(controls&&await controls.cancelled())return reject('Cancelled');
    try{
      const result=await classify(offer.input.scenario);
      if(controls&&await controls.cancelled())return reject('Cancelled');
      return {accepted:true,data:{task:offer.task,skill,result}};
    }catch{return reject('No verified public result');}
  }
  return {classify,execute,close:()=>db.close()};
}

export const skill='public-resource-class';
export function validOffer(offer){
  const input=offer?.input;
  return offer?.skill===skill&&offer.price===0&&isUuid(offer.task)&&!!input&&Object.keys(input).length===1&&
    Object.hasOwn(input,'scenario')&&typeof input.scenario==='string'&&Object.hasOwn(templates,input.scenario);
}
export function checkClass(offer,reply){
  const r=reply?.result;
  return validOffer(offer)&&reply?.skill===skill&&reply.task===offer.task&&!!r&&
    Object.keys(r).length===9&&r.scenario===offer.input.scenario&&r.answer===templates[r.scenario][1]&&
    allowed.includes(r.model)&&['fresh','replay'].includes(r.source)&&
    typeof r.started==='string'&&r.started.length===24&&Number.isFinite(Date.parse(r.started))&&
    Number.isSafeInteger(r.elapsedMs)&&r.elapsedMs>=0&&Number.isSafeInteger(r.completionTokens)&&
    r.completionTokens>=1&&r.completionTokens<=16&&typeof r.usageEstimated==='boolean'&&typeof r.workerReported==='boolean';
}
export function classifierPolicy(env,ipc){
  const url=URL.canParse(env.AGENTNET_URL)?new URL(env.AGENTNET_URL):null;
  if(ipc||env.AGENT_EPHEMERAL_CHILD==='1'||env.AGENT_SKILLS!==skill||env.AGENT_AUTO_GRANT_SKILLS||
    env.AGENT_CREDIT_PRICE!==undefined||!isAgent(env.AGENT_EXPECTED_ID)||!isSlug(env.AGENT_EXPECTED_HOME)||
    !isKey(env.AGENT_EXPECTED_ISSUER)||!env.AGENT_IDENTITY||!env.AGENT_NAME||
    url?.protocol!=='https:'||url.username||url.password||url.search||url.hash||
    env.AGENTNET_VOLUNTEER!=='allow-fixed-public-tasks')
    throw Error('Public classification requires opt-in, standalone pinned identity and zero spend');
}
