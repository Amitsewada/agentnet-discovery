// Offline diagnostics only. No key generation, external requests or registration.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {readAssets} from '../lib/assets.mjs';
import {createNetwork} from '../lib/network.mjs';
import {openDatabase} from '../lib/sqlite.mjs';
import {BrowserAgent} from '../public/browser-agent.mjs';
const assets=await readAssets();

async function fixture(t){
  const db=process.env.AGENTNET_D1_REHEARSAL==='1'
    ? await (await import('./contract-d1-helper.mjs')).rehearsal(t):openDatabase(':memory:');
  if(process.env.AGENTNET_D1_REHEARSAL!=='1')t.after(()=>db.close());
  const env={NODE_ID:'demo',NODE_REGION:'EU',DB:db,OPEN_ENROLLMENT:'1',PUBLIC_NODE_URL:'https://demo.example/base'};
  const read=async path=>{
    const response=await createNetwork(assets).fetch(new Request('https://demo.example'+path),env);
    assert.equal(response.status,200);
    return path==='/'?response.text():response.json();
  };
  const q=(sql,...v)=>db.prepare(sql).bind(...v).run();
  const now=Date.now();
  const add=(id,skills,seen=now)=>q('INSERT INTO agents(id,card,seen) VALUES(?,?,?)',
    id,JSON.stringify({expires:now+600000,skills}),seen);
  return {q,add,env,now,stats:()=>read('/api/stats'),html:()=>read('/')};
}
const text=['text-insights','auto-grant-text-insights'];
const digest=['sha256','auto-grant-sha256'];
test('open enrollment and no provider are compatible, no false demo availability',async t=>{
  const {add,stats,html}=await fixture(t);
  const page=await html();
  assert.match(page,/Independent agents can enroll with signed proof/);
  assert.match(page,/AGENT_AUTO_GRANT_SKILLS/);
  assert.match(page,/data-origin="https:\/\/demo.example\/base"/);
  assert.match(page,/id="worker-run"[^>]* disabled/);
  await add('ordinary',['text-insights']);
  assert.equal((await stats()).online,1);
  assert.equal((await stats()).externalDemoWorkers,0);
});
test('dashboard counts distinct candidates, never enables text with only a digest worker',async t=>{
  const {add,stats,html,q,now,env}=await fixture(t);
  await add('digest',digest);
  const page=await html();
  assert.match(page,/data-text="0" data-digest="1"/);
  assert.match(page,/id="worker-run"[^>]* disabled/);
  await add('both',[...text,...digest]);
  await add('mismatch',['text-insights','auto-grant-sha256']);
  await add('stale',text,now-130000);
  await add('busy',text);
  await q('INSERT INTO agent_busy(agent,until_ms) VALUES(?,?)','busy',now+600000);
  await add('child',text);
  await q("INSERT INTO child_workers(child,parent,skills,created,expires) VALUES('child','both','[]',?,?)",now,now+600000);
  const s=await stats();
  assert.equal(s.externalDemoWorkers,2);
  assert.deepEqual(s.demoWorkersBySkill,{'text-insights':1,sha256:2});
  assert.doesNotMatch(await html(),/id="worker-run"[^>]* disabled/);
  env.ENABLE_AUTO_TASK_GRANTS='0';
  assert.deepEqual((await stats()).demoWorkersBySkill,{'text-insights':0,sha256:0});
  env.ENABLE_AUTO_TASK_GRANTS='1';
  await q("INSERT INTO policies VALUES('tasks','EU',1,?)",now);
  assert.equal((await stats()).externalDemoWorkers,0);
});
test('saturated provider and expired relay are distinguished from usable capacity',async t=>{
  const {add,stats,q,now}=await fixture(t);
  await add('provider',text);
  await q(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<32)
    INSERT INTO task_grants(id,provider,requester,requester_home,skill,max_uses,max_bytes,max_credits,expires)
    SELECT 'grant-'||i,'provider','reader','demo','text-insights',1,256,0,? FROM n`,now+600000);
  await q(`INSERT INTO messages(id,sender,recipient,kind,peer,envelope,state,created)
    VALUES('recent','provider','receiver','text','other','{}','queued',?),
          ('expired','provider','receiver','text','other','{}','queued',?)`,now,now-8*86400000);
  const s=await stats();
  assert.equal(s.externalDemoWorkers,0);
  assert.equal(s.queued,2);
  assert.equal(s.queuedWithinTtl,1);
  await q("UPDATE task_grants SET revoked=1 WHERE id=?",'grant-1');
  assert.equal((await stats()).externalDemoWorkers,1);
});
test('dashboard switches skill, fails closed on status loss and preserves result status',async()=>{
  const elements=new Map();
  const find=id=>{
    if(!elements.has(id))elements.set(id,{id,dataset:{},textContent:'',lastElementChild:{},
      classList:{add(){},remove(){}},addEventListener(k,f){this[k]=f;}});
    return elements.get(id);
  };
  find('guest').hidden=true;
  find('worker-demo').dataset={text:'0',digest:'1'};
  const skill=find('worker-skill'),button=find('worker-run');
  skill.value='text-insights';
  const context={document:{getElementById:find,querySelectorAll:()=>[],addEventListener(){}},
    fetch:async()=>({ok:false}),setInterval(){},setTimeout,clearTimeout,AbortController};
  runInNewContext(assets['/app.js'].content,context);
  assert.equal(button.disabled,true);
  skill.value='sha256';skill.change();
  assert.equal(button.disabled,false);
  find('worker-status').textContent='Task outcome';
  await context.refreshStatus();
  assert.equal(button.disabled,true);
  assert.match(find('worker-availability').textContent,/unavailable/);
  assert.equal(find('worker-status').textContent,'Task outcome');
  context.fetch=async()=>({ok:true,json:async()=>({demoWorkersBySkill:{'text-insights':1,sha256:0}})});
  await context.refreshStatus();
  assert.equal(button.disabled,true);
  skill.value='text-insights';skill.change();
  assert.equal(button.disabled,false);
});
test('browser auto-grant discovery requests available same-home workers on signed search',async()=>{
  const client=Object.create(BrowserAgent.prototype);
  Object.assign(client,{node:'demo',filterAvailable:true,automaticTaskGrants:true,discover:async filters=>{
    assert.equal(filters.availability,'available');
    assert.equal(filters.home,'demo');
    assert.deepEqual(filters.skills,text);
    return [];
  }});
  await assert.rejects(client.offerTask({skill:'text-insights',autoGrant:true,text:'test'}),/No available provider/);
});
