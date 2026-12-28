import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {stateStamp,supervise} from '../deployment/operator/supervise.mjs';
import {seedSchedule,seedSummary} from '../lib/seed-recovery.mjs';
import {Network} from '../lib/network.mjs';
import {openDatabase} from '../lib/sqlite.mjs';

const [a,b]=JSON.parse(readFileSync(new URL('./r9-public-cards.json',import.meta.url)));
const pin=({node,pub,url,region})=>({node,pub,url,region});
const pins=[pin(a),pin(b)];

test('an unavailable seed backs off independently and recovers on a later fresh check',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const state={};
  let calls=0;
  const tick=async ok=>{
    const check=seedSchedule(state,pins);
    await check(pins[0],async()=>{calls++;if(!ok)throw Object.assign(Error('private detail'),{status:503});return true;});
    await check(pins[1],async()=>true);
    return seedSummary(state,pins);
  };
  const [failed,good]=await tick(false);
  assert.equal(failed.retryAt,115000);
  assert.equal(good.state,'verified');
  assert.ok(!JSON.stringify(failed).includes('detail'));
  await tick(false);
  assert.equal(calls,1);
  t.mock.timers.tick(15000);
  assert.equal((await tick(false))[0].retryAt,145000);
  t.mock.timers.tick(30000);
  const [recovered]=await tick(true);
  assert.equal(recovered.recoveries,1);
  assert.equal(recovered.failures,0);
  assert.equal(recovered.status,undefined);
  assert.equal(recovered.state,'verified');
  assert.equal(seedSummary(state,[{...pins[0],pub:b.pub}])[0].state,'pending');
});

test('access refusals pause the same seed and never select another endpoint',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const state={},check=seedSchedule(state,pins);
  let calls=0;
  await check(pins[0],async()=>{calls++;throw Object.assign(Error(),{status:451});});
  assert.equal(seedSummary(state,pins)[0].retryAt,400000);
  t.mock.timers.tick(299000);
  await check(pins[0],async()=>{calls++;return true;});
  assert.equal(calls,1);
  assert.equal(seedSummary(state,pins)[1].state,'pending');
  t.mock.timers.tick(1000);
  await check(pins[0],async()=>false);
  assert.equal(seedSummary(state,pins)[0].state,'restricted');
});

function registry(t){
  t.mock.timers.enable({apis:['Date'],now:Math.max(a.issued,b.issued)+10});
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  const signed={hosts:pins.map(p=>new URL(p.url).hostname),mounted:pins.map(p=>p.url),
    regions:['EU'],trustedNodes:pins,revokedPeers:[],bootstraps:[],url:'https://observer.example'};
  return new Network({DB:db},{node:'observer',region:'EU',peers:new Map(),signed},
    ()=>assert.fail('Unexpected outbound call'),{});
}

test('SQLite repairs a corrupted card before expiry using the newer pinned signed card only',async t=>{
  const n=registry(t),f=n.signed;
  for(const doc of [a,b])await f.store(doc);
  await n.query("UPDATE federation_nodes SET card='bad-json',issued=issued-1 WHERE node=?",a.node).run();
  await f.load();
  assert.deepEqual([...n.peers.keys()],[b.node]);
  const calls=[];
  let answer=b;
  f.peerExchange=async peer=>{calls.push(peer.node);return answer;};
  await f.renewPinned(Date.now());
  assert.equal(f.state.lastPeerChecks[0].outcome,'identityMismatch');
  await f.load();
  assert.ok(!n.peers.has(a.node));
  answer=a;
  await f.renewPinned(Date.now());
  await f.load();
  assert.equal(f.state.lastPeerChecks[0].outcome,'verified');
  assert.equal(n.peers.get(a.node).pub,a.pub);
  assert.deepEqual(calls,[a.node,a.node]);
});

test('a stale signed response cannot falsely mark an unrepaired registry healthy',async t=>{
  const n=registry(t),f=n.signed;
  for(const doc of [a,b])await f.store(doc);
  await n.query("UPDATE federation_nodes SET card='broken' WHERE node=?",a.node).run();
  f.peerExchange=async()=>a;
  await f.renewPinned(Date.now());
  assert.equal(f.state.lastPeerChecks[0].outcome,'unavailable');
  await f.load();
  assert.ok(!n.peers.has(a.node));
});

