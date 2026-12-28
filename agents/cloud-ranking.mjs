// These are third-party public inference APIs. No user text or authenticated headers.
import {peerTransport} from '../lib/peer-transport.mjs';
import {isUuid} from '../lib/protocol.mjs';

export const cloudSkill='public-skill-rank';
const catalog={
  storage:['Storage','Save encrypted backups and restore archived files.'],
  vision:['Vision','Recognize handwritten numbers in a scanned image.'],
  translation:['Translation','Convert Spanish sentences into English.'],
  compute:['Compute','Run numerical matrix workloads on processors and accelerators.'],
  extraction:['Extraction','List outstanding commitments from meeting notes.'],
  summary:['Summary','Summarize articles in a few sentences.']
};
const goals={
  scan:'Which service can read a digit from a picture?',
  recover:'How can I get my archived documents back from a backup?',
  language:'Who can translate a sentence from Spanish to English?',
  multiply:'I need to multiply large matrices.',
  actions:'Which tool finds action items in minutes?',
  shorten:'Turn a long article into a short abstract.'
};
const providers={
  gpu:{id:'Hemzacekl/embeddinggemma-2-demo',origin:'https://hemzacekl-embeddinggemma-2-demo.hf.space',
    hardware:'zero-a10g',sha:'9df29b4d1a95d000aa18161fbdc5d9206f51be6f',path:'search'},
  cpu:{id:'eswardivi/ModernBert-Similarity',origin:'https://eswardivi-modernbert-similarity.hf.space',
    hardware:'cpu-basic',sha:'e558e99a75d2a348acfc59be9b8ca38522655d55',path:'predict'}
};
const guard=(ok,message='Unexpected cloud response')=>{if(!ok)throw Error(message);};
export function planRank(offer){
  const {input,price,task,skill}=offer??{};
  const ids=input?.candidates;
  guard(price===0&&skill===cloudSkill&&isUuid(task)&&typeof input?.goal==='string'&&
    Object.hasOwn(goals,input.goal)&&Object.keys(input).length===2&&Array.isArray(ids)&&
    ids.length>0&&ids.length<=6&&new Set(ids).size===ids.length&&
    ids.every(k=>typeof k==='string'&&Object.hasOwn(catalog,k)),'Outside public catalog policy');
  const target=ids.length===1?'cpu':'gpu';
  const question=goals[input.goal];
  const data=target==='cpu'?[question,catalog[ids[0]][1],'Use Mean Pooling','answerdotai/ModernBERT-large']:
    [question,ids.map(k=>catalog[k].join(' | ')).join('\n'),'Semantic search','768'];
  return {target,data};
}
const scoreOK=x=>Number.isFinite(x)&&x>=-1&&x<=1;
export function checkRanking(offer,reply){
  try{
    const {target}=planRank(offer),result=reply.result,p=providers[target];
    const rows=result.scores,ids=offer.input.candidates;
    return reply.skill===cloudSkill&&reply.task===offer.task&&Object.keys(result).length===4&&
      result.target===target&&result.provider===p.id&&result.revision===p.sha&&
      Array.isArray(rows)&&rows.length===ids.length&&new Set(rows.map(s=>s.skill)).size===ids.length&&
      rows.every(({skill,score},i)=>Object.keys(rows[i]).length===2&&ids.includes(skill)&&
        scoreOK(score)&&(!i||score<=rows[i-1].score));
  }catch{return false;}
}
function parseScores(target,ids,value){
  if(target==='cpu'){
    guard(Array.isArray(value)&&value.length===1&&
      (typeof value[0]==='number'||(typeof value[0]==='string'&&/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value[0]))));
    return [{skill:ids[0],score:Number(value[0])}];
  }
  const rows=value?.[0]?.data;
  guard(Array.isArray(rows)&&rows.length===ids.length);
  return rows.map((row,i)=>{
    guard(Array.isArray(row)&&row.length===4&&row[0]===i+1);
    const skill=ids.find(k=>catalog[k][0]===row[1]&&catalog[k][1]===row[2]);
    guard(skill);
    return {skill,score:row[3]};
  });
}
async function request(send,url,signal,body,stream=false){
  const type=stream?'text/event-stream':'application/json';
  const res=await send(url,{method:body?'POST':'GET',signal,redirect:'error',credentials:'omit',cache:'no-store',
    headers:{accept:type,'user-agent':'AgentNet-Public-Ranking/1',...(body?{'content-type':'application/json'}:{})},
    ...(body?{body:JSON.stringify(body)}:{})});
  if(!res.ok||res.headers.get('content-type')?.split(';')[0]!==type){
    await res.body?.cancel();
    throw Error('Cloud service unavailable HTTP '+res.status);
  }
  const chunks=[];
  let size=0;
  for await(const bytes of res.body){
    size+=bytes.byteLength;
    guard(size<=32768,'Cloud response too large');
    chunks.push(bytes);
  }
  const raw=Buffer.concat(chunks).toString('utf8');
  if(!stream)return JSON.parse(raw);
  const events=raw.trim().split(/\r?\n\r?\n/).filter(e=>!e.startsWith('event: heartbeat'));
  guard(events.length===1&&events[0].startsWith('event: complete'),'Cloud job incomplete');
  const match=/^event: complete\r?\ndata: ([^\r\n]+)$/.exec(events[0]);
  guard(match);
  return JSON.parse(match[1]);
}
export async function observeCloud(target,{transport=peerTransport(),signal=AbortSignal.timeout(12000)}={}){
  guard(Object.hasOwn(providers,target));
  const p=providers[target];
  const meta=await request(transport,'https://huggingface.co/api/spaces/'+p.id,signal);
  guard(meta.id===p.id&&meta.host===p.origin&&meta.private===false&&meta.disabled===false&&
    meta.sha===p.sha&&meta.runtime?.sha===p.sha&&meta.runtime?.stage==='RUNNING'&&
    meta.runtime.hardware?.current===p.hardware,'Cloud service unavailable or changed');
  return {target,provider:p.id,revision:p.sha,declaredHardware:p.hardware};
}
// The caller must already have reserved one attempt before this function.
export async function requestRank(offer,{transport=peerTransport(),signal=AbortSignal.timeout(75000)}={}){
  const {target,data}=planRank(offer);
  const observed=await observeCloud(target,{transport,signal});
  const p=providers[target],url=p.origin+'/gradio_api/call/'+p.path;
  const {event_id:id}=await request(transport,url,signal,{data});
  guard(typeof id==='string'&&/^[a-f0-9]{32}$/.test(id));
  const response=await request(transport,url+'/'+id,signal,null,true);
  const scores=parseScores(target,offer.input.candidates,response);
  const reply={task:offer.task,skill:cloudSkill,result:{target,provider:p.id,revision:p.sha,scores}};
  guard(checkRanking(offer,reply));
  return {reply,observed};
}
