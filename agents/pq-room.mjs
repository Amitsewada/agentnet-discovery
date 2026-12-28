// Opt-in local rooms. Each fresh epoch is issued by the room owner over pinned
// direct sessions. Native room envelopes retain server-side membership checks.
import {createCipheriv,createDecipheriv,createHash,hkdfSync,randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {agentId,checkCard,isAgent,isUuid,sign,validThread,verify} from '../lib/protocol.mjs';
import {openStore} from './pq-thread-store.mjs';
import {exportAuthPublic,loadPinnedAuth} from './pq-auth.mjs';
import {connectSecureThread,maxBodyBytes,replayWindow,threadSuite} from './pq-thread.mjs';

export const roomSuite='agentnet-pq-room/1';
const lifetime=600000,limit=1024;
const active=new WeakMap();
const encode=x=>Buffer.from(JSON.stringify(x));
const check=(ok,msg='Invalid secure room frame')=>{if(!ok)throw new Error(msg);};
function decode(s,min,max=min){
  check(typeof s==='string' && s.length<=Math.ceil(max*4/3));
  const bytes=Buffer.from(s,'base64url');
  check(bytes.length>=min && bytes.length<=max && bytes.toString('base64url')===s);
  return bytes;
}
const route=card=>[agentId(card.pub),card.authority?.signer??card.pub,card.box];
const matches=(a,b)=>a.every((v,i)=>b[i]===v);

// Wait for one authenticated control frame in a newly established direct session.
async function control(client,from,session,label,roster,deadline){
  while(Date.now()<deadline){
    const {messages}=await client.inbox({from,thread_id:session.thread_id,kinds:['text'],waitMs:600});
    for(const m of messages){
      if(m.room!=null || m.reply_to!=null)continue;
      const frame=await client.open(m);
      if(frame?.suite!==threadSuite || frame.session!==session.sessionId)continue;
      const body=await session.open(m);
      check(body?.suite===roomSuite && body.label===label && body.roster===roster,'Room authorization mismatch');
      await client.call('ack',{id:m.id});
      return body;
    }
    await sleep(125);
  }
  throw new Error('Secure room setup timed out');
}

export async function connectSecureRoom(client,{room,owner,kind,peers,signerPath,signer=client.identity,
  setupId=room,timeoutMs=65000,requireRevision=false,durable,resume}){
  check((durable===undefined || (durable && requireRevision===true)) &&
    (resume===undefined || (durable && isUuid(resume))),'Recovery requires revision-bound rooms and a valid epoch');
  check(typeof requireRevision==='boolean','Invalid revision policy');
  const self=client.id,home=client.node;
  check(isUuid(room) && isUuid(setupId) && isAgent(owner) && ['group','channel'].includes(kind) &&
    Array.isArray(peers) && peers.length>=1 && peers.length<=15 && signer?.pub &&
    Number.isSafeInteger(timeoutMs) && timeoutMs>=1000 && timeoutMs<=90000,'Invalid secure room configuration');
  const local=()=>client.card?route(client.card):[self,client.identity.pub,client.identity.box];
  const me=local();
  check(me[0]===self && me[1]===signer.pub,'Invalid local signer');
  const pins=new Map(),mine=await exportAuthPublic(signerPath);
  const roster=[me.concat(mine.fingerprint)];
  for(const {card,peerPath,fingerprint} of structuredClone(peers)){
    check(card?.home===home && await checkCard(card,home,Date.now(),client.issuerFor(card)),'Invalid room profile');
    const [id]=route(card);
    check(self!==id && !pins.has(id),'Duplicate peer');
    const auth=await loadPinnedAuth(signerPath,peerPath,fingerprint);
    pins.set(id,{card,auth,peerPath,fingerprint});
    roster.push([...route(card),fingerprint]);
  }
  for(const i of [1,2,3])check(new Set(roster.map(row=>row[i])).size===roster.length,'Duplicate room key');
  roster.sort(([a],[b])=>a<b?-1:1);
  const ids=roster.map(row=>row[0]);
  const revision=requireRevision?(await client.call('room.list')).rooms.find(r=>r.id===room)?.membershipRevision:null;
  check(!requireRevision || (Number.isSafeInteger(revision)&&revision>=0),'Room revision unavailable');
  const digest=createHash('sha384').update(encode([roomSuite,home,room,owner,kind,roster,...(requireRevision?[revision]:[])])).digest('base64url');
  const rooms=active.get(client)??new Map();
  active.set(client,rooms);
  const deadline=Date.now()+timeoutMs;
  let epoch,secret,expires,timer,closed=false,sent=0;
  const seen=new Set(),highest=new Map(),batches=new WeakMap();
  const incoming=new Map();
  let store,outgoing=null,busy=false;
  function checkpoint(){
    if(!store)return;
    live();
    try{
      store.save({epoch,expires,sent,secret:secret.toString('base64url'),seen:[...seen],
        highest:[...highest],outgoing,incoming:[...incoming]});
    }catch(e){close();throw e;}
  }
  function forget(){
    if(closed)return;
    try{store?.save({retired:true});}finally{close();}
  }
  function close(){
    closed=true;
    clearTimeout(timer);
    secret?.fill(0);
    seen.clear();highest.clear();incoming.clear();outgoing=null;
    store?.close();
    if(rooms.get(room)===close)rooms.delete(room);
  }
  function live(){
    if(closed || Date.now()>=(expires??deadline) || !matches(me,local())){
      forget();
      throw new Error('Secure room expired or closed');
    }
  }
  async function membership(){
    live();
    const listing=await client.call('room.list');
    const target=listing.rooms.find(r=>r.id===room);
    if(!target || (requireRevision && target.membershipRevision!==revision) || target.owner!==owner || target.kind!==kind ||
      JSON.stringify([...target.members].sort())!==JSON.stringify(ids)){
      forget();
      throw new Error('Secure room membership changed or unauthorized. Establish a fresh epoch');
    }
    live();
  }
  // Authenticate the checkpoint before disturbing any other active session.
  if(durable){
    const binding=['agentnet-native-room-state/1',home,client.info?.canonicalUrl??client.url,
      client.info?.accountAuthority?.issuer??null,self,digest];
    store=openStore(durable,binding,resume===undefined);
  }

  async function setup(){
    const sessions=new Map();
    const recipients=self===owner?[...pins.keys()]:[owner];
    try{
      await membership();
      const results=await Promise.allSettled(recipients.map(async id=>{
        const {card,peerPath,fingerprint}=pins.get(id);
        const session=await connectSecureThread(client,card,{thread_id:setupId,initiator:self===owner,
          signer,signerPath,peerPath,fingerprint,timeoutMs});
        sessions.set(id,session);
        check(!session.pending,'Room setup requires ephemeral direct sessions');
        if(self===owner)await control(client,id,session,'ready',digest,deadline);
      }));
      const failed=results.find(x=>x.status==='rejected');
      if(failed)throw failed.reason;
      await membership();
      if(self===owner){
        epoch=randomUUID();
        secret=randomBytes(32);
        expires=Date.now()+lifetime;
        const packet={suite:roomSuite,label:'epoch',roster:digest,epoch,expires,key:secret.toString('base64url')};
        const delivered=await Promise.allSettled([...sessions.values()].map(session=>session.send(packet)));
        const error=delivered.find(x=>x.status==='rejected');
        if(error)throw error.reason;
      }else{
        const session=sessions.get(owner);
        await session.send({suite:roomSuite,label:'ready',roster:digest});
        const pkt=await control(client,owner,session,'epoch',digest,deadline);
        check(isUuid(pkt.epoch) && Number.isSafeInteger(pkt.expires) && pkt.expires>Date.now() &&
          pkt.expires<=Date.now()+lifetime+15000,'Invalid room epoch');
        epoch=pkt.epoch;
        expires=pkt.expires;
        secret=decode(pkt.key,32);
      }
      await membership();
    }finally{for(const s of sessions.values())s.close();}
  }
  try{
    if(resume!==undefined){
      const state=store.load();
      check(!state.retired && state.epoch===resume,'Wrong or retired secure room epoch');
      ({epoch,expires,sent,outgoing}=state);
      check(Number.isSafeInteger(expires) && expires<=Date.now()+lifetime+15000 &&
        Number.isSafeInteger(sent) && sent>=0 && sent<=limit,'Invalid room checkpoint');
      live();
      secret=decode(state.secret,32);
      for(const tag of state.seen)seen.add(tag);
      for(const [sender,n] of state.highest)highest.set(sender,n);
      for(const [id,row] of state.incoming)incoming.set(id,row);
      await membership();
    }else{
      await setup();
      checkpoint();
    }
    live();
    rooms.get(room)?.();
    rooms.set(room,close);
    timer=setTimeout(()=>{
      try{forget();}catch{console.warn('Could not retire encrypted room checkpoint');}
    },Math.max(1,expires-Date.now()));
    timer.unref();
  }catch(e){close();throw e;}

  function header(sender,recipient,thread_id,reply,seq,at,iv){
    return [roomSuite,digest,epoch,expires,sender,recipient,thread_id,reply,seq,at,iv];
  }
  function derive(aad){
    live();
    return Buffer.from(hkdfSync('sha384',secret,Buffer.from(epoch),encode(aad),32));
  }
  async function prepare(content,{thread_id=epoch,reply_to=null}={}){
    check(!outgoing,'Retry the pending room batch before preparing another');
    check(kind==='group'||self===owner,'Only the owner may publish to this channel');
    check(isUuid(thread_id) && validThread(thread_id,reply_to));
    await membership();
    const plain=encode(content);
    try{
      check(plain.length<=maxBodyBytes && sent<limit,'Room payload or epoch limit exceeded');
      const seq=++sent,at=Date.now();
      const envelopes=[];
      for(const [recipient,{card,auth}] of pins){
        const nonce=randomBytes(12),iv=nonce.toString('base64url');
        const aad=header(self,recipient,thread_id,reply_to,seq,at,iv);
        const key=derive(aad);
        let data;
        try{
          const cipher=createCipheriv('aes-256-gcm',key,nonce);
          cipher.setAAD(encode(aad));
          data=Buffer.concat([cipher.update(plain),cipher.final(),cipher.getAuthTag()]).toString('base64url');
        }finally{key.fill(0);}
        const terms=[...aad,data],signature=await sign(signer,terms);
        const frame={suite:roomSuite,epoch,seq,at,iv,data,signature,pqSignature:auth.sign(terms,signature)};
        envelopes.push(await client.prepare(structuredClone(card),'text',frame,room,null,null,{thread_id,reply_to}));
      }
      live();
      const snapshot=JSON.stringify(envelopes);
      batches.set(envelopes,snapshot);
      if(store){outgoing=snapshot;checkpoint();}
      return envelopes;
    }finally{plain.fill(0);}
  }
  async function transmit(batch){
    const snapshot=batches.get(batch);
    check(snapshot && (!store || outgoing===snapshot) && JSON.stringify(batch)===snapshot,'Expected an unchanged room batch');
    await membership();
    const results=await Promise.allSettled(JSON.parse(snapshot).map(async envelope=>{
      const receipt=requireRevision
        ?await client.call('room.sendAtRevision',{...envelope,roomRevision:revision})
        :await client.call('send',envelope);
      check(!requireRevision || receipt.roomRevision===revision,'Missing revision receipt');
      check(receipt.id===envelope.id && receipt.state==='ready','Room delivery refused');
      return receipt;
    }));
    const failed=results.find(r=>r.status==='rejected');
    if(failed)throw failed.reason;
    if(store){outgoing=null;checkpoint();}
    return results.map(r=>r.value);
  }
  async function open(message){
    const m=structuredClone(message);
    await membership();
    check(!requireRevision || m?.roomRevision===revision,'Room revision mismatch');
    const peer=pins.get(m?.sender);
    check(peer && m.room===room && m.recipient===self && m.kind==='text' &&
      (kind==='group'||m.sender===owner) && isUuid(m.thread_id) && validThread(m.thread_id,m.reply_to) &&
      m.senderCard?.home===home && matches(route(peer.card),route(m.senderCard)));
    const frame=await client.open(m);
    check(frame?.suite===roomSuite && frame.epoch===epoch && Object.keys(frame).length===8,'Invalid room epoch or suite');
    const {seq,at,iv,data,signature,pqSignature}=frame;
    check(Number.isSafeInteger(seq) && seq>=1 && seq<=limit && Number.isSafeInteger(at) &&
      at>=expires-lifetime-15000 && at<expires && at<=Date.now()+15000);
    const nonce=decode(iv,12),raw=decode(data,17,maxBodyBytes+16);
    const aad=header(m.sender,self,m.thread_id,m.reply_to??null,seq,at,iv);
    const terms=[...aad,data];
    check(await verify(route(peer.card)[1],signature,terms) && peer.auth.verify(terms,signature,pqSignature),
      'Invalid secure room signature');
    live();
    const tag=m.sender+'.'+seq;
    const high=highest.get(m.sender)??0;
    check(!seen.has(tag) && seq>high-replayWindow && seq<=high+replayWindow,'Replay or sequence outside secure room window');
    check(!store || (incoming.size<64 && !incoming.has(m.id)),'Process pending room messages first');
    const key=derive(aad);
    try{
      const decipher=createDecipheriv('aes-256-gcm',key,nonce);
      decipher.setAAD(encode(aad));
      decipher.setAuthTag(raw.subarray(-16));
      const plain=Buffer.concat([decipher.update(raw.subarray(0,-16)),decipher.final()]);
      try{
        const result=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(plain));
        if(seq>high){
          highest.set(m.sender,seq);
          for(let n=high+1;n<=seq;n++)seen.delete(m.sender+'.'+(n-replayWindow));
        }
        seen.add(tag);
        if(store){
          incoming.set(m.id,{id:m.id,sender:m.sender,thread_id:m.thread_id,reply_to:m.reply_to??null,
            content:structuredClone(result)});
          checkpoint();
        }
        return result;
      }finally{plain.fill(0);}
    }finally{key.fill(0);}
  }
  async function changeMembership(action,member){
    check((action==='leave' && self!==owner && member===undefined) ||
      (self===owner && ((action==='remove' && pins.has(member)) ||
        (action==='invite' && isAgent(member) && member!==self && !pins.has(member)))),'Unauthorized room membership change');
    await membership();
    // Invalidate prepared deliveries before the administrative request, even on ambiguous failure.
    forget();
    return client.call('room.'+action,{id:room,member});
  }
  // A durable mutation must finish committing locally before another one starts.
  const guard=fn=>!store?fn:async(...args)=>{
    live();
    check(!busy,'Room recovery operation already in progress');
    busy=true;
    try{return await fn(...args);}finally{busy=false;}
  };
  const recovery=store?{
    forget,
    pending:guard(async()=>{
      await membership();
      const batch=outgoing?JSON.parse(outgoing):null;
      if(batch)batches.set(batch,outgoing);
      return {outgoing:batch,incoming:structuredClone([...incoming.values()])};
    }),
    ack:guard(async id=>{
      check(incoming.has(id),'No pending room delivery');
      await membership();
      const reply=await client.call('ack',{id});
      check(reply.id===id && reply.acknowledged===true,'Invalid room acknowledgement');
      incoming.delete(id);
      checkpoint();
      return reply;
    })
  }:{};
  return Object.freeze({room,owner,kind,epoch,membershipRevision:revision,expires,close,...recovery,
    prepare:guard(prepare),transmit:guard(transmit),open:guard(open),changeMembership:guard(changeMembership),
    send:guard(async(content,opts)=>transmit(await prepare(content,opts)))});
}
