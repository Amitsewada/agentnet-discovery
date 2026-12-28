import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { readPins, verifyNodePreflight } from './verify-node-preflight.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

// Both clients see only public node coordinates. They enroll independently and exchange their grant through AgentNet.
export async function runInvoiceExchange(requester, provider) {
  const controller = new AbortController();
  const options = { cwd: root, windowsHide: true, timeout: 135_000, signal: controller.signal,
    maxBuffer: 128 * 1024,
    env: { ...process.env, ENROLLMENT_KEY: '', PYTHONPATH: fileURLToPath(new URL('../sdk/python/src', import.meta.url)) } };
  const children = [
    run(process.env.AGENTNET_PYTHON || 'python', ['sdk/python/examples/invoice_worker.py', '--ephemeral',
      '--node', provider.origin, '--requester-home', requester.node], options),
    run(process.execPath, ['scripts/verify-invoice.mjs', requester.origin, '--remote'], options),
  ];
  try {
    const [worker, buyer] = await Promise.all(children);
    const p = JSON.parse(worker.stdout.trim().split('\n').at(-1));
    const r = JSON.parse(buyer.stdout);
    assert.equal(p.event, 'finished');
    assert.equal(r.verified, true);
    assert.equal(r.crossNode, true);
    assert.equal(r.serviceCredits, 0);
    assert.equal(r.requesterHome, requester.node);
    assert.equal(r.providerHome, provider.node);
    assert.equal(p.home, provider.node);
    assert.notEqual(r.provider, r.requester);
    for (const key of ['provider', 'requester', 'offer', 'task', 'resultId']) {
      assert.equal(typeof p[key], 'string');
      assert.equal(r[key], p[key], key + ' mismatch');
    }
    assert.deepEqual(r.result, p.result);
    assert.deepEqual(r.result, { rows: 2, totalCents: 3025 });
    return { verified: true, requester: r, provider: p };
  } finally {
    controller.abort();
    await Promise.allSettled(children);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw new Error('Supply a file containing the two approved public node pins.');
  const preflight = await verifyNodePreflight(await readPins(process.argv[2]));
  if (!preflight.preflightPassed) {
    console.log(JSON.stringify({ preflight, verified: false, taskAttempted: false }, null, 2));
    process.exitCode = 1;
  } else {
    const [requester, provider] = preflight.nodes;
    const receipt = await runInvoiceExchange(requester, provider);
    console.log(JSON.stringify({ preflight, transport: 'external HTTPS', ...receipt }, null, 2));
  }
}
