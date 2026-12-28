// Small, fully connected groups. Each recipient has an independent hybrid ratchet.
// The owner authorizes a roster. Only the members operate the encrypted channels.
import {createHash,createPublicKey,hkdfSync,randomBytes,randomUUID,sign as pqSign,verify as pqVerify} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {agentId,checkCard,isUuid,isAgent,sign,verify} from '../lib/protocol.mjs';
import {publicInfo,loadSigner,loadPinnedAuth} from './pq-auth.mjs';
import {openStore} from './pq-thread-store.mjs';
import {connectSecureThread} from './pq-thread.mjs';
import {readLocalJson} from './private-archive.mjs';

const suite='agentnet-federated-room/1';
const bytes=x=>Buffer.from(JSON.stringify(x));
const hash=x=>createHash('sha384').update(bytes(x)).digest('base64url');
const check=(ok,why='Invalid federated room')=>{if(!ok)throw new Error(why);};
const header=d=>[suite,d.room,d.kind,d.owner,d.revision,d.previous,d.epoch,d.issued,d.expires,d.roster,...(d.freshness===true?['freshness/1']:[])];
const digest=d=>hash([header(d),d.signature,d.pqSignature]);
const domain=(d)=>bytes([suite,'membership',header(d),d.signature]);
const clock=()=>Date.now();
const canonical=(s,n)=>typeof s==='string' && s.length===n && Buffer.from(s,'base64url').toString('base64url')===s;

async function roster(client,options){
  const {peers,signerPath,signer=client.identity}=options;
  check(Array.isArray(peers) && peers.length>=1 && peers.length<=5,'Expected 2 to 6 members');
  const localKey=await loadSigner(signerPath);
  const own=client.card??client.successorCard;
  const local=[client.id,client.node,signer.pub,own?.box??client.identity.box,publicInfo(createPublicKey(localKey)).fingerprint];
  check(own?own.authority?.signer===signer.pub && agentId(own.pub)===client.id:agentId(signer.pub)===client.id);
  const rows=[local],routes=new Map();
  for(const p of structuredClone(peers)){
    const {card,peerPath,fingerprint}=p;
    check(await checkCard(card,card.home,clock(),client.issuerFor(card)),'Unverified member card');
    const id=agentId(card.pub);
    const auth=await loadPinnedAuth(signerPath,peerPath,fingerprint);
    check(auth.localFingerprint===local[4]);
    rows.push([id,card.home,card.authority?.signer??card.pub,card.box,fingerprint]);
    routes.set(id,p);
  }
  for(const i of [0,2,3,4])check(new Set(rows.map(row=>row[i])).size===rows.length,'Duplicate member or key');
  rows.sort((a,b)=>a[0]<b[0]?-1:1);
  return {rows,routes,localKey,signer};
}

// Issue a fresh signed revision. The caller distributes this public document to the approved peers.
export async function issueRoomRevision(client,options){
  const {room,kind,previous}=options;
  check(isUuid(room) && ['group','channel'].includes(kind));
  if(previous)check(previous.room===room && previous.kind===kind && previous.owner===client.id);
  const {rows,localKey,signer}=await roster(client,options);
  const issued=clock();
  const doc={suite,room,kind,owner:client.id,revision:previous?previous.revision+1:1,
    previous:previous?digest(previous):null,epoch:randomUUID(),issued,expires:issued+570000,roster:rows};
  const strict=options.requireFreshness??previous?.freshness??false;
  check(typeof strict==='boolean' && (!previous?.freshness || strict),'Cannot downgrade room freshness');
  if(strict)doc.freshness=true;
  doc.signature=await sign(signer,header(doc));
  doc.pqSignature=pqSign(null,domain(doc),localKey).toString('base64url');
  return doc;
}

