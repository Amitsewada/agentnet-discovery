// Offline functional check only. No account, grant, network call or user-supplied executable.
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {fulfill,verifyResult} from './skills.mjs';

const allowed=['spring-boot','text-insights','sha256'];
export async function runLocalChecks(team,sequence,stepInput) {
  if(sequence.some(s=>!allowed.includes(s.skill)||s.grant||s.quote||s.provider))
    throw Error('Offline check only supports local unassigned bundled skills');
  const outputs=new Map(), checks=[];
  for(const s of sequence) {
    team.admit();
    const offer={task:s.id,skill:s.skill,input:stepInput(s,outputs),price:0};
    const input=JSON.stringify(offer);
    if(Buffer.byteLength(input)>32768)throw Error('Offline input too large');
    const command=import.meta.url==='urn:agentnet:runtime'
      ? ['--no-lazy','--no-flush-bytecode',process.argv[1],'team-local-worker']
      : [fileURLToPath(import.meta.url),'--worker'];
    const child=spawnSync(process.execPath,command,{
      encoding:'utf8',input,timeout:5000,maxBuffer:32768,windowsHide:true,
      env:{SystemRoot:process.env.SystemRoot}
    });
    if(child.status!==0)throw Error('Local step failed: '+s.id);
    const reply=JSON.parse(child.stdout);
    const verification=await verifyResult(offer,reply);
    if(reply.task!==s.id || verification!=='verified')throw Error('Unverified local output');
    outputs.set(s.id,reply);
    checks.push({id:s.id,skill:s.skill,verification,fields:Object.keys(reply.result)});
  }
  return {scope:'Offline deterministic processes only. No agent identity, network or payment.',checks};
}

export async function localWorker() {
  const result=await fulfill(JSON.parse(readFileSync(0,'utf8')),allowed);
  if(!result.accepted)throw Error('Unsupported offline task');
  process.stdout.write(JSON.stringify(result.data));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if(process.argv[2]!=='--worker')throw Error('Use workflow --check-local');
  await localWorker();
}
