// One file per dedicated authenticated session. Each window reuses the existing
// attachment format, its bounded out-of-order handling and signed receipts.
import {createHash,randomUUID} from 'node:crypto';
import {openStore} from './pq-thread-store.mjs';
import {isUuid} from '../lib/protocol.mjs';
import {maxSecureAttachmentBytes as width,prepareSecureAttachment,secureAttachmentReceiver} from './pq-attachments.mjs';

export const maxLargeFileBytes=256*1024;
const profile='agentnet-large-file/1';
const manifestName='agentnet-large-file-v1.json';
const sha384=bytes=>createHash('sha384').update(bytes).digest('base64url');
const encode=value=>Buffer.from(JSON.stringify(value));
function check(ok,reason='Invalid large file manifest'){
  if(!ok)throw new Error(reason);
}
function validate(meta,session,limit){
  check(meta?.profile===profile && Object.keys(meta).length===6 && meta.session===session.sessionId &&
    isUuid(meta.transfer) && Number.isSafeInteger(meta.size) && meta.size>0 && meta.size<=limit &&
    typeof meta.sha384==='string' && /^[A-Za-z0-9_-]{64}$/.test(meta.sha384));
  check(typeof meta.name==='string' && /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,95}$/.test(meta.name) &&
    !/[. ]$/.test(meta.name) && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]) *(?:\.|$)/i.test(meta.name),
    'Unsafe display name');
}
const label=(m,i)=>'part-'+sha384(encode([profile,m.session,m.transfer,m.name,m.size,m.sha384,i]));
const length=(m,i)=>Math.min(width,m.size-i*width);
const count=m=>Math.ceil(m.size/width);
function flow(){
  let closed=false,busy=false;
  function live(){check(!closed,'Closed transfer');}
  return {
    live,close(){closed=true;},
    async run(fn){
      live();
      check(!busy,'Operation already in progress');
      busy=true;
      try{return await fn();}finally{busy=false;}
    }
  };
}

// read(offset, size) must return exactly that range from an approved immutable source.
// Only one window is read and prepared until its authenticated receipt is consumed.
export function largeFileSender(client,session,source){
  return sender(client,session,source,randomUUID(),0,createHash('sha384'));
}
const resumeProfile='agentnet-file-resume/1';
const sameFile=(a,b)=>['name','size','transfer','sha384'].every(k=>a[k]===b[k]);
const validOffset=(n,size)=>Number.isSafeInteger(n) && n>0 && n<size && n%width===0;

// The application must select the original immutable source and approved endpoint locally.
export async function resumeLargeFileSender(client,session,source,offer){
  const {name,size,transfer,sha384:expected,read,endpointBinding}=source;
  check(typeof endpointBinding==='string' && endpointBinding===session.endpointBinding,'File endpoint changed');
  const meta={profile,session:session.sessionId,transfer,name,size,sha384:expected};
  validate(meta,session,maxLargeFileBytes);
  check(typeof read==='function' && offer?.reply_to==null,'Invalid file resume request');
  const m=structuredClone(offer);
  const body=await session.open(m,b=>{
    check(b?.profile===resumeProfile && b.session===session.sessionId && sameFile(meta,b) &&
      Object.keys(b).length===8 && validOffset(b.offset,size) && typeof b.digest==='string' &&
      /^[A-Za-z0-9_-]{64}$/.test(b.digest),'Unexpected file resume offer');
    return true;
  });
  const hash=createHash('sha384');
  for(let at=0;at<body.offset;at+=width){
    const part=await read(at,width);
    check(part instanceof Uint8Array && part.byteLength===width,'Unexpected prefix length');
    hash.update(part);
  }
  check(hash.copy().digest('base64url')===body.digest,'File prefix changed');
  const ack=session.ack?await session.ack(m.id):await client.call('ack',{id:m.id});
  check(ack.acknowledged && ack.id===m.id,'Resume offer acknowledgement failed');
  return sender(client,session,{name,size,read,sha384:expected},transfer,body.offset/width,hash);
}

function sender(client,session,{name,size,sha384:expected,read},transfer,start,hash){
  const meta=Object.freeze({profile,session:session.sessionId,transfer,name,size,sha384:expected});
  validate(meta,session,maxLargeFileBytes);
  check(typeof read==='function','A bounded reader is required');
  const state=flow();
  let index=-1,window,verified;
  const complete=()=>index===count(meta);
  function close(){state.close();window=null;verified=null;}
  async function prepare(){
    if(index===-1)return prepareSecureAttachment(session,manifestName,encode(meta));
    const n=length(meta,index);
    const source=await read(index*width,n);
    state.live();
    check(source instanceof Uint8Array && source.byteLength===n,'Unexpected file read length');
    const bytes=Buffer.from(source);
    try{
      hash.update(bytes);
      if(index+1===count(meta))check(hash.digest('base64url')===expected,'File source changed');
      return await prepareSecureAttachment(session,label(meta,index),bytes);
    }catch(e){
      // A preparation failure can have consumed only part of a sequence range.
      close();
      throw e;
    }finally{bytes.fill(0);}
  }
  return Object.freeze({
    close,transfer:meta.transfer,
    transmit:()=>state.run(async()=>{
      check(!complete() && !verified,'Window already confirmed');
      if(!window)window=await prepare();
      state.live();
      const deliveries=await window.transmit();
      return {index,ids:window.ids,deliveries};
    }),
    confirm:message=>state.run(async()=>{
      check(window && !complete(),'No pending window');
      const m=structuredClone(message);
      if(!verified)verified=await window.verifyReceipt(m);
      check(m.id===verified.id,'Expected the previously verified receipt');
      const id=verified.id;
      const ack=session.ack?await session.ack(id):await client.call('ack',{id});
      check(ack.id===id && ack.acknowledged===true,'Receipt acknowledgement failed');
      state.live();
      index=index<0?start:index+1;
      verified=null;
      window=null;
      return {transfer:meta.transfer,receipt:id,confirmedBytes:Math.min(index*width,size),complete:complete()};
    })
  });
}

