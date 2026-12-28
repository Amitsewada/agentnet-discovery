import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Network } from '../lib/network.mjs';
import { openDatabase } from '../lib/sqlite.mjs';
import { signedSettings, validateStandbys } from '../lib/federation.mjs';

// Public signed documents only. No private identities or hosted test agents.
const [a,b] = JSON.parse(readFileSync(new URL('./r9-public-cards.json', import.meta.url)));
const pin = ({node,pub,url,region}) => ({node,pub,url,region});
function setup(t) {
  t.mock.timers.enable({apis:['Date'],now:Math.max(a.issued,b.issued)+100});
  const db = openDatabase(':memory:');
  t.after(()=>db.close());
  const settings = {hosts:[a,b].map(c=>new URL(c.url).hostname),mounted:[a.url,b.url],regions:['EU'],
    trustedNodes:[pin(a),pin(b)],bootstraps:[],revokedPeers:[],url:'https://observer.example'};
  const network = new Network({DB:db},{node:'observer',region:'IN',peers:new Map(),signed:settings},
    ()=>assert.fail('unexpected network request'),{});
  return network;
}

test('cache load authenticates both real signed records, isolates damaged rows and drops expired cards', async t=>{
  const n=setup(t), f=n.signed;
  for(const doc of [a,b]) await f.store(doc);
  await f.load();
  assert.equal(n.peers.size,2);
  for(const invalid of [JSON.stringify({...a,capabilities:['messages']}),JSON.stringify(b),'broken']) {
    await n.query('UPDATE federation_nodes SET card=? WHERE node=?',invalid,a.node).run();
    await f.load();
    assert.deepEqual([...n.peers.keys()],[b.node]);
  }
  t.mock.timers.tick(301000);
  await f.load();
  assert.equal(n.peers.size,0);
});

test('changed trust bindings never fall back to untrusted discovery or renew an obsolete pin', async t=>{
  const n=setup(t), f=n.signed;
  await f.store(a);
  let requests=0;
  f.peerExchange=async()=>{requests++;return a};
  for(const change of [{pub:b.pub},{url:b.url},{region:'IN'},{node:'other'}]) {
    f.settings.trustedNodes=[{...pin(a),...change}];
    await f.load();
    assert.equal(n.peers.size,0);
    if (!change.node) await f.renewPinned(a.expires);
  }
  assert.equal(requests,0);
});

test('withdrawn peer stays blocked on reload, reannouncement, refresh and directory export',async t=>{
  const n=setup(t), f=n.signed;
  for(const doc of [a,b]) await f.store(doc);
  f.settings.trustedNodes=[pin(b)];
  f.settings.revokedPeers=[pin(a)];
  f.settings.bootstrap=true;
  f.document=async()=>({node:n.node});
  f.signedResponse=async (nonce,purpose,cards)=>cards.map(c=>c.node);
  await f.load();
  assert.deepEqual([...n.peers.keys()],[b.node]);
  assert.deepEqual(await f.directory(crypto.randomUUID()),[b.node,n.node]);
  for (const candidate of [a,{...b,node:a.node},{...b,pub:a.pub},{...b,url:a.url}])
    assert.equal(await f.operatorProof(candidate),false);
  await assert.rejects(f.announce(a),{status:403});
  await assert.rejects(f.store(a),{status:403});
  const calls=[];
  f.peerExchange=async p=>{calls.push(p.node);return b};
  await f.renewPinned(a.expires);
  assert.deepEqual(calls,[b.node]);
  assert.equal((await n.all('SELECT node FROM federation_nodes')).length,2);
});

test('local region restrictions also apply to peer services and cached directory lookups',async t=>{
  const n=setup(t);
  await n.signed.store(a);
  await n.signed.load();
  const peer=n.peers.get(a.node);
  assert.equal(await n.peerDirectoryAllowed(peer,'tasks'),true);
  await n.query("INSERT INTO policies(service,target,restricted,revision) VALUES('tasks','IN',1,?)",Date.now()).run();
  await assert.rejects(n.allow('tasks',a.node),{status:451});
  await assert.rejects(n.allow('tasks',a.node,true),{status:451});
  assert.equal(await n.peerDirectoryAllowed(peer,'tasks'),false);
  await n.allow('messages',a.node);
});

test('revocation configuration fails closed without a signing home',()=>{
  assert.throws(()=>signedSettings({NODE_REVOKED_PEERS:JSON.stringify([pin(a)])}),/revok|revocation/i);
});

const challengeDoc=JSON.parse(readFileSync(new URL('./r9-challenge.json',import.meta.url)));
const secondary='https://secondary.example.org';

async function standby(t) {
  const n=setup(t), f=n.signed;
  t.mock.timers.setTime(challengeDoc.issued+100);
  t.mock.method(crypto,'randomUUID',()=>challengeDoc.challenge);
  f.settings.trustedNodes=[{...pin(a),standby:secondary}];
  f.settings.hosts.push('secondary.example.org');
  validateStandbys(f.settings);
  await f.store(a);
  await f.load();
  return {n,f};
}

test('a connection outage selects only an approved endpoint proving the canonical identity',async t=>{
  const {n,f}=await standby(t);
  const calls=[];
  n.connect=async(url,init)=>{
    assert.equal(init.body,undefined);
    calls.push(url);
    if(url.startsWith(a.url+'/'))throw Object.assign(new Error('offline'),{code:'ECONNREFUSED'});
    return Response.json(url.includes('?')?challengeDoc:a);
  };
  const route=n.peers.get(a.node);
  assert.deepEqual(route.origins,[a.url,secondary]);
  assert.equal(await f.selectEndpoint(a),secondary);
  await f.renewPinned(a.expires);
  assert.equal(f.state.lastPeerChecks[0].outcome,'verified');
  assert.equal((await n.all('SELECT endpoint FROM federation_nodes'))[0].endpoint,a.url);
  assert.equal(calls.filter(x=>x.startsWith(secondary+'/')).length,3);
});

