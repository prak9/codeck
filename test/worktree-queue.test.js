import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AlwaysOnStore } from '../src/always-on-store.js';
import { WorkstationStore } from '../src/workstation-store.js';
import { createWorkstationInbox } from '../src/workstation-inbox.js';
import {
  cleanChildEnv,
  createWorktreeQueue,
  evaluateTrustMergeGate,
  scanRepoWorktrees,
  transitionTrustMode,
  validateLinkedWorktree,
} from '../src/worktree-queue.js';
import { formatCliHelp, normalizeCliArgv, runCodeck } from '../src/codeck-client.js';

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args]);
  return stdout.trim();
}

async function initTempRepo(rootDir) {
  const repoDir = path.join(rootDir, 'target-repo');
  await fs.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.email', 'test@codeck.local']);
  await git(repoDir, ['config', 'user.name', 'Codeck Test']);
  await fs.writeFile(path.join(repoDir, 'math.mjs'), 'export function price(x) { return x * 2; }\n');
  await fs.writeFile(
    path.join(repoDir, 'math.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { price } from './math.mjs';\ntest('price', () => assert.equal(price(5), 10));\n`,
  );
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);
  return repoDir;
}

test('validateLinkedWorktree blocks primary checkout and scanRepoWorktrees flags inside-repo pollution', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-wt-guard-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const repoDir = await initTempRepo(tmp);

  await assert.rejects(
    () => validateLinkedWorktree(repoDir),
    (err) => err.status === 403 && err.code === 'PRIMARY_CHECKOUT_FORBIDDEN',
  );

  // Create a polluted linked worktree inside the repo tree and verify scanRepoWorktrees flags it.
  const polluted = path.join(repoDir, '.claude', 'worktrees', 'agent-leak');
  await fs.mkdir(path.dirname(polluted), { recursive: true });
  await git(repoDir, ['worktree', 'add', '-b', 'leak-branch', polluted, 'main']);

  const valid = await validateLinkedWorktree(polluted);
  assert.equal(valid.ok, true);

  const scan = await scanRepoWorktrees(repoDir);
  assert.equal(scan.linkedCount, 1);
  assert.equal(scan.pollutionCount, 1);
  assert.ok(scan.warnings.some((w) => w.includes('repo_pollution')));
});

