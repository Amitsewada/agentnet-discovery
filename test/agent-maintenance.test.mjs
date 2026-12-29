import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {base64} from '../lib/protocol.mjs';
import {Network} from '../lib/network.mjs';
import {openDatabase} from '../lib/sqlite.mjs';
import {runRepairRound} from '../agents/review-runner.mjs';

const [card]=JSON.parse(readFileSync(new URL('r9-public-cards.json',import.meta.url)));
const {node,pub,url,region}=card;
const [reporter,proposer,a,b,provider]=[41,42,43,44,45].map(i=>'an_'+base64(new Uint8Array(32).fill(i)));
const id=crypto.randomUUID(),choice=crypto.randomUUID(),hour=3600000;
async function round(t){
  t.mock.timers.enable({apis:['Date'],now:card.issued+10-3*hour});
  const db=process.env.AGENTNET_D1_REHEARSAL==='1'
    ? await (await import('./contract-d1-helper.mjs')).rehearsal(t):openDatabase(':memory:');
  if(db.close)t.after(()=>db.close());
  const signed={hosts:[new URL(url).hostname],mounted:[url],regions:[region],trustedNodes:[{node,pub,url,region}],
    revokedPeers:[],bootstraps:[],url:'https://demo.example'};
  const n=new Network({DB:db,ENABLE_AGENT_REPAIRS:'1'},{node:'demo',region,peers:new Map(),signed},
    ()=>assert.fail('unexpected destination'),{});
  for(const who of [reporter,proposer,a,b,provider])await n.query('INSERT INTO agents(id,card,seen) VALUES (?,?,?)',
    who,JSON.stringify({expires:Date.now()+5*hour,skills:[]}),Date.now()).run();
  const call=(who,action,args={})=>n.contributions.agent(who,'contribution.repair.'+action,{...args,id});
  await call(reporter,'report',{title:'Missing discovery entry',details:'A cached card is stale',category:'bug',share:true});
  const win=async fields=>{
    await call(proposer,'propose',{plan:'Verified plan',solutionId:choice,...fields});
    t.mock.timers.tick(2*hour);
    for(const who of [a,b])await call(who,'vote',{choice,reason:'Verified eligible action'});
    t.mock.timers.tick(hour);
  };
  return {n,call,win};
}

test('normal tick restores a signed card after temporary failure without any appointed reviewer',async t=>{
  const {n,call,win}=await round(t);
  await n.signed.store(card);
  await n.query("UPDATE federation_nodes SET card='damaged',issued=issued-1").run();
  await win({operation:'renew-pinned-peers'});
  let calls=0;
  n.signed.peerExchange=async pin=>{
    assert.equal(pin.url,url);
    if(++calls===1)throw Object.assign(Error('unavailable'),{status:503});
    return card;
  };
  await n.contributions.tick();
  const first=await call(a,'thread');
  assert.equal(first.execution.state,'retry');
  t.mock.timers.tick(120000);
  await Promise.all([n.contributions.tick(),call(b,'thread')]);
  const thread=await call(reporter,'thread');
  assert.equal(thread.phase,'selected');
  assert.deepEqual(thread.execution,{state:'verified',tries:2,checked:1,verified:1});
  assert.equal(calls,2);
  await n.signed.load();
  assert.equal(n.peers.get(node).pub,pub);
  assert.equal((await n.all('SELECT * FROM contributions')).length,0);
});

test('no command, arbitrary grant or mixed operation and patch accepted',async t=>{
  const {call}=await round(t);
  for(const fields of [{operation:'shell'},{operation:'wallet.transfer'},
    {operation:'request-free-task',provider,skill:'unregistered'},
    {operation:'renew-pinned-peers',patch:'diff --git x',revision:'a'.repeat(40)}]){
    await assert.rejects(call(proposer,'propose',{solutionId:choice,plan:'untrusted',...fields}),{status:400});
  }
});

test('a proposal needs two distinct votes and cannot use withdrawn support',async t=>{
  const {call,win,n}=await round(t);
  await win({operation:'recommend'});
  await n.query('UPDATE agents SET revoked=1 WHERE id=?',b).run();
  assert.equal((await call(a,'thread')).phase,'unresolved');
});
test('automatic agents assign roles on arrival and select a recommendation without a deployment',async t=>{
  const {call}=await round(t);
  const bridge=who=>({async callTool({name,arguments:args}){
    const result=name==='agentnet_identity'?{id:who}:await call(who,name.replace('agentnet_repair_',''),args);
    return {content:[{type:'text',text:JSON.stringify(result)}]};
  }});
  const decide=async()=>({plan:'Check the affected peer',operation:'recommend'});
  await runRepairRound(bridge(proposer),{role:'auto'},decide);
  assert.equal((await runRepairRound(bridge(a),{role:'auto'},decide)).stage,'waiting');
  const candidate=(await call(a,'thread')).solutions[0].id;
  t.mock.timers.tick(2*hour);
  for(const who of [a,b])await runRepairRound(bridge(who),{role:'auto'},async()=>({choice:candidate,reason:'safe'}));
  t.mock.timers.tick(hour);
  assert.equal((await call(reporter,'thread')).winner,candidate);
});

for(const consent of [true,false])test('free task claim respects provider opt-in '+consent,async t=>{
  const {n,call,win}=await round(t);
  await win({operation:'request-free-task',provider,skill:'text-insights'});
  const skills=consent?['text-insights','auto-grant-text-insights']:['text-insights'];
  await n.query('UPDATE agents SET seen=?,card=? WHERE id=?',Date.now(),JSON.stringify({expires:Date.now()+hour,skills}),provider).run();
  await assert.rejects(call(a,'claim'),{status:403});
  if(consent){
    const grant=await call(proposer,'claim');
    assert.equal(grant.maxCredits,0);
    assert.equal(grant.maxUses,1);
    assert.equal(grant.requester,proposer);
    assert.equal(grant.expires,Date.now()+90000);
    await assert.rejects(call(proposer,'claim'),{status:409});
  }else await assert.rejects(call(proposer,'claim'),{status:403});
  assert.equal((await n.all('SELECT id FROM task_grants')).length,Number(consent));
});
test('agent activity settles a storage health check once and exposes no database rows',async t=>{
  const {n,call,win}=await round(t);
  await win({operation:'check-node-storage'});
  await n.contributions.tick();
  const thread=await call(b,'thread');
  assert.deepEqual(thread.execution,{state:'verified',tries:1,scope:'storage-readback'});
  t.mock.timers.tick(61000);
  await n.contributions.tick();
  assert.deepEqual((await call(a,'thread')).execution,thread.execution);
  const rows=await n.all("SELECT details FROM audit WHERE action='repair.maintenance'");
  assert.equal(rows.length,2);
  assert.ok(rows.every(row=>!row.details.includes(proposer)));
});
test('expired mandate and withdrawn permission cannot be revived by a later vote',async t=>{
  const {call,win,n}=await round(t);
  await win({operation:'request-free-task',provider,skill:'text-insights'});
  await n.contributions.tick();
  t.mock.timers.tick(hour+1);
  await assert.rejects(call(proposer,'claim'),{status:403});
  assert.equal((await n.all('SELECT id FROM task_grants')).length,0);
});
