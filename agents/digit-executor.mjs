import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {digitSkill,loadModel,validPixels,verifyDigit} from './digits-model.mjs';

import {isAgent,isKey,isSlug} from '../lib/protocol.mjs';

export const digitCapabilities=[digitSkill,'free.'+digitSkill,'tech.mlp'];
export function digitPolicy(env,ipc){
  const url=URL.canParse(env.AGENTNET_URL)?new URL(env.AGENTNET_URL):null;
  if(ipc||env.AGENT_EPHEMERAL_CHILD==='1'||env.AGENT_SKILLS!==digitSkill||env.AGENT_AUTO_GRANT_SKILLS||
    env.AGENT_CREDIT_PRICE!==undefined||!isAgent(env.AGENT_EXPECTED_ID)||!isSlug(env.AGENT_EXPECTED_HOME)||
    !isKey(env.AGENT_EXPECTED_ISSUER)||!env.AGENT_IDENTITY||!env.AGENT_NAME||
    url?.protocol!=='https:'||url.username||url.password||url.search||url.hash)
    throw Error('Digit inference requires a standalone pinned identity, explicit task grants and zero spend');
  loadModel();
}

// Spawn the same trusted entry point for each request. Only validated numeric
// pixels cross the pipe. Never inherit model credentials, Node options or keys.
function infer(pixels){
  const file=name=>fileURLToPath(new URL(name,import.meta.url));
  const script=file('./digits-model.mjs');
  const args=['--permission','--allow-fs-read='+script,'--allow-fs-read='+file('./digits-model.json'),
    '--max-old-space-size=32','--disable-proto=throw',script];
  return new Promise((resolve,reject)=>{
    const child=execFile(process.execPath,args,{env:{},timeout:4000,maxBuffer:2048,windowsHide:true,
      killSignal:'SIGKILL',encoding:'utf8'},(err,out)=>{
      if(err)return reject(Error('Restricted inference failed'));
      try{resolve(JSON.parse(out));}catch{reject(Error('Invalid inference output'));}
    });
    child.stdin.on('error',reject);
    child.stdin.end(JSON.stringify({pixels}));
  });
}
export async function digitExecutor(offer,allowed,controls){
  const {task,skill,input}=offer??{};
  const reject=reason=>({accepted:false,data:{task,reason}});
  if(offer?.price!==0||skill!==digitSkill||!allowed.includes(skill)||typeof task!=='string'||!task||
     task.length>80||!validPixels(input))return reject('Expected a free digit-classify task with 64 pixels');
  if(controls&&await controls.cancelled())return reject('Cancelled');
  if(controls)await controls.progress(10);
  const result=await infer(input.pixels);
  const data={task,skill,result};
  if(!verifyDigit(offer,data))throw Error('Model result mismatch');
  if(controls&&await controls.cancelled())return reject('Cancelled');
  if(controls)await controls.progress(90);
  return {accepted:true,data};
}