test('serialized merge queue catches semantic test failures, cleanly aborts rebase conflicts, enforces epoch guard, and keeps target repo 100% clean', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-wt-queue-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const repoDir = await initTempRepo(tmp);
  const queueStoreDir = path.join(tmp, 'external-worktrees');

  const alwaysOn = new AlwaysOnStore(':memory:');
  t.after(() => alwaysOn.close());
  const ws = new WorkstationStore(alwaysOn.db);
  let queue;
  const inbox = createWorkstationInbox({
    workstation: ws,
    worktreeQueue: () => queue,
    interactions: { list: async () => [], pending: async () => [] },
  });
  queue = createWorktreeQueue({
    directory: queueStoreDir,
    workstationInbox: () => inbox,
    defaultMode: 'auto',
  });

  // Create 3 isolated external worktrees
  const { worktree: wtA } = await queue.createWorktree({
    repoPath: repoDir,
    name: 'worker-a',
    testCommand: 'node --test',
  });
  const { worktree: wtB } = await queue.createWorktree({
    repoPath: repoDir,
    name: 'worker-b',
    testCommand: 'node --test',
  });
  const { worktree: wtC } = await queue.createWorktree({
    repoPath: repoDir,
    name: 'worker-c',
    testCommand: 'node --test',
  });

  // Verify external storage: zero files written inside target-repo!
  assert.ok(wtA.worktreeDir.startsWith(queueStoreDir));
  assert.equal(await git(repoDir, ['status', '--porcelain']), '');
  assert.deepEqual((await fs.readdir(repoDir)).sort(), ['.git', 'math.mjs', 'math.test.mjs']);

  // Worker A: clean multiplier change 2x -> 3x + updated test
  await fs.writeFile(path.join(wtA.worktreeDir, 'math.mjs'), 'export function price(x) { return x * 3; }\n');
  await fs.writeFile(
    path.join(wtA.worktreeDir, 'math.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { price } from './math.mjs';\ntest('price', () => assert.equal(price(5), 15));\n`,
  );
  await git(wtA.worktreeDir, ['add', '.']);
  await git(wtA.worktreeDir, ['commit', '-m', 'feat(A): 3x']);

  // Worker B: different file (no git conflict!) assuming old 2x -> semantic test failure after rebase!
  await fs.writeFile(
    path.join(wtB.worktreeDir, 'consumer.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { price } from './math.mjs';\ntest('consumer old 2x', () => assert.equal(price(5), 10));\n`,
  );
  await git(wtB.worktreeDir, ['add', '.']);
  await git(wtB.worktreeDir, ['commit', '-m', 'feat(B): consumer test']);

  // Worker C: edits same line in math.mjs -> real git conflict with A!
  await fs.writeFile(path.join(wtC.worktreeDir, 'math.mjs'), 'export function price(x) { return x * 10; }\n');
  await git(wtC.worktreeDir, ['add', '.']);
  await git(wtC.worktreeDir, ['commit', '-m', 'feat(C): conflict 10x']);

  // Enqueue A, B, C concurrently into serialized merge queue
  const [resA, resB, resC] = await Promise.all([
    queue.mergeWorktree(wtA.id),
    queue.mergeWorktree(wtB.id),
    queue.mergeWorktree(wtC.id),
  ]);

  assert.equal(resA.status, 'merged');
  assert.ok(resA.mergedSha);
  assert.equal(resB.status, 'parked_test_failed');
  assert.ok(resB.inboxProposalId);
  assert.equal(resC.status, 'parked_conflict');
  assert.ok(resC.inboxProposalId);

  // Verify Worker C was cleanly aborted (NOT stuck mid-rebase!)
  const cGitDir = await git(wtC.worktreeDir, ['rev-parse', '--absolute-git-dir']);
  const rebaseLeft = await fs.access(path.join(cGitDir, 'rebase-merge')).then(() => true).catch(() => false);
  assert.equal(rebaseLeft, false, 'rebase --abort must leave worktree clean');
  assert.equal(await git(wtC.worktreeDir, ['status', '--porcelain']), '');

  // Verify target repo is clean, still passes tests, and contains ONLY Worker A's merge
  assert.equal(await git(repoDir, ['status', '--porcelain']), '');
  assert.deepEqual((await fs.readdir(repoDir)).sort(), ['.git', 'math.mjs', 'math.test.mjs']);
  await execFileAsync('node', ['--test'], { cwd: repoDir });

  // Mid-flight Trust Dial epoch transition: auto (e1) -> supervised (e2) blocks stale-epoch worktree!
  const { worktree: wtD } = await queue.createWorktree({
    repoPath: repoDir,
    name: 'worker-d',
    testCommand: 'node --test',
  });
  await fs.writeFile(path.join(wtD.worktreeDir, 'NOTE.md'), '# hello\n');
  await git(wtD.worktreeDir, ['add', '.']);
  await git(wtD.worktreeDir, ['commit', '-m', 'docs(D): add note']);

  const modeRes = await queue.setMode({ repoPath: repoDir, mode: 'supervised', reason: 'tighten before deploy' });
  assert.equal(modeRes.mode.effectiveMode, 'supervised');
  assert.equal(modeRes.mode.epoch, 2);

  const resD = await queue.mergeWorktree(wtD.id);
  assert.equal(resD.status, 'parked_approval');
  assert.equal(resD.code, 'STALE_EPOCH');
  assert.ok(resD.inboxProposalId);

  // Approving via Workstation Inbox merges cleanly with cached green test pass!
  const accepted = await inbox.acceptProposal(resD.inboxProposalId);
  assert.equal(accepted.proposal.status, 'accepted');
  assert.equal(accepted.proposal.dispatchResult.mode, 'worktree_merge');
  assert.equal(accepted.proposal.dispatchResult.status, 'merged');
  assert.ok(await fs.readFile(path.join(repoDir, 'NOTE.md'), 'utf8'));

  // Verify scan shows zero repo pollution on target repo
  const scan = await queue.scan(repoDir);
  assert.equal(scan.pollutionCount, 0);
});

test('supervised mode TOCTOU guard blocks Inbox approve if branch HEAD changed, and stale PID lock is recovered', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-wt-toctou-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const repoDir = await initTempRepo(tmp);
  const queueStoreDir = path.join(tmp, 'external-worktrees');

  const alwaysOn = new AlwaysOnStore(':memory:');
  t.after(() => alwaysOn.close());
  const ws = new WorkstationStore(alwaysOn.db);
  let queue;
  const inbox = createWorkstationInbox({
    workstation: ws,
    worktreeQueue: () => queue,
    interactions: { list: async () => [], pending: async () => [] },
  });
  queue = createWorktreeQueue({
    directory: queueStoreDir,
    workstationInbox: () => inbox,
    defaultMode: 'supervised',
  });

  const { worktree: wt } = await queue.createWorktree({
    repoPath: repoDir,
    name: 'feat-supervised',
    testCommand: 'node --test',
  });
  await fs.writeFile(path.join(wt.worktreeDir, 'EXTRA.md'), 'v1\n');
  await git(wt.worktreeDir, ['add', '.']);
  await git(wt.worktreeDir, ['commit', '-m', 'v1']);

  // Plant a stale PID lock before merge and ensure queue cleans and recovers it.
  const lockPath = path.join(queueStoreDir, wt.repoKey, 'merge.lock');
  await fs.writeFile(lockPath, '99999999\n1700000000000\n', { mode: 0o600 });

  const parked = await queue.mergeWorktree(wt.id);
  assert.equal(parked.status, 'parked_approval');
  assert.equal(parked.code, 'SUPERVISED_MODE_GATE');
  assert.ok(parked.inboxProposalId);

  // Add an unreviewed commit after parking -> Inbox approve MUST reject with 409 HEAD_CHANGED!
  await fs.writeFile(path.join(wt.worktreeDir, 'EXTRA.md'), 'v2 unreviewed\n');
  await git(wt.worktreeDir, ['add', '.']);
  await git(wt.worktreeDir, ['commit', '-m', 'v2 unreviewed']);

  await assert.rejects(
    () => inbox.acceptProposal(parked.inboxProposalId),
    (err) => err.status === 409 && /已变化/.test(err.message),
  );

  // Cleanup removes worktree and branch cleanly
  const cleaned = await queue.cleanupWorktree(wt.id, { force: true });
  assert.equal(cleaned.status, 'cleaned');
});