test('standbys require a dedicated allowlisted HTTPS origin, even with open discovery',async t=>{
  const {f}=await standby(t);
  const config=f.settings;
  config.open=true;
  for (const standby of [a.url,b.url, new URL(a.url).origin,'https://unapproved.example.org',
    secondary+'/path',secondary+'?q=x',secondary+'#x','http://secondary.example.org',
    'https://user@secondary.example.org',secondary+':8443',null]) {
    const trustedNodes=[{...pin(a),standby}];
    assert.throws(()=>validateStandbys({...config,trustedNodes}),/standby/);
  }
  for(const mode of ['pull','poll']) {
    assert.throws(()=>validateStandbys({...config,trustedNodes:[{...pin(a),mode,standby:secondary}]}),/standby/);
  }
  assert.throws(()=>validateStandbys({...config,revokedPeers:[{...pin(b),url:secondary}]}),/standby/);
  assert.equal(await f.operatorProof({...pin(b),url:secondary}),false);
});

test('HTTP denials, changed identities, bad certificates and policy stops never fall through',async t=>{
  const {n,f}=await standby(t);
  let secondaryCalls=0;
  for(const problem of [401,403,404,429,451,503,'CERT_HAS_EXPIRED','ENOTFOUND','AbortError','badProof']){
    n.connect=async(url)=>{
      if(url.startsWith(secondary))secondaryCalls++;
      if(typeof problem==='number')return new Response(null,{status:problem});
      if(problem==='badProof')return Response.json({...challengeDoc,region:'CA'});
      throw Object.assign(new Error('connection failed'),{code:problem});
    };
    await assert.rejects(f.selectEndpoint(a));
  }
  assert.equal(secondaryCalls,0);
  await n.query("INSERT INTO policies(service,target,restricted,revision) VALUES('directory','EU',1,1)").run();
  n.connect=async()=>assert.fail('network blocked');
  await assert.rejects(f.selectEndpoint(a),{status:451});
});

test('unproven standby cannot receive an RPC or change the canonical pin',async t=>{
  const {n,f}=await standby(t);
  const calls=[];
  n.connect=async(url,init)=>{
    calls.push(init.method??'GET');
    if(url.startsWith(a.url+'/'))throw Object.assign(new Error('offline'),{code:'ETIMEDOUT'});
    return Response.json({...challengeDoc,challenge:crypto.randomUUID(),url:secondary});
  };
  await assert.rejects(f.request(n.peers.get(a.node),{action:'directory'}),{status:403});
  assert.deepEqual(calls,['GET','GET']);
  assert.equal((await n.all('SELECT endpoint FROM federation_nodes'))[0].endpoint,a.url);
});

test('separate on-disk homes recover their own public registry after process exit and honor a withdrawal',async t=>{
  const root=mkdtempSync(join(tmpdir(),'agentnet-trust-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const first=join(root,'one.sqlite'), second=join(root,'two.sqlite');
  const time=Math.max(a.issued,b.issued)+100;
  t.mock.timers.enable({apis:['Date'],now:time});
  const worker=`
    import { openDatabase } from './lib/sqlite.mjs';
    import { Network } from './lib/network.mjs';
    import { readFileSync } from 'node:fs';
    const card=JSON.parse(readFileSync('test/r9-public-cards.json'))[Number(process.argv[2])];
    const db=openDatabase(process.argv[1]);
    try {
      const n=new Network({DB:db},{node:'observer',region:'EU',peers:new Map(),signed:{
        trustedNodes:[],regions:['EU'],hosts:[new URL(card.url).hostname],mounted:[card.url]}},null,{});
      Date.now=()=>Number(process.argv[3]);
      if(!await n.signed.verified(card))throw Error('unverified public card');
      await n.signed.store(card);
    } finally {db.close();}
  `;
  for(const [i,file] of [first,second].entries()) {
    const child=spawnSync(process.execPath,['--input-type=module','-e',worker,file,String(i),String(time)],{
      cwd:fileURLToPath(new URL('../',import.meta.url)),encoding:'utf8',timeout:10000,
      env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH},windowsHide:true});
    assert.equal(child.status,0,child.stderr);
  }
  const recover=async(file,revokedPeers=[])=>{
    const db=openDatabase(file);
    try {
      const n=new Network({DB:db},{node:'observer',region:'EU',peers:new Map(),signed:{
        trustedNodes:[],regions:['EU'],hosts:[a,b].map(p=>new URL(p.url).hostname),
        mounted:[a.url,b.url],revokedPeers}},null,{});
      await n.signed.load();
      return [...n.peers.keys()];
    } finally {db.close();}
  };
  assert.deepEqual(await recover(first),[a.node]);
  assert.deepEqual(await recover(second),[b.node]);
  assert.deepEqual(await recover(first,[pin(a)]),[]);
  assert.deepEqual(await recover(second,[pin(a)]),[b.node]);
});

test('withdrawal blocks outbound use of a stale route held in memory',async t=>{
  const n=setup(t);
  await n.signed.store(a);
  await n.signed.load();
  const route=n.peers.get(a.node);
  n.signed.settings.trustedNodes=[];
  n.signed.settings.revokedPeers=[pin(a)];
  await assert.rejects(n.signed.request(route,{action:'directory'}),{status:403});
});
