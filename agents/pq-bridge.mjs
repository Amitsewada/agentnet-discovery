// One bounded direct session per private pair of local pipes. No remote listener.
import {isAbsolute} from 'node:path';
import {lstat} from 'node:fs/promises';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {AgentClient} from './client.mjs';
import {readLocalJson} from './private-archive.mjs';
import {readIdentityFile} from './identity-backup.mjs';
import {connectSecureThread,maxBodyBytes} from './pq-thread.mjs';
import {agentId,isAgent,isSlug,isUuid,validThread} from '../lib/protocol.mjs';

const fields=(v,keys)=>v && typeof v==='object' && !Array.isArray(v) &&
  keys.length===Object.keys(v).length && keys.every(k=>Object.hasOwn(v,k));
function ensure(value){if(!value)throw new Error('invalid');}
async function approvedFile(path){
  ensure(typeof path==='string' && isAbsolute(path) && !/^(?:\\\\|\/\/)/.test(path));
  const f=await lstat(path);
  ensure(f.isFile() && f.nlink===1);
  if(process.platform!=='win32')ensure(f.uid===process.getuid() && !(f.mode&0o077));
}

async function connect(path){
  await approvedFile(path);
  const cfg=await readLocalJson(path,32768);
  ensure(fields(cfg,['url','node','agent','identityPath','peerCard','thread_id','initiator','signerPath','peerPath','fingerprint']));
  const {url,node,agent,identityPath,peerCard,thread_id,initiator,signerPath,peerPath,fingerprint}=cfg;
  ensure(typeof url==='string' && url.length<=400);
  const home=new URL(url);
  ensure((home.protocol==='https:' || (home.protocol==='http:' && home.hostname==='127.0.0.1')) &&
    !home.username && !home.password && !home.search && !home.hash &&
    /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*$/.test(home.pathname) && url.replace(/\/$/,'')===home.href.replace(/\/$/,''));
  ensure(isSlug(node) && isAgent(agent) && isUuid(thread_id) && typeof initiator==='boolean' &&
    /^[a-f0-9]{64}$/.test(fingerprint) && isAgent(agentId(peerCard.pub)));
  for(const file of [identityPath,signerPath,peerPath])await approvedFile(file);
  const identity=await readIdentityFile(identityPath);
  ensure(agent===agentId(identity.pub));
  const client=await AgentClient.connect(url,identity);
  ensure(client.node===node);
  // A bridge may never issue a generic relay, registration or operator call.
  const call=client.call.bind(client);
  client.call=async(action,args)=>{
    ensure(['send','inbox','ack'].includes(action));
    return call(action,args);
  };
  const session=await connectSecureThread(client,peerCard,{thread_id,initiator,signerPath,peerPath,fingerprint});
  return {client,session,peer:agentId(peerCard.pub)};
}

async function* commands(){
  const bytes=Buffer.alloc(4096);
  let size=0,lines=0;
  for await(const chunk of process.stdin){
    for(const byte of chunk){
      if(byte===10){
        ensure(++lines<=3200);
        yield JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,size)));
        bytes.fill(0,0,size);
        size=0;
      }else{
        ensure(size<bytes.length);
        bytes[size++]=byte;
      }
    }
  }
  ensure(size===0);
}
async function respond(body){
  if(!process.stdout.write(JSON.stringify(body)+'\n'))await once(process.stdout,'drain');
}

let state,pending,unsent,attempted=false;
const received=new Set();
async function handle(msg){
  if(msg?.op==='connect' && fields(msg,['op']) && !attempted){
    attempted=true;
    state=await connect(process.argv[2]);
    const {thread_id,sessionId}=state.session;
    return {thread_id,sessionId};
  }
  ensure(state && Date.now()<state.session.expires);
  const {session,client,peer}=state;
  if(msg?.op==='receive' && fields(msg,['op'])){
    if(pending)return pending;
    const deadline=Date.now()+15000;
    while(Date.now()<deadline){
      const {messages}=await client.inbox({thread_id:session.thread_id,from:peer,kinds:['text'],waitMs:500});
      for(const m of messages){
        if(m.room!=null || m.sender!==peer || m.recipient!==client.id || m.thread_id!==session.thread_id ||
            !m.id || !validThread(session.thread_id,m.id) || !m.id.startsWith(peer+'.') || received.has(m.id))continue;
        const content=await session.open(m);
        received.add(m.id);
        pending={id:m.id,content,reply_to:m.reply_to??null};
        return pending;
      }
      await delay(120);
    }
    throw new Error('timeout');
  }
  if(msg?.op==='ack' && fields(msg,['op','id'])){
    ensure(pending && pending.id===msg.id);
    const result=await client.call('ack',{id:pending.id});
    ensure(result?.acknowledged===true && result.id===pending.id);
    pending=null;
    return {id:msg.id,acknowledged:true};
  }
  if(msg?.op==='send' && (fields(msg,['op','content']) || fields(msg,['op','content','reply_to']))){
    ensure(!unsent && Buffer.byteLength(JSON.stringify(msg.content))<=maxBodyBytes);
    ensure(msg.reply_to==null || received.has(msg.reply_to));
    unsent=await session.prepare(msg.content,{reply_to:msg.reply_to??null});
  }else ensure(msg?.op==='retry' && fields(msg,['op']) && unsent);
  const {id,state:delivery}=await session.transmit(unsent);
  unsent=null;
  return {id,state:delivery};
}
const timeout=setTimeout(()=>{state?.session.close();process.exit(1);},690000);
try{
  ensure(process.argv.length===3);
  for await(const msg of commands()){
    if(msg?.op==='close' && fields(msg,['op'])){
      await respond({ok:true,result:{closed:true}});
      break;
    }
    try{await respond({ok:true,result:await handle(msg)});}
    catch{await respond({ok:false,error:unsent?'delivery_unconfirmed':'operation_refused'});}
  }
}catch{
  process.exitCode=1;
  await respond({ok:false,error:'input_refused'}).catch(()=>{});
}finally{
  clearTimeout(timeout);
  state?.session.close();
}
