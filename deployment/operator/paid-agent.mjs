import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentClient } from '../../agents/client.mjs';
import { loadIdentity, workerTick } from '../../agents/runner.mjs';
import { delegate } from '../../agents/delegate.mjs';
import { SignedFederation } from '../../lib/federation.mjs';
import { peerTransport } from '../../lib/peer-transport.mjs';
import { verifySettlementReceipt } from '../../lib/settlement-receipt.mjs';

const price = 3, skill = 'sha256';
export async function pinnedClient(file, identity) {
  const pin = JSON.parse(await readFile(file,'utf8'));
  const url = new URL(pin.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.port) throw new Error('Expected pinned HTTPS node');
  const signer = new SignedFederation({connect:peerTransport()}, {hosts:[url.hostname], mounted:[pin.url]}, {},
    (ok,status,msg)=>{if (!ok) throw new Error(msg);});
  const nonce=crypto.randomUUID();
  const doc=await signer.exchange(pin.url,'/.well-known/agentnet-node?challenge='+nonce);
  if (!['pub','region','node','url'].every(k=>doc[k]===pin[k]) || !await signer.verified(doc,nonce)) throw new Error('Node identity check failed');
  const client = await AgentClient.connect(pin.url,identity);
  if (client.node !== pin.node || client.info.region !== pin.region) throw new Error('Node metadata does not match its pin');
  return {client,pin};
}
export async function runAgent(role, [dir, file, text, discoveryFile], {
  discoverySkill = skill, report = (event) => console.log(JSON.stringify(event)),
} = {}) {
  const once=role==='seller-once';
  if(once) role='seller';
  if (!dir || !file || (role === 'buyer' && (typeof text !== 'string' || text.length > 4000))) throw new Error('Supply agent state directory, node pin and buyer text');
  await mkdir(dir,{recursive:true,mode:0o700});
  const {client,pin}=await pinnedClient(file,await loadIdentity(join(dir,'identity.json')));
  if(role==='discover') {
    if(!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(text ?? '')) throw new Error('Supply a valid skill');
    await client.register('Operator discovery',['coordination']);
    const result=await client.discover({skill:text,region:pin.region,onlineOnly:true,route:'tasks'});
    console.log(JSON.stringify(result.agents.map(a=>({agent:a.id,home:a.card.home,skills:a.card.skills})),null,2));return;
  }
  if (!client.info.marketplace?.signedSettlementReceipts) throw new Error('Expected a receipt-enabled marketplace');
  let discovered;
  if(role==='buyer' && discoveryFile) {
    const entry=await pinnedClient(discoveryFile,await loadIdentity(join(dir,'discovery-identity.json')));
    if(entry.pin.region!==pin.region || entry.pin.pub===pin.pub) throw new Error('Choose distinct approved homes in one region');
    await entry.client.register('Operator buyer discovery',['coordination']);
    const response=await entry.client.discover({skill:discoverySkill,home:pin.node,region:pin.region,onlineOnly:true,route:'tasks'});
    discovered=new Set(response.agents.map(a=>a.id));
    if(!discovered.size) throw new Error('No remote service found from the discovery home');
  }
  await client.register('Operator '+role,role==='seller'?[...new Set([skill,discoverySkill])]:['coordination']);
  if (role==='seller') {
    const executor = process.env.AGENTNET_COMPUTE_EXECUTOR ?? 'inline';
    if (!['inline','docker'].includes(executor)) throw new Error('Choose inline or docker for the seller executor');
    let execute;
    if (executor === 'docker') {
      const {createIsolatedComputeExecutor} = await import('../../agents/isolated-compute.mjs');
      execute = await createIsolatedComputeExecutor({image:process.env.AGENTNET_COMPUTE_IMAGE,
        meterFile:process.env.AGENTNET_COMPUTE_METER || join(dir,'compute-meter.jsonl')});
    }
    await client.call('market.publish',{skill,price});
    report({listed:true,skill,price,provider:client.id,home:pin.node});
    const journal=new Map();
    const pendingFile=join(dir,'pending-receipts.json');
    let pending={};
    try {pending=JSON.parse(await readFile(pendingFile,'utf8'));} catch(e) {if(e.code!=='ENOENT')throw e;}
    const save=async()=>{
      for(const [order,replies] of journal) {
        const delivery=replies.find(r=>r.kind==='task.result' && r.order===order);
        if(delivery) pending[order]={order,result:delivery.id,payer:delivery.recipient,provider:client.id,amount:price,skill};
      }
      await writeFile(pendingFile+'.next',JSON.stringify(pending),{mode:0o600});
      await rename(pendingFile+'.next',pendingFile);
    };
    let presence=0;
    for (;;) {
      if (Date.now()-presence>30_000) {await client.call('heartbeat');presence=Date.now();}
      const {messages}=await client.inbox({kinds:['text'],waitMs:0});
      for (const m of messages) {
        const body=await client.open(m);
        if (m.senderCard.home===pin.node && body?.type==='operator-grant' && body.skill===skill && typeof body.nonce==='string' && /^[0-9a-f-]{36}$/.test(body.nonce)) {
          const grant=await client.call('permission.grant',{requester:m.sender,home:pin.node,skill,maxUses:1,maxCredits:price,maxBytes:7016,ttlSeconds:120});
          await client.send(m.senderCard,'text',{type:'operator-granted',nonce:body.nonce,grant:grant.id});
        }
        await client.call('ack',{id:m.id});
      }
      await workerTick(client,{allowed:[skill],creditPrice:price,journal,waitMs:0,persist:save,execute});
      for (const expected of Object.values(pending)) {
        let proof;
        try {proof=await client.call('market.receipt',{id:expected.order});} catch(e){if(e.status===404)continue;throw e;}
        if(!await verifySettlementReceipt(proof.receipt,pin,expected)) throw new Error('Seller settlement proof rejected');
        const out=join(dir,expected.order);
        await mkdir(out,{recursive:true,mode:0o700});
        await writeFile(join(out,'receipt.json'),JSON.stringify(proof.receipt,null,2));
        await writeFile(join(out,'expected.json'),JSON.stringify(expected,null,2));
        delete pending[expected.order];await save();
        report({received:price,order:expected.order,evidence:out});
        if(once)return;
      }
      await sleep(800);
    }
  }
  const {offers}=await client.call('market.search',{skill,maxPrice:price,availableOnly:true,includeManaged:false});
  const {agents}=await client.discover({skill,home:pin.node,onlineOnly:true,route:'tasks'});
  const offer=offers.find(o=>o.price===price && (!discovered || discovered.has(o.provider)) && agents.some(a=>a.id===o.provider));
  if (!offer) throw new Error('No available three-credit SHA-256 service');
  const provider=agents.find(a=>a.id===offer.provider);
  const request=crypto.randomUUID();
  await client.send(provider.card,'text',{type:'operator-grant',skill,nonce:request});
  const until=Date.now()+60_000;
  while (Date.now()<until) {
    const {messages}=await client.inbox({kinds:['text'],from:provider.id,waitMs:1000});
    for(const m of messages) {
      if(m.sender!==provider.id) continue;
      const reply=await client.open(m);
      if(reply.type!=='operator-granted'||reply.nonce!==request) continue;
      await client.call('ack',{id:m.id});
      const result=await delegate(client,{skill,input:{text},grant:reply.grant},provider.id,price,undefined,offer);
      const expected={order:result.order,result:result.resultId,payer:client.id,provider:provider.id,amount:price,skill};
      const {receipt}=await client.call('market.receipt',{id:result.order});
      if (!await verifySettlementReceipt(receipt,pin,expected)) throw new Error('Settlement evidence failed');
      const out=join(dir,result.task);
      await mkdir(out,{mode:0o700});
      for(const [name,data] of Object.entries({receipt,expected})) await writeFile(join(out,name+'.json'),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
      const event={result,evidence:out,discoveredAcrossNodes:Boolean(discovered)};
      report(event); return event;
    }
  }
  throw new Error('Provider did not grant this task');
}
