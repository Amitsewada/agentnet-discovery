import {automaticTaskMarker, automaticTaskSkills} from './skills.mjs';
import {isSlug} from '../lib/protocol.mjs';

function requireRule(ok, reason = 'Invalid team policy') {
  if (!ok) throw new Error(reason);
}
function integer(n, max) { return Number.isSafeInteger(n) && n >= 0 && n <= max; }
function shape(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key));
}
const limits = ['skills','credits','workers'];
function validateScope(scope, parent) {
  requireRule(integer(scope.credits, parent.credits) && integer(scope.workers, parent.workers) &&
    Array.isArray(scope.skills) && scope.skills.length > 0 && scope.skills.length <= 32 &&
    new Set(scope.skills).size === scope.skills.length &&
    scope.skills.every(skill => isSlug(skill) && (!parent.skills || parent.skills.includes(skill))),
    'Team exceeds inherited permissions');
}

// A single dispatcher owns the checkpoint and wallet. Teams receive no credentials.
// Independent branches share the remaining balance of every common ancestor.
export function teamPlan(plan, policy) {
  requireRule(shape(policy, [...limits,'maxDepth','maxSteps','expiresAt','managedCompute','automaticFreeGrants']) &&
    (policy.automaticFreeGrants === undefined || typeof policy.automaticFreeGrants === 'boolean') &&
    (policy.managedCompute === undefined || typeof policy.managedCompute === 'boolean') &&
    integer(policy.maxDepth, 4) && policy.maxDepth > 0 &&
    integer(policy.maxSteps, 8) && policy.maxSteps > 0 &&
    Number.isSafeInteger(policy.expiresAt) && policy.expiresAt > 0);
  validateScope(policy, {credits:72, workers:8});
  const steps = [], ids = new Set(), scopes = new Map(), paths = new Map();
  const root = {id:'owner', credits:policy.credits, workers:policy.workers, skills:policy.skills};
  scopes.set(root.id, root);
  function visit(entries, path) {
    requireRule(Array.isArray(entries) && entries.length > 0 && entries.length <= policy.maxSteps);
    const parent = path.at(-1);
    for (const entry of entries) {
      requireRule(isSlug(entry?.id) && !entry.id.includes('.') && entry.id !== 'owner' &&
        !ids.has(entry.id), 'Team and step IDs must be unique');
      ids.add(entry.id);
      if (Object.hasOwn(entry, 'steps')) {
        requireRule(shape(entry, ['id','steps',...limits]) && path.length <= policy.maxDepth,
          'Invalid team or excessive delegation depth');
        validateScope(entry, parent);
        scopes.set(entry.id, entry);
        visit(entry.steps, [...path, entry]);
      } else {
        requireRule(shape(entry, ['id','skill','input','provider','grant','quote','track']) &&
          parent.skills.includes(entry.skill) && steps.length < policy.maxSteps,
          'Task outside owner or team policy');
        paths.set(entry.id, path);
        steps.push(entry);
      }
    }
  }
  visit(plan, [root]);
  const paid = new Map(), reserved = new Set(), completed = new Map();
  const chain = id => {
    requireRule(paths.has(id), 'Unknown team step');
    return paths.get(id);
  };
  const allocation = (scope) => [...reserved].filter(id => chain(id).includes(scope)).length;
  const remaining = id => Math.min(...chain(id).map(s => s.credits - (paid.get(s.id) ?? 0)));
  function reserve(id) {
    if (reserved.has(id)) return;
    requireRule(chain(id).every(s => allocation(s) < s.workers), 'Team worker limit reached');
    reserved.add(id);
  }
  function record(id, result, budget) {
    const credits = result.creditsPaid ?? 0;
    requireRule(!completed.has(id) && integer(budget, 9) &&
      integer(credits, Math.min(budget, remaining(id))) && result.verification === 'verified' &&
      typeof result.provider === 'string' && result.provider.length > 0, 'Unverified or over-budget team result');
    const path = chain(id);
    for (const scope of path) paid.set(scope.id, (paid.get(scope.id) ?? 0) + credits);
    completed.set(id, {id, teams:path.map(s => s.id), provider:result.provider, credits});
  }
  function admit(now = Date.now()) {
    requireRule(Number.isSafeInteger(now) && now < policy.expiresAt, 'Team authorization expired');
  }
  function workerLifetime(now = Date.now()) {
    admit(now);
    const seconds = Math.min(300, Math.floor((policy.expiresAt - now) / 1000));
    requireRule(seconds >= 30, 'Too little time for a worker lease');
    return seconds;
  }
  function freeSpecialist(client,step,agents) {
    const skill=step.skill;
    requireRule(steps.some(s=>s.id===step.id && s.skill===skill));
    if (!policy.automaticFreeGrants || !automaticTaskSkills.includes(skill) ||
        !client.info.automaticTaskGrants?.skills?.includes(skill)) return;
    return agents.find(a=>a.id!==client.id && a.id!==client.info.provider?.id &&
      a.card?.home===client.node && a.online===true && a.reachable===true && a.cached===false &&
      a.availability==='available' && a.card.skills.includes(automaticTaskMarker(skill)))?.id;
  }
  function grantAttempt(checkpoint,provider) {
    admit();
    requireRule(policy.automaticFreeGrants && checkpoint && !checkpoint.data.automaticGrantAttempt,
      'Free grant forbidden or already attempted for this step');
    checkpoint.update({automaticGrantAttempt:provider.id});
  }
  function compute(checkpoint, offer) {
    admit();
    requireRule(policy.managedCompute === true && checkpoint && !checkpoint.data.computeAttempt,
      'Compute forbidden or already attempted for this step');
    checkpoint.update({computeAttempt:offer.id});
  }
  return {steps, admit, remaining, reserve, record, compute, workerLifetime, freeSpecialist, grantAttempt, report:() => ({
    teams:[...scopes.values()].map(s => ({id:s.id, creditLimit:s.credits, spent:paid.get(s.id) ?? 0,
      workerLimit:s.workers, allocated:allocation(s)})), assignments:[...completed.values()]
  })};
}
