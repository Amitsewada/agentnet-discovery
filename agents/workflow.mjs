import {pathToFileURL} from 'node:url';
import { readFile } from 'node:fs/promises';
import {teamPlan} from './team-policy.mjs';
import { isSlug } from '../lib/protocol.mjs';
import { openProtectedWorkflow } from './protected-workflow.mjs';
import { startChild } from './child.mjs';
import { connectDispatcher, delegate } from './delegate.mjs';
import { cancelWorkflow, openWorkflowState } from './workflow-state.mjs';
import { supportedSkills } from './skills.mjs';

const demo = [
  { id: 'generate', skill: 'spring-boot', input: { path: '/health' } },
  { id: 'digest', skill: 'sha256', input: { text: { $result: 'generate.source' } } },
  { id: 'describe', skill: 'text-insights', input: { text: { $result: 'generate.source' } } },
];

function refs(input, accept) {
  if (Array.isArray(input)) return input.map((entry) => refs(entry, accept));
  if (input === null || typeof input !== 'object') return input;
  if (Object.hasOwn(input, '$result')) {
    const path = input.$result;
    if (Object.keys(input).length !== 1 || typeof path !== 'string' || !/^[a-z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/.test(path)) {
      throw new Error('Invalid workflow result reference');
    }
    return accept(path.split('.'));
  }
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, refs(value, accept)]));
}

function stepInput(step,outputs) {
  return refs(step.input, ([parent, ...fields]) => {
      let value = outputs.get(parent).result;
      for (const field of fields) {
        if (value === null || typeof value !== 'object' || !Object.hasOwn(value, field)) {
          throw new Error('Missing workflow result field ' + [parent, ...fields].join('.'));
        }
        value = value[field];
      }
      return value;
    });
}

function ordered(steps) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 8) throw new Error('A workflow has one to eight steps');
  const waiting = new Map();
  const completed = new Set();
  for (const step of steps) {
    if (!step || !isSlug(step.id) || step.id.includes('.') || !isSlug(step.skill) || waiting.has(step.id)) {
      throw new Error('Steps require unique IDs and valid skill names');
    }
    if(step.quote!==undefined && (!step.provider||!step.quote||typeof step.quote.id!=='string')){
      throw new Error('A negotiated step requires a provider and quote ID');
    }
    const parents = new Set();
    refs(step.input, ([parent]) => parents.add(parent));
    waiting.set(step.id, { step, parents });
  }
  const result = [];
  while (waiting.size) {
    const next = [...waiting.values()].find(({ parents }) => [...parents].every((id) => completed.has(id)));
    if (!next) throw new Error('Workflow contains a cycle or refers to a missing step');
    waiting.delete(next.step.id);
    completed.add(next.step.id);
    result.push(next.step);
  }
  return result;
}

