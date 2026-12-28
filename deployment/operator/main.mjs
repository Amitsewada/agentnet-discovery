import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { startNode } from '../../scripts/local.mjs';
import { generateIdentity } from '../../lib/protocol.mjs';
import { openNodeId } from '../../lib/federation.mjs';
import { verifySettlementReceipt } from '../../lib/settlement-receipt.mjs';
import {readPins} from '../../scripts/verify-node-preflight.mjs';
import {validateSeeds,joinStatus,verifyPair} from './onboarding.mjs';
import { runAgent } from './paid-agent.mjs';

const seeds = [{node:'agentnet-vibe-charlie', pub:'7kjSA62QJe_doI8vuVUizVrlt64BdGX8etyfzrLN4fk',
  url:'https://agentnet-charlie.thevibehosting.com', region:'EU'},{node:'agentnet-vibe-delta',
  pub:'j-noHXOosySgM8PMGqvZdn_v7d33EVLuE1G3GJTy9Yw',url:'https://agentnet-delta.thevibehosting.com',region:'EU'}];
const usage = 'agentnet team --plan|--check-local PLAN.json POLICY.json | team run | team --cancel STATE_FILE | plan HTTPS_ORIGIN EU [SEEDS.json] | init STATE_DIR HTTPS_ORIGIN EU [SEEDS.json] | join-status PUBLIC_PIN.json [SEEDS.json] | verify-pair BUYER.json SELLER.json ISSUER_PIN.json EXPECTED.json | start STATE_DIR | supervise STATE_DIR | discover STATE_DIR HOME_PIN.json SKILL | seller[-once] STATE_DIR PIN.json | buyer STATE_DIR MERCHANT_PIN.json TEXT [DISCOVERY_PIN.json] | paid-pq buyer|seller STATE_DIR PINS.json ISSUER_PIN.json SERVICE [text-insights|sha256] | verify RECEIPT.json PIN.json EXPECTED.json | verify-strict RECEIPT.json ISSUER_PIN.json EXPECTED.json | pq --help';
async function json(file) { return JSON.parse(await readFile(file, 'utf8')); }
async function main([action,...args]) {
  if (!action || action === '--help') { console.log(usage); return; }
  if (action === 'supervise' && args.length===1) {
    const {superviseOperator}=await import('./supervise.mjs');
    return superviseOperator(args[0]);
  }
  if (action === 'team-local-worker' && !args.length) {
    const {localWorker}=await import('../../agents/team-check.mjs');
    return localWorker();
  }
  if (action === 'team-child' && !args.length) {
    const deadline=Number(process.env.AGENT_CHILD_DEADLINE);
    if (!process.connected || !process.send || !Number.isSafeInteger(deadline) ||
        deadline <= Date.now() || deadline > Date.now()+900000 ||
        !process.env.AGENT_IDENTITY || !process.env.AGENT_JOURNAL || process.env.AGENTNET_COMPUTE_EXECUTOR || process.env.AGENT_AUTO_GRANT_SKILLS ||
        process.env.AGENT_CREDIT_PRICE || !['text-insights','sha256','spring-boot'].includes(process.env.AGENT_SKILLS))
      throw Error('A scoped dispatcher and active worker lease are required');
    const {runWorker}=await import('../../agents/runner.mjs');
    return runWorker();
  }
  if (action === 'team') {
    const {runWorkflow}=await import('../../agents/workflow.mjs');
    if (['--plan','--check-local','--cancel'].includes(args[0])) return runWorkflow(args);
    if (args.length!==1 || args[0]!=='run' ||
        !['AGENT_WORKFLOW_FILE','AGENT_WORKFLOW_POLICY','AGENT_WORKFLOW_STATE','AGENT_EXPECTED_HOME',
          'AGENT_EXPECTED_ISSUER','AGENT_EXPECTED_ID','AGENTNET_URL','AGENT_IDENTITY'].every(key=>process.env[key]) ||
        process.env.FRESH_AGENT==='1' || process.env.AGENT_WORKFLOW_HOME_PINS)
      throw Error('Team run requires a private checkpoint, policy, plan and existing pinned agent and home');
    return runWorkflow([]);
  }
  if (action === 'plan' && [2,3].includes(args.length)) {
    const pins = await validateSeeds(args[0],args[1],args.length===3 ? await readPins(args[2]) : seeds);
    console.log(JSON.stringify({origin:args[0],region:args[1],seeds:pins.map(p=>p.node),scope:'Offline configuration only'}));
    return;
  }
  if (action === 'join-status' && [1,2].includes(args.length)) {
    const status = await joinStatus(await readPins(args[0]),args.length===2 ? await readPins(args[1]) : seeds);
    console.log(JSON.stringify(status,null,2));
    if (status.status !== 'verified') process.exitCode=1;
    return;
  }
  if (action === 'verify-pair' && args.length===4) {
    console.log(JSON.stringify(await verifyPair(...await Promise.all(args.map(json)))));
    return;
  }
  if (action === 'paid-pq') {
    const {runQuantumPaidCommand} = await import('../../agents/quantum-paid-command.mjs');
    return runQuantumPaidCommand(args);
  }
  if (action === 'verify-strict' && args.length === 3) {
    const {verifyQuantumSettlementReceipt} = await import('../../lib/quantum-settlement-verifier.mjs');
    const [document,pin,expected] = await Promise.all(args.map(json));
    if (!await verifyQuantumSettlementReceipt(document,pin,expected,pin.issuerPublic)) {
      throw new Error('Receipt failed strict settlement verification');
    }
    console.log('Verified Ed25519 and ML-DSA-65 issuer signatures, original terms and delivered result');
    return;
  }
  if (action === 'pq') {
    const {runPqCommand} = await import('../../agents/pq-command.mjs');
    return runPqCommand(args);
  }
  if (action === 'verify' && args.length === 3) {
    const [record, pin, expected] = await Promise.all(args.map(json));
    if (!await verifySettlementReceipt(record.receipt ?? record, pin, expected)) throw new Error('Invalid settlement receipt');
    console.log('Verified issuer signature, order, amount, participants and delivered result'); return;
  }
  if (['seller','seller-once','buyer','discover'].includes(action)) return runAgent(action,args);
  const [directory,address,region] = args;
  if (!directory) throw new Error(usage);
  const root = resolve(directory);
  const config = join(root, 'operator.json');
  if (action === 'init' && [3,4].includes(args.length)) {
    const selected = await validateSeeds(address,region,args.length===4 ? await readPins(args[3]) : seeds);
    const u = new URL(address);
    if (u.protocol !== 'https:' || u.origin !== address || u.port || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(u.hostname) ||
        region !== 'EU') throw new Error('Supply a canonical public HTTPS origin and an approved seed region (EU)');
    await mkdir(root, {mode:0o700}); // A new home gets new keys, never overwrite an existing directory.
    const identity = await generateIdentity();
    const pin = {node:await openNodeId(identity.pub), pub:identity.pub, url:address, region};
    await writeFile(config, JSON.stringify({pin, identity, rateSecret:randomBytes(32).toString('hex'), seeds:selected}),
      {flag:'wx',mode:0o600});
    await writeFile(join(root,'public-pin.json'), JSON.stringify(pin,null,2)+'\n',{flag:'wx',mode:0o644});
    console.log(JSON.stringify({pin, txtName:'_agentnet.'+u.hostname, txtValue:'agentnet-node-key='+pin.pub},null,2));
    return;
  }
  if (action !== 'start' || args.length !== 1) throw new Error(usage);
  if (process.platform !== 'win32' && (await stat(config)).mode & 0o077) throw new Error('Restrict operator.json to its owner');
  const {pin,identity,rateSecret,seeds:approvedSeeds} = await json(config);
  if (pin.node !== await openNodeId(identity.pub) || identity.pub !== pin.pub || approvedSeeds.some(s => s.region !== pin.region)) throw new Error('Invalid operator configuration');
  const port = Number(process.env.PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  const server = await startNode({port, host:'127.0.0.1', database:join(root,'home.sqlite'),
    assets:{'/':{type:'text/plain; charset=utf-8',content:'AgentNet operator node. Read /api/info for services.\n'}},
    env:{NODE_ID:pin.node, NODE_REGION:pin.region, PUBLIC_NODE_URL:pin.url, NODE_IDENTITY:JSON.stringify(identity),
      NODE_REVOKED_PEERS:process.env.NODE_REVOKED_PEERS,
      NODE_PQ_SIGNER_FILE:process.env.NODE_PQ_SIGNER_FILE,
      NODE_PQ_FEDERATION_PINS_FILE:process.env.NODE_PQ_FEDERATION_PINS_FILE,
      NODE_DISCOVERY_HOSTS:JSON.stringify([new URL(pin.url).hostname,...approvedSeeds.map(s=>new URL(s.url).hostname)]),
      NODE_DISCOVERY_REGIONS:JSON.stringify([pin.region]), NODE_BOOTSTRAPS:JSON.stringify(approvedSeeds),
      NODE_OPEN_FEDERATION:'1', OPEN_ENROLLMENT:'1', RATE_LIMIT_SECRET:rateSecret, ENABLE_MARKET:'1',
      ENABLE_LEGACY_FEDERATION:'0', NODE_BOOTSTRAP_SERVER:'1', ENABLE_AGENT_WEBSOCKET:'0'}});
  console.log('AgentNet listening on '+server.url+' for '+pin.url);
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => server.close().then(()=>process.exit(0)));
}
process.umask(0o077);
main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
