// Opt-in resume only for a provisioned, single-writer logical home. No promotion,
// signup, grant creation, wallet transfer or inference of trust from a new URL.
import {readFile} from 'node:fs/promises';
import {SuccessorClient,checkSuccessorHistory} from './successor-client.mjs';
import {isAgent, isKey, isSlug} from '../lib/protocol.mjs';
import {openWorkflowState} from './workflow-state.mjs';
import {OperationalClient} from './operational-client.mjs';
import {api} from './client.mjs';
import {readIdentityFile} from './identity-backup.mjs';

function ensure(ok, reason) {
  if (!ok) throw new Error(reason);
}

export function protectedPins(pair) {
  const {primary, standby} = pair ?? {};
  for (const p of [primary,standby]) {
    ensure(isKey(p?.pub) && isSlug(p.node) && /^[A-Z0-9-]{2,20}$/.test(p.region) &&
      p.region !== 'UNSPECIFIED' && typeof p.url === 'string', 'Invalid protected home pin');
    const u = new URL(p.url);
    ensure(u.protocol === 'https:' && !u.port && /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,63}$/.test(u.hostname) &&
      (u.origin === p.url || (/^\/[a-z0-9][a-z0-9-]{0,62}$/.test(u.pathname) &&
        u.origin + u.pathname === p.url)), 'Use a canonical HTTPS home or approved mount');
  }
  ensure(['node','pub','region'].every(key => primary[key] === standby[key]) &&
    new URL(primary.url).hostname !== new URL(standby.url).hostname,
    'Recovery needs distinct hosts with one pinned issuer, home and region');
  return Object.freeze({node:primary.node, pub:primary.pub, region:primary.region,
    primary:primary.url, standby:standby.url});
}

// Persist the two approved endpoints with the workflow *before* its first dispatch.
// A checkpoint written in ordinary single-origin mode cannot be silently reinterpreted.
export function bindWorkflow(filename, pair, agent, definition) {
  ensure(isAgent(agent) && filename, 'Saved workflow and account ID required');
  const pins = protectedPins(pair);
  const db = openWorkflowState(filename, {id:agent,node:pins.node,url:pins.primary},
    ['agentnet-protected-workflow/1',pins,definition]);
  const active = db.step(':active-home');
  return {
    state:db,
    get promoted() { return active.data.standby === true; },
    accept(client) {
      const moved = client.url === pins.standby;
      ensure(client.id === agent && client.node === pins.node && client.info?.region === pins.region &&
        client.info?.accountAuthority?.issuer === pins.pub &&
        (moved || (!this.promoted && client.url === pins.primary)), 'Unexpected account or endpoint rollback');
      if (moved && !this.promoted) active.update({standby:true});
    }
  };
}

export async function checkWorkflowAuthority(identity, history, expected) {
  if (history === undefined) {
    ensure('an_'+identity.pub === expected.AGENT_EXPECTED_ID, 'Wrong identity for the saved workflow');
    return;
  }
  return checkSuccessorHistory(history,identity,expected);
}

export async function openProtectedWorkflow(filename, pair, definition, env = process.env) {
  const pins = protectedPins(pair);
  const agent = env.AGENT_EXPECTED_ID;
  ensure(env.AGENT_IDENTITY && env.FRESH_AGENT !== '1' && isAgent(agent) &&
    (!env.AGENTNET_URL || env.AGENTNET_URL === pins.primary || env.AGENTNET_URL === pins.standby) &&
    (env.AGENT_EXPECTED_HOME === undefined || env.AGENT_EXPECTED_HOME === pins.node) &&
    (env.AGENT_EXPECTED_ISSUER === undefined || env.AGENT_EXPECTED_ISSUER === pins.pub),
    'Supply the saved identity and expected ID for this approved home pair');
  ensure(['windows-dpapi','plaintext',undefined].includes(env.AGENT_KEY_STORAGE), 'Invalid key storage');
  const identity = await readIdentityFile(env.AGENT_IDENTITY, env.AGENT_KEY_STORAGE === 'windows-dpapi');
  const expected = {AGENT_EXPECTED_ID:agent,AGENT_EXPECTED_HOME:pins.node,AGENT_EXPECTED_ISSUER:pins.pub};
  const history = env.AGENT_WORKFLOW_AUTHORITY
    ? JSON.parse(await readFile(env.AGENT_WORKFLOW_AUTHORITY,'utf8')) : undefined;
  const head = await checkWorkflowAuthority(identity,history,expected);
  const binding = bindWorkflow(filename, pair, agent, definition);
  try {
    let target = pins.standby;
    if (!binding.promoted && env.AGENTNET_URL !== pins.standby) {
      // A dormant fenced standby explicitly signals that the original is still active.
      // Denials, certificate errors and ambiguous outages do not permit switching.
      try { await api(target, '/api/info', {cache:'no-store'}); }
      catch (error) {
        if (error.status !== 503 || error.message !== 'Standby awaits promotion') throw error;
        target = pins.primary;
      }
    }
    const client = head
      ? await SuccessorClient.connect(target, {history,signer:identity,inboxKey:identity},expected)
      : await OperationalClient.connect(target, identity, expected);
    ensure(client.info.region === pins.region && client.info.discovery?.profile === 'agentnet-search/1',
      'Protected workflow requires matching jurisdiction and signed search');
    const {agents} = await client.discover({id:agent,home:pins.node,region:pins.region,limit:1});
    const entry = agents[0];
    ensure(agents.length === 1 && entry.id === agent && entry.cached === false &&
      entry.card.box === identity.box && entry.card.home === pins.node &&
      (head ? entry.card.authority?.id === head.id && entry.card.signature === client.card?.signature
        : !entry.card.authority),
      'No current signed account matching the saved inbox key');
    binding.accept(client);
    client.protectedStandby = binding.promoted;
    return {client,state:binding.state};
  } catch (error) {
    binding.state.close();
    throw error;
  }
}
