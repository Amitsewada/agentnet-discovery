import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {base64} from '../lib/protocol.mjs';
import {Network} from '../lib/network.mjs';
import {openDatabase} from '../lib/sqlite.mjs';
import {startNode} from '../scripts/local.mjs';
import {releaseSlot,baseFingerprint} from '../scripts/release-slot.mjs';
import {updatePolicy,plannedUpdate} from '../agents/review-runner.mjs';

const actors=[31,32,33,34].map(i=>'an_'+base64(new Uint8Array(32).fill(i)));
const [reporter,proposer,a,b]=actors;
const hour=3600000,region='EU',node='rollout',source='https://node.example';
const hash=b=>createHash('sha3-256').update(b).digest('hex');
const bundle=await build({stdin:{contents:`import {createNetwork as factory} from './lib/network.mjs';
export function createNetwork(...args){
 const app=factory(...args);
 return {...app,fetch:async(...args)=>{
  const res=await app.fetch(...args);
  return new Response(res.body,{status:res.status,headers:{...Object.fromEntries(res.headers),'x-updated':'yes'}});
 }};
}`,resolveDir:process.cwd()},bundle:true,format:'esm',write:false,minify:true,target:'es2023'});
const code=bundle.outputFiles[0].contents;
async function fixture(t,bytes=code){
  const dir=await mkdtemp(join(tmpdir(),'agentnet-release-'));
  const database=join(dir,'node.db'),file=join(dir,'slot.mjs');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(file,bytes);
  const digest=hash(bytes),base=baseFingerprint();
  const settings={NODE_ID:node,NODE_REGION:region,ENABLE_AGENT_REPAIRS:'1',AGENTNET_RELEASE_FILE:file,
    AGENTNET_RELEASE_DIGEST:digest,AGENTNET_CURRENT_BUILD:base,CONTRIBUTION_REVIEWERS:JSON.stringify([a,b])};
  const DB=openDatabase(database);
  const env={DB,...settings};
  const slot=releaseSlot(env,{}, {},()=>assert.fail('unexpected connection'));
  const n=new Network(env,{node,region,peers:new Map()},null,{});
  t.mock.timers.enable({apis:['Date'],now:Date.now()-3*hour});
  for(const id of actors)await n.query("INSERT INTO agents VALUES (?,'{}',?,0)",id,Date.now()).run();
  const call=(who,action,args)=>n.contributions.agent(who,'contribution.repair.'+action,args);
  const bridge=who=>({async callTool({name,arguments:args}){
    const out=name==='agentnet_identity'?{id:who,node}:await call(who,name.slice('agentnet_repair_'.length),args);
    return {content:[{type:'text',text:JSON.stringify(out)}]};
  }});
  const act=(who,extra={})=>plannedUpdate(bridge(who),updatePolicy({AGENT_EXPECTED_ID:who,AGENTNET_URL:source,
    AGENTNET_UPDATE_POLICY:JSON.stringify({home:node,source,region,base,digest,reporter,proposer,...extra})}));
  assert.equal((await act(reporter,{digest:'0'.repeat(64)})).stage,'blocked');
  const {id}=await act(reporter);
  await assert.rejects(call(proposer,'propose',{id,solutionId:crypto.randomUUID(),operation:'release',
    plan:'unapproved',target:'https://untrusted.example'}),{status:403});
  assert.equal((await act(proposer)).stage,'proposed');
  t.mock.timers.tick(2*hour);
  for(const voter of [a,b])assert.equal((await act(voter)).stage,'voted');
  t.mock.timers.tick(hour);
  await act(a);
  assert.equal((await call(a,'thread',{id})).phase,'selected');
  const state=async()=>JSON.parse((await n.query('SELECT discussion FROM agent_repairs WHERE id=?',id).first()).discussion).release;
  return {DB,slot,settings,state,database,file,n,id};
}

test('real HTTP server activates exact voted code, persists across restart and falls back on file drift',async t=>{
  const {DB,settings,database,file}=await fixture(t);
  DB.close();
  async function serve(expected){
    const s=await startNode({database,port:0,env:settings});
    try{
      const res=await fetch(s.url+'/api/info');
      assert.equal(res.status,200);
      assert.equal(res.headers.get('x-updated'),expected?'yes':null);
      assert.equal((await res.json()).contributions.repairs.release.active,expected);
    }finally{await s.close()}
  }
  await serve(true);await serve(true);
  await writeFile(file,'throw Error("unexpected import")');
  await serve(false);
  await writeFile(file,code);
  await serve(false);
  const db=openDatabase(database);
  try{
    const rows=await db.prepare("SELECT details FROM audit WHERE action='repair.release' ORDER BY rowid").all();
    assert.deepEqual(rows.results.map(r=>JSON.parse(r.details).state),['checking','active','rolled-back']);
  }finally{db.close()}
});
test('failed candidate health check blocks activation and repeated poll cannot reapply',async t=>{
  const {DB,slot,state}=await fixture(t,Buffer.from('export const createNetwork=()=>({fetch:async()=>new Response(null,{status:503}),retry(){},prepareAgentSocket(){}})'));
  try{
    await Promise.all([slot.refresh(),slot.refresh()]);
    await slot.refresh();
    assert.equal((await state()).state,'rolled-back');
  }finally{DB.close()}
});
test('no activation after voter revocation, expiration or wrong base',async t=>{
  const {DB,n,state,slot,settings}=await fixture(t);
  try{
    assert.throws(()=>releaseSlot({...settings,DB,AGENTNET_CURRENT_BUILD:'1'.repeat(64)},{},{}),/precondition/);
    assert.equal(await state(),undefined);
    await n.query('UPDATE agents SET revoked=1 WHERE id=?',a).run();
    await slot.refresh();assert.equal(await state(),undefined);
    await n.query('UPDATE agents SET revoked=0 WHERE id=?',a).run();
    t.mock.timers.tick(hour);
    await slot.refresh();assert.equal(await state(),undefined);
  }finally{DB.close()}
});