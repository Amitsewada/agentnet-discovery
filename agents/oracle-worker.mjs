// Provider-only adapter. Never accept a metadata URL, VM selection or Docker arguments from a task.
import {get} from 'node:http';
import {lstat,realpath} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {isAgent,isKey,isSlug} from '../lib/protocol.mjs';
import {createIsolatedComputeExecutor,limits} from './isolated-compute.mjs';
import {openLeasePool} from './lease-pool.mjs';
import {leaseSkill,slice} from './lease-contract.mjs';

export function a1Policy(env,ipc){
  const url=URL.canParse(env.AGENTNET_URL)?new URL(env.AGENTNET_URL):null;
  if(ipc||env.AGENT_EPHEMERAL_CHILD==='1'||env.AGENT_AUTO_GRANT_SKILLS||env.AGENT_CREDIT_PRICE!==undefined||
    env.AGENT_SKILLS!==leaseSkill||!isAgent(env.AGENT_EXPECTED_ID)||!isKey(env.AGENT_EXPECTED_ISSUER)||
    !isSlug(env.AGENT_EXPECTED_HOME)||!env.AGENT_NAME||!env.AGENT_IDENTITY||
    url?.protocol!=='https:'||url.username||url.password||url.search||url.hash||
    env.AGENTNET_A1_HOST!=='approved-existing-always-free'||!env.AGENTNET_A1_STATE_DIR||
    !/^ocid1\.instance\.oc1\.[a-z0-9-]+\.[a-z0-9.]+$/.test(env.AGENTNET_OCI_INSTANCE_ID)||
    !/^sha256:[a-f0-9]{64}$/.test(env.AGENTNET_COMPUTE_IMAGE))
    throw Error('Require a pinned, existing, approved free A1 host and standalone zero-credit worker');
}

export function assertA1(pin,{id,shape,config}){
  if(!pin||id!==pin||shape!=='VM.Standard.A1.Flex'||!Number.isSafeInteger(config?.ocpus)||
    config.ocpus<1||config.ocpus>2||!Number.isFinite(config.memoryInGBs)||
    config.memoryInGBs<1||config.memoryInGBs>12||
    limits.cpus*1000!==slice.cpuMillisPerSecond||limits.memoryMiB!==slice.ramMiB)
    throw Error('Unapproved A1 instance or limits');
}

// IMDSv2 well-known header, not an OCI API credential. No proxy, redirect or ambient auth.
function metadata(field){
  if(!['id','shape','shapeConfig'].includes(field))throw Error('Unexpected field');
  return new Promise((resolve,reject)=>{
    const request=get({hostname:'169.254.169.254',port:80,path:'/opc/v2/instance/'+field,
      headers:{Authorization:'Bearer Oracle'},agent:false,signal:AbortSignal.timeout(2500)},res=>{
      res.on('error',reject);
      if(res.statusCode!==200){res.destroy();reject(Error('Metadata unavailable'));return;}
      let raw='';
      res.setEncoding('utf8');
      res.on('data',chunk=>{
        raw+=chunk;
        if(raw.length>4096)res.destroy(Error('Oversized metadata'));
      });
      res.on('end',()=>resolve(raw.trim()));
    });
    request.on('error',reject);
  });
}

export async function startA1(env,ipc){
  a1Policy(env,ipc);
  const dir=env.AGENTNET_A1_STATE_DIR;
  if(process.platform!=='linux'||process.arch!=='arm64'||process.getuid()===0||!isAbsolute(dir)||
    await realpath(dir)!==dir)throw Error('Require dedicated non-root Linux Arm worker directory');
  const safe=async(path,directory=false)=>{
    const st=await lstat(path);
    if(!(directory?st.isDirectory():st.isFile()&&st.nlink===1)||st.uid!==process.getuid()||(st.mode&0o077))
      throw Error('Require private operator-owned state');
  };
  await safe(dir,true);
  await safe(env.AGENT_IDENTITY);
  const file=join(dir,'leases.sqlite');
  await safe(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
  const id=await metadata('id'),shape=await metadata('shape');
  const config=JSON.parse(await metadata('shapeConfig'));
  assertA1(env.AGENTNET_OCI_INSTANCE_ID,{id,shape,config});
  process.umask(0o077);
  const compute=await createIsolatedComputeExecutor({image:env.AGENTNET_COMPUTE_IMAGE,meterFile:join(dir,'usage.jsonl')});
  return {...openLeasePool(file,{compute}),skills:[leaseSkill,'free.'+leaseSkill,'tech.oci']};
}
