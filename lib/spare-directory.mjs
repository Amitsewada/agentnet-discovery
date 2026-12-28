import {spareProfiles,isSpare} from './spare-terms.mjs';

export const spareProtocol=Object.freeze({
  version:'agentnet-spare/1',action:'infra.search',kind:'spare',scope:'local-listings',
  peerSearch:'discover',requiresGrant:true,price:0,currency:'service-credit',
  verification:'operator-declared',profiles:spareProfiles
});
export const supportsSpare=(env,signed)=>Boolean(env.DB&&signed&&env.ENABLE_MARKET==='1'&&env.TASKS_LEGACY_OPEN!=='1');

// Use exactly the same local card eligibility rules for private listings and public totals.
// Self-declared readiness can change immediately. Only the operator can confirm a lease.
export const spareSql=`SELECT DISTINCT a.id AS provider, s.value AS skill
  FROM agents a JOIN json_each(a.card,'$.skills') s
  WHERE ?=1 AND a.revoked=0 AND a.seen>? AND a.id<>coalesce(?, '') AND json_extract(a.card,'$.expires')>?
    AND s.value IN (${Object.keys(spareProfiles).map(k=>"'"+k+"'").join(',')})
    AND (SELECT count(DISTINCT value) FROM json_each(a.card,'$.skills')
      WHERE value IN ('tech.spare-v1','tech.spare-ready','free.'||s.value))=3
    AND NOT EXISTS (SELECT 1 FROM child_workers w WHERE w.child=a.id)
    AND NOT EXISTS (SELECT 1 FROM agent_busy b WHERE b.agent=a.id AND b.until_ms>?)
    AND NOT EXISTS (SELECT 1 FROM policies WHERE restricted=1
      AND service IN ('resources','market','tasks','directory') AND target IN ('*',?,?))`;
export function spareArgs(net,now,window){
  return [Number(supportsSpare(net.env,net.signed)),now-window,net.managedId,now,now,net.node,net.region];
}
export async function localSpareOffers(net,requester,skill,window,require){
  require(supportsSpare(net.env,net.signed),403,'Spare marketplace unavailable');
  require(skill===null||isSpare(skill),400,'Unknown resource profile');
  for(const service of ['market','directory','tasks'])await net.allow(service,'');
  const rows=await net.all(`WITH ready AS (${spareSql})
    SELECT provider,skill FROM ready WHERE provider<>? AND (? IS NULL OR skill=?)
    AND NOT EXISTS (SELECT 1 FROM task_denials d WHERE d.provider=ready.provider AND d.requester=?)
    ORDER BY provider,skill LIMIT 101`,...spareArgs(net,Date.now(),window),requester,skill,skill,requester);
  return {node:net.node,currency:'service-credit',truncated:rows.length>100,
    offers:rows.slice(0,100).map(({provider,skill})=>({provider,skill,node:net.node,region:net.region,
      kind:'spare',price:0,terms:spareProfiles[skill],requiresGrant:true,verification:'operator-declared'}))};
}