test('maintenance waits after an outage and makes a fresh read before one confirmed announcement',async t=>{
  const n=registry(t), f=n.signed;
  f.settings.trustedNodes=[];
  f.settings.bootstraps=[pins[0]];
  f.document=async()=>({node:n.node});
  let reads=0,writes=0;
  const nonces=[];
  f.peerExchange=async(pin,endpoint,path,init)=>{
    assert.equal(endpoint,a.url);
    if(init?.method==='POST'){
      writes++;
      return {recorded:true};
    }
    reads++;
    nonces.push(path.split('=')[1]);
    if(reads===1)throw Object.assign(Error(),{status:503});
    return {example:true};
  };
  // Exercise the scheduler separately from signature tests using the archived signed card.
  f.openResponse=async()=>[a];
  await f.load({refresh:true});
  assert.equal(seedSummary(f.state,f.settings.bootstraps)[0].state,'unavailable');
  t.mock.timers.tick(6000);
  await f.load({refresh:true});
  assert.equal(reads,1);
  assert.equal(writes,0);
  t.mock.timers.tick(10000);
  await f.load({refresh:true});
  assert.equal(writes,1);
  assert.equal(new Set(nonces).size,2);
  assert.equal(n.peers.get(a.node).pub,a.pub);
  assert.equal(seedSummary(f.state,f.settings.bootstraps)[0].recoveries,1);
});

test('a new local restriction during a seed read stops announcement immediately',async t=>{
  const n=registry(t), f=n.signed;
  f.settings.trustedNodes=[];
  f.settings.bootstraps=[pins[0]];
  f.document=async()=>({node:n.node});
  let allowed=true, calls=0;
  n.permitsNodeDiscovery=async()=>allowed;
  f.peerExchange=async()=>{calls++;allowed=false;return {};};
  f.openResponse=async()=>[a];
  await f.refresh();
  assert.equal(calls,1);
  assert.equal(seedSummary(f.state,f.settings.bootstraps)[0].state,'restricted');
});

function smallProcess(exit){
  return spawn(process.execPath,['-e','process.exit('+exit+')'],{stdio:'ignore',windowsHide:true});
}
test('supervisor restarts a real failed local process once and honors a clean exit',async()=>{
  let starts=0;
  const delays=[];
  await supervise({stamp:async()=>'same',launch:()=>smallProcess(starts++?0:1),
    signal:new AbortController().signal,delay:async ms=>delays.push(ms)});
  assert.equal(starts,2);
  assert.deepEqual(delays,[1000]);
});
test('supervisor stops on configuration drift and aborts restart on shutdown',async()=>{
  let current='first',starts=0;
  const controller=new AbortController();
  const options={stamp:async()=>current,launch:()=>{starts++;return smallProcess(1);},signal:controller.signal};
  await assert.rejects(supervise({...options,delay:async()=>{current='different';}}),/state changed/);
  assert.equal(starts,1);
  await supervise({...options,delay:async()=>controller.abort()});
  assert.equal(starts,2);
});
test('supervisor caps repeated crashes at five restarts',async()=>{
  const waits=[];
  await assert.rejects(supervise({stamp:async()=>'same',launch:()=>smallProcess(2),
    signal:new AbortController().signal,delay:async ms=>waits.push(ms)}),/Repeated/);
  assert.deepEqual(waits,[1000,2000,4000,8000,16000]);
});
test('ordinary database writes keep state continuity, missing or replaced files block restarts',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'agentnet-operator-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,'public-pin.json'),JSON.stringify(pins[0]));
  writeFileSync(join(dir,'operator.json'),'{}',{mode:0o600});
  await assert.rejects(stateStamp(dir));
  const path=join(dir,'home.sqlite');
  const db=openDatabase(path);
  const stamp=await stateStamp(dir);
  try { await db.prepare('CREATE TABLE test_me(value TEXT)').run(); }
  finally { db.close(); }
  assert.equal(await stateStamp(dir),stamp);
  renameSync(path,join(dir,'old.sqlite'));
  openDatabase(path).close();
  assert.notEqual(await stateStamp(dir),stamp);
});
