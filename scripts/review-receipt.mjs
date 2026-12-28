import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readLocalJson, writeNewPrivateJson } from '../agents/private-archive.mjs';
import { isAgent, isKey, isSlug, sign, verify } from '../lib/protocol.mjs';
import { diffReviewTipToParent, preflightReviewed } from './apply-contributions.mjs';

const profile = 'agentnet-reviewed-documentation/1';
const documents = new Set(['README.md', 'CONTRIBUTING.md']);
const validation = 'existing-regular-files+git-whitespace+isolated-utf8-markdown/1';
const fields = ['format', 'node', 'id', 'author', 'patchSha256', 'base', 'tree', 'commit', 'files', 'validation'];
const tuple = record => fields.map(k => record[k]);

function expectedRecord(repo, proposal, node) {
  if (!isSlug(node) || !isAgent(proposal?.author)) throw new Error('A node and a registered proposal author are required');
  const evidence = preflightReviewed(repo, proposal, documents);
  if (evidence.status !== 'already-applied') throw new Error('An applied private review commit is required');
  return { format: profile, node, id: proposal.id, author: proposal.author,
    patchSha256: createHash('sha256').update(proposal.patch, 'utf8').digest('hex'),
    base: evidence.base, tree: evidence.tree, commit: evidence.commit, files: evidence.files, validation };
}

export async function verifyReviewReceipt(repo, proposal, node, publicKey, receipt) {
  const expected = expectedRecord(repo, proposal, node);
  if (!receipt || Object.keys(receipt).length !== fields.length + 1 ||
      JSON.stringify(tuple(receipt)) !== JSON.stringify(tuple(expected)) ||
      !await verify(publicKey, receipt.signature, tuple(expected))) throw new Error('Invalid private review receipt');
  return expected;
}

export async function prepareReviewReversal(repo, proposal, node, publicKey, receipt) {
  const { commit, base } = await verifyReviewReceipt(repo, proposal, node, publicKey, receipt);
  const patch = diffReviewTipToParent(repo, commit, base);
  if (!patch.startsWith('diff --git ') || patch.length > 6000) {
    throw new Error('The inverse diff exceeds the ordinary contribution format');
  }
  return { id: randomUUID(), kind: 'patch', revision: commit, title: 'Reverse documentation review ' + proposal.id,
    summary: 'Restore the documentation tree from before accepted proposal ' + proposal.id + '.',
    patch };
}

export async function recordReviewReceipt(repo, proposal, node, signer, directory) {
  const record = expectedRecord(repo, proposal, node);
  const receipt = { ...record, signature: await sign(signer, tuple(record)) };
  if (!isKey(signer.pub) || !await verify(signer.pub, receipt.signature, tuple(record))) {
    throw new Error('Receipt signer did not match its public key');
  }
  const file = join(directory, proposal.id + '.json');
  try {
    await writeNewPrivateJson(file, receipt);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    await verifyReviewReceipt(repo, proposal, node, signer.pub, await readLocalJson(file, 4096));
  }
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const reversal = args[0] === '--prepare-reversal';
    if (reversal) args.shift();
    if (args.length !== 4) throw new Error('Supply the receipt, accepted proposal JSON, expected node and pinned receipt public key');
    const [receiptFile, proposalFile, node, publicKey] = args;
    const operation = reversal ? prepareReviewReversal : verifyReviewReceipt;
    const report = await operation(fileURLToPath(new URL('../', import.meta.url)),
      await readLocalJson(proposalFile, 48_000), node, publicKey, await readLocalJson(receiptFile, 4096));
    console.log(JSON.stringify(report));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
