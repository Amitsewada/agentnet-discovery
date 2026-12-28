import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { isUuid } from '../lib/protocol.mjs';

const branch = 'refs/heads/agentnet-reviewed';
const sha = /^[a-f0-9]{40}$/;

function runGit(repo, args, { input, env = {}, quiet = false, encoding = 'utf8' } = {}) {
  const result = spawnSync('git', ['-c', 'core.quotePath=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', ...args], {
    cwd: repo, input, encoding, windowsHide: true, env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (quiet) return '';
    throw new Error('Git rejected this operation');
  }
  return result.stdout;
}

// This fixed program runs outside the checkout with the candidate bytes on stdin.
// It treats every byte as text. Candidate files, tests, hooks and shell snippets never run here.
async function checkMarkdown() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  if (!text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text)) process.exitCode = 1;
}

function checkStagedMarkdown(repo, files, env, directory) {
  for (const file of files.filter(name => name.endsWith('.md'))) {
    const blob = ':' + file;
    if (Number(runGit(repo, ['cat-file', '-s', blob], { env })) > 256 * 1024) {
      throw new Error('Candidate Markdown exceeds the 256 KiB validation limit');
    }
    const input = runGit(repo, ['cat-file', 'blob', blob], { env, encoding: null });
    const child = spawnSync(process.execPath, ['--permission', '--no-addons', '--disable-proto=throw', '--input-type=module',
      '--eval', 'await (' + checkMarkdown.toString() + ')()'], {
      cwd: directory, env: {}, input, timeout: 8000, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
    });
    if (child.error || child.status !== 0) throw new Error('Isolated Markdown validation failed');
  }
}

function reviewTarget(repo, proposal) {
  if (!isUuid(proposal.id) || proposal.status !== 'accepted' || proposal.kind !== 'patch' ||
      !sha.test(proposal.revision) || typeof proposal.patch !== 'string' || proposal.patch.length > 6000) {
    throw new Error('An accepted patch with a valid base revision is required');
  }
  if (runGit(repo, ['symbolic-ref', '-q', 'HEAD'], { quiet: true }).trim() === branch) {
    throw new Error('Keep the reviewed branch out of the runner’s checkout');
  }
  const prior = runGit(repo, ['rev-parse', '--verify', branch], { quiet: true }).trim();
  const subject = 'AgentNet contribution ' + proposal.id;
  const recorded = prior && runGit(repo,
    ['log', '-1', '--format=%H', '--fixed-strings', '--grep=' + subject, prior]).trim();
  return { prior, recorded, subject };
}

function stageReviewedPatch(repo, proposal, permittedPaths, base, isolateObjects = false) {
  if (base !== proposal.revision) throw new Error('Proposal revision differs from the reviewed branch');
  if (proposal.patch.includes('GIT binary patch')) throw new Error('Review patches must be ordinary text diffs');
  const root = realpathSync(tmpdir());
  const temporary = mkdtempSync(join(root, 'agentnet-review-'));
  const env = { GIT_INDEX_FILE: join(temporary, 'index') };
  try {
    if (isolateObjects) {
      const originalObjects = runGit(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).replace(/\r?\n$/, '');
      if (/[\r\n]/.test(originalObjects)) throw new Error('The Git object directory has an unsupported path');
      env.GIT_OBJECT_DIRECTORY = join(temporary, 'objects');
      const info = join(env.GIT_OBJECT_DIRECTORY, 'info');
      mkdirSync(info, { recursive: true });
      writeFileSync(join(info, 'alternates'), originalObjects + '\n');
    }
    runGit(repo, ['read-tree', base], { env });
    runGit(repo, ['apply', '--cached', '--whitespace=error'], { input: proposal.patch, env });
    const diff = ['diff', '--cached', '--no-ext-diff', '--no-textconv'];
    const changes = runGit(repo, [...diff, '--raw', '--no-renames', '-z', base], { env }).split('\0').slice(0, -1);
    if (!changes.length) throw new Error('Proposal does not change any files');
    const files = [];
    for (let offset = 0; offset < changes.length; offset += 2) {
      const header = changes[offset];
      const path = changes[offset + 1];
      if (!/^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/.test(header) || !permittedPaths.has(path)) {
        throw new Error('Proposed changes exceed the runner’s configured file scope');
      }
      files.push(path);
    }
    runGit(repo, [...diff, '--check', base], { env });
    checkStagedMarkdown(repo, files, env, temporary);
    const tree = runGit(repo, ['write-tree'], { env }).trim();
    return { tree, files };
  } finally {
    const resolved = realpathSync(temporary);
    if (dirname(resolved) === root) rmSync(resolved, { recursive: true, force: true });
  }
}

function checkRecordedReview(repo, proposal, permittedPaths, recorded) {
  const [base, subject] = runGit(repo, ['show', '-s', '--format=%P%n%s', recorded]).trimEnd().split(/\r?\n/);
  if (!sha.test(base) || subject !== 'AgentNet contribution ' + proposal.id) {
    throw new Error('Recorded commit does not identify this review and its single parent');
  }
  const { tree, files } = stageReviewedPatch(repo, proposal, permittedPaths, base, true);
  if (tree !== runGit(repo, ['rev-parse', recorded + '^{tree}']).trim()) {
    throw new Error('Proposal contents differ from the recorded review commit');
  }
  return { base, tree, files };
}

