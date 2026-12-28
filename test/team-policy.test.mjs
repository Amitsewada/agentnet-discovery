import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {teamPlan} from '../agents/team-policy.mjs';
import {delegate} from '../agents/delegate.mjs';
import {fulfill} from '../agents/skills.mjs';
import {openWorkflowState} from '../agents/workflow-state.mjs';

const policy={skills:['text-insights','sha256'],credits:6,workers:2,maxDepth:2,maxSteps:4,expiresAt:Date.now()+60000};
const task=id=>({id,skill:'text-insights',input:{text:'Agents coordinate'}});
const group=(id,steps)=>({id,skills:['text-insights'],credits:4,workers:1,steps});
const plan=[group('lead',[group('inner',[task('first')]),task('second')]),group('other',[task('third')]),task('final')];
const output=creditsPaid=>({provider:'worker',verification:'verified',creditsPaid});
test('offline runner orders dependent steps and verifies all three local results',t=>{
  const dir=mkdtempSync(join(tmpdir(),'agentnet-check-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=p=>fileURLToPath(new URL('../'+p,import.meta.url));
  const owner=JSON.parse(readFileSync(file('docs/r10-example-policy.json')));
  const policyFile=join(dir,'policy.json');
  writeFileSync(policyFile,JSON.stringify({...owner,expiresAt:Date.now()+60000}));
  const check=mode=>JSON.parse(execFileSync(process.execPath,[file('agents/workflow.mjs'),mode,
    file('docs/r10-example-team.json'),policyFile],{windowsHide:true,encoding:'utf8'}));
  assert.deepEqual(check('--plan').steps.map(s=>s.id),['generate','summary','integrity']);
  const result=check('--check-local');
  assert.deepEqual(result.checks.map(s=>s.verification),['verified','verified','verified']);
  assert.deepEqual(result.checks[1].fields,['words','characters']);
  assert.equal(result.checks[2].skill,'sha256');
});
test('nested teams share parent limits and sibling teams share the owner wallet',()=>{
  const t=teamPlan(plan,policy);
  t.record('first',output(3),3);
  assert.equal(t.remaining('second'),1);
  assert.equal(t.remaining('third'),3);
  assert.throws(()=>t.record('second',output(2),2));
  assert.throws(()=>t.record('first',output(0),0));
  t.record('second',output(1),1);
  t.record('third',output(2),2);
  assert.equal(t.remaining('final'),0);
  assert.equal(t.report().teams[0].spent,6);
  assert.deepEqual(t.report().assignments[0].teams,['owner','lead','inner']);
});
test('worker reservations are idempotent and charged through every ancestor',()=>{
  const t=teamPlan(plan,policy);
  t.reserve('first');t.reserve('first');
  assert.throws(()=>t.reserve('second'));
  t.reserve('third');
  assert.throws(()=>t.reserve('final'));
  assert.equal(t.report().teams[0].allocated,2);
});
test('reject escalation, unknown fields, excessive depth, duplicate IDs and denied skills',()=>{
  for(const change of [
    p=>p[0].steps[0].workers=2, p=>p[0].steps[0].credits=5,
    p=>p[0].steps[0].skills.push('sha256'), p=>p[0].steps[1].skill='sha256',
    p=>p[1].steps[0].id='first', p=>p[1].steps[0].permissions='all',
    p=>p[0].steps[0].steps=[group('deep',[task('deep-task')])], p=>p[0].steps=[]]){
    const copy=structuredClone(plan); change(copy);
    assert.throws(()=>teamPlan(copy,policy));
  }
  assert.throws(()=>teamPlan(plan,{...policy,maxSteps:3}));
  assert.throws(()=>teamPlan(plan,{...policy,credits:-1}));
  assert.throws(()=>teamPlan(plan,{...policy,managedCompute:'yes'}));
  assert.throws(()=>teamPlan(plan,policy).admit(policy.expiresAt));
  const team=teamPlan(plan,policy);
  assert.throws(()=>team.workerLifetime(policy.expiresAt-29999));
  assert.equal(team.workerLifetime(policy.expiresAt-37000),37);
  assert.equal(team.workerLifetime(policy.expiresAt-600000),300);
});
test('free specialist acquisition requires owner and provider opt-in, live local availability and one durable attempt',()=>{
  const client={id:'owner',node:'home',info:{automaticTaskGrants:{skills:['text-insights']}}};
  const card={home:'home',skills:['text-insights','auto-grant-text-insights']};
  const a={id:'specialist',card,online:true,reachable:true,cached:false,availability:'available'};
  const choose=(t,agents)=>t.freeSpecialist(client,task('first'),agents);
  assert.equal(choose(teamPlan(plan,policy),[a]),undefined);
  const allowed={...policy,automaticFreeGrants:true}, t=teamPlan(plan,allowed);
  for(const change of [{cached:true},{online:false},{reachable:false},{availability:'busy'},
    {card:{...card,home:'remote'}},{card:{...card,skills:['text-insights']}}])
    assert.equal(choose(t,[{...a,...change}]),undefined);
  assert.equal(choose(t,[a]),a.id);
  const cp={data:{},update(row){Object.assign(this.data,row);}};
  t.grantAttempt(cp,a);
  assert.throws(()=>teamPlan(plan,allowed).grantAttempt(cp,a));
});
test('managed lease attempt requires opt-in and persists before any reservation',()=>{
  const cp={data:{},update(row){Object.assign(this.data,row);}};
  assert.throws(()=>teamPlan(plan,policy).compute(cp,{id:'offer'}));
  const allowed={...policy,managedCompute:true};
  teamPlan(plan,allowed).compute(cp,{id:'offer'});
  assert.equal(cp.data.computeAttempt,'offer');
  assert.throws(()=>teamPlan(plan,allowed).compute(cp,{id:'other'}));
});
test('paid team resume cannot contact a ledger with an unverified issuer',async()=>{
  const checkpoint={data:{dispatch:{payload:{price:1}}}};
  const client={info:{marketplace:{signedSettlementReceipts:true},accountAuthority:{issuer:'unexpected'}}};
  await assert.rejects(delegate(client,task('first'),undefined,1,checkpoint,undefined,teamPlan(plan,policy)),/pinned issuer/);
});
test('SQLite resume rechecks actual bundled output, rejects changed result or policy and prevents duplicate spend',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'agentnet-team-'));
  const client={id:'test-requester',url:'https://home.example',node:'home',info:{}};
  const db=join(dir,'plan.sqlite'), definition={policy,plan};
  const goal=task('first'), payload={skill:goal.skill,input:goal.input,task:'fixture',price:0};
  const calculated=await fulfill(payload,[goal.skill]);
  assert.equal(calculated.accepted,true);
  const dispatch={payload,provider:{id:'worker'}};
  const result={...calculated.data,requester:client.id,provider:'worker',verification:'verified'};
  let state;
  try {
    state=openWorkflowState(db,client,definition);
    state.step(goal.id).update({dispatch,workerReserved:true,completion:{acknowledged:true,result}});
    state.close(); state=null;
    assert.throws(()=>openWorkflowState(db,client,{plan,policy:{...policy,credits:7}}),/different workflow/);
    state=openWorkflowState(db,client,definition);
    const cp=state.step(goal.id), t=teamPlan(plan,policy);
    if(cp.data.workerReserved)t.reserve(goal.id);
    const resume=()=>delegate(client,goal,undefined,0,cp,undefined,t);
    t.record(goal.id,await resume(),0);
    assert.equal(t.report().teams[0].allocated,1);
    assert.throws(()=>t.record(goal.id,result,0));
    cp.update({completion:{acknowledged:true,result:{...result,result:{words:15,characters:1}}}});
    await assert.rejects(resume(),/failed verification/);
    cp.update({completion:{acknowledged:true,result:{...result,creditsPaid:2}}});
    await assert.rejects(resume(),/differs/);
  } finally {state?.close();rmSync(dir,{recursive:true,force:true});}
});