async function authorize(client,options,doc){
  const {room,owner,kind}=options;
  check(isAgent(owner) && isUuid(room) && ['group','channel'].includes(kind) &&
    doc?.suite===suite && (doc.freshness===undefined || doc.freshness===true) &&
    (!options.requireFreshness || doc.freshness===true) && doc.owner===owner && doc.room===room && doc.kind===kind && isUuid(doc.epoch) &&
    Number.isSafeInteger(doc.revision) && doc.revision>=1 &&
    (doc.revision===1?doc.previous===null:/^[A-Za-z0-9_-]{64}$/.test(doc.previous)) &&
    Number.isSafeInteger(doc.issued) && doc.issued<=clock()+15000 &&
    doc.expires===doc.issued+570000 && doc.expires>clock(),'Unexpected or expired room revision');
  const {rows,routes,localKey,signer}=await roster(client,options);
  check(JSON.stringify(rows)===JSON.stringify(doc.roster),'Unapproved roster');
  const author=rows.find(r=>r[0]===owner);
  check(author && canonical(doc.signature,86) && await verify(author[2],doc.signature,header(doc)),'Invalid owner signature');
  let key;
  if(owner===client.id)key=createPublicKey(localKey);
  else{
    const pub=await readLocalJson(routes.get(owner).peerPath,4096);
    key=createPublicKey({key:Buffer.from(pub.spki,'base64url'),format:'der',type:'spki'});
  }
  check(publicInfo(key).fingerprint===author[4] && canonical(doc.pqSignature,4412) &&
    pqVerify(null,domain(doc),key,Buffer.from(doc.pqSignature,'base64url')),'Invalid owner ML-DSA signature');
  return {routes,signer,author,key,localKey};
}
async function together(items,run){
  const results=await Promise.allSettled([...items].map(run));
  const failed=results.find(x=>x.status==='rejected');
  if(failed)throw failed.reason;
  return results.map(x=>x.value);
}

// One authority per strict room. Only a pinned, current, unexpired revision may issue proofs.
const proofTerms=(q,issued)=>[suite,'freshness/1',q.room,q.head,q.member,q.operation,q.challenge,issued];
const proofBytes=(terms,sig)=>bytes([suite,'freshness-signature/1',terms,sig]);
export async function openRoomAuthority(client,options){
  const {authorityStore,create=false}=options;
  const doc=structuredClone(options.document);
  check(options.owner===client.id && doc?.freshness===true && typeof create==='boolean','Expected a strict owner revision');
  const {signer,localKey}=await authorize(client,options,doc);
  const head=digest(doc);
  const db=openStore(authorityStore,[suite,'authority/1',doc.room,doc.kind,client.id],create);
  let closed=false;
  try{
    const prior=create?null:db.load();
    check(prior?prior.head===head || (doc.previous===prior.head && doc.revision===prior.revision+1 && doc.epoch!==prior.epoch)
      :doc.revision===1,'Stale or forked authority revision');
    if(prior?.head!==head)db.save({head,revision:doc.revision,epoch:doc.epoch});
  }catch(e){db.close();throw e;}
  return Object.freeze({
    close(){closed=true;db.close();},
    async prove(request){
      const q=structuredClone(request);
      const issued=clock();
      check(!closed && issued<doc.expires && q?.head===head && q.room===doc.room && isUuid(q.challenge) &&
        proofOps.includes(q.operation) &&
        doc.roster.some(r=>r[0]===q.member),'Inactive room revision or member');
      const terms=proofTerms(q,issued);
      const signature=await sign(signer,terms);
      check(!closed && clock()<doc.expires,'Authority closed');
      return {issued,signature,pqSignature:pqSign(null,proofBytes(terms,signature),localKey).toString('base64url')};
    }
  });
}

async function checkProof(response,q,start,doc,author,ownerKey){
  const {issued,signature,pqSignature}=response??{};
  const terms=proofTerms(q,issued);
  check(Number.isSafeInteger(issued) && issued>=start-5000 && issued<=clock()+1000 &&
    canonical(signature,86) && canonical(pqSignature,4412) && await verify(author[2],signature,terms) &&
    pqVerify(null,proofBytes(terms,signature),ownerKey,Buffer.from(pqSignature,'base64url')) &&
    clock()>=start && clock()-start<5000 && clock()-issued<5000 && clock()<doc.expires,'Invalid or expired owner proof');
}