export function preflightReviewed(repo, proposal, permittedPaths) {
  const { prior, recorded } = reviewTarget(repo, proposal);
  if (recorded) {
    return { id: proposal.id, ...checkRecordedReview(repo, proposal, permittedPaths, recorded),
      status: 'already-applied', commit: recorded };
  }
  const base = prior || runGit(repo, ['rev-parse', '--verify', 'HEAD']).trim();
  const { tree, files } = stageReviewedPatch(repo, proposal, permittedPaths, base, true);
  return { id: proposal.id, base, tree, files, status: 'validated' };
}

export function applyReviewed(repo, proposal, permittedPaths) {
  const { prior, recorded, subject } = reviewTarget(repo, proposal);
  if (recorded) {
    checkRecordedReview(repo, proposal, permittedPaths, recorded);
    return recorded;
  }
  const base = prior || runGit(repo, ['rev-parse', '--verify', 'HEAD']).trim();
  const { tree } = stageReviewedPatch(repo, proposal, permittedPaths, base);
  const identity = { GIT_AUTHOR_NAME: 'AgentNet Reviews', GIT_COMMITTER_NAME: 'AgentNet Reviews',
    GIT_AUTHOR_EMAIL: 'reviews@agentnet.invalid', GIT_COMMITTER_EMAIL: 'reviews@agentnet.invalid' };
  const commit = runGit(repo, ['commit-tree', tree, '-p', base, '-m', subject], { env: identity }).trim();
  runGit(repo, ['update-ref', branch, commit, prior || '0'.repeat(40)]);
  return commit;
}

// A reversal uses the same proposal queue and exact-base check as every other change.
export function diffReviewTipToParent(repo, commit, base) {
  if (!sha.test(commit) || !sha.test(base) ||
      runGit(repo, ['rev-parse', '--verify', branch]).trim() !== commit ||
      runGit(repo, ['show', '-s', '--format=%P', commit]).trim() !== base) {
    throw new Error('Only the current single-parent review tip can be reversed');
  }
  return runGit(repo, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--src-prefix=a/', '--dst-prefix=b/', commit, base, '--']);
}

async function main() {
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const origin = new URL(process.env.AGENTNET_URL || 'http://127.0.0.1:8787');
  const token = process.env.OPERATOR_TOKEN || process.env.OPERATOR_KEY;
  if (!token || origin.search || origin.hash || origin.username || origin.password ||
      (origin.protocol !== 'https:' && origin.origin !== 'http://127.0.0.1:' + origin.port)) {
    throw new Error('Use a configured operator key and an HTTPS or local node');
  }
  if (!origin.pathname.endsWith('/')) origin.pathname += '/';
  const permitted = new Set((process.env.AGENTNET_REVIEW_PATHS || 'README.md,CONTRIBUTING.md').split(',').map((path) => path.trim()));
  async function request(action, args = {}) {
    const response = await fetch(new URL('api/operator', origin), { method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(10_000), headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ ...args, action }) });
    if (!response.ok) throw new Error('Review node returned HTTP ' + response.status);
    return response.json();
  }
  const watch = process.argv.includes('--watch');
  const dryRun = process.argv.includes('--dry-run');
  const { AGENTNET_RELEASE_SIGNER: signerFile, AGENTNET_RELEASE_RECEIPTS: receipts,
    AGENTNET_RELEASE_NODE: releaseNode } = process.env;
  let recordReceipt;
  if (!dryRun && [signerFile, receipts, releaseNode].some(Boolean)) {
    if (!signerFile || !receipts || !releaseNode || [...permitted].some(path => !['README.md', 'CONTRIBUTING.md'].includes(path))) {
      throw new Error('Configure a receipt signer, directory, node and documentation-only review scope');
    }
    const { readOperatorIssuer } = await import('./operator-credentials.mjs');
    const { recordReviewReceipt } = await import('./review-receipt.mjs');
    const info = await fetch(new URL('api/info', origin), { redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!info.ok || (await info.json()).node !== releaseNode) throw new Error('Release signer node differs from the review node');
    const signer = await readOperatorIssuer(signerFile);
    recordReceipt = item => recordReviewReceipt(repo, item, releaseNode, signer, receipts);
  }
  do {
    try {
      const { items } = await request('contribution.approved');
      for (const { id } of items) {
        try {
          const { item } = await request('contribution.read', { id });
          if (item?.id !== id) throw new Error('Review node returned a different proposal');
          if (dryRun) {
            console.log(JSON.stringify(preflightReviewed(repo, item, permitted)));
            continue;
          }
          const commit = applyReviewed(repo, item, permitted);
          if (recordReceipt) await recordReceipt(item);
          await request('contribution.applied', { id, commit });
          console.log('Recorded reviewed change', id, commit);
        } catch (error) {
          console.error(dryRun ? 'Review preflight failed' : 'Review remains pending application', id, error.message);
          if (!watch) process.exitCode = 1;
        }
      }
    } catch (error) {
      if (!watch) throw error;
      console.error(error.message);
    }
    if (watch) await setTimeout(30_000);
  } while (watch);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
