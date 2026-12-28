// Shared wire, authentication, sequence and ratchet logic for Node and private browser clients.
import {base64,bytes as fromBase64,encodeText,decodeText,agentId,checkCard,isUuid,sign,validThread,verify} from '../lib/protocol.mjs';
import {requestPinnedMessage,offerQuantumMessage,encryptQuantumMessage,confirmQuantumMessage,
  verifyQuantumConfirmation,quantumFrames,strictSuite} from './pq-message.mjs';

export const threadSuite='agentnet-pq-thread/1';
export const maxBodyBytes=1024;
export const replayWindow=32;
const maxMessages=1024, lifetime=600000;
const trackedProfile='agentnet-tracked/1',receiptProfile='agentnet-processed/1';
const encode=x=>encodeText(JSON.stringify(x));
const requireValue=(ok,reason='Invalid secure thread message')=>{if(!ok)throw new Error(reason);};
function decode(s,min,max){
  requireValue(typeof s==='string' && s.length<=Math.ceil(max*4/3));
  const b=fromBase64(s);
  requireValue(b.length>=min && b.length<=max && base64(b)===s);
  return b;
}
const endpoint=(id,node,signer,box)=>[id,node,signer,box];
const route=card=>endpoint(agentId(card.pub),card.home,card.authority?.signer??card.pub,card.box);
const same=(a,b)=>a.every((x,i)=>b[i]===x);
const contextAuth=(auth,context)=>({
  sign:(terms,sig)=>auth.sign([...context,'setup',terms],sig),
  verify:(terms,sig,pq)=>auth.verify([...context,'setup',terms],sig,pq)
});
async function deliver(client,envelope){
  const result=await client.call('send',envelope);
  requireValue(result.id===envelope.id && ['ready','queued','forwarded'].includes(result.state),'Delivery refused');
  return result;
}

