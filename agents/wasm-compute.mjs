// Optional free executor for workerTick. Never implicitly replaces a Docker order.
import {Worker} from 'node:worker_threads';
import {isolatedRequest,isolatedResult} from '../deployment/compute/contract.mjs';

export function createWordExecutor({onMeter,maxConcurrent=1}){
  if(typeof onMeter!=='function'||!Number.isSafeInteger(maxConcurrent)||maxConcurrent<1||maxConcurrent>4)
    throw new Error('A meter and 1-4 worker slots are required');
  let running=0;
  return async (offer,allowed=['text-insights'],{signal}={})=>{
    const request=isolatedRequest(offer,allowed);
    const reject=reason=>({accepted:false,data:{task:offer?.task,reason}});
    if(request?.skill!=='text-insights')return reject('Only bounded text analysis is available');
    if(signal?.aborted)return reject('Cancelled');
    if(running>=maxConcurrent)return reject('No free slot');
    running++;
    const started=performance.now(),attempt=crypto.randomUUID();
    let worker,timer,cancel,outcome='failed';
    try{
      worker=new Worker(new URL('../deployment/compute/word-kernel.mjs',import.meta.url),{
        env:{},execArgv:[],workerData:request.input.text,
        resourceLimits:{maxOldGenerationSizeMb:32,maxYoungGenerationSizeMb:8,stackSizeMb:2}
      });
      const received=await new Promise(resolve=>{
        cancel=()=>resolve('cancelled');
        signal?.addEventListener('abort',cancel,{once:true});
        timer=setTimeout(()=>resolve('timeout'),2000);
        worker.once('message',resolve);
        worker.once('error',()=>resolve('failed'));
        worker.once('exit',()=>resolve('failed'));
      });
      if(typeof received==='string'){outcome=received;return reject(received);}
      const reply={accepted:true,data:{task:request.task,skill:request.skill,result:received.result}};
      if(received.linearBytes!==131072||!isolatedResult(request,reply))return reject('Invalid result');
      outcome='completed';
      return reply;
    }finally{
      clearTimeout(timer);
      if(cancel)signal?.removeEventListener('abort',cancel);
      try{
        await worker?.terminate();
        await onMeter({schema:'agentnet-word-meter/1',attempt,outcome,linearLimitBytes:131072,
          timeoutMs:2000,elapsedMs:Math.ceil(performance.now()-started)});
      }finally{running--;}
    }
  };
}