// Ephemeral, single-member control lane over a distinct pinned hybrid direct thread.
// Detached owner proofs need six frames to stay under the 1024-byte thread limit.
const proofOps=['open','confirm','prepare','deliver','receive','ack'];
export async function connectRoomProofLink(client,options){
  const {member,controlId,authority,signerPath,timeoutMs=65000}=options;
  const doc=structuredClone(options.document);
  const serving=client.id===options.owner;
  check(doc?.freshness===true && isUuid(controlId) && controlId!==doc.epoch && controlId!==doc.room &&
    isAgent(member) && member!==options.owner && (serving?typeof authority?.prove==='function':member===client.id),
    'Invalid control lane');
  const {routes,signer,author,key}=await authorize(client,options,doc);
  const remote=serving?member:doc.owner,peer=routes.get(remote);
  check(peer,'Unapproved control peer');
  const head=digest(doc);
  const link=await connectSecureThread(client,peer.card,{thread_id:controlId,initiator:!serving,signer,signerPath,
    peerPath:peer.peerPath,fingerprint:peer.fingerprint,timeoutMs});
  const seen=new Set(),times=[];
  let closed=false,busy=false;
  function close(){closed=true;link.close();}
  function active(){
    check(!closed && clock()<doc.expires && clock()<peer.card.expires,'Expired or closed control lane');
  }
  async function once(run){
    active();
    check(!busy,'Control lane in use');
    busy=true;
    try{return await run();}catch(e){close();throw e;}finally{busy=false;}
  }
  function validate(q){
    active();
    check(q?.head===head && q.member===member && q.room===doc.room && isUuid(q.challenge) &&
      Object.keys(q).length===5 && proofOps.includes(q.operation),'Unexpected proof request');
    check(!seen.has(q.challenge),'Replayed proof request');
    const now=clock();
    while(times.length && times[0]<=now-60000)times.shift();
    check(times.length<8 && seen.size<64,'Room proof budget exhausted');
    times.push(now);seen.add(q.challenge);
    return true;
  }
  async function inbox(waitMs){
    active();
    const {messages}=await client.inbox({from:remote,thread_id:controlId,kinds:['text'],waitMs});
    active();
    return messages;
  }
  async function send(body,reply_to=null){
    active();
    const r=await link.send(body,{reply_to});
    check(r.state==='forwarded'||r.state==='ready','Proof transport interrupted');
    return r.id;
  }
  async function ack(id){
    const r=await client.call('ack',{id});
    check(r?.acknowledged===true && r.id===id,'Control delivery not acknowledged');
  }
  const base={close,sessionId:link.sessionId};
  if(serving)return Object.freeze({...base,
    serveOnce:()=>once(async()=>{
      const [m]=await inbox(3000);
      if(!m)return null;
      check(m.reply_to==null,'Unexpected control reply');
      const q=await link.open(m,validate);
      const proof=await authority.prove(q);
      const data=JSON.stringify([proof.issued,proof.signature,proof.pqSignature]);
      check(data.length>4000 && data.length<=4800,'Invalid proof size');
      const frames=await together([0,1,2,3,4,5],i=>send([q.challenge,i,data.slice(i*800,(i+1)*800)],m.id));
      await ack(m.id);
      return {operation:q.operation,request:m.id,frames};
    })
  });
  return Object.freeze({...base,
    requestProof:request=>once(async()=>{
      const q=structuredClone(request);
      validate(q);
      const start=clock(),id=await send(q);
      const chunks=new Map(),ids=[];
      while(chunks.size<6){
        check(clock()-start<5000,'Owner proof timeout');
        const messages=await inbox(550);
        for(const m of messages){
          if(ids.includes(m.id))continue;
          check(m.reply_to===id,'Unexpected control request');
          const [,i,chunk]=await link.open(m,x=>Array.isArray(x) && x.length===3 && x[0]===q.challenge &&
            Number.isInteger(x[1]) && x[1]>=0 && x[1]<6 && !chunks.has(x[1]) && typeof x[2]==='string' &&
            x[2].length>0 && x[2].length<=800 && (x[1]===5 || x[2].length===800));
          ids.push(m.id);
          chunks.set(i,chunk);
        }
      }
      const [issued,signature,pqSignature]=JSON.parse(Array.from({length:6},(_,i)=>chunks.get(i)).join(''));
      const response={issued,signature,pqSignature};
      await checkProof(response,q,start,doc,author,key);
      await together(ids,ack);
      active();
      return response;
    })
  });
}

