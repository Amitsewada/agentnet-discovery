import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../lib/sqlite.mjs';
import {Contributions} from '../lib/contributions.mjs';
import {base64} from '../lib/protocol.mjs';
const hour=3600000;
const uuid=i=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
const [owner,fixer,a,b,late,other]=[1,2,3,4,5,6].map(i=>'an_'+base64(new Uint8Array(32).fill(i)));
const id=uuid(1), choice=uuid(2);
async function setup(t,category='bug'){
  t.mock.timers.enable({apis:['Date'],now:1800000000000});
  const db=process.env.AGENTNET_D1_REHEARSAL==='1'
    ? await (await import('./contract-d1-helper.mjs')).rehearsal(t) : openDatabase(':memory:');
  if(db.close)t.after(()=>db.close());
  const query=(sql,...args)=>db.prepare(sql).bind(...args);
  const n={db,env:{ENABLE_CONTRIBUTIONS:'1',ENABLE_AGENT_REPAIRS:'1',CONTRIBUTION_REVIEWERS:JSON.stringify([a,b,fixer])},
    query,all:async(...args)=>(await query(...args).all()).results,allow:async()=>{}};
  const register=agent=>query("INSERT INTO agents(id,card,seen) VALUES (?,'{}',?)",agent,Date.now()).run();
  for(const agent of [owner,fixer,a,b,other])await register(agent);
  const api=new Contributions(n,(ok,status,why)=>{if(!ok)throw Object.assign(Error(why),{status})});
  const call=(agent,action,args={})=>api.agent(agent,'contribution.repair.'+action,{id,...args});
  const report={category,title:'Layout',details:'Labels wrap',share:category!=='security'};
  await call(owner,'report',report);
  const propose=()=>call(fixer,'propose',{solutionId:choice,plan:'Wrap the label',revision:'a'.repeat(40),patch:'diff --git a/README.md b/README.md'});
  const vote=(agent,pick=choice)=>call(agent,'vote',{choice:pick,reason:'Checked layout'});
  return {n,api,register,call,report,propose,vote};
}

test('late join, sealed votes, deadline and one immutable patch handoff to separate review',async t=>{
  const {n,call,register,propose,vote,api}=await setup(t);
  await propose();
  await assert.rejects(vote(a),/phase/);
  t.mock.timers.tick(2*hour);
  await register(late);
  assert.equal((await call(late,'queue')).items[0].phase,'voting');
  await call(late,'comment',{noteId:uuid(3),reason:'Narrow screen'});
  await assert.rejects(vote(owner),/Independent/);
  await assert.rejects(vote(fixer),/Independent/);
  await vote(a); await vote(a);
  await assert.rejects(vote(a,'reject'),/already recorded/);
  await vote(b); await vote(late,'reject');
  assert.equal((await call(other,'thread')).votes.length,0);
  assert.equal((await api.operator('contribution.queue',{})).items.length,0);
  t.mock.timers.tick(hour);
  await assert.rejects(vote(other),/phase/);
  assert.equal((await call(owner,'thread')).winner,choice);
  assert.equal((await call(owner,'thread')).votes.length,3);
  assert.equal((await api.operator('contribution.queue',{})).items.length,1);
  assert.equal((await api.operator('contribution.approved',{})).items.length,0);
  assert.equal((await n.all("SELECT * FROM audit WHERE action='repair.closed'")).length,1);
});
test('security stays hidden including after majority approval',async t=>{
  const {call,propose,vote,api}=await setup(t,'security');
  assert.deepEqual((await call(other,'queue')).items,[]);
  await assert.rejects(call(other,'thread'),/unavailable/);
  await propose();t.mock.timers.tick(2*hour);
  await assert.rejects(vote(other),/unavailable/);
  await vote(a);await vote(b);t.mock.timers.tick(hour);
  assert.equal((await call(owner,'thread')).phase,'selected');
  assert.deepEqual((await api.operator('contribution.queue',{})).items,[]);
  await assert.rejects(call(other,'thread'),/unavailable/);
});
for(const mode of ['tie','withdrawn','missing quorum','no proposals'])test('no promotion on '+mode,async t=>{
  const {n,call,register,propose,vote}=await setup(t,'glitch');
  if(mode!=='no proposals')await propose();
  t.mock.timers.tick(2*hour);
  if(mode!=='no proposals'){
    await vote(a);
    if(mode!=='missing quorum')await vote(b);
    if(mode==='tie'){await register(late);await vote(late,'reject');await vote(other,'reject')}
    if(mode==='withdrawn')await n.query('UPDATE agents SET revoked=1 WHERE id=?',a).run();
  }
  t.mock.timers.tick(hour);
  assert.deepEqual((await call(owner,'queue')).items,[]);
  assert.equal((await call(owner,'thread')).phase,'unresolved');
  assert.equal((await n.all('SELECT * FROM contributions')).length,0);
});
test('publication requires consent, active participation and opt in',async t=>{
  const {n,call,report,api}=await setup(t);
  await assert.rejects(call(owner,'report',{...report,share:false}),/consent/);
  await assert.rejects(call(late,'queue'),/Active/);
  await assert.rejects(api.agent(other,'contribution.submit',{...report,id,kind:'bug',summary:'test'}),/capacity/);
  n.env.ENABLE_AGENT_REPAIRS='0';
  await assert.rejects(call(owner,'queue'),/disabled/);
});

