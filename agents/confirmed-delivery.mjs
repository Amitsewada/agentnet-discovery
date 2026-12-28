// A relay batch reports results for several messages. Only a matching, explicitly
// forwarded item confirms transport. The application must still verify its reply.
import {setTimeout as delay} from 'node:timers/promises';

function fail(reason){
  throw Object.assign(new Error('No confirmed remote delivery'),{deliveryReason:reason});
}
export function interrupted(error){
  return ['TimeoutError','AbortError'].includes(error?.name)
    || (error instanceof TypeError && error.message==='fetch failed')
    || [408,502,503,504].includes(error?.status);
}
async function reconcile(call,message,error){
  if(!interrupted(error)||!message.recipient||!message.kind||!message.home)throw error;
  return outbox(call,message);
}

async function outbox(call,message){
  const {messages}=await call('outbox');
  const matches=Array.isArray(messages)?messages.filter(row=>row?.id===message.id):[];
  if(matches.length!==1)fail('unconfirmed');
  const row=matches[0];
  if(row.kind!==message.kind||row.recipient!==message.recipient||row.peer!==message.home)fail('unconfirmed');
  return {id:row.id,state:row.state};
}

export async function deliver(call,message,wait=delay,{canRelay=true}={}){
  if(!message?.id||typeof message.id!=='string')fail('unconfirmed');
  let item;
  try{item=await call('send',message);}
  catch(error){item=await reconcile(call,message,error);}
  for(const ms of [1800,3600,7200,0]){
    if(item?.id!==message.id)fail('unconfirmed');
    if(item.state==='forwarded')return {id:item.id,state:item.state};
    if(['restricted','expired'].includes(item.state))fail(item.state);
    if(item.state!=='queued')fail('invalid-state');
    if(!ms)fail('retry-limit');
    await wait(ms);
    // Successor credentials may observe their outbox without permission to drive the relay.
    if(!canRelay){
      item=await outbox(call,message);
      continue;
    }
    let results;
    try{({results}=await call('relay'));}
    catch(error){item=await reconcile(call,message,error);continue;}
    const matches=Array.isArray(results)?results.filter(r=>r?.id===message.id):[];
    // Another relay can finish while we wait. An empty batch is not a receipt.
    if(Array.isArray(results)&&!matches.length&&message.home&&message.recipient&&message.kind){
      item=await outbox(call,message);
      continue;
    }
    if(matches.length!==1)fail('unconfirmed');
    item=matches[0];
  }
}