test('trust mode transitions, gate evaluation, and CLI worktree/meditate routing work as documented', async () => {
  const m1 = transitionTrustMode(null, 'auto', { requestedBy: 'owner', reason: 'trusted' });
  assert.equal(m1.effectiveMode, 'auto');
  assert.equal(m1.epoch, 2);
  assert.equal(evaluateTrustMergeGate(m1, 2).allowed, true);
  assert.equal(evaluateTrustMergeGate(m1, 1).code, 'STALE_EPOCH');

  const m2 = transitionTrustMode(m1, 'manual', { requestedBy: 'owner', reason: 'freeze' });
  assert.equal(evaluateTrustMergeGate(m2, 3).code, 'MANUAL_MODE_GATE');

  assert.deepEqual(normalizeCliArgv(['wt', 'list']), ['worktree', 'list']);
  assert.match(formatCliHelp('wt'), /仓外隔离 Worktree/);
  assert.match(formatCliHelp('inbox'), /meditate/);

  const calls = [];
  const fakeReq = async (_conn, endpoint, method = 'GET', body) => {
    calls.push({ endpoint, method, body });
    return { ok: true };
  };
  await runCodeck(['worktree', 'scan', '--repo', '/tmp'], {}, { request: fakeReq });
  await runCodeck(['worktree', 'mode', '--repo', '/tmp', '--set', 'supervised', '--reason', 'safe'], {}, { request: fakeReq });
  await runCodeck(['worktree', 'merge', 'wt-demo-123456', '--approve'], {}, { request: fakeReq });
  await runCodeck(['inbox', 'review', 'run', '--mode', 'semantic', '--provider', 'agy'], {}, { request: fakeReq });
  await runCodeck(['inbox', 'review', 'meditate', '--list'], {}, { request: fakeReq });

  assert.equal(calls[0].endpoint, '/api/worktrees/scan');
  assert.equal(calls[1].endpoint, '/api/worktrees/mode');
  assert.equal(calls[1].body.mode, 'supervised');
  assert.equal(calls[2].endpoint, '/api/worktrees/wt-demo-123456/merge');
  assert.equal(calls[2].body.approve, true);
  assert.equal(calls[3].endpoint, '/api/nightly-reviews/run');
  assert.equal(calls[3].body.mode, 'semantic');
  assert.equal(calls[4].endpoint, '/api/nightly-reviews/meditate');
});


