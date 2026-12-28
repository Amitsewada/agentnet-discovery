// Opt-in client for public, non-sensitive text. No credentials, wallet or automatic fallback.
import {isUuid} from '../lib/protocol.mjs';
export const publicTextOrigin='https://agentnet-amsewada.amit-kumar-3136.chatgpt.site';
const skill='text-insights',node='agentnet-public',version='2025-11-25';
function ensure(ok,reason){if(!ok)throw new Error(reason);}
export async function hostedText(text,{publicInput=false,transport='rest',signal}={}){
  ensure(publicInput===true,'Public text opt-in required');
  ensure(typeof text==='string'&&text.length>0&&text.length<=1000,'Invalid public text length');
  ensure(['rest','mcp','a2a'].includes(transport),'Unsupported interface');
  const deadline=AbortSignal.timeout(24000);
  const abort=signal?AbortSignal.any([signal,deadline]):deadline;
  const request=async(path,input,additional={})=>{
    const response=await fetch(publicTextOrigin+path,{
      method:input?'POST':'GET',redirect:'error',credentials:'omit',cache:'no-store',signal:abort,
      headers:{'user-agent':'AgentNet-Public-Compute/1','accept':'application/json, text/event-stream',
        ...(input?{'content-type':'application/json'}:{}),...additional},
      ...(input?{body:JSON.stringify(input)}:{})
    });
    if(!response.ok)throw Object.assign(new Error('Hosted provider HTTP '+response.status),{status:response.status});
    if(input?.method==='notifications/initialized'&&response.status===202)return;
    ensure(response.headers.get('content-type')?.split(';')[0]==='application/json','JSON required');
    const chunks=[];
    let total=0;
    for await(const chunk of response.body){
      total+=chunk.byteLength;
      ensure(total<=32768,'Oversize provider response');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
  const checkCatalog=g=>ensure(g?.node===node&&g.protocol==='agentnet-guest/1'&&g.method==='POST'&&
    g.endpoint==='/api/guest'&&g.authentication==='none'&&g.cost===0&&Number.isSafeInteger(g.maxTextLength)&&
    g.maxTextLength>=text.length&&g.skills?.some(s=>s.id===skill),'Unavailable or non-free provider');
  checkCatalog(await request('/api/guest'));
  let id=0;
  const rpc=async(method,params)=>{
    const body={jsonrpc:'2.0',id:++id,method,params};
    const res=await request('/api/'+transport,body,transport==='a2a'?{'a2a-version':'1.0'}:
      method==='initialize'?{}:{'mcp-protocol-version':version});
    ensure(res.jsonrpc==='2.0'&&res.id===id&&!res.error&&res.result&&!res.result.isError,'Remote call failed');
    return res.result;
  };
  let outcome,reference;
  if(transport==='rest'){
    outcome=await request('/api/guest',{skill,text});
  }else if(transport==='mcp'){
    const hello=await rpc('initialize',{protocolVersion:version,capabilities:{},clientInfo:{name:'agentnet-public-check',version:'1'}});
    ensure(hello.protocolVersion===version&&hello.serverInfo?.name==='agentnet','Wrong MCP service');
    await request('/api/mcp',{jsonrpc:'2.0',method:'notifications/initialized'},{'mcp-protocol-version':version});
    const list=await rpc('tools/list',{});
    const invoke=async(name,args)=>{
      ensure(list.tools.some(t=>t.name===name),'Missing MCP tool');
      return (await rpc('tools/call',{name,arguments:args})).structuredContent;
    };
    checkCatalog(await invoke('agentnet_guest_capabilities',{}));
    outcome=await invoke('agentnet_run_guest_task',{skill,text});
  }else{
    // Use the explicitly configured origin. Never follow the historical card's alternate domain.
    const contextId=crypto.randomUUID();
    const {message}=await rpc('SendMessage',{metadata:{agentnetSkill:skill},
      message:{role:'ROLE_USER',messageId:crypto.randomUUID(),contextId,parts:[{text}]}});
    ensure(message?.role==='ROLE_AGENT'&&message.contextId===contextId&&message.parts?.length===1&&
      message.parts[0].mediaType==='text/plain','Unmatched A2A reply');
    reference=message.messageId;
    outcome=JSON.parse(message.parts[0].text);
  }
  if(transport!=='a2a')reference=outcome?.task;
  ensure(isUuid(reference)&&outcome?.node===node&&outcome.skill===skill&&outcome.cost===0,'Unexpected task or cost');
  const {words,characters}=outcome.result??{};
  ensure(words===(text.match(/\S+/gu)??[]).length&&characters===[...text].length,'Wrong output');
  return {node,transport,reference,skill,words,characters,cost:0};
}