import {runRepairRound} from '../agents/review-runner.mjs';
const bridge=(call,who)=>({async callTool({name,arguments:args}){
  const data=name==='agentnet_identity'?{id:who}:await call(who,name.replace('agentnet_repair_',''),args);
  return {content:[{type:'text',text:JSON.stringify(data)}]};
}});
test('opt-in runner coordinates through tool handlers using schema-bound local test responses',async t=>{
  const {call}=await setup(t);
  const propose=()=>runRepairRound(bridge(call,fixer),{role:'propose'},async()=>({plan:'Wrap and test at 320px'}));
  assert.equal((await propose()).stage,'propose');
  assert.equal((await propose()).stage,'waiting');
  t.mock.timers.tick(2*hour);
  const solution=(await call(a,'thread')).solutions[0].id;
  await assert.rejects(runRepairRound(bridge(call,a),{role:'vote'},async()=>({choice:uuid(7),reason:'wrong'})));
  for(const agent of [a,b]){
    const result=await runRepairRound(bridge(call,agent),{role:'vote'},async()=>({choice:solution,reason:'testable'}));
    assert.equal(result.stage,'vote');
  }
  t.mock.timers.tick(hour);
  assert.equal((await call(owner,'thread')).winner,solution);
});
test('restricted disclosures never go to an automatic model',async t=>{
  const {call}=await setup(t,'security');
  const result=await runRepairRound(bridge(call,a),{role:'propose'},async()=>assert.fail('model called'));
  assert.equal(result.stage,'waiting');
});
test('competing comments cannot silently replace each other',async t=>{
  const {call}=await setup(t);
  const send=agent=>call(agent,'comment',{noteId:agent===a?uuid(3):uuid(4),reason:'check'});
  const writes=await Promise.allSettled([send(a),send(b)]);
  for(const [i,result] of writes.entries())if(result.status==='rejected'){
    assert.equal(result.reason.status,409);await send([a,b][i]);
  }
  assert.equal((await call(owner,'thread')).notes.length,2);
});

import {execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {applyReviewed,preflightReviewed} from '../scripts/apply-contributions.mjs';

test('winning documentation fix requires two patch reviews and applies once only on the review branch',async t=>{
  const {call,api,vote}=await setup(t);
  const dir=mkdtempSync(join(tmpdir(),'agentnet-round-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',
    '-c','user.name=Test','-c','user.email=test@agentnet.invalid','-c','core.autocrlf=false',...args],
    {cwd:dir,windowsHide:true,encoding:'utf8'}).trim();
  git('init','-q','--object-format=sha1','-b','main');
  writeFileSync(join(dir,'README.md'),'before\n');
  git('add','README.md');git('commit','-qm','initial');
  const revision=git('rev-parse','HEAD');
  const patch='diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-before\n+after\n';
  await call(fixer,'propose',{solutionId:choice,plan:'Fix the guide',patch,revision});
  t.mock.timers.tick(2*hour);await vote(a);await vote(b);t.mock.timers.tick(hour);
  await call(owner,'queue');
  const review=agent=>api.agent(agent,'contribution.vote',{id,decision:'accepted',reason:'Verified the guide'});
  assert.equal((await review(a)).status,'pending');
  assert.equal((await review(b)).status,'accepted');
  const {item}=await api.operator('contribution.read',{id});
  const paths=new Set(['README.md']);
  assert.equal(preflightReviewed(dir,item,paths).status,'validated');
  const commit=applyReviewed(dir,item,paths);
  await api.operator('contribution.applied',{id,commit});
  assert.equal(applyReviewed(dir,item,paths),commit);
  assert.equal(git('show','agentnet-reviewed:README.md'),'after');
  assert.equal(git('show','main:README.md'),'before');
  assert.deepEqual((await api.operator('contribution.approved',{})).items,[]);
});