// Keep both directions separate. A skipped key is retained only within the receive window.
function step(chain,platform){
  const derive=label=>platform.hmac(chain,encodeText(label));
  const bytes=derive('agentnet-pq-thread/1/message');
  const key=new Uint8Array(bytes.subarray(0,32));
  bytes.fill(0);
  return {key,next:derive('agentnet-pq-thread/1/next')};
}
function session({platform,client,identity,auth,peer,fingerprint,context,initiator,secret,sessionId,expires,store,restored,retainHistory}){
  const [,thread_id,a,b]=context;
  const tx=initiator?0:1,rx=1-tx;
  const local=initiator?a:b,remote=initiator?b:a;
  const base=[...context,sessionId,expires];
  const derive=direction=>platform.derive(secret,encodeText(sessionId),encode([...base,direction]));
  let sending=restored?decode(restored.sending,48,48):derive(tx);
  let receiving=restored?decode(restored.receiving,48,48):derive(rx);
  let sent=restored?.sent??0,high=restored?.high??0,closed=false;
  const skipped=new Map((restored?.skipped??[]).map(([n,k])=>[n,decode(k,32,32)]));
  const prepared=new WeakMap(),outgoing=new Map(restored?.outgoing),incoming=new Map(restored?.incoming);
  const history=restored?.history??[];
  const tickets=new Map(restored?.tickets),answers=new Map(restored?.answers),confirming=new Set();
  function remember(direction,id,content,reply_to){
    if(!store || !retainHistory)return;
    history.push({direction,id,content,reply_to});
    if(history.length>64)history.shift();
  }
  function checkpoint(){
    if(!store)return;
    try{
      store.save({expires,sent,high,tickets:[...tickets],answers:[...answers],sending:base64(sending),receiving:base64(receiving),
        skipped:[...skipped].map(([n,k])=>[n,base64(k)]),outgoing:[...outgoing],incoming:[...incoming],history});
    }catch(e){close();throw e;}
  }
  function close(){
    closed=true;
    clearTimeout(timer);
    sending.fill(0);receiving.fill(0);
    for(const key of skipped.values())key.fill(0);
    tickets.clear();answers.clear();confirming.clear();
    skipped.clear();incoming.clear();outgoing.clear();history.length=0;
    store?.close();
  }
  function retire(){
    if(closed)return;
    try{store?.save({expired:true});}finally{close();}
  }
  const timer=setTimeout(()=>{
    try{retire();}catch{console.warn('Could not retire encrypted thread checkpoint on disk');}
  },Math.max(1,expires-Date.now()));
  timer.unref?.();
  if(!restored)checkpoint();
  function live(){
    if(!closed && Date.now()>=expires)retire();
    requireValue(!closed,'Secure thread expired or closed');
    const own=client.card??client.successorCard;
    requireValue(same(local,own?route(own):endpoint(client.id,client.node,identity.pub,identity.box)),
      'Local key changed. Establish a new thread session');
  }
  function header(direction,seq,at,reply,iv){
    return [...base,'data',direction,seq,at,reply,iv];
  }
  const prepare=(content,options)=>prepareFrame(content,options);
  async function prepareFrame(content,{reply_to=null}={},tracking=null){
    live();
    requireValue(validThread(thread_id,reply_to) && sent<maxMessages,'Invalid reply or exhausted secure thread');
    requireValue(!store || outgoing.size<64,'Transmit pending deliveries before preparing more');
    const bytes=encode(content);
    requireValue(bytes.length>=1 && bytes.length<=maxBodyBytes,'Secure content requires 1 to 1024 JSON bytes');
    const historyValue=retainHistory?JSON.parse(decodeText(bytes)):null;
    const nonce=platform.randomBytes(12),iv=base64(nonce),at=Date.now();
    const {key,next}=step(sending,platform);
    sending.fill(0);sending=next;
    const seq=++sent;
    // Reserve before any asynchronous work, even if the outer envelope fails.
    checkpoint();
    const aad=header(tx,seq,at,reply_to,iv);
    let data;
    try{
      data=base64(platform.encrypt(key,nonce,encode(aad),bytes));
    }finally{key.fill(0);bytes.fill(0);}
    const transcript=[...aad,data];
    const signature=await sign(identity,transcript);
    const frame={suite:threadSuite,session:sessionId,seq,at,iv,data,signature,pqSignature:auth.sign(transcript,signature)};
    live();
    const envelope=await client.prepare(structuredClone(peer),'text',frame,null,null,null,{thread_id,reply_to});
    live();
    const frozen=JSON.stringify(envelope);
    prepared.set(envelope,frozen);
    if(store){
      requireValue(outgoing.size<64,'Outbox full');
      if(tracking==='request'){
        requireValue(tickets.size<64,'Receipt backlog full');
        tickets.set(envelope.id,content.token);
      }
      if(tracking==='answer'){
        requireValue(incoming.get(reply_to)?.tracked,'Message no longer pending');
        answers.set(reply_to,frozen);
      }
      outgoing.set(envelope.id,frozen);
      remember('prepared',envelope.id,historyValue,reply_to);
      checkpoint();
    }
    return envelope;
  }
  const open=(message,validateContent)=>openFrame(message,validateContent);
  async function openFrame(message,validateContent,reader=null){
    live();
    message=structuredClone(message);
    requireValue(message?.kind==='text' && message.room==null && message.thread_id===thread_id &&
      validThread(thread_id,message.reply_to) && message.sender===remote[0] && message.recipient===local[0] &&
      message.senderCard && same(remote,route(message.senderCard)));
    const body=await client.open(message);
    requireValue(body?.suite===threadSuite && body.session===sessionId && Object.keys(body).length===8);
    const {seq,at,iv,data,signature,pqSignature}=body;
    requireValue(Number.isSafeInteger(seq) && seq>=1 && seq<=maxMessages &&
      Number.isSafeInteger(at) && at>=expires-lifetime-15000 && at<expires && at<=Date.now()+15000);
    const raw=decode(data,17,maxBodyBytes+16),nonce=decode(iv,12,12);
    const aad=header(rx,seq,at,message.reply_to??null,iv);
    const transcript=[...aad,data];
    requireValue(await verify(remote[2],signature,transcript) && auth.verify(transcript,signature,pqSignature),
      'Invalid secure thread signature');
    // No awaits between the window check, AEAD verification and commit.
    live();
    requireValue(seq<=high+replayWindow && (seq>high || skipped.has(seq)),'Replay or sequence outside receive window');
    requireValue(!store || (incoming.size<64 && !incoming.has(message.id)),'Acknowledge pending messages first');
    let chain=new Uint8Array(receiving),key=skipped.get(seq);
    const pending=new Map();
    try{
      for(let n=high+1;n<=seq;n++){
        const item=step(chain,platform);
        chain.fill(0);chain=item.next;key=item.key;
        if(n!==seq)pending.set(n,key);
      }
      const plain=platform.decrypt(key,nonce,encode(aad),raw);
      let value;
      try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(plain));}
      finally{plain.fill(0);}
      // Determine the protected type inside the authenticated frame, before consuming its sequence.
      const tracking=value?.profile===trackedProfile?'request':value?.profile===receiptProfile?'answer':null;
      if(reader==='request')requireValue(tracking==='request','Unexpected tracked message');
      if(reader==='answer')requireValue(tracking==='answer','Unexpected processing receipt');
      if(tracking){
        requireValue(store && reader,'Use durable openDelivery for protected tracking profiles');
        if(tracking==='request'){
          requireValue(message.reply_to==null && Object.keys(value).length===3 && Object.hasOwn(value,'content'),
            'Unexpected tracked message');
          decode(value.token,32,32);
        }else{
          const ref=message.reply_to;
          requireValue(tickets.has(ref) && Object.keys(value).length===2 && value.token===tickets.get(ref) &&
            ![...incoming.values()].some(r=>r.verifiedFor===ref),'Unexpected processing receipt');
        }
      }
      if(validateContent!==undefined){
        requireValue(typeof validateContent==='function' && validateContent(structuredClone(value))===true,
          'Invalid protected content');
        live();
      }
      if(seq>high){
        receiving.fill(0);receiving=chain;chain=null;
        high=seq;
        for(const [n,k] of pending)skipped.set(n,k);
        pending.clear();
        for(const [n,k] of skipped)if(n<=high-replayWindow){k.fill(0);skipped.delete(n);}
      }else skipped.delete(seq);
      if(store){
        const content=structuredClone(value);
        incoming.set(message.id,{id:message.id,seq,reply_to:message.reply_to??null,content,
          ...(tracking==='request'?{tracked:true}:tracking==='answer'?{verifiedFor:message.reply_to}:{})});
        remember('received',message.id,content,message.reply_to??null);
        checkpoint();
      }
      if(reader==='auto'){
        if(tracking==='answer')return {kind:'receipt',id:message.id,delivery:message.reply_to};
        return {kind:tracking??'message',id:message.id,content:tracking?value.content:value};
      }
      return value;
    }finally{
      chain?.fill(0);
      if(!skipped.has(seq))key?.fill(0);
      for(const k of pending.values())k.fill(0);
    }
  }
  async function transmit(envelope){
    live();
    // Retries must reuse the exact prepared ciphertext, ID and thread context.
    const saved=prepared.get(envelope);
    requireValue(saved && JSON.stringify(envelope)===saved,'Expected an unchanged envelope from this session');
    requireValue(peer.expires>Date.now(),'Expired recipient card. Rediscover the peer before transmitting');
    const result=await deliver(client,JSON.parse(saved));
    if(store && !closed && result.state!=='queued' && outgoing.delete(result.id))checkpoint();
    return result;
  }
  async function acknowledge(id,answerId){
    live();
    const item=incoming.get(id);
    requireValue(item,'No verified pending message');
    // A generic transport ACK must never erase outstanding tracked work or its saved answer.
    if(item.tracked){
      const saved=answers.get(id);
      requireValue(saved && confirming.has(id) && JSON.parse(saved).id===answerId && !outgoing.has(answerId),
        'Use confirmProcessed or retryProcessed for tracked delivery');
    }
    const receipt=await client.call('ack',{id});
    requireValue(receipt?.acknowledged===true && receipt.id===id,'Invalid acknowledgement');
    live();
    const verified=incoming.get(id)?.verifiedFor;
    if(verified){tickets.delete(verified);outgoing.delete(verified);}
    answers.delete(id);
    incoming.delete(id);checkpoint();
    return receipt;
  }
  const recovery=store?{
    pending(){
      live();
      return {incoming:structuredClone([...incoming.values()]),outgoing:[...outgoing.values()].map(saved=>{
        const envelope=JSON.parse(saved);
        prepared.set(envelope,saved);
        return envelope;
      })};
    },
    // Only an explicit application call after successful processing can issue a receipt.
    trackedPending(){
      live();
      // A prepared answer is pending delivery, not a second application job.
      const receipts=[...answers].map(([delivery,saved])=>({id:JSON.parse(saved).id,delivery}));
      return {awaiting:[...tickets.keys()],received:[...incoming.values()].filter(m=>m.tracked && !answers.has(m.id))
        .map(m=>({id:m.id,content:structuredClone(m.content.content)})),
        ...(receipts.length?{receipts}:{}),
        verified:[...incoming.values()].filter(m=>m.verifiedFor).map(m=>({id:m.id,delivery:m.verifiedFor}))};
    },
    async retryProcessed(delivery){
      live();
      requireValue(answers.has(delivery),'No prepared processing receipt');
      return recovery.confirmProcessed(delivery);
    },
    async prepareTracked(content){
      live();
      requireValue(tickets.size<64 && content!==undefined,'Invalid content or receipt backlog full');
      const token=base64(platform.randomBytes(32));
      return prepareFrame({profile:trackedProfile,token,content},{},'request');
    },
    async openDelivery(message){
      return openFrame(message,undefined,'auto');
    },
    async openTracked(message){
      const m=structuredClone(message);
      requireValue(m?.reply_to==null,'Unexpected tracked reply');
      const value=await openFrame(m,undefined,'request');
      return {id:m.id,content:value.content};
    },
    async confirmProcessed(id){
      live();
      const item=incoming.get(id);
      requireValue(item?.tracked && !confirming.has(id),'Expected an unconfirmed tracked message');
      confirming.add(id);
      try{
        let envelope;
        if(answers.has(id)){
          const saved=answers.get(id);
          envelope=JSON.parse(saved);
          prepared.set(envelope,saved);
        }else{
          envelope=await prepareFrame({profile:receiptProfile,token:item.content.token},{reply_to:id},'answer');
        }
        const receipt=await transmit(envelope);
        if(receipt.state!=='queued')await acknowledge(id,receipt.id);
        return receipt;
      }finally{confirming.delete(id);}
    },
    async verifyProcessed(message){
      const m=structuredClone(message);
      await openFrame(m,undefined,'answer');
      return {id:m.id,delivery:m.reply_to};
    },
    history(){live();return structuredClone(history);},
    forget(){
      live();
      retire();
    },
    async ack(id){return acknowledge(id);},
  }:{};
  const endpointBinding=JSON.stringify([local,auth.localFingerprint,remote,fingerprint]);
  return Object.freeze({thread_id,sessionId,expires,endpointBinding,prepare,transmit,open,close,...recovery,
    async send(content,options){return transmit(await prepare(content,options));}});
}

