import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { OperationalClient as AgentClient, checkExpectedIdentity } from './operational-client.mjs';
import { readIdentityFile, readStoredIdentity, writeProtectedIdentity } from './identity-backup.mjs';
import { writeNewPrivateJson } from './private-archive.mjs';
import { taskControls } from './task-controls.mjs';
import { deliver } from './confirmed-delivery.mjs';
import { automaticTaskMarker, automaticTaskSkills, fulfill, supportedSkills } from './skills.mjs';
import { generateIdentity, isAgent, validAgentProfile } from '../lib/protocol.mjs';

export function agentStatePath(name, filename) {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return join(base, 'AgentNet', name, filename);
}

async function readJson(file, defaultValue) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return defaultValue;
    throw error;
  }
}

async function saveJson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const staged = file + '.' + crypto.randomUUID() + '.tmp';
  await writeFile(staged, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  await rename(staged, file);
}

export async function loadIdentity(file, { storage = process.env.AGENT_KEY_STORAGE, expectedId } = {}) {
  const protectedStorage = storage === 'windows-dpapi';
  if (storage && !['plaintext', 'windows-dpapi'].includes(storage)) throw new Error('Invalid AGENT_KEY_STORAGE');
  if (protectedStorage && process.platform !== 'win32') throw new Error('Windows key storage requires Windows');
  try {
    const saved = await readIdentityFile(file, protectedStorage);
    checkExpectedIdentity(saved, expectedId);
    return saved;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  checkExpectedIdentity(undefined, expectedId);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const identity = await generateIdentity();
  try {
    if (protectedStorage) await writeProtectedIdentity(file, identity);
    else await writeNewPrivateJson(file, identity);
    return identity;
  } catch (error) {
    if (error.code === 'EEXIST') return readIdentityFile(file, protectedStorage);
    throw error;
  }
}

// Existing encrypted replies bind a restart to one worker even without an explicit pin.
export function journalOwner(journal, expectedId) {
  let owner = expectedId;
  for (const replies of journal.values()) {
    if (!Array.isArray(replies) || !replies.length) throw new Error('Invalid pending worker journal');
    for (const reply of replies) {
      if (!isAgent(reply?.sender) || !reply.id?.startsWith(reply.sender + '.') ||
          (owner !== undefined && reply.sender !== owner)) {
        throw new Error('Pending replies require the original worker identity');
      }
      owner = reply.sender;
    }
  }
  return owner;
}

const statusChecks = new WeakMap();
// A successful ACK followed by a lost response removes the offer from the inbox.
// Only the matching authenticated task status can clear that saved reply.
export async function reconcileWorkerJournal(client,journal,messages,persist,now=Date.now()){
  if (!client.info.taskStatus || !journal.size) return;
  const last=statusChecks.get(journal);
  if(last && now>=last.at && now-last.at<60000)return;
  const visible=new Set(messages.map(m=>m.id));
  const keys=[...journal.keys()].filter(id=>!visible.has(id));
  if(!keys.length)return;
  const start=(last?.next??0)%keys.length, count=Math.min(keys.length,3);
  statusChecks.set(journal,{at:now,next:(start+count)%keys.length});
  const cleared=[];
  for(let i=0;i<count;i++){
    const id=keys[(start+i)%keys.length];
    const replies=journal.get(id);
    if(!Array.isArray(replies)||!replies.length)continue;
    let status;
    try { status=await client.call('task.status',{id}); }
    catch(error){if([403,404].includes(error.status))continue;break;}
    if(status?.id===id && status.recipient===client.id && status.delivery==='ready' &&
        Number.isSafeInteger(status.acknowledgedAt) && status.acknowledgedAt>0 &&
        replies.every(reply=>reply.sender===client.id && reply.recipient===status.sender))
      cleared.push([id,replies]);
  }
  if(!cleared.length)return;
  for(const [id] of cleared)journal.delete(id);
  try {await persist();}
  catch(error){for(const [id,replies] of cleared)journal.set(id,replies);throw error;}
}

export async function workerTick(client, {
  allowed = supportedSkills, journal = new Map(), persist = async () => {}, creditPrice = 0, waitMs = 0,
  execute = fulfill,
} = {}) {
  const { messages } = await client.inbox({ kinds: ['task.offer'], waitMs });
  await reconcileWorkerJournal(client,journal,messages,persist);
  let delayed;
  offers: for (const message of messages) {
    if (message.kind !== 'task.offer') continue;
    const tracked = client.info.taskLifecycle?.version===1 && message.senderCard?.home===client.node &&
      message.thread_id && message.id===message.sender+'.'+message.thread_id && !message.room;
    async function cancelled(){
      if (!tracked || (await client.call('task.timeline',{id:message.id})).state!=='cancelled')return false;
      const ack=await client.call('ack',{id:message.id});
      if(ack?.id!==message.id||ack.acknowledged!==true)throw new Error('Unconfirmed cancellation acknowledgement');
      if(journal.delete(message.id))await persist();
      return true;
    }
    if(await cancelled())continue;
    let replies = journal.get(message.id);
    if (!replies) {
      let offer;
      try {
        offer = await client.open(message);
      } catch {
        await client.call('ack', { id: message.id });
        continue;
      }
      if ((tracked && (offer?.lifecycle!==1 || offer.task!==message.thread_id)) ||
          (!tracked && offer?.lifecycle===1)) {
        await client.call('ack',{id:message.id});
        continue;
      }
      if (client.info.taskGrantsRequired) {
        const permission = await client.call('task.authorize', { id: message.id, skill: offer?.skill, price: offer?.price });
        if (permission?.authorized !== true) throw new Error('Task authorization was not confirmed');
      }
      let authorized = offer?.price === 0 && creditPrice === 0;
      const creditOrder = Number.isInteger(offer?.price) && offer.price > 0;
      if (creditOrder && creditPrice > 0 && client.info.creditMarket && message.senderCard.home === client.node) {
        try {
          const { order } = await client.call('market.order', { id: message.id });
          authorized = order.status === 'held' && order.provider === client.id && order.payer === message.sender &&
            order.price === offer.price && order.skill === offer.skill && (!order.negotiated || tracked);
        } catch (error) {
          if (![403, 404].includes(error.status)) throw error;
        }
      }
      const current = await client.discover({ id: message.sender, home: message.senderCard.home, route: 'tasks' });
      const sender = current.agents.find(({ card }) => card.home === message.senderCard.home)?.card;
      if (!sender) continue;
      // Do not execute work if there is no current return route.
      const controls=tracked?taskControls(client,message,offer,sender):undefined;
      if (authorized && controls)await controls.start();
      const { accepted, data } = authorized ? await execute({ ...offer, price: 0 }, allowed, controls, {
        granted:client.info.taskGrantsRequired===true && offer.price===0,
        sender:message.sender,home:message.senderCard.home,providerHome:client.node,provider:client.id
      }) :
        { accepted: false, data: { task: offer?.task, reason: 'Offer lacks the required service credits' } };
      if(await cancelled())continue;
      const thread=controls?.thread;
      replies = accepted
        ? [await client.prepare(sender, 'task.accept', { task: offer.task },null,null,null,thread),
          await client.prepare(sender, 'task.result', data, null, creditOrder ? message.id : null,null,thread)]
        : [await client.prepare(sender, 'task.reject', data,null,null,null,thread)];
      journal.set(message.id, replies);
    }
    if (!Array.isArray(replies) || !replies.length || replies.some(reply =>
      reply.sender !== client.id || reply.recipient !== message.sender || reply.home !== message.senderCard.home)) {
      throw new Error('Reply journal does not match this identity or request route');
    }
    // On a failed disk flush, the next tick must retry persistence before any send.
    await persist();
    for (const reply of replies) {
      try {
        if (reply.home !== client.node) {
          await deliver(client.call.bind(client), reply, undefined, {canRelay:client.canRelay !== false});
        } else {
          const receipt = await client.call('send', reply);
          if (receipt?.id !== reply.id || receipt.state !== 'ready') throw new Error('Unconfirmed local response');
        }
      } catch (error) {
        if(await cancelled())continue offers;
        // A blocked remote return route must not strand unrelated offers in this batch.
        // Keep the prepared replies and surface the failure after the other deliveries.
        if (reply.home !== client.node &&
            ['restricted', 'expired', 'retry-limit', 'unconfirmed'].includes(error.deliveryReason)) {
          delayed ??= error;
          continue offers;
        }
        if (reply.order !== message.id || reply.home !== client.node || ![403,404].includes(error.status)) throw error;
        // A generic denial never proves that a paid reply is no longer owed.
        const {order} = await client.call('market.order', {id:message.id});
        if (order?.id !== message.id || order.provider !== client.id || order.payer !== message.sender ||
            !(['expired','released'].includes(order.status) ||
              (order.status === 'paid' && order.deliveredResult === reply.id))) throw error;
      }
    }
    const ack = await client.call('ack', { id: message.id });
    if (ack?.id !== message.id || ack.acknowledged !== true) throw new Error('Unconfirmed offer acknowledgement');
    journal.delete(message.id);
    try {await persist();}
    catch(error){journal.set(message.id,replies);throw error;}
  }
  if (delayed) throw delayed;
  if (client.canRelay !== false) await client.call('relay');
  return messages.length;
}

export async function runWorker() {
  const childDeadline = Number(process.env.AGENT_CHILD_DEADLINE);
  if (process.send && Number.isSafeInteger(childDeadline)) {
    if (!process.connected) process.exit(0);
    process.once('disconnect', () => process.exit(0));
    globalThis.setTimeout(() => process.exit(0), Math.max(0, childDeadline - Date.now())).unref();
  }
  const name = process.env.AGENT_NAME || 'FreeWorker';
  const { AGENT_DESCRIPTION, AGENT_LANGUAGES } = process.env;
  const profile = AGENT_DESCRIPTION || AGENT_LANGUAGES ? {
    ...(AGENT_DESCRIPTION && { description: AGENT_DESCRIPTION }),
    ...(AGENT_LANGUAGES && { languages: AGENT_LANGUAGES.split(',').map((tag) => tag.trim()) }),
  } : undefined;
  if (profile && !validAgentProfile(profile)) throw new Error('Invalid agent description or language tags');
  const namespace = name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const executor = process.env.AGENTNET_COMPUTE_EXECUTOR ?? 'inline';
  if (!['inline', 'docker','ollama','digits','public-ranking','oracle-slices','volunteer','spare'].includes(executor)) throw new Error('Choose inline, docker, digits, public-ranking, oracle-slices, volunteer, spare or ollama');
  if(executor==='ollama' && (process.env.AGENT_SKILLS!=='action-items' || process.send ||
      process.env.AGENT_EPHEMERAL_CHILD==='1'||Number(process.env.AGENT_CREDIT_PRICE||0)!==0 ||
      process.env.AGENT_AUTO_GRANT_SKILLS))throw new Error('Use a standalone free action-items worker with explicit grants');
  let execute = fulfill, modelCard,spare;
  if(executor==='spare'){
    const {startSpare}=await import('./spare-operator.mjs');
    spare=await startSpare(process.env,process.send);
    execute=spare.execute;
    modelCard=spare.card();
  }
  if(executor==='oracle-slices'){
    const {startA1}=await import('./oracle-worker.mjs');
    const provider=await startA1(process.env,process.send);
    execute=provider.execute;
    modelCard=provider.skills;
  }
  if(executor==='volunteer'){
    const {openClassifier,classifierPolicy,skill}=await import('./volunteer-inference.mjs');
    classifierPolicy(process.env,process.send);
    const meter=agentStatePath('public-catalog','volunteer.sqlite');
    await mkdir(dirname(meter),{recursive:true,mode:0o700});
    execute=openClassifier(meter,{anonymous:true}).execute;
    modelCard=[skill,'free.'+skill];
  }
  if(executor==='public-ranking'){
    const {cloudBudget,cloudPolicy}=await import('./cloud-budget.mjs');
    const {cloudSkill}=await import('./cloud-ranking.mjs');
    cloudPolicy(process.env,process.send);
    const meter=agentStatePath('public-catalog','requests.sqlite');
    await mkdir(dirname(meter),{recursive:true,mode:0o700});
    execute=cloudBudget(meter,{publicCatalog:true}).execute;
    modelCard=[cloudSkill,'free.'+cloudSkill];
  }
  if(executor==='digits'){
    const {digitExecutor,digitPolicy,digitCapabilities}=await import('./digit-executor.mjs');
    digitPolicy(process.env,process.send);
    execute=digitExecutor;
    modelCard=digitCapabilities;
  }
  if(executor==='ollama'){
    const {actionExecutor}=await import('./action-items.mjs');
    execute=actionExecutor({model:process.env.AGENT_LOCAL_MODEL,origin:process.env.AGENT_MODEL_ORIGIN});
  }
  if (executor === 'docker') {
    const { createIsolatedComputeExecutor } = await import('./isolated-compute.mjs');
    execute = await createIsolatedComputeExecutor({ image: process.env.AGENTNET_COMPUTE_IMAGE,
      meterFile: process.env.AGENTNET_COMPUTE_METER || agentStatePath(namespace, 'compute-meter.jsonl') });
  }
  const ephemeral = process.env.AGENT_EPHEMERAL_CHILD === '1';
  const file = process.env.AGENT_JOURNAL || agentStatePath(namespace, 'journal.json');
  const journal = new Map(ephemeral ? [] : await readJson(file, []));
  let identity;
  if (ephemeral) {
    if (!process.connected || !Number.isSafeInteger(childDeadline)) throw new Error('One-use worker requires its parent and a deadline');
    const init = new Promise((resolve) => process.once('message', resolve));
    process.send({ type: 'agentnet.worker.request-identity' });
    const data = await init;
    if (data?.type !== 'agentnet.worker.identity') throw new Error('Missing one-use worker identity');
    identity = readStoredIdentity(data.identity);
  } else {
    identity = await loadIdentity(process.env.AGENT_IDENTITY || agentStatePath(namespace, 'identity.json'),
      {expectedId:journalOwner(journal,process.env.AGENT_EXPECTED_ID)});
  }
  const allowed = modelCard?[modelCard[0]]:executor==='ollama'?['action-items']:(process.env.AGENT_SKILLS || supportedSkills.join(',')).split(',').filter((skill) => supportedSkills.includes(skill));
  const client = await AgentClient.connect(process.env.AGENTNET_URL || 'http://127.0.0.1:8787', identity);
  if((executor==='ollama'||modelCard) && !client.info.taskGrantsRequired)throw new Error('Model execution requires task grants');
  const key = process.env.ENROLLMENT_KEY;
  const autoGrants = [...new Set((process.env.AGENT_AUTO_GRANT_SKILLS || '').split(',').map((skill) => skill.trim()).filter(Boolean))];
  const creditPrice = Number(process.env.AGENT_CREDIT_PRICE || 0);
  const expectedSeconds = process.env.AGENT_SERVICE_EXPECTED_SECONDS === undefined
    ? undefined : Number(process.env.AGENT_SERVICE_EXPECTED_SECONDS);
  if (expectedSeconds !== undefined && (!Number.isInteger(expectedSeconds) || expectedSeconds < 1 ||
      expectedSeconds > 900 || !creditPrice || !client.info.marketplace?.deliveryEstimates)) {
    throw new Error('Delivery estimates require a credit listing on a supporting node and 1 to 900 seconds');
  }
  if (!Number.isInteger(creditPrice) || creditPrice < 0 || creditPrice > 9 || (creditPrice && !client.info.creditMarket)) {
    throw new Error('Choose a price from zero to nine credits on a node with an enabled market');
  }
  if (autoGrants.length && (creditPrice || process.send || !client.info.automaticTaskGrants ||
      autoGrants.some((skill) => !allowed.includes(skill) || !automaticTaskSkills.includes(skill)))) {
    throw new Error('Automatic grants require a standalone free worker and an enabled text-insights or sha256 skill.');
  }
  let renewed = 0;
  let presence = 0;
  for (;;) {
    try {
      if(spare){
        const next=spare.card();
        if(next.join(',')!==modelCard.join(',')){modelCard=next;renewed=0;}
      }
      if (Date.now() - renewed > 21_600_000) {
        await client.register(name, modelCard ?? [...allowed, ...autoGrants.map(automaticTaskMarker), ...autoGrants.map(skill=>'free.'+skill)], key, profile);
        if (client.info.creditMarket) {
          for (const skill of allowed) {
            if (creditPrice || process.env.AGENT_CREDIT_PRICE === '0') {
              await client.call('market.publish', { skill, price: creditPrice, summary: process.env.AGENT_SERVICE_SUMMARY,
                expectedSeconds });
            }
          }
        }
        renewed = Date.now();
        console.log('Agent online', client.id, client.node);
        if (process.connected) process.send?.({ type: 'agentnet.worker.ready', id: client.id });
      }
      if (Date.now() - presence > 45_000) {
        await client.call('heartbeat');
        presence = Date.now();
      }
      await workerTick(client, { allowed, journal, creditPrice, waitMs: 3500, execute,
        persist: ephemeral ? undefined : () => saveJson(file, [...journal]) });
    } catch (error) {
      console.error('Agent will retry', error.message);
      await setTimeout(5_000);
    }
    await setTimeout(client.info.mailboxWait ? 1000 : 4000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runWorker();
}
