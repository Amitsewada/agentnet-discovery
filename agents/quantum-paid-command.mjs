import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentClient } from './client.mjs';
import { loadIdentity } from './runner.mjs';
import { loadPinnedAuth } from './pq-auth.mjs';
import { readLocalJson } from './private-archive.mjs';
import { quantumPaidBuyer, quantumPaidSeller, validateQuantumPaidSkill } from './quantum-paid-task.mjs';
import { reconcilePaidOrder } from '../scripts/reconcile-paid-order.mjs';
import { readPins, verifyNodePreflight } from '../scripts/verify-node-preflight.mjs';
import { validateIssuerRecord } from './quantum-paid-pin.mjs';

export async function runQuantumPaidRole([role,directory,pinFile,issuerFile,service,skill='sha256'],text,env=process.env) {
  if (!['buyer','seller'].includes(role) || !directory || !/^[a-z0-9][a-z0-9-]{0,24}$/.test(service ?? '') ||
      !pinFile || !issuerFile) throw new Error('Supply buyer|seller STATE_DIRECTORY TWO_NODE_PINS.json MERCHANT_QUANTUM_PIN.json SERVICE');
  validateQuantumPaidSkill(skill);
  const auth = await loadPinnedAuth(env.AGENTNET_PQ_SIGNER,env.AGENTNET_PQ_PEER_PUBLIC,env.AGENTNET_PQ_PEER_FINGERPRINT);
  const pins = await readPins(pinFile);
  const issuer = await readLocalJson(issuerFile,8192);
  validateIssuerRecord(issuer,pins[1]);
  if (!(await verifyNodePreflight(pins)).preflightPassed || pins[0].region !== pins[1].region) {
    throw new Error('Both pinned public homes must authenticate in the approved region');
  }
  await mkdir(directory,{recursive:true,mode:0o700});
  const id = await loadIdentity(join(directory,'identity.json'));
  const isBuyer = role === 'buyer';
  const home = pins[isBuyer ? 0 : 1], other = pins[isBuyer ? 1 : 0];
  const client = await AgentClient.connect(home.url,id);
  const wallet = isBuyer ? await AgentClient.connect(issuer.url,await loadIdentity(join(directory,'cashier.json'))) : client;
  if (client.node !== home.node || wallet.node !== issuer.node || !wallet.info.marketplace?.mlDsa65SettlementReceipts ||
      wallet.info.federationAuthentication?.postQuantum?.fingerprint !== issuer.pqFingerprint) {
    throw new Error('Pinned settlement home does not advertise quantum receipts');
  }
  const options = {client,cashier:wallet,requesterHome:other.node,service,issuer,auth,text,skill};
  try {
    const result = await (isBuyer ? quantumPaidBuyer(options) : quantumPaidSeller(options));
    const ledger = await reconcilePaidOrder(wallet,issuer,result.expected);
    return {...result,ledger,role,home:home.node,peerHome:other.node};
  } finally {
    await Promise.allSettled([...new Set([client,wallet])].map(c=>c.call('presence.offline')));
  }
}

export async function runQuantumPaidCommand(args) {
  if (args.length !== 5 && args.length !== 6) throw new Error('Usage: paid-pq buyer|seller STATE_DIRECTORY TWO_NODE_PINS.json MERCHANT_QUANTUM_PIN.json SERVICE [text-insights|sha256]. Buyer reads up to 512 UTF-8 bytes from stdin.');
  let text;
  if (args[0] === 'buyer') {
    let size=0;
    const chunks=[];
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size>512) throw new Error('Task input exceeds 512 UTF-8 bytes');
      chunks.push(chunk);
    }
    text = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
  }
  console.log(JSON.stringify(await runQuantumPaidRole(args,text)));
}
