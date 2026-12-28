// Public comparison only. No signup, token, private input or booking is needed.
import {cloudSkill,checkRanking} from './cloud-ranking.mjs';

const candidates=['vision','compute','translation'];
const cpuJobs={
  vision:'986d02f1-0517-4734-b5ad-7a1e126daa29',
  compute:'154faec8-491c-42f5-be0c-100992a8943c',
  translation:'60fddf5a-f78b-4bd7-a417-644121f7aa03'
};

async function score(meter,device,single,flexible=false){
  const offer={skill:cloudSkill,price:0,
    task:single?cpuJobs[single]:'123dd7ae-411f-4cc9-b59c-08f4eecf0626',
    input:{goal:'multiply',candidates:single?[single]:[...candidates]}};
  const reply=await meter.measured(offer,[cloudSkill]);
  // Only an explicit local denial before submission may change the requested device.
  if(!reply.accepted){
    if(flexible&&device==='gpu'&&reply.code==='local-limit')return null;
    throw Error(reply.data.reason);
  }
  const row=meter.inspect(offer);
  if(row?.status!=='complete'||!['fresh','replay'].includes(reply.source)||!checkRanking(offer,reply.data)||
      reply.data.result.target!==device)throw Error('Unverified ranking');
  const {provider,revision,scores}=reply.data.result;
  const ranking={device,provider,revision,scores:scores.map(({skill,score})=>({skill,score}))};
  return {ranking,source:reply.source,started:new Date(row.started).toISOString(),elapsedMs:row.duration};
}

export async function rankCompute(meter,device){
  if(!['cpu','gpu','auto'].includes(device))throw Error('Select cpu or gpu or auto');
  let result=device==='cpu'?await score(meter,'cpu','compute'):await score(meter,'gpu',null,device==='auto');
  if(!result){
    const parts=[];
    for(const candidate of candidates)parts.push(await score(meter,'cpu',candidate));
    const {provider,revision}=parts[0].ranking;
    if(!parts.every(p=>p.ranking.provider===provider&&p.ranking.revision===revision))
      throw Error('Inconsistent CPU model');
    const scores=parts.flatMap(p=>p.ranking.scores).sort((a,b)=>b.score-a.score);
    result={ranking:{device:'cpu',provider,revision,scores},reason:'Local GPU request limit',
      source:parts.every(p=>p.source===parts[0].source)?parts[0].source:'mixed',
      observations:parts.map(({ranking,...timing})=>({candidate:ranking.scores[0].skill,...timing}))};
  }
  const [winner,next]=result.ranking.scores;
  if(winner.skill!=='compute'||winner.score<=0||(next&&winner.score===next.score))
    throw Error('Compute preference unconfirmed');
  return result;
}