test('regression guards: CODECK_TOKEN stripped from test env, detached/wrong branch blocked, proposal never wedges in dispatching, and testCommandKey checked on reuse', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-wt-sec-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const repoDir = await initTempRepo(tmp);
  const queueStoreDir = path.join(tmp, 'external-worktrees');

  // 1. Verify CODECK_* secrets are stripped from child env
  const prevTok = process.env.CODECK_TOKEN;
  process.env.CODECK_TOKEN = 'super-secret-owner-token';
  try {
    const cleaned = cleanChildEnv();
    assert.equal(cleaned.CODECK_TOKEN, undefined, 'CODECK_TOKEN must be stripped from child env');
  } finally {
    if (prevTok === undefined) delete process.env.CODECK_TOKEN;
    else process.env.CODECK_TOKEN = prevTok;
  }

  const alwaysOn = new AlwaysOnStore(':memory:');
  t.after(() => alwaysOn.close());
  const ws = new WorkstationStore(alwaysOn.db);
  let queue;
  const inbox = createWorkstationInbox({
    workstation: ws,
    worktreeQueue: () => queue,
    interactions: { list: async () => [], pending: async () => [] },
  });
  queue = createWorktreeQueue({
    directory: queueStoreDir,
    workstationInbox: () => inbox,
    defaultMode: 'supervised',
  });

  const { worktree: wt } = await queue.createWorktree({
    repoPath: repoDir,
    name: 'sec-branch',
    testCommand: 'node --test',
  });
  await fs.writeFile(path.join(wt.worktreeDir, 'A.md'), 'hello\n');
  await git(wt.worktreeDir, ['add', '.']);
  await git(wt.worktreeDir, ['commit', '-m', 'add A']);

  // 2. Detached HEAD inside worktree MUST be blocked before test/merge!
  const sha = await git(wt.worktreeDir, ['rev-parse', 'HEAD']);
  await git(wt.worktreeDir, ['checkout', '--detach', sha]);
  await assert.rejects(
    () => queue.mergeWorktree(wt.id),
    (err) => err.status === 409 && err.code === 'WORKTREE_WRONG_BRANCH',
  );
  await git(wt.worktreeDir, ['checkout', wt.branch]);

  // 3. Park with weak override testCommand='true' -> approving with default wt.testCommand MUST re-run real testCommand (not reuse weak override!)
  await fs.writeFile(
    path.join(wt.worktreeDir, 'broken.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fails', () => assert.equal(1, 2));\n`,
  );
  await git(wt.worktreeDir, ['add', '.']);
  await git(wt.worktreeDir, ['commit', '-m', 'add failing test']);

  const parkedWeak = await queue.mergeWorktree(wt.id, { testCommand: 'true' });
  assert.equal(parkedWeak.status, 'parked_approval');
  assert.ok(parkedWeak.inboxProposalId);

  // Approving via Inbox must re-run full wt.testCommand ('node --test'), FAIL, and NOT leave proposal wedged in 'dispatching'!
  await assert.rejects(() => inbox.acceptProposal(parkedWeak.inboxProposalId), (err) => err.status === 409);
  const propAfterFail = ws.listProposals({ statuses: ['failed', 'pending', 'dispatching'], limit: 10 })
    .find((p) => p.id === parkedWeak.inboxProposalId);
  assert.equal(propAfterFail?.status, 'failed', 'proposal must transition to failed, NEVER wedge in dispatching');

  // 4. Transient 409 (dirty primary repo) must roll proposal back to 'pending' so it stays retryable/dismissable!
  await fs.rm(path.join(wt.worktreeDir, 'broken.test.mjs'));
  await git(wt.worktreeDir, ['add', '.']);
  await git(wt.worktreeDir, ['commit', '-m', 'remove failing test']);
  const parkedGood = await queue.mergeWorktree(wt.id);
  assert.equal(parkedGood.status, 'parked_approval');

  await fs.writeFile(path.join(repoDir, 'UNTRACKED_TMP.txt'), 'dirty');
  await assert.rejects(
    () => inbox.acceptProposal(parkedGood.inboxProposalId),
    (err) => err.status === 409 && err.code === 'PRIMARY_REPO_DIRTY',
  );
  const propAfterDirty = ws.listProposals({ statuses: ['pending', 'failed', 'dispatching'], limit: 10 })
    .find((p) => p.id === parkedGood.inboxProposalId);
  assert.equal(propAfterDirty?.status, 'pending', 'transient dirty-repo 409 must roll proposal back to pending');

  // Clean dirty file -> retry approve succeeds!
  await fs.rm(path.join(repoDir, 'UNTRACKED_TMP.txt'));
  const merged = await inbox.acceptProposal(parkedGood.inboxProposalId);
  assert.equal(merged.proposal.status, 'accepted');
  assert.equal(merged.proposal.dispatchResult.status, 'merged');
});
