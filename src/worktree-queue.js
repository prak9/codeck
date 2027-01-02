import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { execWithTimeout } from './spawn-exec.js';

const execFileAsync = promisify(execFile);

export const TRUST_MODES = Object.freeze(['manual', 'supervised', 'auto']);

const SAFE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/u;
const SAFE_BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9/._-]{0,95}$/u;
const SAFE_ID_RE = /^wt-[a-z0-9-]+$/i;
const MAX_TRANSITION_HISTORY = 50;
const DEFAULT_TEST_TIMEOUT_MS = 300_000;
const MAX_TEST_TIMEOUT_MS = 1_200_000;
const DEFAULT_LOCK_TIMEOUT_MS = 60_000;

function queueError(status, message, code = '') {
  const err = Object.assign(new Error(message), { status });
  if (code) err.code = code;
  return err;
}

function slugify(value, fallback = 'repo') {
  const clean = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32);
  return clean || fallback;
}

function clipTail(text, max = 1800) {
  const clean = String(text || '').trim();
  if (clean.length <= max) return clean;
  return `…${clean.slice(-(max - 1))}`;
}

function validateBranchName(branch, label = '分支名') {
  const clean = String(branch || '').trim();
  if (!clean || !SAFE_BRANCH_RE.test(clean) || clean.includes('..') || clean.startsWith('-') || clean.endsWith('.lock') || clean.endsWith('/')) {
    throw queueError(400, `${label}格式无效：${clean}`);
  }
  return clean;
}

function validateWorktreeName(name) {
  const clean = String(name || '').trim();
  if (!clean || !SAFE_NAME_RE.test(clean) || clean.includes('..')) {
    throw queueError(400, 'worktree 名称仅支持字母、数字、点、下划线和连字符（1-48 位）');
  }
  return clean;
}

function normalizeTestCommand(cmd) {
  if (cmd == null) return null;
  if (Array.isArray(cmd)) {
    const parts = cmd.map((s) => String(s ?? '').trim()).filter(Boolean);
    if (!parts.length) return '';
    if (parts.some((p) => p.includes('\0'))) throw queueError(400, '测试命令不能包含空字节');
    return parts;
  }
  const str = String(cmd).trim();
  if (!str) return '';
  if (str.length > 500 || str.includes('\0') || /[\r\n]/.test(str)) {
    throw queueError(400, '测试命令须为单行文本且不超过 500 字');
  }
  return str;
}

async function atomicWrite(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, content, { mode: 0o600, encoding: 'utf8' });
    await fs.rename(tmp, filePath);
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

export function cleanChildEnv(extra = {}) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  for (const key of Object.keys(env)) {
    if (key.startsWith('CODECK_')) delete env[key];
  }
  return { ...env, ...extra };
}

async function runGit(cwd, args, { timeoutMs = 30_000 } = {}) {
  const { stdout, stderr } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: cleanChildEnv(),
  });
  return { stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function readLockPid(lockPath) {
  const raw = await fs.readFile(lockPath, 'utf8');
  const first = raw.split('\n')[0]?.trim() || '';
  const pid = Number.parseInt(first, 10);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('invalid lock pid');
  return pid;
}

async function tryBreakStaleLock(lockPath) {
  const breakerPath = `${lockPath}.breaker`;
  let breakerHeld = false;
  try {
    const fd = await fs.open(breakerPath, 'wx', 0o600);
    await fd.writeFile(`${process.pid}\n${Date.now()}\n`);
    await fd.close();
    breakerHeld = true;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      // Reclaim abandoned breaker only if stale > 10s
      const bStat = await fs.lstat(breakerPath).catch(() => null);
      if (bStat && (Date.now() - bStat.mtimeMs) > 10_000) {
        await fs.rm(breakerPath, { force: true }).catch(() => {});
      }
      return false;
    }
    return false;
  }
  try {
    const statBefore = await fs.lstat(lockPath).catch(() => null);
    if (!statBefore || statBefore.isSymbolicLink()) return false;
    let holderPid;
    try {
      holderPid = await readLockPid(lockPath);
    } catch (readErr) {
      if (readErr?.code === 'ENOENT') return false;
      // Never delete on transient OS/permission I/O errors (EACCES/EMFILE/EIO).
      if (readErr?.code) return false;
      // Invalid/corrupt content: only clear once older than 5s grace window.
      if ((Date.now() - statBefore.mtimeMs) < 5_000) return false;
      const statAfter = await fs.lstat(lockPath).catch(() => null);
      if (statAfter && statAfter.ino === statBefore.ino && statAfter.dev === statBefore.dev) {
        await fs.rm(lockPath, { force: true }).catch(() => {});
        return true;
      }
      return false;
    }
    if (isPidAlive(holderPid)) return false;
    const statAfter = await fs.lstat(lockPath).catch(() => null);
    if (statAfter && statAfter.ino === statBefore.ino && statAfter.dev === statBefore.dev) {
      await fs.rm(lockPath, { force: true }).catch(() => {});
      return true;
    }
    return false;
  } finally {
    if (breakerHeld) await fs.rm(breakerPath, { force: true }).catch(() => {});
  }
}