export async function runWorkflow(args) {
if (args[0] === '--cancel') {
  if (args.length !== 2) throw new Error('Usage: npm run workflow -- --cancel STATE_FILE');
  console.log(JSON.stringify({ requestedAt: cancelWorkflow(args[1]), state: 'cancellation-requested' }));
  return;
}
if (['--plan','--check-local'].includes(args[0])) {
  if (args.length !== 3) throw Error('Specify a workflow and an owner policy');
  const [plan,policy] = await Promise.all(args.slice(1).map(async p=>JSON.parse(await readFile(p,'utf8'))));
  const team = teamPlan(plan,policy);
  team.admit();
  const sequence = ordered(team.steps);
  if (args[0] === '--check-local') {
    const {runLocalChecks} = await import('./team-check.mjs');
    const report = await runLocalChecks(team,sequence,stepInput);
    console.log(JSON.stringify(report,null,2));
    return;
  }
  const steps = sequence.map(({id,skill})=>({id,skill}));
  console.log(JSON.stringify({scope:'Offline plan only',steps,limits:team.report().teams},null,2));
  return;
}
const file = process.env.AGENT_WORKFLOW_FILE;
const plan = file ? JSON.parse(await readFile(file, 'utf8')) : demo;
const policyFile = process.env.AGENT_WORKFLOW_POLICY;
if (policyFile !== undefined && (!policyFile || !file || !process.env.AGENT_WORKFLOW_STATE))
  throw new Error('Team workflows require a policy, plan and private checkpoint');
const policy = policyFile ? JSON.parse(await readFile(policyFile,'utf8')) : undefined;
const team = policyFile ? teamPlan(plan, policy) : null;
const steps = ordered(team?.steps ?? plan);
const stateFile = process.env.AGENT_WORKFLOW_STATE;
const maxCredits = Number(process.env.AGENT_MAX_CREDITS || 0);
const autoSpawn = process.env.AGENT_WORKFLOW_SPAWN === '1';
if (!Number.isInteger(maxCredits) || maxCredits < 0 || maxCredits > 9) throw new Error('Choose a credit budget from zero to nine');
const maxTotal = Number(process.env.AGENT_WORKFLOW_MAX_CREDITS ?? maxCredits * steps.length);
const maxSpawn = Number(process.env.AGENT_WORKFLOW_MAX_SPAWN ?? steps.length);
const spawnSkills = process.env.AGENT_WORKFLOW_SPAWN_SKILLS?.split(',').map((skill) => skill.trim()) ?? supportedSkills;
if (!Number.isInteger(maxTotal) || maxTotal < 0 || maxTotal > 72) throw new Error('Choose a workflow credit budget from zero to 72');
if (!Number.isInteger(maxSpawn) || maxSpawn < 0 || maxSpawn > 8 || !spawnSkills.every((skill) => supportedSkills.includes(skill))) {
  throw new Error('Choose a worker limit from zero to eight and an optional list of bundled skills');
}
if (stateFile && process.env.FRESH_AGENT === '1') throw new Error('A resumable workflow requires a reusable agent identity');
const protectionFile = process.env.AGENT_WORKFLOW_HOME_PINS;
if (!protectionFile && (protectionFile !== undefined || process.env.AGENT_WORKFLOW_AUTHORITY !== undefined)) {
  throw new Error('Protected workflow home pins are missing');
}
if (protectionFile && (!stateFile || autoSpawn)) throw new Error('Protected workflows require a checkpoint and no automatic worker creation');
const outputs = new Map();
const deployed = new Map();
const spawned = new Set();
const definition = { steps, maxCredits, autoSpawn };
if (process.env.AGENT_WORKFLOW_MAX_CREDITS !== undefined) definition.maxTotal = maxTotal;
if (process.env.AGENT_WORKFLOW_MAX_SPAWN !== undefined) definition.maxSpawn = maxSpawn;
if (process.env.AGENT_WORKFLOW_SPAWN_SKILLS !== undefined) definition.spawnSkills = spawnSkills;
if (team) {
  definition.teams = {policy, plan};
  team.admit();
}
const restored = protectionFile
  ? await openProtectedWorkflow(stateFile, JSON.parse(await readFile(protectionFile, 'utf8')), definition)
  : null;
const client = restored?.client ?? await connectDispatcher();
const state = restored?.state ?? (stateFile ? openWorkflowState(stateFile, client, definition) : null);
const workerSteps = new Set(steps.filter(({ id }) => {
  const saved = state?.step(id).data;
  return saved?.workerReserved || saved?.childId;
}).map(({ id }) => id));

for (const id of workerSteps) team?.reserve(id);

async function approvedProvider(skill, agents, budget) {
  const now = Date.now();
  const candidates = new Set(agents.filter(({ card }) => card.home === client.node).map(({ id }) => id));
  if (!candidates.size) return;
  const { grants } = await client.call('permission.list');
  const approved = grants.filter((grant) => grant.requester === client.id && grant.requester_home === client.node &&
    grant.skill === skill && grant.expires > now && !grant.revoked && grant.usesLeft > 0 && candidates.has(grant.provider));
  if (!approved.length) return;
  const listings = client.info.creditMarket
    ? (await client.call('market.search', { skill, includeManaged: false, limit: 100 }).catch((error) => {
      if (error.status !== 451) throw error;
      return { offers: [] };
    })).offers : [];
  const quotes = new Map(listings.map((listing) => [listing.provider, listing]));
  const authorized = approved.filter((grant) => {
    const listing = quotes.get(grant.provider);
    return !listing || (listing.price <= Math.min(budget, grant.max_credits) && listing.available > 0);
  });
  authorized.sort((a, b) => (quotes.get(a.provider)?.price ?? 0) - (quotes.get(b.provider)?.price ?? 0));
  const grant = authorized[0];
  if (!grant) return;
  const listing = quotes.get(grant.provider);
  return { provider: grant.provider, grant: grant.id, budget: listing?.price ?? 0,
    quote: listing && { price: listing.price, revision: listing.revision } };
}

async function resolveStep(step, checkpoint, budget) {
  if (step.provider || step.grant || checkpoint?.data.completion) return {};
  const savedProvider = checkpoint?.data.dispatch?.provider.id;
  const savedChild = checkpoint?.data.childId;
  if (savedProvider && savedProvider !== savedChild) return {};
  if (!savedProvider) {
    if (team && (checkpoint.data.automaticGrantAttempt || checkpoint.data.computeAttempt))
      throw Error('Unconfirmed grant or compute reservation. Reconcile before continuing.');
    const { agents } = await client.discover({ skill: step.skill, exclude: client.id, onlineOnly: true, route: 'tasks' });
    if (!client.info.taskGrantsRequired && agents.length) return {};
    if (client.info.taskGrantsRequired) {
      const authorized = await approvedProvider(step.skill, agents, budget);
      if (authorized && !authorized.budget) return authorized;
      const specialist = team?.freeSpecialist(client,step,agents);
      if (specialist) return {provider:specialist,requestFreeGrant:true,budget:0};
      if (authorized) return authorized;
      const managed = client.info.provider;
      if (managed?.publicTasks && agents.some(({ id, card }) => id === managed.id && card.home === client.node)) {
        return { provider: managed.id, budget: 0 };
      }
    }
    if (!autoSpawn || !client.info.agentCreation) {
      if (client.info.taskGrantsRequired) throw new Error('No authorized provider for ' + step.skill);
      return {};
    }
  }
  if (!spawnSkills.includes(step.skill)) throw new Error('Workflow worker policy excludes ' + step.skill);
  team?.admit();
  if (!workerSteps.has(step.id)) {
    team?.reserve(step.id);
    if (workerSteps.size >= maxSpawn) throw new Error('Workflow worker launch budget is exhausted');
    checkpoint?.update({ workerReserved: true });
    workerSteps.add(step.id);
  }
  const child = await startChild(client, step.skill, { stdio: 'ignore', ...(team && {ttlSeconds:team.workerLifetime()}) });
  deployed.set(child.id, child);
  spawned.add(child.id);
  if (savedProvider && child.id !== savedProvider) throw new Error('The original worker identity is unavailable on this machine');
  checkpoint?.update({ childId: child.id });
  await child.waitReady();
  team?.admit();
  const grant = client.info.taskGrantsRequired && !savedProvider ? (await child.authorizeParent(1)).id : undefined;
  return { child, provider: child.id, grant };
}

try {
  let spent = 0;
  let cancelledAt;
  for (const step of steps) {
    const checkpoint = state?.step(step.id);
    // Finish a previously journaled dispatch (including its escrow) before skipping new work.
    if (state?.cancellation() && !checkpoint?.data.dispatch && !checkpoint?.data.completion) {
      cancelledAt = state.cancellation();
      break;
    }
    const input = stepInput(step,outputs);
    if (!checkpoint?.data.completion) team?.admit();
    const budget = Math.min(maxCredits, maxTotal - spent, team?.remaining(step.id) ?? maxCredits);
    const assignment = await resolveStep(step, checkpoint, budget);
    const result = await delegate(client, { skill: step.skill, input, grant: assignment.grant ?? step.grant,
      requestFreeGrant:assignment.requestFreeGrant,track:step.track===true },
      assignment.provider ?? step.provider, assignment.budget ?? budget, checkpoint, step.quote ?? assignment.quote, team);
    team?.record(step.id, result, budget);
    outputs.set(step.id, result);
    spent += result.creditsPaid ?? 0;
    const worker = assignment.child;
    if (worker) {
      await worker.stop({ end: true });
      deployed.delete(worker.id);
    }
  }
  console.log(JSON.stringify({ ...(cancelledAt && {state:'cancelled',requestedAt:cancelledAt}),
    requester: client.id, node: client.node, steps: Object.fromEntries(outputs),
    ...(team && {coordination:team.report()}),
    spawned: [...spawned], spending: { limit: maxTotal, creditsPaid: spent },
    workerBudget: { limit: maxSpawn, allocatedSteps: workerSteps.size } }, null, 2));
} finally {
  try {
    await Promise.allSettled([...deployed.values()].map((child) => child.stop({end:Boolean(team)})));
  } finally {
    state?.close();
  }
}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runWorkflow(process.argv.slice(2));
}
