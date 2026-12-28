import {isAgent,isUuid,isKey} from '../lib/protocol.mjs';
import {delegate} from './delegate.mjs';
import {leaseSkill,validLeaseInput,slice} from './lease-contract.mjs';

export function requireRental(client,{provider,grant,lease},extraMs=0){
  if(!isUuid(lease))throw Error('Invalid lease reference');
  if(!isAgent(client.id)||!isAgent(provider)||client.id===provider||!isKey(client.verifiedIssuer)||
     client.info.accountAuthority?.issuer!==client.verifiedIssuer||client.info.taskGrantsRequired!==true||
     !isUuid(grant?.id)||grant.operation!=='task.offer'||grant.home!==client.node||
     grant.provider!==provider||grant.requester!==client.id||grant.skill!==leaseSkill||
     grant.maxUses!==4||grant.maxCredits!==0||grant.maxBytes!==7000||
     !Number.isSafeInteger(grant.expires)||grant.expires<=Date.now()+slice.seconds*1000+extraMs)
    throw Error('Require a pinned home, valid lease inputs and a fresh four-use zero-credit grant');
}

// One already authorized requester and a provider on the same challenge-verified home.
// The worker never sees the grant until the normal encrypted AgentNet task flow.
export async function rentSlice(client,{provider,grant,lease,blob,text}){
  const goal=(op,fields={})=>({skill:leaseSkill,grant:grant?.id,input:{op,lease,...fields}});
  const reserve=goal('reserve',{blob}),run=goal('run',{text});
  requireRental(client,{provider,grant,lease});
  if(!validLeaseInput(reserve.input)||!validLeaseInput(run.input))throw Error('Invalid lease input');
  let expires;
  const request=async task=>{
    const reply=await delegate(client,task,provider,0);
    const result=reply.result;
    if(reply.verification!=='lease-checked'||reply.provider!==provider||result.lease!==lease||
       (expires!==undefined&&result.expires!==expires))throw Error('Lease response mismatch');
    expires=result.expires;
    return result;
  };
  let reservation,usage,released;
  try{
    reservation=await request(reserve);
    const remaining=expires-Date.now();
    if(remaining<=30000||remaining>slice.seconds*1000+5000)throw Error('Unexpected lease duration');
    usage=await request(run);
    const read=await request(goal('read'));
    if(read.state!=='completed'||read.blob!==blob||read.checksum!==reservation.checksum)
      throw Error('Lease storage readback failed');
  }finally{
    // Even a lost response may have created a reservation. The provider also expires it independently.
    released=await request(goal('release'));
  }
  if(released.state!=='released')throw Error('Lease expired before confirmed release');
  return {lease,provider,limits:reservation.limits,usage,storageVerified:true,released:true};
}