async function acquireExternalLock(lockPath, { timeoutMs = DEFAULT_LOCK_TIMEOUT_MS } = {}) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + Math.max(1000, timeoutMs);

  while (true) {
    const tmp = `${lockPath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      await fs.writeFile(tmp, `${process.pid}\n${Date.now()}\n`, { mode: 0o600, flag: 'wx' });
      try {
        await fs.link(tmp, lockPath);
        const myStat = await fs.lstat(lockPath).catch(() => null);
        await fs.rm(tmp, { force: true }).catch(() => {});
        return async () => {
          try {
            const curStat = await fs.lstat(lockPath).catch(() => null);
            const ownerPid = await readLockPid(lockPath);
            if (ownerPid === process.pid && (!myStat || !curStat || curStat.ino === myStat.ino)) {
              await fs.rm(lockPath, { force: true });
            }
          } catch {}
        };
      } catch (linkErr) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        if (linkErr?.code !== 'EEXIST') throw linkErr;
      }
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      if (err?.code !== 'EEXIST') throw err;
    }

    if (await tryBreakStaleLock(lockPath)) continue;

    if (Date.now() >= deadline) {
      throw queueError(409, `等待仓库合并锁超时（${lockPath}）`, 'MERGE_LOCK_TIMEOUT');
    }
    await new Promise((r) => setTimeout(r, 120));
  }
}

/**
 * Structurally verifies that `checkoutDir` exists, is a git checkout, and is a
 * linked worktree (NEVER the primary checkout). Adapted from Noodle's enforcement.go.
 */
export async function validateLinkedWorktree(checkoutDir) {
  const raw = String(checkoutDir || '').trim();
  if (!raw || !path.isAbsolute(raw) || raw.includes('\0')) {
    throw queueError(400, 'worktree 路径必须为绝对路径', 'INVALID_WORKTREE_PATH');
  }
  let real;
  try {
    real = await fs.realpath(raw);
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) throw new Error('not dir');
  } catch {
    throw queueError(400, `worktree 目录不存在：${raw}`, 'WORKTREE_NOT_FOUND');
  }
  let gitDir;
  let commonDir;
  try {
    gitDir = (await runGit(real, ['rev-parse', '--absolute-git-dir'])).stdout;
    commonDir = (await runGit(real, ['rev-parse', '--git-common-dir'])).stdout;
  } catch {
    throw queueError(400, `路径不是有效的 Git 检出目录：${real}`, 'NOT_GIT_WORKTREE');
  }
  const absGit = await fs.realpath(path.resolve(real, gitDir)).catch(() => path.resolve(real, gitDir));
  const absCommon = await fs.realpath(path.resolve(real, commonDir)).catch(() => path.resolve(real, commonDir));
  if (absGit === absCommon) {
    throw queueError(403, `禁止在主检出目录直接执行隔离任务：${real}`, 'PRIMARY_CHECKOUT_FORBIDDEN');
  }
  return { ok: true, realPath: real, gitDir: absGit, commonDir: absCommon };
}

/**
 * Resolves and validates a primary Git repository root via fs.realpath().
 * Rejects linked worktrees so Codeck always anchors external queues to the primary repo.
 */
export async function resolvePrimaryRepoRoot(repoPath) {
  const raw = String(repoPath || '').trim();
  if (!raw || !path.isAbsolute(raw) || raw.includes('\0')) {
    throw queueError(400, '仓库路径必须为绝对路径');
  }
  let real;
  try {
    real = await fs.realpath(raw);
  } catch {
    throw queueError(400, `仓库目录不存在或不可访问：${raw}`);
  }
  let toplevel;
  try {
    toplevel = (await runGit(real, ['rev-parse', '--show-toplevel'])).stdout;
  } catch {
    throw queueError(400, `目标目录不是 Git 仓库：${real}`);
  }
  const realTop = await fs.realpath(toplevel);
  const gitDir = (await runGit(realTop, ['rev-parse', '--absolute-git-dir'])).stdout;
  const commonDir = (await runGit(realTop, ['rev-parse', '--git-common-dir'])).stdout;
  const absGit = await fs.realpath(path.resolve(realTop, gitDir)).catch(() => path.resolve(realTop, gitDir));
  const absCommon = await fs.realpath(path.resolve(realTop, commonDir)).catch(() => path.resolve(realTop, commonDir));
  if (absGit !== absCommon) {
    throw queueError(400, `请指定主仓库根目录，而非 linked worktree：${realTop}`);
  }
  return realTop;
}

export function computeRepoKey(realRepoRoot) {
  const slug = slugify(path.basename(realRepoRoot), 'repo');
  const hash = crypto.createHash('sha256').update(realRepoRoot).digest('hex').slice(0, 8);
  return `${slug}-${hash}`;
}

/**
 * Read-only audit of all git worktrees attached to a repo, detecting repo pollution
 * (linked worktrees created inside the repo tree) and missing/stale worktrees.
 */
export async function scanRepoWorktrees(repoPath) {
  const repoRoot = await resolvePrimaryRepoRoot(repoPath);
  const [{ stdout: wtRaw }, { stdout: baseBranch }] = await Promise.all([
    runGit(repoRoot, ['worktree', 'list', '--porcelain']),
    runGit(repoRoot, ['branch', '--show-current']),
  ]);

  const entries = [];
  let cur = null;
  for (const line of wtRaw.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur) entries.push(cur);
      const wtPath = line.slice(9).trim();
      cur = {
        path: wtPath,
        head: '',
        branch: '',
        detached: false,
        prunable: false,
        isPrimary: false,
        insideRepo: false,
        dirtyCount: 0,
        aheadCount: 0,
      };
    } else if (cur) {
      if (line.startsWith('HEAD ')) cur.head = line.slice(5).trim();
      else if (line.startsWith('branch ')) cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
      else if (line === 'detached') cur.detached = true;
      else if (line.startsWith('prunable')) cur.prunable = true;
    }
  }
  if (cur) entries.push(cur);

  const warnings = [];
  for (const item of entries) {
    const resolved = await fs.realpath(item.path).catch(() => path.resolve(item.path));
    item.isPrimary = resolved === repoRoot;
    item.insideRepo = !item.isPrimary && resolved.startsWith(`${repoRoot}${path.sep}`);
    if (item.insideRepo) {
      warnings.push(`repo_pollution: 发现仓内残留 linked worktree（${item.path}）`);
    }
    if (item.prunable) {
      warnings.push(`orphaned_worktree: 目录已缺失待清理（${item.path}）`);
    }
    if (!item.isPrimary && !item.prunable) {
      try {
        const st = await runGit(resolved, ['status', '--porcelain']);
        item.dirtyCount = st.stdout ? st.stdout.split('\n').filter(Boolean).length : 0;
        if (baseBranch) {
          const cnt = await runGit(resolved, ['rev-list', '--count', `${baseBranch}..HEAD`]);
          item.aheadCount = Number.parseInt(cnt.stdout, 10) || 0;
        }
      } catch {}
    }
  }

  return {
    repoRoot,
    repoKey: computeRepoKey(repoRoot),
    baseBranch,
    worktrees: entries,
    linkedCount: entries.filter((e) => !e.isPrimary).length,
    pollutionCount: entries.filter((e) => e.insideRepo).length,
    warnings,
  };
}

export function transitionTrustMode(current, newMode, { requestedBy = 'owner', reason = '', now = () => new Date() } = {}) {
  if (!TRUST_MODES.includes(newMode)) {
    throw queueError(400, `信任模式仅支持 ${TRUST_MODES.join(' / ')}`);
  }
  const base = current && typeof current === 'object'
    ? current
    : { requestedMode: 'supervised', effectiveMode: 'supervised', epoch: 1, transitions: [] };
  const nextEpoch = (Number(base.epoch) || 0) + 1;
  const record = {
    fromMode: base.effectiveMode || 'supervised',
    toMode: newMode,
    epoch: nextEpoch,
    requestedBy: String(requestedBy || 'owner').slice(0, 64),
    reason: String(reason || '').trim().slice(0, 240),
    appliedAt: now().toISOString(),
  };
  const transitions = [...(Array.isArray(base.transitions) ? base.transitions : []), record].slice(-MAX_TRANSITION_HISTORY);
  return {
    requestedMode: newMode,
    effectiveMode: newMode,
    epoch: nextEpoch,
    transitions,
  };
}

export function evaluateTrustMergeGate(modeState, effectEpoch) {
  const effectiveMode = modeState?.effectiveMode || 'supervised';
  const currentEpoch = Number(modeState?.epoch) || 1;
  if (Number.isInteger(effectEpoch) && effectEpoch !== currentEpoch) {
    return {
      allowed: false,
      code: 'STALE_EPOCH',
      reason: `信任模式代次已变更（任务签发代次 ${effectEpoch} ≠ 当前代次 ${currentEpoch}，当前模式 ${effectiveMode}），需人工审批后合并`,
    };
  }
  if (effectiveMode !== 'auto') {
    return {
      allowed: false,
      code: effectiveMode === 'manual' ? 'MANUAL_MODE_GATE' : 'SUPERVISED_MODE_GATE',
      reason: `当前仓库处于 ${effectiveMode} 模式，已通过 rebase 与单测预检，等待人工批准后合并`,
    };
  }
  return { allowed: true, code: '', reason: '' };
}

async function detectDefaultTestCommand(repoRoot) {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
    if (pkg?.scripts?.test && !/no test specified/i.test(String(pkg.scripts.test))) {
      return 'npm test';
    }
  } catch {}
  return '';
}

async function executeTestGate(worktreeDir, testCommand, timeoutMs) {
  const boundedTimeout = Math.max(5_000, Math.min(MAX_TEST_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_TEST_TIMEOUT_MS));
  const startedAt = Date.now();
  const env = cleanChildEnv();
  const cmd = Array.isArray(testCommand) ? testCommand[0] : '/bin/sh';
  const args = Array.isArray(testCommand) ? testCommand.slice(1) : ['-c', testCommand];
  try {
    const out = await execWithTimeout(cmd, args, {
      cwd: worktreeDir,
      timeoutMs: boundedTimeout,
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
    return {
      passed: true,
      durationMs: Date.now() - startedAt,
      exitCode: 0,
      outputTail: clipTail([out.stdout, out.stderr].filter(Boolean).join('\n'), 1200),
    };
  } catch (error) {
    return {
      passed: false,
      durationMs: Date.now() - startedAt,
      exitCode: Number.isInteger(error?.code) ? error.code : 1,
      timedOut: Boolean(error?.timedOut || error?.killed || error?.signal === 'SIGTERM' || error?.code === 'ETIMEDOUT'),
      outputTail: clipTail([error?.stderr, error?.stdout, error?.message].filter(Boolean).join('\n'), 1800),
    };
  }
}

export function createWorktreeQueue({
  directory,
  workstationInbox = null,
  defaultMode = 'supervised',
  now = () => new Date(),
  testRunner = executeTestGate,
} = {}) {
  const rootDir = path.resolve(directory);
  const repoQueues = new Map();
  const idToRepoKey = new Map();

  if (!TRUST_MODES.includes(defaultMode)) {
    throw new Error(`Invalid defaultMode: ${defaultMode}`);
  }

  function repoDir(repoKey) {
    return path.join(rootDir, repoKey);
  }
  function statePathFor(repoKey) {
    return path.join(repoDir(repoKey), 'state.json');
  }
  function lockPathFor(repoKey) {
    return path.join(repoDir(repoKey), 'merge.lock');
  }
  function stateLockPathFor(repoKey) {
    return path.join(repoDir(repoKey), 'state.lock');
  }
  function checkoutsDirFor(repoKey) {
    return path.join(repoDir(repoKey), 'checkouts');
  }
  function ledgerPathFor(repoKey) {
    return path.join(repoDir(repoKey), 'merge-ledger.tsv');
  }

  async function withStateMutation(repoKey, repoRoot, mutator) {
    const release = await acquireExternalLock(stateLockPathFor(repoKey), { timeoutMs: 15_000 });
    try {
      const state = await readRepoState(repoKey, repoRoot);
      const res = await mutator(state);
      await writeRepoState(state);
      return { state, result: res };
    } finally {
      await release();
    }
  }

  async function assertContainedWorktreeRealpath(repoKey, wtPath) {
    const checkoutsDir = checkoutsDirFor(repoKey);
    const realCheckouts = await fs.realpath(checkoutsDir).catch(() => null);
    if (!realCheckouts) throw queueError(403, 'worktree 外部隔离目录不存在');
    const lstat = await fs.lstat(wtPath).catch(() => null);
    if (!lstat || lstat.isSymbolicLink() || !lstat.isDirectory()) {
      throw queueError(403, 'worktree 路径必须为真实隔离目录（禁止符号链接）');
    }
    const realWt = await fs.realpath(wtPath);
    if (!realWt.startsWith(`${realCheckouts}${path.sep}`)) {
      throw queueError(403, 'worktree 真实路径越界，不在 Codeck 外部隔离目录内');
    }
    return realWt;
  }

  function withRepoQueue(repoKey, fn) {
    const prev = repoQueues.get(repoKey) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(() => {}, () => {}).finally(() => {
      if (repoQueues.get(repoKey) === tail) repoQueues.delete(repoKey);
    });
    repoQueues.set(repoKey, tail);
    return run;
  }

  async function readRepoState(repoKey, repoRoot = '') {
    try {
      const parsed = JSON.parse(await fs.readFile(statePathFor(repoKey), 'utf8'));
      return {
        schemaVersion: 1,
        repoKey,
        repoRoot: parsed.repoRoot || repoRoot,
        defaultBaseBranch: parsed.defaultBaseBranch || '',
        defaultTestCommand: parsed.defaultTestCommand ?? '',
        mode: parsed.mode || { requestedMode: defaultMode, effectiveMode: defaultMode, epoch: 1, transitions: [] },
        worktrees: parsed.worktrees && typeof parsed.worktrees === 'object' ? parsed.worktrees : {},
      };
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      return {
        schemaVersion: 1,
        repoKey,
        repoRoot,
        defaultBaseBranch: '',
        defaultTestCommand: '',
        mode: { requestedMode: defaultMode, effectiveMode: defaultMode, epoch: 1, transitions: [] },
        worktrees: {},
      };
    }
  }

  async function writeRepoState(state) {
    await atomicWrite(statePathFor(state.repoKey), JSON.stringify(state, null, 2));
    return state;
  }

  async function appendMergeLedger(repoKey, row) {
    const file = ledgerPathFor(repoKey);
    const header = 'timestamp\tworktree_id\tbranch\tbase_branch\tstatus\tmerged_sha\tepoch\tmode\ttests_passed\treason\n';
    let exists = false;
    try { await fs.access(file); exists = true; } catch {}
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const clean = (v) => String(v ?? '').replace(/[\t\r\n]+/gu, ' ').trim().slice(0, 240);
    const line = [
      row.timestamp || now().toISOString(),
      row.worktreeId,
      row.branch,
      row.baseBranch,
      row.status,
      row.mergedSha || '',
      row.epoch ?? '',
      row.mode || '',
      row.testsPassed === null || row.testsPassed === undefined ? '' : String(Boolean(row.testsPassed)),
      clean(row.reason || ''),
    ].join('\t') + '\n';
    await fs.appendFile(file, (exists ? '' : header) + line, { mode: 0o600, encoding: 'utf8' });
  }

  async function findWorktreeById(id) {
    const cleanId = String(id || '').trim();
    if (!SAFE_ID_RE.test(cleanId)) throw queueError(400, `无效的 worktree ID：${cleanId}`);
    let entries;
    try { entries = await fs.readdir(rootDir, { withFileTypes: true }); }
    catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const state = await readRepoState(entry.name);
        if (state.worktrees[cleanId]) {
          return { repoKey: entry.name, state, worktree: state.worktrees[cleanId] };
        }
      } catch {}
    }
    return null;
  }

  async function notifyInboxProposal(input) {
    const inbox = typeof workstationInbox === 'function' ? workstationInbox() : workstationInbox;
    if (!inbox || typeof inbox.createProposal !== 'function') return null;
    try {
      const created = await inbox.createProposal(input);
      return created?.proposal?.id || created?.id || null;
    } catch {
      return null;
    }
  }

  async function createWorktree({
    repoPath,
    name,
    baseBranch = '',
    branch = '',
    testCommand = undefined,
  } = {}) {
    const repoRoot = await resolvePrimaryRepoRoot(repoPath);
    const repoKey = computeRepoKey(repoRoot);
    const safeName = validateWorktreeName(name);
    const targetBranch = validateBranchName(branch || `codeck/${safeName}`, '分支名');

    return withRepoQueue(repoKey, async () => {
      const state = await readRepoState(repoKey, repoRoot);
      const effectiveBase = validateBranchName(
        baseBranch || state.defaultBaseBranch || (await runGit(repoRoot, ['branch', '--show-current'])).stdout || 'main',
        '基线分支',
      );
      const detectedTest = (state.defaultTestCommand === '' && testCommand === undefined)
        ? await detectDefaultTestCommand(repoRoot)
        : state.defaultTestCommand;
      const normalizedTest = testCommand !== undefined
        ? normalizeTestCommand(testCommand)
        : detectedTest;

      const checkoutsDir = checkoutsDirFor(repoKey);
      await fs.mkdir(checkoutsDir, { recursive: true, mode: 0o700 });
      const realCheckouts = await fs.realpath(checkoutsDir);
      const worktreeDir = path.join(realCheckouts, safeName);
      if (!path.resolve(worktreeDir).startsWith(`${realCheckouts}${path.sep}`)) {
        throw queueError(400, 'worktree 目标路径越界');
      }
      try {
        await fs.access(worktreeDir);
        throw queueError(409, `worktree「${safeName}」目录已存在：${worktreeDir}`);
      } catch (err) {
        if (err?.status === 409) throw err;
      }

      try {
        await runGit(repoRoot, ['worktree', 'add', '-b', targetBranch, worktreeDir, effectiveBase]);
      } catch (err) {
        throw queueError(409, `创建外部 worktree 失败：${clipTail(err?.stderr || err?.message, 300)}`);
      }

      const realWtDir = await assertContainedWorktreeRealpath(repoKey, worktreeDir);
      await validateLinkedWorktree(realWtDir);

      const { state: savedState, result: record } = await withStateMutation(repoKey, repoRoot, (latest) => {
        if (!latest.defaultBaseBranch) latest.defaultBaseBranch = effectiveBase;
        if (latest.defaultTestCommand === '' && detectedTest) latest.defaultTestCommand = detectedTest;
        const createdAt = now().toISOString();
        const id = `wt-${slugify(safeName, 'task').slice(0, 18)}-${crypto.randomUUID().slice(0, 6)}`;
        const rec = {
          id,
          repoKey,
          repoRoot,
          name: safeName,
          branch: targetBranch,
          baseBranch: effectiveBase,
          worktreeDir: realWtDir,
          testCommand: normalizedTest ?? '',
          createdEpoch: latest.mode.epoch,
          status: 'active',
          createdAt,
          updatedAt: createdAt,
          rebasedHead: null,
          lastMerge: null,
          inboxProposalId: null,
        };
        latest.worktrees[id] = rec;
        idToRepoKey.set(id, repoKey);
        return rec;
      });
      return { worktree: record, mode: savedState.mode };
    });
  }

  async function setMode({
    repoPath,
    mode,
    requestedBy = 'owner',
    reason = '',
    defaultTestCommand = undefined,
    defaultBaseBranch = undefined,
  } = {}) {
    const repoRoot = await resolvePrimaryRepoRoot(repoPath);
    const repoKey = computeRepoKey(repoRoot);
    const { state } = await withStateMutation(repoKey, repoRoot, (latest) => {
      if (mode !== undefined && mode !== null && mode !== '') {
        latest.mode = transitionTrustMode(latest.mode, mode, { requestedBy, reason, now });
      }
      if (defaultTestCommand !== undefined) {
        latest.defaultTestCommand = normalizeTestCommand(defaultTestCommand) ?? '';
      }
      if (defaultBaseBranch !== undefined && defaultBaseBranch !== '') {
        latest.defaultBaseBranch = validateBranchName(defaultBaseBranch, '默认基线分支');
      }
    });
    return {
      repoKey,
      repoRoot,
      mode: state.mode,
      defaultBaseBranch: state.defaultBaseBranch,
      defaultTestCommand: state.defaultTestCommand,
    };
  }

  async function mergeWorktree(id, {
    approve = false,
    testCommand = undefined,
    skipTests = false,
    effectEpoch = undefined,
    expectedHead = '',
    timeoutMs = DEFAULT_TEST_TIMEOUT_MS,
  } = {}) {
    let repoKey = idToRepoKey.get(String(id || '').trim()) || '';
    if (!repoKey) {
      const found = await findWorktreeById(id);
      if (!found) throw queueError(404, `未找到 worktree：${id}`);
      repoKey = found.repoKey;
      idToRepoKey.set(String(id || '').trim(), repoKey);
    }

    return withRepoQueue(repoKey, async () => {
      const release = await acquireExternalLock(lockPathFor(repoKey));
      try {
        const state = await readRepoState(repoKey);
        const wt = state.worktrees[id];
        if (!wt) throw queueError(404, `未找到 worktree：${id}`);
        if (wt.status === 'merged') {
          return { id, status: 'already_merged', worktree: wt };
        }
        if (wt.status === 'cleaned') {
          throw queueError(409, `worktree ${id} 已被清理，无法合并`);
        }

        const realWtDir = await assertContainedWorktreeRealpath(repoKey, wt.worktreeDir);
        await validateLinkedWorktree(realWtDir);

        // Verify the linked worktree actually has wt.branch checked out (never detached or wrong branch!).
        const wtCurrentBranch = (await runGit(realWtDir, ['branch', '--show-current'])).stdout;
        if (wtCurrentBranch !== wt.branch) {
          throw queueError(
            409,
            `worktree 当前检出分支为「${wtCurrentBranch || '(detached)'}」，与登记分支「${wt.branch}」不一致`,
            'WORKTREE_WRONG_BRANCH',
          );
        }

        // Verify primary repo is on baseBranch and completely clean.
        const curBase = (await runGit(state.repoRoot, ['branch', '--show-current'])).stdout;
        if (curBase !== wt.baseBranch) {
          throw queueError(409, `主仓库当前位于分支「${curBase}」，而非目标基线分支「${wt.baseBranch}」`, 'WRONG_BASE_BRANCH');
        }
        const primaryStatus = (await runGit(state.repoRoot, ['status', '--porcelain'])).stdout;
        if (primaryStatus) {
          throw queueError(409, '主仓库工作区存在未提交改动，已阻止合并以防污染', 'PRIMARY_REPO_DIRTY');
        }

        // Verify linked worktree has no uncommitted changes (avoid silent stash-pop loss).
        const wtStatus = (await runGit(realWtDir, ['status', '--porcelain'])).stdout;
        if (wtStatus) {
          throw queueError(409, 'worktree 存在未提交改动，请先在隔离目录 commit 后再触发合并队列', 'WORKTREE_DIRTY');
        }

        // TOCTOU protection when approving from Inbox: verify branch HEAD has not changed since review.
        const preRebaseHead = (await runGit(realWtDir, ['rev-parse', 'HEAD'])).stdout;
        if (expectedHead && preRebaseHead !== expectedHead) {
          throw queueError(409, `分支最新提交已变化（期望 ${expectedHead.slice(0, 8)}，当前 ${preRebaseHead.slice(0, 8)}），请重新预检后批准`, 'HEAD_CHANGED');
        }

        const aheadCount = Number.parseInt((await runGit(realWtDir, ['rev-list', '--count', `${wt.baseBranch}..HEAD`])).stdout, 10) || 0;
        if (aheadCount === 0) {
          const { result: touchedWt } = await withStateMutation(repoKey, state.repoRoot, (latest) => {
            const cur = latest.worktrees[id] || wt;
            cur.updatedAt = now().toISOString();
            latest.worktrees[id] = cur;
            return cur;
          });
          return { id, status: 'no_changes', message: '分支相对基线无新提交', worktree: touchedWt };
        }

        // Stage 1: Rebase onto latest baseBranch; unconditionally abort on conflict (fixes Noodle stuck-rebase bug).
        try {
          await runGit(realWtDir, ['rebase', wt.baseBranch], { timeoutMs: 60_000 });
        } catch (rebaseErr) {
          await runGit(realWtDir, ['rebase', '--abort']).catch(() => {});
          const conflictReason = clipTail(rebaseErr?.stderr || rebaseErr?.message || 'git rebase conflict', 400);
          const conflictAt = now().toISOString();
          const repoName = path.basename(state.repoRoot);
          const propId = await notifyInboxProposal({
            kind: 'task',
            source: 'worktree_queue',
            title: `[HARD_BLOCKER] 合并冲突挂起 · ${repoName}/${wt.branch}`,
            summary: `串行合并队列在 rebase 到 ${wt.baseBranch} 时遇到冲突，已自动执行 rebase --abort 保持 worktree 与主仓干净。请手动或派 Agent 在 ${realWtDir} 解决冲突后重新提交合并。`,
            evidence: conflictReason,
            dispatchMode: 'none',
            dedupeKey: `worktree-conflict:${wt.id}:${preRebaseHead.slice(0, 12)}`,
          });
          const { state: latestState, result: updatedWt } = await withStateMutation(repoKey, state.repoRoot, (latest) => {
            const cur = latest.worktrees[id] || wt;
            cur.status = 'parked_conflict';
            cur.updatedAt = conflictAt;
            cur.lastMerge = {
              at: conflictAt,
              status: 'parked_conflict',
              reason: conflictReason,
            };
            if (propId) cur.inboxProposalId = propId;
            latest.worktrees[id] = cur;
            return cur;
          });
          await appendMergeLedger(repoKey, {
            worktreeId: updatedWt.id,
            branch: updatedWt.branch,
            baseBranch: updatedWt.baseBranch,
            status: 'parked_conflict',
            epoch: latestState.mode.epoch,
            mode: latestState.mode.effectiveMode,
            testsPassed: null,
            reason: conflictReason,
          });
          return { id, status: 'parked_conflict', reason: conflictReason, inboxProposalId: updatedWt.inboxProposalId, worktree: updatedWt };
        }

        const rebasedHead = (await runGit(realWtDir, ['rev-parse', 'HEAD'])).stdout;
        const diffStat = (await runGit(realWtDir, ['diff', '--stat', `${wt.baseBranch}..HEAD`])).stdout;

        // Stage 2: Mandatory Post-Rebase Test Gate inside the rebased worktree (catches semantic conflicts Noodle misses!).
        // Fast-path only when explicitly approving an already-parked identical commit SHA whose post-rebase tests already passed
        // with the exact same effective test command.
        const effectiveTestCmd = testCommand !== undefined
          ? normalizeTestCommand(testCommand)
          : wt.testCommand;
        const effectiveTestKey = JSON.stringify(effectiveTestCmd ?? '');
        const canReusePassedGate = Boolean(
          approve
          && testCommand === undefined
          && wt.status === 'parked_approval'
          && rebasedHead === preRebaseHead
          && wt.lastMerge?.rebasedHead === rebasedHead
          && wt.lastMerge?.testCommandKey === effectiveTestKey
          && wt.lastMerge?.testResult?.passed === true,
        );
        let testResult = canReusePassedGate ? wt.lastMerge.testResult : null;
        if (!canReusePassedGate && !skipTests && effectiveTestCmd && (!Array.isArray(effectiveTestCmd) || effectiveTestCmd.length > 0)) {
          testResult = await testRunner(realWtDir, effectiveTestCmd, timeoutMs);
          if (!testResult.passed) {
            const failAt = now().toISOString();
            const repoName = path.basename(state.repoRoot);
            const propId = await notifyInboxProposal({
              kind: 'task',
              source: 'worktree_queue',
              title: `[HARD_BLOCKER] 合并前单测失败拦截 · ${repoName}/${wt.branch}`,
              summary: `分支 ${wt.branch} 已 rebase 到 ${wt.baseBranch}，但合并前测试门禁（${Array.isArray(effectiveTestCmd) ? effectiveTestCmd.join(' ') : effectiveTestCmd}）未通过（退出码 ${testResult.exitCode}）。主仓 ${wt.baseBranch} 未被改动。`,
              evidence: testResult.outputTail,
              dispatchMode: 'none',
              dedupeKey: `worktree-test-fail:${wt.id}:${rebasedHead.slice(0, 12)}`,
            });
            const { state: latestState, result: updatedWt } = await withStateMutation(repoKey, state.repoRoot, (latest) => {
              const cur = latest.worktrees[id] || wt;
              cur.status = 'parked_test_failed';
              cur.rebasedHead = rebasedHead;
              cur.updatedAt = failAt;
              cur.lastMerge = {
                at: failAt,
                status: 'parked_test_failed',
                rebasedHead,
                diffStat,
                testCommandKey: effectiveTestKey,
                testResult,
              };
              if (propId) cur.inboxProposalId = propId;
              latest.worktrees[id] = cur;
              return cur;
            });
            await appendMergeLedger(repoKey, {
              worktreeId: updatedWt.id,
              branch: updatedWt.branch,
              baseBranch: updatedWt.baseBranch,
              status: 'parked_test_failed',
              epoch: latestState.mode.epoch,
              mode: latestState.mode.effectiveMode,
              testsPassed: false,
              reason: `test exit ${testResult.exitCode}`,
            });
            return {
              id,
              status: 'parked_test_failed',
              rebasedHead,
              diffStat,
              testResult,
              inboxProposalId: updatedWt.inboxProposalId,
              worktree: updatedWt,
            };
          }
        }

        // Stage 3: Re-read latest Trust Dial mode & epoch under state.lock so mid-flight setMode transitions are never missed!
        const freshState = await readRepoState(repoKey, state.repoRoot);
        const stampedEpoch = Number.isInteger(effectEpoch) ? effectEpoch : wt.createdEpoch;
        if (!approve) {
          const gate = evaluateTrustMergeGate(freshState.mode, stampedEpoch);
          if (!gate.allowed) {
            const parkAt = now().toISOString();
            const repoName = path.basename(freshState.repoRoot);
            const propId = await notifyInboxProposal({
              kind: 'task',
              source: 'worktree_queue',
              title: `[SURVIVES] 合并待批准 · ${repoName}/${wt.branch} → ${wt.baseBranch}`,
              summary: `${gate.reason}\n\n提交数：${aheadCount} · 合并前单测：${testResult ? `通过（${Math.round(testResult.durationMs / 1000)}s）` : (skipTests ? '已显式跳过' : '未配置')}\n\n变更摘要：\n${clipTail(diffStat, 600)}`,
              evidence: `worktreeId: ${wt.id} · HEAD: ${rebasedHead.slice(0, 12)} · CLI: codeck worktree merge ${wt.id} --approve`,
              dispatchMode: 'none',
              worktreeMerge: {
                id: wt.id,
                repoKey,
                branch: wt.branch,
                baseBranch: wt.baseBranch,
                expectedHead: rebasedHead,
              },
              dedupeKey: `worktree-approve:${wt.id}:${rebasedHead.slice(0, 12)}`,
            });
            const { state: latestState, result: updatedWt } = await withStateMutation(repoKey, freshState.repoRoot, (latest) => {
              const cur = latest.worktrees[id] || wt;
              cur.status = 'parked_approval';
              cur.rebasedHead = rebasedHead;
              cur.updatedAt = parkAt;
              cur.lastMerge = {
                at: parkAt,
                status: 'parked_approval',
                code: gate.code,
                reason: gate.reason,
                rebasedHead,
                diffStat,
                testCommandKey: effectiveTestKey,
                testResult,
              };
              if (propId) cur.inboxProposalId = propId;
              latest.worktrees[id] = cur;
              return cur;
            });
            await appendMergeLedger(repoKey, {
              worktreeId: updatedWt.id,
              branch: updatedWt.branch,
              baseBranch: updatedWt.baseBranch,
              status: 'parked_approval',
              epoch: latestState.mode.epoch,
              mode: latestState.mode.effectiveMode,
              testsPassed: testResult ? true : null,
              reason: gate.code,
            });
            return {
              id,
              status: 'parked_approval',
              code: gate.code,
              reason: gate.reason,
              rebasedHead,
              diffStat,
              testResult,
              inboxProposalId: updatedWt.inboxProposalId,
              worktree: updatedWt,
            };
          }
        }

        // Stage 4: Fast-forward merge into baseBranch + cleanup external worktree & branch.
        await runGit(freshState.repoRoot, ['merge', '--ff-only', wt.branch]);
        const mergedSha = (await runGit(freshState.repoRoot, ['rev-parse', 'HEAD'])).stdout;
        const cleanupWarnings = [];
        try {
          await runGit(freshState.repoRoot, ['worktree', 'remove', realWtDir]);
        } catch (err) {
          cleanupWarnings.push(`remove worktree warning: ${clipTail(err?.stderr || err?.message, 200)}`);
        }
        try {
          await runGit(freshState.repoRoot, ['branch', '-d', wt.branch]);
        } catch (err) {
          cleanupWarnings.push(`delete branch warning: ${clipTail(err?.stderr || err?.message, 200)}`);
        }

        const mergedAt = now().toISOString();
        const { state: latestState, result: mergedWt } = await withStateMutation(repoKey, freshState.repoRoot, (latest) => {
          const cur = latest.worktrees[id] || wt;
          cur.status = 'merged';
          cur.rebasedHead = rebasedHead;
          cur.mergedSha = mergedSha;
          cur.mergedAt = mergedAt;
          cur.updatedAt = mergedAt;
          cur.lastMerge = {
            at: mergedAt,
            status: 'merged',
            mergedSha,
            diffStat,
            testCommandKey: effectiveTestKey,
            testResult,
            approvedExplicitly: Boolean(approve),
            cleanupWarnings,
          };
          latest.worktrees[id] = cur;
          return cur;
        });
        await appendMergeLedger(repoKey, {
          worktreeId: mergedWt.id,
          branch: mergedWt.branch,
          baseBranch: mergedWt.baseBranch,
          status: 'merged',
          mergedSha,
          epoch: latestState.mode.epoch,
          mode: latestState.mode.effectiveMode,
          testsPassed: testResult ? true : null,
          reason: approve ? 'human_approved' : 'auto_mode_passed',
        });
        return {
          id,
          status: 'merged',
          mergedSha,
          branch: mergedWt.branch,
          baseBranch: mergedWt.baseBranch,
          diffStat,
          testResult,
          cleanupWarnings,
          worktree: mergedWt,
        };
      } finally {
        await release();
      }
    });
  }

  async function cleanupWorktree(id, { force = false } = {}) {
    let repoKey = idToRepoKey.get(String(id || '').trim()) || '';
    if (!repoKey) {
      const found = await findWorktreeById(id);
      if (!found) throw queueError(404, `未找到 worktree：${id}`);
      repoKey = found.repoKey;
      idToRepoKey.set(String(id || '').trim(), repoKey);
    }
    return withRepoQueue(repoKey, async () => {
      const release = await acquireExternalLock(lockPathFor(repoKey));
      try {
        const state = await readRepoState(repoKey);
        const wt = state.worktrees[id];
        if (!wt) throw queueError(404, `未找到 worktree：${id}`);
        const warnings = [];
        const checkoutsDir = checkoutsDirFor(repoKey);
        const realCheckouts = await fs.realpath(checkoutsDir).catch(() => null);
        const wtLstat = await fs.lstat(wt.worktreeDir).catch(() => null);
        if (realCheckouts && wtLstat && !wtLstat.isSymbolicLink() && wtLstat.isDirectory()) {
          const realWt = await fs.realpath(wt.worktreeDir).catch(() => null);
          if (realWt && realWt.startsWith(`${realCheckouts}${path.sep}`)) {
            try {
              await runGit(state.repoRoot, ['worktree', 'remove', ...(force ? ['--force'] : []), realWt]);
            } catch (err) {
              if (!force) throw queueError(409, `清理 worktree 失败（可传 force 强制清理）：${clipTail(err?.stderr || err?.message, 240)}`);
              warnings.push(clipTail(err?.stderr || err?.message, 200));
              const recheck = await fs.lstat(realWt).catch(() => null);
              if (recheck && !recheck.isSymbolicLink() && realWt.startsWith(`${realCheckouts}${path.sep}`)) {
                await fs.rm(realWt, { recursive: true, force: true }).catch(() => {});
              }
              await runGit(state.repoRoot, ['worktree', 'prune']).catch(() => {});
            }
          }
        }
        if (wt.branch) {
          try {
            await runGit(state.repoRoot, ['branch', force ? '-D' : '-d', wt.branch]);
          } catch (err) {
            warnings.push(clipTail(err?.stderr || err?.message, 200));
          }
        }
        const { result: cleanedWt } = await withStateMutation(repoKey, state.repoRoot, (latest) => {
          const cur = latest.worktrees[id] || wt;
          cur.status = 'cleaned';
          cur.updatedAt = now().toISOString();
          latest.worktrees[id] = cur;
          return cur;
        });
        return { id, status: 'cleaned', warnings, worktree: cleanedWt };
      } finally {
        await release();
      }
    });
  }

  async function list({ repoPath = '' } = {}) {
    let filterKey = '';
    if (repoPath) {
      filterKey = computeRepoKey(await resolvePrimaryRepoRoot(repoPath));
    }
    let entries;
    try { entries = await fs.readdir(rootDir, { withFileTypes: true }); }
    catch (error) { if (error?.code === 'ENOENT') return { repos: [], worktrees: [] }; throw error; }

    const repos = [];
    const worktrees = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (filterKey && entry.name !== filterKey) continue;
      try {
        const state = await readRepoState(entry.name);
        const listForRepo = Object.values(state.worktrees);
        repos.push({
          repoKey: state.repoKey,
          repoRoot: state.repoRoot,
          defaultBaseBranch: state.defaultBaseBranch,
          defaultTestCommand: state.defaultTestCommand,
          mode: state.mode,
          activeCount: listForRepo.filter((w) => ['active', 'parked_approval', 'parked_conflict', 'parked_test_failed'].includes(w.status)).length,
          totalCount: listForRepo.length,
        });
        for (const wt of listForRepo) {
          worktrees.push(wt);
        }
      } catch {}
    }
    worktrees.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return { repos, worktrees };
  }

  return {
    createWorktree,
    mergeWorktree,
    cleanupWorktree,
    setMode,
    list,
    scan: scanRepoWorktrees,
  };
}
