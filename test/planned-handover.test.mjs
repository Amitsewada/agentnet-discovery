// Disposable SQLite, synthetic identifiers and existing inert recovery-watch
// test strings. No real operator credentials or external network connections.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {base64} from '../lib/protocol.mjs';
import {Network} from '../lib/network.mjs';
import {openDatabase,sqliteAdapter} from '../lib/sqlite.mjs';
import {monitorPlannedHandover} from '../deployment/recovery/promote.mjs';
import {primarySnapshot} from '../deployment/recovery/primary.mjs';
import {createRecoveryStandby,verifyInitialImage} from '../deployment/recovery/standby.mjs';
import {signRecoveryRequest,recoveryDigest} from '../deployment/recovery/wire.mjs';
import {handoverDecision} from '../deployment/recovery/handover.mjs';

const [owner,fixer,one,two]=[21,22,23,24].map(i=>'an_'+base64(new Uint8Array(32).fill(i)));
const target='https://second.example/standby',id=crypto.randomUUID(),choice=crypto.randomUUID();
const settings={NODE_REGION:'EU',NODE_ID:'pilot',PUBLIC_NODE_URL:target,
  ENABLE_PLANNED_HANDOVER:'1',CONTRIBUTION_REVIEWERS:JSON.stringify([one,two])};
async function voted(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  for(const {tag} of JSON.parse(readFileSync('drizzle/meta/_journal.json')).entries)
    db.exec(readFileSync('drizzle/'+tag+'.sql','utf8'));
  const n=new Network({DB:sqliteAdapter(db),ENABLE_AGENT_REPAIRS:'1',
    PLANNED_HANDOVER_TARGET:target,CONTRIBUTION_REVIEWERS:settings.CONTRIBUTION_REVIEWERS},
    {node:'pilot',region:'EU',peers:new Map()},null,{});
  const now=Date.now();
  for(const who of [owner,fixer,one,two])db.prepare("INSERT INTO agents VALUES (?,'{}',?,0)").run(who,now);
  db.prepare("INSERT INTO market_wallets VALUES (?,7),(?,2)").run(owner,fixer);
  db.prepare("INSERT INTO market_orders VALUES ('pending',?,?,'text-insights',1,?,'held',NULL)").run(owner,fixer,now+900000);
  t.mock.timers.enable({apis:['Date'],now:now-10800000});
  const call=(who,action,args)=>n.contributions.agent(who,'contribution.repair.'+action,{id,...args});
  await call(owner,'report',{category:'glitch',title:'Scheduled shutdown',details:'Move the protected home',share:true});
  const propose=target=>call(fixer,'propose',{operation:'handover',target,solutionId:choice,plan:'Switch the writer'});
  await assert.rejects(propose('https://unknown.example'),{status:403});
  await propose(target);
  t.mock.timers.tick(7200000);
  for(const who of [one,two])await call(who,'vote',{choice,reason:'Approved preconfigured standby'});
  t.mock.timers.tick(3600000);
  await n.contributions.tick();
  return {epoch:1,sequence:1,previous:'',...primarySnapshot(db)};
}

test('fresh majority on the approved destination only, duplicate votes and revocations fail closed',async t=>{
  const data=await voted(t);
  const decide=(env={},at=Date.now())=>handoverDecision(data,{...settings,...env},at);
  assert.equal(decide().solution,choice);
  for(const bad of [{NODE_REGION:'US'},{PUBLIC_NODE_URL:'https://other.example/standby'},
    {CONTRIBUTION_REVIEWERS:'[]'},{ENABLE_PLANNED_HANDOVER:'0'}])assert.equal(decide(bad),null);
  assert.equal(decide({},Date.now()+3600000),null);
  const actor=data.tables.agents.find(r=>r[0]===one);
  actor[3]=1;assert.equal(decide(),null);actor[3]=0;
  const row=data.tables.agent_repairs[0];
  const discussion=JSON.parse(row[8]);
  discussion.votes[1]=discussion.votes[0];row[8]=JSON.stringify(discussion);
  assert.equal(decide(),null);
});

test('old checkpoint gains an empty repair table only and cannot authorize a move',async t=>{
  const data=await voted(t);
  delete data.tables.agent_repairs;
  await verifyInitialImage(data,settings);
  assert.deepEqual(data.tables.agent_repairs,[]);
  assert.equal(handoverDecision(data,settings,Date.now()),null);
});

