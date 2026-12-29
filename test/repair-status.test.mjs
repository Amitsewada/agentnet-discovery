import test from 'node:test';
import assert from 'node:assert/strict';
import {createNetwork} from '../lib/network.mjs';
import {readAssets} from '../lib/assets.mjs';
import {openDatabase} from '../lib/sqlite.mjs';
import {Contributions} from '../lib/contributions.mjs';
import {base64} from '../lib/protocol.mjs';

test('repair-only service reports public activity without private reports, votes or privileges',async t=>{
  const DB=process.env.AGENTNET_D1_REHEARSAL==='1'
    ? await (await import('./contract-d1-helper.mjs')).rehearsal(t):openDatabase(':memory:');
  if(DB.close)t.after(()=>DB.close());
  const env={DB,NODE_ID:'status-test',NODE_REGION:'EU',PUBLIC_NODE_URL:'https://demo.example/home'};
  const app=createNetwork(await readAssets());
  const read=path=>app.fetch(new Request('https://demo.example'+path),env);
  const get=async path=>{const res=await read(path);assert.equal(res.status,200);return res.json()};
  assert.equal((await read('/api/repairs/status')).status,404);
  env.ENABLE_AGENT_REPAIRS='1';
  const info=await get('/api/info');
  assert.equal(info.contributions.repairs.status,'/home/api/repairs/status');
  const author='an_'+base64(new Uint8Array(32).fill(11));
  const query=(sql,...args)=>DB.prepare(sql).bind(...args);
  const n={env,db:DB,query,all:async(...args)=>(await query(...args).all()).results,allow:async()=>{}};
  const api=new Contributions(n,(ok,status,reason)=>{if(!ok)throw Object.assign(Error(reason),{status})});
  await query("INSERT INTO agents(id,card,seen) VALUES (?,'{}',?)",author,Date.now()).run();
  await assert.rejects(api.agent(author,'contribution.submit',{}),/disabled/);
  for(const category of ['security','bug','glitch']){
    const id=crypto.randomUUID();
    await api.agent(author,'contribution.repair.report',{category,id,title:'untrusted',details:'private example',share:true});
    if(category==='bug')await query('UPDATE agent_repairs SET closes=? WHERE id=?',Date.now()+600000,id).run();
  }
  const status=await get('/api/repairs/status');
  assert.deepEqual(status,{protocol:'agent-repair/1',node:env.NODE_ID,sampledAt:status.sampledAt,
    openRounds:2,votingRounds:1,reviewerQuorumConfigured:false,patchReviewEnabled:false,autoDeploy:false});
  const res=await app.fetch(new Request('https://demo.example/api/agent',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({action:'contribution.repair.queue',args:{}})}),env);
  assert.ok([400,401,403].includes(res.status));
});