// Memory is capped at the receiver's policy limit plus a single attachment window.
// A progress receipt means staged bytes. Only the final receipt follows application commit.
export function largeFileReceiver(client,session,{maxBytes=maxLargeFileBytes,checkpoint,resumeTransfer}={}){
  check(Number.isSafeInteger(maxBytes) && maxBytes>0 && maxBytes<=maxLargeFileBytes,'Invalid receiver limit');
  const state=flow();
  let meta,data,sender,index=-1,last,db,restored,offer,timer;
  const resume=resumeTransfer!==undefined;
  check(!resume || (checkpoint && isUuid(resumeTransfer)),'Invalid resume configuration');
  let window=secureAttachmentReceiver(client,session);
  function close(){
    state.close();
    clearTimeout(timer);
    db?.close();
    restored=null;
    data?.fill(0);
    data=null;
    window?.close();
    last?.close();
  }
  if(checkpoint){
    check(typeof session.endpointBinding==='string' && session.expires>Date.now(),'Missing file endpoint binding');
    db=openStore(checkpoint,[resumeProfile,client.id,session.endpointBinding],!resume);
    try{
      if(resume){
        restored=db.load();
        check(restored?.meta?.transfer===resumeTransfer && restored.meta.session!==session.sessionId &&
          restored.meta.size<=maxBytes && validOffset(restored.offset,restored.meta.size),'Wrong or completed transfer');
        if(restored.until<=Date.now()){
          db.save({retired:true});
          throw new Error('Expired file checkpoint');
        }
      }
      timer=setTimeout(close,session.expires-Date.now());
      timer.unref();
    }catch(e){close();throw e;}
  }
  function ingest(part){
    if(index===-1){
      check(part.name===manifestName && part.size<=512,'Expected encrypted file manifest');
      const next=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(part.data));
      validate(next,session,maxBytes);
      if(restored)check(offer && restored.until>Date.now() && sameFile(next,restored.meta) && restored.sender===part.sender,
        'Unexpected resumed manifest');
      meta=next;
      sender=part.sender;
      data=Buffer.alloc(meta.size);
      if(restored){
        const prior=Buffer.from(restored.prefix,'base64url');
        try{
          check(prior.length===restored.offset && sha384(prior)===restored.digest,'Corrupt file checkpoint');
          prior.copy(data);
        }finally{prior.fill(0);}
      }
      return false;
    }
    check(part.sender===sender && part.name===label(meta,index) && part.size===length(meta,index),
      'Unexpected file window');
    part.data.copy(data,index*width);
    if(index+1!==count(meta)){
      if(db){
        const offset=(index+1)*width;
        const part=data.subarray(0,offset);
        db.save({meta,sender,offset,digest:sha384(part),prefix:part.toString('base64url'),until:Date.now()+600000});
      }
      return false;
    }
    check(sha384(data)===meta.sha384,'File integrity check failed');
    return true;
  }
  return Object.freeze({
    close,
    offerResume:()=>state.run(async()=>{
      check(restored && !meta && restored.until>Date.now(),'No resumable file');
      const {name,size,transfer,sha384}=restored.meta;
      offer??=await session.prepare({profile:resumeProfile,session:session.sessionId,name,size,transfer,sha384,
        offset:restored.offset,digest:restored.digest});
      return session.transmit(offer);
    }),
    accept:message=>state.run(async()=>{
      check(window,'File already delivered');
      return window.accept(message);
    }),
    commitWindow:save=>state.run(async()=>{
      check(window,'File already delivered');
      await window.commit(async part=>{
        let final;
        try{final=ingest(part);}catch(e){close();throw e;}
        finally{part.data.fill(0);}
        if(final){
          check(typeof save==='function','Final storage callback required');
          await save({...meta,sender,data:Buffer.from(data)});
          state.live();
          db?.save({retired:true});
          data.fill(0);
          data=null;
        }
      });
      state.live();
      const receipt=await window.sendReceipt();
      state.live();
      last?.close();
      last=window;
      index=index<0 && restored?restored.offset/width:index+1;
      restored=null;
      const complete=index===count(meta);
      window=complete?null:secureAttachmentReceiver(client,session);
      return {transfer:meta.transfer,receipt:receipt.id,stagedBytes:Math.min(index*width,meta.size),complete};
    }),
    resendReceipt:()=>state.run(async()=>{
      check(last,'No committed window');
      return last.sendReceipt();
    })
  });
}
