// Private, opt-in trial observations. A matching pair of logs is not a signed receipt.
import {randomUUID} from 'node:crypto';
import {digest,isSpare,spareProfiles} from './lease-contract.mjs';

const processMarker=randomUUID(); // Non-secret process label. Only a per-lease digest leaves this module.
const validHash=x=>typeof x==='string'&&/^[a-f0-9]{96}$/.test(x);
export function observedExecutor(execute,emit){
  if(typeof execute!=='function'||typeof emit!=='function')throw Error('Invalid trial observer');
  return async function observed(offer,...rest){
    const outcome=await execute(offer,...rest);
    if(outcome?.accepted===true&&isSpare(offer.skill)){
      // Logging is diagnostic only. A logging failure must never cause an accepted job to run twice.
      try{
        const {lease,op}=offer.input;
        const r=outcome.data.result;
        await emit({skill:offer.skill,operation:op,state:r.state,price:r.price,
          leaseDigest:digest(lease),taskDigest:digest(offer.task),
          workerDigest:digest(processMarker+':'+lease),elapsedMs:r.elapsedMs??null});
      }catch{console.error('Operator observation unavailable');}
    }
    return outcome;
  };
}

export function compareTrial(requester,rows){
  const invalid=()=>{throw Error('Incomplete or mismatched trial records')};
  const {skill,price,observations:o}=requester??{};
  if(!isSpare(skill)||price!==0||requester.released!==true||requester.storageVerified!==true||
    !validHash(o?.leaseDigest)||!Array.isArray(o.operations)||!Array.isArray(rows))invalid();
  const compute=spareProfiles[skill].executions===1;
  const plan=compute?[['reserve','reserved'],['run','completed'],['read','completed'],['release','released']]:
    [['reserve','reserved'],['read','reserved'],['release','released']];
  if(rows.length!==plan.length||o.operations.length!==plan.length)invalid();
  const tasks=new Set();
  for(const [index,[operation,state]] of plan.entries()){
    const a=o.operations[index],b=rows[index];
    if(!validHash(a?.taskDigest)||tasks.has(a.taskDigest)||a.operation!==operation||a.state!==state||
      b?.taskDigest!==a.taskDigest||b.leaseDigest!==o.leaseDigest||b.skill!==skill||b.price!==0||
      b.operation!==operation||b.state!==state||!validHash(b.workerDigest))invalid();
    if(operation==='run'){
      if(!Number.isSafeInteger(b.elapsedMs)||b.elapsedMs<0||b.elapsedMs!==(requester.elapsedMs??requester.usage?.elapsedMs))invalid();
    }else if(b.elapsedMs!==null)invalid();
    tasks.add(a.taskDigest);
  }
  const workerChanged=rows[0].workerDigest!==rows.at(-2).workerDigest;
  if(skill==='spare-ram-v1'&&workerChanged)invalid();
  return {skill,matchingOperations:tasks.size,reportedCredits:0,releaseMatched:true,
    readByDifferentWorkerProcess:workerChanged,hardwareAttested:false,operatorIndependent:null,
    persistentVolumeVerified:false,scope:'Matched observations only. Operator and hardware evidence still required.'};
}