// Both sides supply a previously authenticated peer card and independently pinned ML-DSA key.
export async function connectThread(platform,client,peerCard,{thread_id,initiator,signer=client.identity,
  signerPath,peerPath,fingerprint,timeoutMs=65000,durable,resume,retainHistory=false}){
  requireValue(typeof initiator==='boolean' && isUuid(thread_id) && Number.isSafeInteger(timeoutMs) &&
    timeoutMs>=1000 && timeoutMs<=90000 && signer?.pub,'Invalid session configuration');
  const peer=structuredClone(peerCard);
  requireValue(await checkCard(peer,peer.home,Date.now(),client.issuerFor(peer)),'Invalid peer profile');
  const own=client.card??client.successorCard;
  const local=own?route(own):endpoint(client.id,client.node,signer.pub,client.identity.box);
  const remote=route(peer);
  requireValue(local[0]!==remote[0] && local[2]!==remote[2] && local[2]===signer.pub &&
    (own?local[0]===client.id:agentId(signer.pub)===client.id && signer.box===client.identity.box),'Invalid thread endpoints');
  const context=[threadSuite,thread_id,...(initiator?[local,remote]:[remote,local])];
  const auth=await platform.loadPinnedAuth(signerPath,peerPath,fingerprint);
  requireValue(typeof retainHistory==='boolean' && (!retainHistory || durable) &&
    (resume===undefined || (isUuid(resume) && durable)),'Invalid recovery settings');
  const openState=async (sessionId,create)=>{
    if(!durable)return;
    return platform.openStore(durable,[context,initiator,sessionId,auth.localFingerprint,fingerprint,retainHistory],create);
  };
  if(resume!==undefined){
    const store=await openState(resume,false);
    try{
      const restored=store.load();
      const {expires}=restored;
      if(Number.isSafeInteger(expires) && expires<=Date.now())store.save({expired:true});
      requireValue(Number.isSafeInteger(expires) && Date.now()<expires && expires<=Date.now()+lifetime+15000,
        'Expired secure thread checkpoint');
      return session({platform,client,identity:signer,auth,peer,fingerprint,context,initiator,sessionId:resume,expires,store,restored,retainHistory});
    }catch(e){store.close();throw e;}
  }
  const setup=contextAuth(auth,context);
  const participant={identity:signer,id:agentId(signer.pub)};
  const deadline=Date.now()+timeoutMs;
  const checkTime=()=>requireValue(Date.now()<deadline,'Secure thread negotiation timed out');
  async function send(body){
    for(const frame of quantumFrames(body)){
      checkTime();
      const envelope=await client.prepare(peer,'text',{profile:threadSuite,frame},null,null,null,{thread_id});
      const receipt=await deliver(client,envelope);
      if(receipt.state==='queued')await client.call('relay');
    }
  }
  async function read(type,challenge){
    while(Date.now()<deadline){
      const {messages}=await client.inbox({from:remote[0],kinds:['text'],thread_id,waitMs:700});
      const parts=[];
      for(const m of messages){
        if(m.thread_id!==thread_id || m.sender!==remote[0] || m.recipient!==local[0] || m.room!=null ||
           m.reply_to!=null || !m.senderCard || !same(remote,route(m.senderCard)))continue;
        const packet=await client.open(m);
        const f=packet?.frame;
        if(packet?.profile!==threadSuite || f?.suite!==strictSuite || !isUuid(f.challenge) ||
           (challenge && challenge!==f.challenge))continue;
        if(f.type===type || f.type===type+'-signature')parts.push({id:m.id,f});
      }
      const main=parts.find(x=>x.f.type===type);
      const split=['payload','offer'].includes(type);
      const detached=parts.find(x=>x.f.type===type+'-signature' && x.f.challenge===main?.f.challenge);
      if(main && (!split || detached)){
        checkTime();
        return {body:split?{...main.f,pqSignature:detached.f.pqSignature}:main.f,
          async ack(){for(const item of split?[main,detached]:[main])await client.call('ack',{id:item.id});}};
      }
      await new Promise(resolve=>setTimeout(resolve,160));
    }
    throw new Error('Secure thread negotiation timed out');
  }
  let secret,request,payload;
  try{
    if(initiator){
      request=await requestPinnedMessage(participant,remote[2],setup);
      await send(request);
      const offer=await read('offer',request.challenge);
      secret=platform.randomBytes(32);
      payload=await encryptQuantumMessage(participant,remote[2],request,offer.body,base64(secret),setup);
      await offer.ack();
      await send(payload);
      const answer=await read('received',request.challenge);
      requireValue(await verifyQuantumConfirmation(participant,remote[2],payload,answer.body,setup),'Invalid key receipt');
      await answer.ack();
    }else{
      const start=await read('request');
      request=start.body;
      const offered=await offerQuantumMessage(participant,remote[2],request,setup);
      await start.ack();
      await send(offered.offer);
      const frame=await read('payload',request.challenge);
      payload=frame.body;
      secret=decode(await offered.open(payload),32,32);
      await frame.ack();
      await send(await confirmQuantumMessage(participant,remote[2],payload,setup));
    }
    checkTime();
    requireValue(Date.now()<request.expires,'Expired setup');
    return session({platform,client,identity:signer,auth,peer,fingerprint,context,initiator,secret,sessionId:request.challenge,
      expires:request.expires-120000+lifetime,store:await openState(request.challenge,true),retainHistory});
  }finally{secret?.fill(0);}
}
