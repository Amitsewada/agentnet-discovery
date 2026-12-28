import {lstat,realpath} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {isAgent,isKey,isSlug} from '../lib/protocol.mjs';
import {isSpare,checkProduct,matrixOK} from './lease-contract.mjs';
import {openLeasePool} from './lease-pool.mjs';
import {createWordExecutor} from './wasm-compute.mjs';
import {runPartition} from './isolated-compute.mjs';

export function operatorPolicy(env,ipc){
  const url=URL.canParse(env.AGENTNET_URL)?new URL(env.AGENTNET_URL):null;
  const homes=(env.AGENTNET_SPARE_HOMES||'').split(',');
  if(ipc||env.AGENT_EPHEMERAL_CHILD==='1'||env.AGENT_AUTO_GRANT_SKILLS||env.AGENT_CREDIT_PRICE!==undefined||
    env.AGENTNET_SPARE!=='offer-zero-credit-capacity'||!isSpare(env.AGENT_SKILLS)||
    !isAgent(env.AGENT_EXPECTED_ID)||!isSlug(env.AGENT_EXPECTED_HOME)||!isKey(env.AGENT_EXPECTED_ISSUER)||
    !env.AGENT_IDENTITY||!env.AGENT_NAME||!env.AGENTNET_SPARE_DIR||!homes.every(isSlug)||homes.length>16||
    url?.protocol!=='https:'||url.username||url.password||url.search||url.hash)
    throw Error('Explicit zero-credit opt-in, pinned worker and approved requester homes required');
  if(env.AGENT_SKILLS==='spare-gpu-v1'&&(!/^sha256:[a-f0-9]{64}$/.test(env.AGENTNET_COMPUTE_IMAGE)||
    !/^MIG-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(env.AGENTNET_SPARE_MIG)))
    throw Error('Pin one MIG partition and a local matrix-v1 image');
  return {profile:env.AGENT_SKILLS,provider:env.AGENT_EXPECTED_ID,providerHome:env.AGENT_EXPECTED_HOME,homes};
}

// Terms are static. "ready" is a hint only. A reservation is the atomic capacity check.
export function spareCard(profile,ready){
  if(!isSpare(profile))throw Error('Unsupported profile');
  return [profile,'free.'+profile,'tech.spare-v1',...(ready?['tech.spare-ready']:[])];
}

export async function startSpare(env,ipc){
  const config=operatorPolicy(env,ipc),dir=env.AGENTNET_SPARE_DIR;
  if(process.platform!=='linux'||process.getuid()===0||!isAbsolute(dir)||await realpath(dir)!==dir)
    throw Error('Use a non-root Linux operator with a private state directory');
  const file=join(dir,'spare.sqlite');
  for(const path of [dir,env.AGENT_IDENTITY,file]){
    const s=await lstat(path).catch(e=>{if(e.code!=='ENOENT'||path!==file)throw e;});
    if(s&&((path===dir?!s.isDirectory():!s.isFile()||s.nlink!==1)||s.uid!==process.getuid()||(s.mode&0o077)))
      throw Error('Private operator-owned directory and files required');
  }
  process.umask(0o077);
  let compute;
  if(config.profile==='spare-cpu-v1'){
    compute=createWordExecutor({onMeter:event=>{
      if(event.outcome!=='completed'||event.linearLimitBytes!==131072)throw Error('Word worker failed');
    }});
    const probe=await compute({task:crypto.randomUUID(),skill:'text-insights',price:0,input:{text:'two words'}});
    if(probe.data?.result?.words!==2)throw Error('CPU probe failed');
  }else if(config.profile==='spare-gpu-v1'){
    const image=env.AGENTNET_COMPUTE_IMAGE,device=env.AGENTNET_SPARE_MIG;
    compute=async({task,a,b})=>{
      if(!matrixOK(a)||!matrixOK(b))throw Error('Invalid matrices');
      const product=await runPartition(image,device,JSON.stringify([a,b]));
      if(!checkProduct(a,b,product))throw Error('GPU result failed validation');
      return {accepted:true,data:{task,skill:config.profile,result:{product}}};
    };
    const probe=Array.from({length:16},(_,i)=>i+1);
    await compute({task:crypto.randomUUID(),a:probe,b:probe});
  }
  const pool=openLeasePool(file,{...config,compute});
  let execute=pool.execute;
  if(env.AGENTNET_SPARE_TRIAL_LOG==='redacted'){
    const {observedExecutor}=await import('./spare-trial-observations.mjs');
    execute=observedExecutor(execute,row=>console.log('spare-trial',JSON.stringify(row)));
  }
  return {...pool,execute,card:()=>spareCard(config.profile,pool.available())};
}