test('two SQLite stores, signed checkpoint, stale cursor denial, one promotion, held order and wallet preserved',async t=>{
  const data=await voted(t);
  const DB=process.env.AGENTNET_D1_REHEARSAL==='1'
    ? await (await import('./contract-d1-helper.mjs')).rehearsal(t):openDatabase(':memory:');
  if(DB.close)t.after(()=>DB.close());
  const env={...settings,DB,RECOVERY_REPLICA_KEY:'r'.repeat(40),RECOVERY_PROMOTION_KEY:'p'.repeat(40)};
  const service=createRecoveryStandby({fetch:()=>assert.fail('unexpected public access')});
  const request=async(action,body,replica=false)=>{
    const key=action==='handover'&&!replica?env.RECOVERY_PROMOTION_KEY:env.RECOVERY_REPLICA_KEY;
    const init=await signRecoveryRequest(key,'pilot',action,body);
    const res=await service.fetch(new Request('https://second.example/internal/recovery/'+action,init),env);
    return {status:res.status,value:await res.json()};
  };
  const upload=await request('checkpoint',data);
  assert.equal(upload.status,200,JSON.stringify(upload.value));
  const cursor={epoch:1,sequence:1,digest:await recoveryDigest(JSON.stringify(data))};
  assert.equal((await request('status',{})).value.handover.id,id);
  assert.equal((await request('handover',cursor,true)).status,403);
  assert.equal((await request('handover',{...cursor,sequence:2})).status,409);
  env.CONTRIBUTION_REVIEWERS='[]';
  assert.equal((await request('handover',cursor)).status,403);
  env.CONTRIBUTION_REVIEWERS=settings.CONTRIBUTION_REVIEWERS;
  for(let i=0;i<2;i++){
    const move=await request('handover',cursor);
    assert.equal(move.status,200,JSON.stringify(move.value));
    assert.equal(move.value.owner,'standby');
    assert.equal(move.value.epoch,2);
  }
  assert.equal((await request('checkpoint',data)).status,409);
  assert.equal((await DB.prepare("SELECT count(*) AS n FROM audit WHERE action='recovery.handover'").first()).n,1);
  assert.equal((await DB.prepare('SELECT granted FROM market_wallets WHERE agent=?').bind(owner).first()).granted,7);
  assert.equal((await DB.prepare("SELECT status FROM market_orders WHERE id='pending'").first()).status,'held');
});

test('watch retries transient failures without publishing error details or counting an outage as approval',async()=>{
  const pin={node:'pilot',region:'EU',pub:owner.slice(3)};
  const pins={primary:{...pin,url:'https://first.example'},standby:{...pin,url:target}};
  const log=[],intervals=[];
  let i=0;
  const check=async (p,k,opts)=>{
    assert.equal(opts.plannedOnly,true);
    if(++i<3)throw new Error('private endpoint error');
    return {state:i===3?'waiting':'promoted'};
  };
  const outcome=await monitorPlannedHandover(pins,{},{
    check,report:entry=>log.push(entry),wait:async ms=>intervals.push(ms)
  });
  assert.equal(outcome.state,'promoted');
  assert.deepEqual(intervals,[120000,240000,60000]);
  assert.deepEqual(log.slice(0,2),[{state:'deferred',failures:1},{state:'deferred',failures:2}]);
  await assert.rejects(monitorPlannedHandover({...pins,standby:pins.primary},{},{check}),/Invalid recovery host pair/);
});

import {exitPolicy,plannedExit} from '../agents/review-runner.mjs';

test('four independently configured agent roles open, propose, vote and close without a manual report',async t=>{
  const start=Date.now(),hour=3600000;
  t.mock.timers.enable({apis:['Date'],now:start});
  const source='https://first.example',home='pilot';
  const config={home,source,target,shutdownAt:start+7*hour,reporter:owner,proposer:fixer};
  const policy=(who,fields={})=>exitPolicy({AGENT_EXPECTED_ID:who,AGENTNET_URL:source,
    AGENTNET_EXIT_POLICY:JSON.stringify({...config,...fields})});
  assert.throws(()=>policy(one,{source:target}),/Invalid/);
  assert.throws(()=>policy(one,{target:'https://untrusted@other.example'}),/Invalid/);
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  const n=new Network({DB:db,ENABLE_AGENT_REPAIRS:'1',PLANNED_HANDOVER_TARGET:target,
    CONTRIBUTION_REVIEWERS:settings.CONTRIBUTION_REVIEWERS},{node:home,region:'EU',peers:new Map()},null,{});
  for(const who of [owner,fixer,one,two])await n.query("INSERT INTO agents VALUES (?,'{}',?,0)",who,start).run();
  const bridge=who=>({async callTool({name,arguments:args}){
    const result=name==='agentnet_identity'?{id:who,node:home}:await n.contributions.agent(who,
      name.replace('agentnet_repair_','contribution.repair.'),args);
    return {content:[{type:'text',text:JSON.stringify(result)}]};
  }});
  const act=(who,options)=>plannedExit(bridge(who),policy(who,options));
  assert.equal((await act(owner)).stage,'waiting');
  t.mock.timers.tick(hour);
  await assert.rejects(plannedExit(bridge(one),policy(two)),/Unexpected exit agent/);
  assert.equal((await act(owner,{target:'https://other.example'})).stage,'blocked');
  await assert.rejects(act(owner,{home:'different'}),/Unexpected exit agent/);
  const report=await act(owner);
  assert.equal(report.stage,'reported');
  assert.equal((await act(fixer)).stage,'proposed');
  t.mock.timers.tick(2*hour);
  assert.equal((await act(one,{shutdownAt:config.shutdownAt+5})).stage,'waiting');
  for(const actor of [one,two]){
    assert.equal((await act(actor)).stage,'voted');
    assert.equal((await act(actor)).stage,'waiting');
  }
  t.mock.timers.tick(hour);
  await act(one);
  const outcome=await n.query('SELECT outcome FROM agent_repairs WHERE id=?',report.id).first();
  assert.equal(outcome.outcome,'selected');
  t.mock.timers.tick(3*hour);
  assert.equal((await act(one)).stage,'expired');
});
