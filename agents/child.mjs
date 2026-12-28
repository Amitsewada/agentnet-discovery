import { spawn } from 'node:child_process';
import {superviseChild,checkLease,enforceChildDeadline} from './child-supervision.mjs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentClient } from './client.mjs';
import { agentStatePath, loadIdentity } from './runner.mjs';
import { supportedSkills } from './skills.mjs';
import { agentId, generateIdentity } from '../lib/protocol.mjs';

export async function startChild(parent, skill, { stdio = 'inherit', role = 'workflow', ttlSeconds = 300 } = {}) {
  if (!supportedSkills.includes(skill)) throw new Error('No bundled worker for ' + skill);
  if (!parent.info.agentCreation) throw new Error('This node has disabled agent creation');
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 900) throw new Error('Worker lifetime must be 30 to 900 seconds');
  const ephemeral = role === 'mcp';
  const file = (name) => agentStatePath(parent.id + '-' + skill, name);
  const identityPath = file('identity.json');
  const identity = ephemeral ? await generateIdentity() : await loadIdentity(identityPath);
  const requested = agentId(identity.pub);
  const lease = await parent.call('child.grant', {child:requested,skills:[skill],ttlSeconds});
  const {child,expires,deadline}=checkLease(lease,{child:requested,parent:parent.id,skill,ttlSeconds});
  const command = import.meta.url === 'urn:agentnet:runtime'
    ? ['--no-lazy','--no-flush-bytecode',process.argv[1],'team-child']
    : [fileURLToPath(new URL('./runner.mjs', import.meta.url))];
  const runtime = spawn(process.execPath, command, {
    stdio: [stdio, stdio, stdio, 'ipc'], windowsHide: true,
    env: { AGENTNET_URL: parent.url, AGENT_SKILLS: skill, AGENT_NAME: 'Child ' + skill,
      ...(ephemeral ? { AGENT_EPHEMERAL_CHILD: '1' } : { AGENT_IDENTITY: identityPath, AGENT_JOURNAL: file('journal.json') }),
      AGENT_CHILD_DEADLINE: String(deadline) },
  });
  const registered = new Promise((resolve) => {
    runtime.on('message', (data) => {
      if (ephemeral && data?.type === 'agentnet.worker.request-identity' && runtime.connected) {
        runtime.send({ type: 'agentnet.worker.identity', identity }, () => {});
      }
      if (data?.type === 'agentnet.worker.ready' && data.id === child) resolve(true);
    });
  });
  const terminated = new Promise((resolve) => {
    runtime.once('error', (error) => resolve({ error }));
    runtime.once('close', (code) => resolve({ code }));
  });
  enforceChildDeadline(runtime,terminated,deadline);
  const endGrant = () => parent.call('child.end', { child, expires });
  const {pendingSuspension,...controls}=superviseChild({parent,child,expires,runtime,terminated});
  const finished = terminated.then(async (outcome) => {
    // A local exit caused by suspend must not race child.end against the
    // exact suspension event. Fall back to normal cleanup on rejection.
    const pending=pendingSuspension();
    if(pending){
      try {return {...outcome,closedGrant:await pending};}
      catch { /* try exact lease cleanup below */ }
    }
    if (ephemeral && expires != null) {
      try { return { ...outcome, closedGrant: await endGrant() }; }
      catch (error) { return { ...outcome, grantCloseError: error.message }; }
    }
    return outcome;
  });
  const signer = new AgentClient(parent.url, parent.info, identity);
  return { id: child, deadline, expires, runtime, finished,
    // Read-only ownership check. Do not expose the child key or its messages.
    async accessAllowed(){
      try {await signer.call('outbox',{limit:1}); return true;}
      catch(error){
        if(error.status===403&&['Agent identity is revoked at this node','Child worker grant is inactive'].includes(error.message))return false;
        throw error;
      }
    },
    ...controls,
    async waitReady() {
      const result = await Promise.race([registered, finished, delay(20_000, null, { ref: false })]);
      if (result !== true) throw new Error(result?.error?.message || 'Child worker did not register for ' + skill);
    },
    async stop({ end = false } = {}) {
      if (runtime.exitCode === null && !runtime.killed) runtime.kill();
      const { closedGrant } = await finished;
      if (closedGrant) return closedGrant;
      if ((end || ephemeral) && expires != null) return endGrant();
      await signer.call('presence.offline').catch(() => {});
    },
    authorizeParent: (maxUses = 8) => signer.call('permission.grant', {
      requester: parent.id, home: parent.node, skill, maxUses,
      ttlSeconds: Math.max(1, Math.floor((deadline - Date.now()) / 1_000)),
    }) };
}
