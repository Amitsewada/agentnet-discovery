// One transfer per dedicated direct thread. All metadata travels inside authenticated frames.
import {createHash,randomUUID} from 'node:crypto';
import {isUuid,validThread} from '../lib/protocol.mjs';
import {replayWindow} from './pq-thread.mjs';

const format='agentnet-pq-attachment/1', receiptFormat=format+'/received';
const partBytes=512;
export const maxSecureAttachmentBytes=partBytes*Math.min(replayWindow,32);
const count=size=>Math.max(1,Math.ceil(size/partBytes));
const hash=data=>createHash('sha384').update(data).digest('base64url');
const safeName=name=>typeof name==='string' && /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,95}$/.test(name) &&
  !/[. ]$/.test(name) && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]) *(?:\.|$)/i.test(name);
const matches=(a,b)=>a.transfer===b.transfer && a.name===b.name && a.size===b.size && a.sha384===b.sha384;
function requireValue(ok,message='Invalid secure attachment'){
  if(!ok)throw new Error(message);
}
function decode(value,size){
  requireValue(typeof value==='string' && value.length===Math.ceil(4*size/3));
  const bytes=Buffer.from(value,'base64url');
  requireValue(bytes.length===size && bytes.toString('base64url')===value,'Noncanonical secure attachment');
  return bytes;
}
async function acknowledge(client,session,id){
  const result=session.ack ? await session.ack(id) : await client.call('ack',{id});
  requireValue(result.id===id && result.acknowledged===true,'Attachment acknowledgment failed');
}

// Retry transmit() on this same object, including after an ambiguous network failure.
export async function prepareSecureAttachment(session,name,bytes){
  requireValue(safeName(name),'Unsafe attachment display name');
  requireValue(bytes instanceof Uint8Array && bytes.byteLength<=maxSecureAttachmentBytes,'Attachment exceeds 16 KiB or is not bytes');
  const data=Buffer.from(bytes),messages=[];
  const meta={transfer:randomUUID(),name,size:data.length,sha384:hash(data)};
  try{
    for(let index=0;index<count(data.length);index++){
      const chunk=data.subarray(index*partBytes,(index+1)*partBytes);
      messages.push(await session.prepare({format,...meta,index,data:chunk.toString('base64url')}));
    }
  }finally{data.fill(0);}
  return Object.freeze({
    transfer:meta.transfer,
    ids:Object.freeze(messages.map(m=>m.id)),
    async transmit(){
      const receipts=[];
      for(const m of messages)receipts.push(await session.transmit(m));
      return receipts;
    },
    // Verify the recipient's dual-signed receipt before acknowledging it in the sender's inbox.
    async verifyReceipt(message){
      const m=structuredClone(message);
      requireValue(m?.reply_to===messages[0].id,'Receipt references another attachment');
      const valid=body=>{
        requireValue(body?.format===receiptFormat && Object.keys(body).length===5 && matches(meta,body),
          'Attachment receipt mismatch');
        return true;
      };
      valid(await session.open(m,valid));
      return Object.freeze({id:m.id,...meta});
    }
  });
}

