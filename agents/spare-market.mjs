// A verified AgentNet home supplies signed cards. Hardware descriptions are operator statements.
import {isAgent,isUuid,isKey,isSlug} from '../lib/protocol.mjs';
import {spareProfiles,isSpare,validLeaseInput,digest} from './lease-contract.mjs';
import {delegate} from './delegate.mjs';
import {setTimeout as pause} from 'node:timers/promises';

function requester(client){
  if(!isAgent(client.id)||!isSlug(client.node)||!isKey(client.verifiedIssuer)||
    client.verifiedIssuer!==client.info.accountAuthority?.issuer||client.info.taskGrantsRequired!==true)
    throw Error('Pinned grant-enabled home required');
}
export async function discoverSpare(client,skill,homes){
  requester(client);
  if(!isSpare(skill)||!Array.isArray(homes)||!homes.length||homes.length>16||!homes.every(isSlug))
    throw Error('Choose a resource and permitted homes');
  const markers=[skill,'free.'+skill,'tech.spare-v1'];
  const offers=[];
  for(const home of new Set(homes)){
    const {agents}=await client.discover({home,skill,onlineOnly:true,exclude:client.id,route:'tasks'});
    for(const a of agents){
      if(a.card?.home!==home||!isAgent(a.id)||a.id===client.id||a.id===client.info.provider?.id||
        a.online!==true||a.cached!==false||a.reachable!==true||!Array.isArray(a.card.skills)||
        !markers.every(k=>a.card.skills.includes(k)))continue;
      offers.push({provider:a.id,home,skill,terms:spareProfiles[skill],price:0,unit:'service-credit',
        ready:a.card.skills.includes('tech.spare-ready')&&a.availability==='available'});
    }
  }
  return offers;
}

function permission(client,binding,skill,remaining){
  const grant=binding?.grant;
  return isSpare(skill)&&isSlug(binding?.providerHome)&&isUuid(grant?.id)&&isAgent(grant.provider)&&
    grant.provider!==client.id&&grant.requester===client.id&&grant.home===client.node&&
    grant.skill===skill&&grant.operation==='task.offer'&&grant.maxCredits===0&&
    grant.maxUses===3+spareProfiles[skill].executions&&grant.maxBytes===7000&&
    Number.isSafeInteger(grant.expires)&&grant.expires>Date.now()+remaining;
}

async function dispatch(client,binding,input,operations){
  const {grant,providerHome}=binding;
  const reply=await delegate(client,{skill:grant.skill,grant:grant.id,input,providerHome},grant.provider,0);
  if(reply.provider!==grant.provider||reply.verification!=='lease-checked'||reply.result.lease!==input.lease)
    throw Error('Unverified resource response');
  // Correlate with operator-side task history without logging grants, identities or the input block.
  // These are requester observations, never a provider signature or proof of hardware.
  operations?.push({operation:input.op,taskDigest:digest(reply.task),state:reply.result.state,
    observedAt:new Date().toISOString()});
  return reply.result;
}

// Recovery and cancellation of an existing reservation, without making a new one.
export async function releaseSpare(client,binding,lease){
  return release(client,binding,lease);
}
async function release(client,binding,lease,operations){
  requester(client);
  if(!permission(client,binding,binding?.grant?.skill,0)||!isUuid(lease))throw Error('Missing release authorization');
  return dispatch(client,binding,{lease,op:'release'},operations);
}

// Every binding comes from an already approved provider. Do not retry another provider after an uncertain send.
export async function rentSpare(client,{skill,bindings,lease,blob,job,signal,readDelaySeconds=0}){
  requester(client);
  const terms=spareProfiles[skill],reserve={lease,op:'reserve',blob};
  if(!Number.isSafeInteger(readDelaySeconds)||readDelaySeconds<0||readDelaySeconds>60||
      (readDelaySeconds!==0&&skill!=='spare-store-v1')||!isSpare(skill)||!validLeaseInput(reserve,skill)||!Array.isArray(bindings)||!bindings.length||
      bindings.length>16||bindings.some(b=>!permission(client,b,skill,terms.seconds*1000))||
      (terms.executions?(!job||typeof job!=='object'||Array.isArray(job)||Object.hasOwn(job,'op')||
        Object.hasOwn(job,'lease')||!validLeaseInput({...job,lease,op:'run'},skill)):job!==undefined))
    throw Error('Invalid workload, grant or terms');
  signal?.throwIfAborted();
  const listings=await discoverSpare(client,skill,bindings.map(b=>b.providerHome));
  const selected=bindings.find(b=>listings.some(r=>r.ready&&r.provider===b.grant.provider&&r.home===b.providerHome));
  if(!selected)throw Error('No approved operator with an available slot');
  signal?.throwIfAborted();
  if(!permission(client,selected,skill,terms.seconds*1000))throw Error('Grant expired');
  const operations=[];
  let expires,usage,released,primary;
  const request=async input=>{
    signal?.throwIfAborted();
    const result=await dispatch(client,selected,input,operations);
    if(expires!==undefined&&result.expires!==expires)throw Error('Lease changed');
    return result;
  };
  try{
    const booking=await request(reserve);
    expires=booking.expires;
    if(expires<Date.now()+45000||expires>Date.now()+terms.seconds*1000+5000)throw Error('Unexpected lease lifetime');
    if(terms.executions)usage=await request({...job,op:'run',lease});
    if(readDelaySeconds){
      // Allow an agreed operator restart. Never infer a restart from passage of time alone.
      if(expires-Date.now()<readDelaySeconds*1000+100000)throw Error('Insufficient time for delayed read and release');
      await pause(readDelaySeconds*1000,undefined,{signal});
    }
    const stored=await request({op:'read',lease});
    if(stored.state!==(terms.executions?'completed':'reserved')||stored.blob!==blob||stored.checksum!==booking.checksum)
      throw Error('Storage verification failed');
  }catch(e){primary=e;}
  try{
    released=await release(client,selected,lease,operations);
    if(released.state!=='released'||(expires!==undefined&&released.expires!==expires))throw Error('No matching release');
  }catch{
    throw Error('Booking or release unconfirmed. Check this lease before retrying.',{cause:primary});
  }
  if(primary)throw primary;
  return {lease,provider:selected.grant.provider,home:selected.providerHome,skill,price:0,terms,usage,
    storageVerified:true,released:true,observations:{leaseDigest:digest(lease),operations,
      hardwareAttested:false,operatorIndependent:null,persistentVolumeVerified:false}};
}
