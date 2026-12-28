import {setTimeout as delay} from 'node:timers/promises';
import {isAgent} from '../lib/protocol.mjs';

export function checkLease(grant,{child,parent,skill,ttlSeconds},now=Date.now()){
  if(!isAgent(child)||!isAgent(parent)||child===parent||grant?.child!==child||grant.parent!==parent||
     !Array.isArray(grant.skills)||grant.skills.length!==1||grant.skills[0]!==skill||
     !Number.isSafeInteger(grant.expires)||grant.expires<=now||
     !Number.isSafeInteger(ttlSeconds)||ttlSeconds<30||ttlSeconds>900)
    throw new Error('Missing, expired or mismatched child lease');
  return {child,expires:grant.expires,deadline:Math.min(grant.expires,now+ttlSeconds*1000)};
}

// Owner-side backup to the worker's own deadline. A blocked child event
// loop must not extend local execution. Never target another process by PID.
export function enforceChildDeadline(runtime,terminated,deadline){
  if(!Number.isSafeInteger(deadline)||deadline>Date.now()+900000)
    throw new Error('Invalid worker deadline');
  const timer=setTimeout(()=>{
    if(runtime.exitCode===null&&runtime.signalCode==null)runtime.kill('SIGKILL');
  },Math.max(0,deadline-Date.now()));
  timer.unref();
  const clear=()=>clearTimeout(timer);
  terminated.then(clear,clear);
}

// Verify the scope and arithmetic of the owner's paged activity view.
// A stale handle must never present a later lease as its own active worker.
export function checkChildActivity(result,{child,expires,before=null,limit=25}){
  const {leaseActive,online,budget,events,nextBefore}=result??{};
  const natural=n=>Number.isSafeInteger(n)&&n>=0;
  if(!isAgent(child)||result?.child!==child||result.role!=='specialist'||
     typeof leaseActive!=='boolean'||typeof online!=='boolean'||(online&&!leaseActive)||
     !natural(result.expires)||(result.expires!==expires&&(result.expires!==0||leaseActive))||
     budget?.currency!=='service-credit'||!natural(budget.limit)||budget.limit>12||
     !natural(budget.committed)||budget.remaining!==(leaseActive?Math.max(0,budget.limit-budget.committed):0)||
     !Array.isArray(events)||!natural(limit)||limit<1||limit>50||events.length>limit||
     (nextBefore!==null&&(events.length!==limit||nextBefore!==events.at(-1)?.id)))
    throw new Error('Unexpected child activity');
  let cursor=before;
  for(const event of events){
    if(!natural(event?.id)||event.id===0||(cursor!==null&&event.id>=cursor)||
       !['child.grant','child.end','child.budget','child.suspend','child.revoke'].includes(event.action))
      throw new Error('Unexpected child activity event');
    cursor=event.id;
  }
  return result;
}

// Only invoked on the child handle returned by the owner's local process.
// Control never takes a PID or executable name from a remote peer.
export function superviseChild({parent,child,expires,runtime,terminated}){
  if(!isAgent(child)||!Number.isSafeInteger(expires)||expires<=0)throw new Error('Expected a bounded lease');
  async function stopLocal(){
    if(runtime.exitCode===null&&runtime.signalCode==null)runtime.kill('SIGTERM');
    let result=await Promise.race([terminated,delay(3000,null,{ref:false})]);
    if(!result&&runtime.exitCode===null&&runtime.signalCode==null){
      runtime.kill('SIGKILL');
      result=await Promise.race([terminated,delay(3000,null,{ref:false})]);
    }
    if(!result||result.error)throw new Error('Local worker exit not confirmed');
  }
  async function pause(){
    if(parent.info?.childLifecycle?.suspend!=='child.suspend')throw new Error('No node suspension support');
    const state=await parent.call('child.suspend',{child,expires});
    if(state.child!==child||state.state!=='suspended'||state.leaseEnded!==true)
      throw new Error('Remote suspension not confirmed');
    return state;
  }
  let stopping;
  return {
    async activity({before,limit}={}){
      if(parent.info?.childLifecycle?.activity!=='child.activity')throw new Error('No child activity support');
      const result=await parent.call('child.activity',{child,before,limit});
      return checkChildActivity(result,{child,expires,before,limit});
    },
    // Explicit parent operation only. No default budget or automatic grant.
    async setBudget(maxCredits){
      if(stopping||runtime.exitCode!==null||runtime.signalCode!=null||Date.now()>=expires)
        throw new Error('Child has stopped or the lease ended');
      if(parent.info?.childLifecycle?.parentFundedReservations!==true||
         parent.info?.marketplace?.currency!=='service-credit'||parent.info.marketplace.cashValue!==false||
         !Number.isSafeInteger(maxCredits)||maxCredits<0||maxCredits>12)
        throw new Error('Expected a bounded noncash child budget');
      const result=await parent.call('market.childBudget',{child,expires,maxCredits});
      if(result?.child!==child||result.expires!==expires||result.maxCredits!==maxCredits)
        throw new Error('Unconfirmed child budget');
      return result;
    },
    pendingSuspension:()=>stopping,
    suspend(){
      if(stopping)return stopping;
      // Never give a worker extra execution time while waiting for the
      // node. Resolve only after both the remote and local checks finish.
      stopping=Promise.allSettled([pause(),stopLocal()]).then(([remote,local])=>{
        if(local.status==='rejected')throw local.reason;
        if(remote.status==='rejected')throw remote.reason;
        return {...remote.value,localExit:true};
      });
      return stopping;
    },
  };
}