export async function openFederatedRoom(client,options){
  const doc=structuredClone(options.document);
  const {signerPath,durable,create=false,timeoutMs=65000}=options;
  check(Number.isSafeInteger(timeoutMs) && timeoutMs>=1000 && timeoutMs<=90000 && typeof create==='boolean');
  const {routes,signer,author,key:ownerKey}=await authorize(client,options,doc);
  const {room,owner,kind,epoch,revision}=doc;
  const self=client.id,head=digest(doc),deadline=clock()+timeoutMs;
  const requestProof=options.requestProof;
  async function fresh(operation){
    if(!doc.freshness)return;
    check(typeof requestProof==='function','Missing owner freshness transport');
    const q={room,head,member:self,operation,challenge:randomUUID()};
    const start=clock();
    let timeout;
    try{
      const response=await Promise.race([requestProof({...q}),new Promise((_,reject)=>{
        timeout=setTimeout(()=>reject(new Error('Owner proof timeout')),5000);
      })]);
      await checkProof(response,q,start,doc,author,ownerKey);
    }finally{clearTimeout(timeout);}
  }
  await fresh('open');
  const db=openStore(durable,[suite,room,owner,kind,self,client.node],create);
  const links=new Map();
  let state,closed=false,busy=false,timer;
  function close(){
    if(closed)return;
    closed=true;
    clearTimeout(timer);
    for(const s of links.values())s.close();
    links.clear();
    db.close();
    if(state)state.root=null;
  }
  function live(){
    check(!closed && clock()<doc.expires,'Federated room closed or expired');
  }
  function persist(){
    live();
    try{db.save(state);}catch(e){close();throw e;}
  }
  async function exclusive(fn){
    live();
    check(!busy,'Another room operation in progress');
    busy=true;
    try{return await fn();}finally{busy=false;}
  }
  function optionsFor(id,p,resume){
    const tag=hash([suite,head,id,self]);
    const key=Buffer.from(hkdfSync('sha384',Buffer.from(state.root,'base64url'),Buffer.from(head),Buffer.from(tag),32));
    return {thread_id:epoch,initiator:self<id,signer,signerPath,peerPath:p.peerPath,fingerprint:p.fingerprint,
      timeoutMs,resume,durable:{database:durable.database+'.'+tag,anchor:durable.anchor+'.'+tag,key}};
  }
  async function confirm([id,link]){
    await fresh('confirm');
    const result=await link.send({suite,head,phase:'ready'});
    if(result.state==='queued'){
      await client.call('relay');
      check((await link.transmit(link.pending().outgoing[0])).state!=='queued','Room confirmation still queued');
    }
    while(clock()<deadline){
      const {messages}=await client.inbox({thread_id:epoch,from:id,kinds:['text'],waitMs:500});
      for(const message of messages){
        const frame=await client.open(message);
        if(frame.session!==link.sessionId || frame.seq!==1)continue;
        await link.open(message,body=>body?.suite===suite && body.phase==='ready' && body.head===head &&
          Object.keys(body).length===3);
        await link.ack(message.id);
        return;
      }
      await wait(120);
    }
    throw new Error('Timed out waiting for signed roster confirmation');
  }
  try{
    if(!create)state=db.load();
    const resume=state?.head===head;
    check(!state?.strict || doc.freshness===true,'Room freshness downgrade');
    if(resume)check(state.active,'Interrupted negotiation requires a new signed revision');
    else{
      if(state)check(revision===state.revision+1 && doc.previous===state.head && epoch!==state.epoch,
        'Stale, forked or skipped room revision');
      else check(revision===1 || options.admission===head,'New member needs an approved admission digest');
      // Invalidate the previous local checkpoint before connecting to any new member.
      state={head,revision,epoch,strict:!!doc.freshness,active:false,links:{},root:randomBytes(32).toString('base64url'),batch:null};
      persist();
    }
    await together(routes,async ([id,p])=>{
      const config=optionsFor(id,p,resume?state.links[id]:undefined);
      if(resume)check(isUuid(config.resume));
      try{
        const session=await connectSecureThread(client,p.card,config);
        links.set(id,session);
        state.links[id]=session.sessionId;
      }finally{config.durable.key.fill(0);}
    });
    if(!resume){
      await together(links,confirm);
      state.active=true;
      persist();
    }
    live();
    timer=setTimeout(close,Math.max(1,doc.expires-clock()));
    timer.unref();
  }catch(e){close();throw e;}

  function validate(id,item){
    const b=item.content;
    check(b?.suite===suite && b.head===head && b.phase==='message' && Object.hasOwn(b,'content') && Object.keys(b).length===6 && isUuid(b.id) &&
      (b.reply===null || isUuid(b.reply)) && item.reply_to===null && (kind==='group'||id===owner),
      'Invalid group message or channel author');
    return {delivery:item.id,from:id,id:b.id,reply:b.reply,content:b.content};
  }
  function pending(){
    live();
    return [...links].flatMap(([id,s])=>s.pending().incoming.map(item=>validate(id,item)));
  }
  async function deliver(){
    const batch=state.batch;
    check(batch,'No outstanding group send');
    await fresh('deliver');
    live();
    batch.states??={};
    const receipts=await together(links,async ([id,session])=>{
      const queued=session.pending().outgoing;
      check(queued.length<=1 && (!queued.length || queued[0].id===batch.ids[id]),'Unmatched group envelope');
      if(queued.length){
        const result=await session.transmit(queued[0]);
        batch.states[id]=result.state;
        persist();
      }
      return {peer:id,id:batch.ids[id],state:batch.states[id]??'accepted-unconfirmed'};
    });
    const queued=receipts.some(r=>r.state==='queued');
    if(!queued)state.batch=null;
    persist();
    return {id:batch.id,deliveries:receipts.map(r=>r.id),receipts,queued};
  }
  return Object.freeze({room,epoch,revision,head,close,pending,
    retry:()=>exclusive(deliver),
    outstanding(){live();return state.batch?.id??null;},
    send(content,{reply=null}={}){
      return exclusive(async()=>{
        check(kind==='group'||self===owner,'Only owner can publish');
        check(!state.batch && (reply===null||isUuid(reply)),'Pending send or invalid reply');
        await fresh('prepare');
        live();
        const payload={suite,phase:'message',head,id:randomUUID(),reply,content:structuredClone(content)};
        check(content!==undefined && bytes(payload).length<=1024,'Invalid or oversized group content');
        const batch={id:payload.id,ids:{}};
        try{
          await together(links,async ([id,s])=>{
            check(s.pending().outgoing.length===0,'Uncommitted partial prepare. Rotate revision');
            batch.ids[id]=(await s.prepare(payload)).id;
          });
          state.batch=batch;
          persist();
        }catch(e){close();throw e;}
        return deliver();
      });
    },
    receive(message){
      return exclusive(async()=>{
        const m=structuredClone(message),link=links.get(m.sender);
        check(link && m.thread_id===epoch && m.reply_to==null && (kind==='group'||m.sender===owner),
          'Unexpected sender or stale room epoch');
        await fresh('receive');
        live();
        const content=await link.open(m,value=>{
          validate(m.sender,{id:m.id,reply_to:null,content:value});
          return true;
        });
        return validate(m.sender,{id:m.id,reply_to:null,content});
      });
    },
    ack(delivery){
      return exclusive(async()=>{
        const row=pending().find(x=>x.delivery===delivery);
        check(row,'No verified pending group delivery');
        await fresh('ack');
        live();
        return links.get(row.from).ack(delivery);
      });
    }
  });
}
export const revisionDigest=digest;