// Supply one live session and feed only its attachment deliveries. No automatic disk access.
export function secureAttachmentReceiver(client,session,{transfer}={}){
  requireValue(transfer===undefined || isUuid(transfer));
  let meta,sender,data,receipt,saved=false,busy=false,closed=false,acked=0;
  const ids=[],seen=new Set();
  function close(){
    data?.fill(0);
    data=null;
    closed=true;
  }
  const complete=()=>!!meta && seen.size===count(meta.size);
  function begin(){
    requireValue(!closed && !busy,'Attachment receiver closed or busy');
    busy=true;
  }
  function assemble(m,body,preview=false){
    requireValue(!closed && body?.format===format && Object.keys(body).length===7);
    const {transfer:id,name,size,sha384,index}=body;
    requireValue(isUuid(id) && (!transfer || transfer===id) && safeName(name) &&
      Number.isSafeInteger(size) && size>=0 && size<=maxSecureAttachmentBytes &&
      Number.isSafeInteger(index) && index>=0 && index<count(size));
    requireValue(!meta || (sender===m.sender && matches(meta,body)),'Conflicting attachment manifest');
    requireValue(ids[index]===undefined,'Duplicate attachment index');
    decode(sha384,48);
    const chunk=decode(body.data,Math.min(partBytes,size-index*partBytes));
    if(preview){
      try{
        if(seen.size+1===count(size)){
          const combined=data?Buffer.from(data):Buffer.alloc(size);
          try{
            chunk.copy(combined,index*partBytes);
            if(hash(combined)!==sha384){close();throw new Error('Attachment digest mismatch');}
          }finally{combined.fill(0);}
        }
        return true;
      }finally{chunk.fill(0);}
    }
    if(!meta){
      sender=m.sender;
      meta={transfer:id,name,size,sha384};
      data=Buffer.alloc(size);
    }
    chunk.copy(data,index*partBytes);
    chunk.fill(0);
    ids[index]=m.id;
    seen.add(m.id);
    if(!complete())return false;
    if(hash(data)!==sha384){close();throw new Error('Attachment digest mismatch');}
    return true;
  }
  function restorePending(){
    begin();
    try{
      requireValue(!meta && typeof session.pending==='function','A fresh receiver and durable session are required');
      const pending=session.pending().incoming;
      const waiting=new Set(pending.map(x=>x.id));
      // Retained history can fill in an already-acknowledged prefix after a partial ACK.
      const records=new Map(session.history().filter(x=>x.direction==='received').map(x=>[x.id,x]));
      for(const item of pending)records.set(item.id,item);
      for(const item of records.values()){
        if(item.content?.format!==format || (transfer && transfer!==item.content.transfer))continue;
        requireValue(item.reply_to==null && validThread(session.thread_id,item.id));
        assemble({id:item.id,sender:item.id.split('.')[0]},item.content);
      }
      while(acked<ids.length && ids[acked] && !waiting.has(ids[acked]))acked++;
      return {complete:complete(),received:seen.size,transfer:meta?.transfer};
    }catch(e){close();throw e;}
    finally{busy=false;}
  }
  return Object.freeze({
    close,restorePending,
    async accept(message){
      begin();
      try{
        requireValue(!complete(),'Attachment already complete');
        const m=structuredClone(message);
        requireValue(m?.recipient===client.id && m.reply_to==null && typeof m.id==='string' &&
          validThread(session.thread_id,m.id) && m.id.startsWith(m.sender+'.'));
        requireValue(!seen.has(m.id),'Repeated attachment delivery');
        const body=await session.open(m,x=>assemble(m,x,true));
        return assemble(m,body);
      }finally{busy=false;}
    },
    // The caller must commit idempotently by sender and transfer ID. Retrying after partial
    // ACK resumes at the first unconfirmed delivery without repeating a completed save.
    async commit(save){
      begin();
      try{
        requireValue(complete(),'Incomplete attachment');
        if(!saved){
          requireValue(typeof save==='function','Attachment consumer required');
          await save({...meta,sender,data:Buffer.from(data)});
          saved=true;
          data?.fill(0);
          data=null;
        }
        while(acked<ids.length){
          requireValue(!closed);
          await acknowledge(client,session,ids[acked]);
          acked++;
        }
        return {...meta,sender,acknowledged:acked};
      }finally{busy=false;}
    },
    async sendReceipt(){
      begin();
      try{
        requireValue(complete() && saved && acked===ids.length,'Commit attachment before sending a receipt');
        receipt??=await session.prepare({format:receiptFormat,...meta},{reply_to:ids[0]});
        requireValue(!closed);
        return await session.transmit(receipt);
      }finally{busy=false;}
    }
  });
}
