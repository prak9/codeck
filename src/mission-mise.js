import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  TRUST_MODES,
  createInitialTrustMode,
  normalizeTrustModeState,
  transitionTrustMode,
} from './trust-mode.js';
import { acquireExternalLock, scanRepoWorktrees } from './worktree-queue.js';

const VALID_PACK_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MISSING = Symbol('missing');
export const DEFAULT_UNCHANGED_SILENCE_MAX_HOURS = 24;

export function parseNonNegativeHours(raw, { strict = false, label = 'unchangedSilenceMaxHours' } = {}) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    if (raw.trim() === '') {
      if (strict) throw miseError(400, `${label} 必须为 >= 0 的有限数字（收到空字符串）`);
      return null;
    }
    const n = Number(raw.trim());
    if (!Number.isFinite(n) || n < 0) {
      if (strict) throw miseError(400, `${label} 必须为 >= 0 的有限数字（收到：${raw}）`);
      return null;
    }
    return n;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) {
      if (strict) throw miseError(400, `${label} 必须为 >= 0 的有限数字（收到：${String(raw)}）`);
      return null;
    }
    return raw;
  }
  if (strict) {
    throw miseError(400, `${label} 必须为 >= 0 的有限数字（收到：${typeof raw}）`);
  }
  return null;
}

function miseError(status, message, code = '') {
  const err = Object.assign(new Error(message), { status });
  if (code) err.code = code;
  return err;
}

export function assertValidPackId(packId) {
  const clean = String(packId || '').trim();
  if (!clean || !VALID_PACK_ID.test(clean) || clean.includes('..')) {
    throw miseError(400, `非法 Mission Pack ID：${clean}`);
  }
  return clean;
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

function clip(text, max = 260) {
  const clean = String(text || '').replace(/\s+/gu, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function normalizeSummaryForHash(text) {
  // Strip volatile relative-age phrases ("3.2 小时前") and ISO timestamps so identical world state hashes identically.
  return String(text || '')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/gu, '')
    .replace(/\d+(?:\.\d+)?\s*(?:小时|分钟|秒)前/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function extractSensorHeadline(summary = '') {
  const lines = String(summary || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  return clip(lines.slice(0, 2).join(' | ').replace(/\*\*/gu, ''), 220);
}

/**
 * Inspects git repo state read-only (best-effort; returns null if cwd is not a git repo).
 */
async function safeInspectRepo(cwd) {
  if (!cwd) return null;
  try {
    const scan = await scanRepoWorktrees(cwd);
    const primary = scan.worktrees.find((w) => w.isPrimary) || null;
    return {
      repoRoot: scan.repoRoot,
      branch: scan.baseBranch || primary?.branch || '',
      head: (primary?.head || '').slice(0, 12),
      linkedWorktrees: scan.linkedCount,
      pollutionCount: scan.pollutionCount,
      warnings: scan.warnings || [],
    };
  } catch {
    return null;
  }
}

/**
 * Computes a canonical SHA-256 content hash over the stable world-state fields of a mise snapshot,
 * strictly excluding `generatedAt` and rolling `recentLedger` entries so identical world state never
 * causes unnecessary rewrites, 6-skip cliffs, cross-pack ledger bleed, or spurious LLM wakeups.
 */
export function computeMiseContentHash(miseBody) {
  const repoWarnings = Array.isArray(miseBody.repoState?.warnings)
    ? [...miseBody.repoState.warnings].map(String).sort()
    : [];
  const sensorKey = miseBody.sensor?.fingerprint
    || miseBody.sensor?.summaryHash
    || normalizeSummaryForHash(miseBody.sensor?.summary || '');
  const stable = {
    packId: miseBody.packId || '',
    mode: miseBody.mode || 'default',
    sensorStatus: miseBody.sensor?.status || 'ok',
    sensorKey,
    promoteReady: Boolean(miseBody.sensor?.signals?.promoteReady),
    severeDisconfirmation: Boolean(miseBody.sensor?.signals?.severeDisconfirmation),
    repoBranch: miseBody.repoState?.branch || '',
    repoHead: miseBody.repoState?.head || '',
    repoLinkedWorktrees: Number(miseBody.repoState?.linkedWorktrees) || 0,
    repoPollution: Number(miseBody.repoState?.pollutionCount) || 0,
    repoWarnings,
  };
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 16);
}

/**
 * Builds a compact, inspectable white-box `mise.json` world-state snapshot for a Mission Pack.
 */
export async function buildPackMiseSnapshot({
  packId,
  mode = '',
  cwd = '',
  trustMode = null,
  sensorResult = null,
  recentLedger = [],
  now = () => Date.now(),
  inspectRepo = safeInspectRepo,
} = {}) {
  const cleanId = assertValidPackId(packId);
  const effectiveMode = String(mode || '').trim() || 'default';
  const normalizedTrust = normalizeTrustModeState(trustMode);
  const repoState = await inspectRepo(cwd);

  const data = sensorResult?.data && typeof sensorResult.data === 'object' ? sensorResult.data : {};
  const explicitFp = typeof data.fingerprint === 'string' && data.fingerprint.trim()
    ? data.fingerprint.trim().slice(0, 64)
    : '';
  const promoteReady = Boolean(data.promoteReady);
  const severeDisconfirmation = Boolean(
    data.severeDisconfirmation || data.forwardCheck?.severeDisconfirmation || data.severe,
  );
  const fullSummary = String(sensorResult?.summary || '');
  const summaryHash = crypto
    .createHash('sha256')
    .update(normalizeSummaryForHash(fullSummary))
    .digest('hex')
    .slice(0, 16);

  const ledgerTail = (Array.isArray(recentLedger) ? recentLedger : []).slice(0, 6).map((r) => ({
    at: String(r.timestamp || '').slice(0, 16),
    topic: clip(r.topic || '', 64),
    outcome: String(r.outcome || ''),
    escalated: Boolean(r.escalated),
  }));

  const warnings = [];
  if (repoState?.warnings?.length) warnings.push(...repoState.warnings);
  if (sensorResult?.status && sensorResult.status !== 'ok') {
    warnings.push(`sensor_status:${sensorResult.status}`);
  }

  const body = {
    schemaVersion: 1,
    packId: cleanId,
    mode: effectiveMode,
    generatedAt: new Date(now()).toISOString(),
    trustMode: {
      effectiveMode: normalizedTrust.effectiveMode,
      epoch: normalizedTrust.epoch,
    },
    cwd: cwd || '',
    ...(repoState ? { repoState } : {}),
    sensor: {
      status: String(sensorResult?.status || 'ok'),
      ...(explicitFp ? { fingerprint: explicitFp } : {}),
      summaryHash,
      headline: extractSensorHeadline(fullSummary),
      summaryChars: fullSummary.length,
      summary: fullSummary.slice(0, 4000),
      signals: {
        promoteReady,
        severeDisconfirmation,
      },
    },
    recentLedger: ledgerTail,
    warnings,
  };

  const contentHash = computeMiseContentHash(body);
  return {
    ...body,
    contentHash,
  };
}

/**
 * Evaluates whether a Mission Pack run should silence-skip with ZERO LLM calls because
 * the canonical `mise.json` contentHash is 100% identical to the previous quiet SKIPPED run.
 */
export function evaluateUnchangedSilence({
  mise,
  silenceState,
  maxSilentHours = DEFAULT_UNCHANGED_SILENCE_MAX_HOURS,
  force = false,
  now = () => Date.now(),
} = {}) {
  if (force || !mise || !silenceState) return { skip: false, reason: '' };
  if (mise.sensor?.status && mise.sensor.status !== 'ok') return { skip: false, reason: '' };
  if (mise.sensor?.signals?.promoteReady || mise.sensor?.signals?.severeDisconfirmation) {
    return { skip: false, reason: '' };
  }
  if (!silenceState.lastQuietHash || silenceState.lastQuietHash !== mise.contentHash) {
    return { skip: false, reason: '' };
  }
  if (silenceState.lastQuietOutcome !== 'SKIPPED') {
    return { skip: false, reason: '' };
  }
  const lastAtMs = Date.parse(silenceState.lastQuietAt || '');
  if (!Number.isFinite(lastAtMs)) return { skip: false, reason: '' };
  const elapsedHours = Math.max(0, (now() - lastAtMs) / 3_600_000);
  const parsedLimit = parseNonNegativeHours(maxSilentHours, { strict: false });
  const limit = parsedLimit === null ? DEFAULT_UNCHANGED_SILENCE_MAX_HOURS : parsedLimit;
  if (limit > 0 && elapsedHours >= limit) {
    return { skip: false, reason: `达到 ${limit} 小时心跳复检上限` };
  }
  return {
    skip: true,
    elapsedHours,
    consecutiveSkips: (Number(silenceState.consecutiveQuietSkips) || 0) + 1,
    reason: `世界状态快照（mise.json · ${mise.contentHash.slice(0, 8)}）与 ${elapsedHours.toFixed(1)} 小时前完全一致，零模型静默跳过`,
  };
}

/**
 * Persistent instance-level Mission Pack control store under `<missionsDir>/packs/<packId>/`.
 * Manages `mise.json`, `trust-mode.json`, and `silence-state.json` strictly outside business repos.
 */
export function createMissionPackStateStore({
  missionsDir,
  defaultMode = 'supervised',
  now = () => Date.now(),
} = {}) {
  const packsRoot = path.join(path.resolve(missionsDir), 'packs');
  const writeQueues = new Map();

  function modeScopedFileName(base, mode = '') {
    const cleanMode = String(mode || '').trim();
    if (!cleanMode || cleanMode === 'default') return `${base}.json`;
    const safeMode = cleanMode
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 32);
    return safeMode ? `${base}.${safeMode}.json` : `${base}.json`;
  }

  function miseFileName(mode = '') {
    return modeScopedFileName('mise', mode);
  }

  function silenceFileName(mode = '') {
    return modeScopedFileName('silence-state', mode);
  }

  function packStateDir(packId) {
    const cleanId = assertValidPackId(packId);
    const dir = path.join(packsRoot, cleanId);
    if (!path.resolve(dir).startsWith(`${path.resolve(packsRoot)}${path.sep}`)) {
      throw miseError(400, 'Mission Pack 状态路径越界');
    }
    return dir;
  }

  async function resolveSafePackDir(packId, { ensureDir = false } = {}) {
    const cleanId = assertValidPackId(packId);
    if (ensureDir) {
      await fs.mkdir(packsRoot, { recursive: true, mode: 0o700 });
    }
    let realPacksRoot;
    try {
      const rootStat = await fs.lstat(packsRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw miseError(400, 'Mission Pack 状态根目录非法（不允许符号链接）');
      }
      realPacksRoot = await fs.realpath(packsRoot);
    } catch (error) {
      if (error?.code === 'ENOENT' && !ensureDir) {
        return packStateDir(cleanId);
      }
      throw error;
    }

    const dir = path.join(realPacksRoot, cleanId);
    if (!dir.startsWith(`${realPacksRoot}${path.sep}`)) {
      throw miseError(400, 'Mission Pack 状态路径越界');
    }

    let exists = false;
    try {
      const st = await fs.lstat(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw miseError(400, `Mission Pack 状态目录非法（禁止符号链接）：${cleanId}`);
      }
      exists = true;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }

    if (!exists && ensureDir) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const st = await fs.lstat(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw miseError(400, `Mission Pack 状态目录非法：${cleanId}`);
      }
      exists = true;
    }

    if (exists) {
      const realDir = await fs.realpath(dir);
      if (realDir !== dir || !realDir.startsWith(`${realPacksRoot}${path.sep}`)) {
        throw miseError(400, 'Mission Pack 状态路径越界（realpath 校验失败）');
      }
    }
    return dir;
  }

  function withPackLock(packId, fn) {
    const cleanId = assertValidPackId(packId);
    const prev = writeQueues.get(cleanId) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      const dir = await resolveSafePackDir(cleanId, { ensureDir: true });
      const release = await acquireExternalLock(path.join(dir, 'state.lock'), { timeoutMs: 15_000 });
      try {
        return await fn(dir);
      } finally {
        await release();
      }
    });
    const tail = run.then(() => {}, () => {}).finally(() => {
      if (writeQueues.get(cleanId) === tail) writeQueues.delete(cleanId);
    });
    writeQueues.set(cleanId, tail);
    return run;
  }

  async function readJsonSafe(filePath, fallback = MISSING) {
    try {
      const st = await fs.lstat(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw miseError(400, `状态文件非法（禁止符号链接）：${path.basename(filePath)}`);
      }
      return JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return fallback;
      throw error;
    }
  }

  async function getTrustMode(packId, { defaultMode: packDefaultMode } = {}) {
    const cleanId = assertValidPackId(packId);
    const dir = await resolveSafePackDir(cleanId, { ensureDir: false });
    const raw = await readJsonSafe(path.join(dir, 'trust-mode.json'), MISSING);
    const resolvedFallback = packDefaultMode || defaultMode;
    if (raw === MISSING) return createInitialTrustMode(resolvedFallback);
    if (raw === null) {
      throw miseError(500, `[${cleanId}] trust-mode.json 内容为 null，已按 fail-closed 拦截`, 'CORRUPT_TRUST_MODE_STATE');
    }
    try {
      return normalizeTrustModeState(raw, resolvedFallback, { strict: true });
    } catch (error) {
      if (error?.code === 'CORRUPT_TRUST_MODE_STATE') {
        throw miseError(error.status || 500, `[${cleanId}] ${error.message}`, error.code);
      }
      throw error;
    }
  }

  async function setTrustMode(packId, mode, { requestedBy = 'owner', reason = '', defaultMode: packDefaultMode } = {}) {
    const cleanId = assertValidPackId(packId);
    if (!TRUST_MODES.includes(mode)) {
      throw miseError(400, `信任模式仅支持 ${TRUST_MODES.join(' / ')}`, 'INVALID_TRUST_MODE');
    }
    return withPackLock(cleanId, async (dir) => {
      const raw = await readJsonSafe(path.join(dir, 'trust-mode.json'), MISSING);
      const resolvedFallback = packDefaultMode || defaultMode;
      if (raw === null) {
        throw miseError(500, `[${cleanId}] trust-mode.json 内容为 null，已按 fail-closed 拦截`, 'CORRUPT_TRUST_MODE_STATE');
      }
      let current;
      if (raw === MISSING) {
        current = createInitialTrustMode(resolvedFallback);
      } else {
        try {
          current = normalizeTrustModeState(raw, resolvedFallback, { strict: true });
        } catch (error) {
          if (error?.code === 'CORRUPT_TRUST_MODE_STATE') {
            throw miseError(error.status || 500, `[${cleanId}] ${error.message}`, error.code);
          }
          throw error;
        }
      }
      const next = transitionTrustMode(current, mode, {
        requestedBy,
        reason,
        now: () => new Date(now()),
      });
      await atomicWrite(path.join(dir, 'trust-mode.json'), JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  }

  async function getMise(packId, { mode = '' } = {}) {
    const dir = await resolveSafePackDir(packId, { ensureDir: false });
    const raw = await readJsonSafe(path.join(dir, miseFileName(mode)), MISSING);
    return raw === MISSING ? null : raw;
  }

  async function writeMiseIfChanged(packId, mise) {
    const cleanId = assertValidPackId(packId);
    return withPackLock(cleanId, async (dir) => {
      const file = path.join(dir, miseFileName(mise?.mode || ''));
      const prev = await readJsonSafe(file, MISSING);
      const changed = prev === MISSING || !prev || prev.contentHash !== mise.contentHash;
      if (changed) {
        await atomicWrite(file, JSON.stringify(mise, null, 2) + '\n');
      }
      return { changed, path: file, contentHash: mise.contentHash };
    });
  }

  async function getSilenceState(packId, { mode = '' } = {}) {
    const cleanId = assertValidPackId(packId);
    const dir = await resolveSafePackDir(cleanId, { ensureDir: false });
    const raw = await readJsonSafe(path.join(dir, silenceFileName(mode)), MISSING);
    if (raw === MISSING) {
      return {
        lastQuietHash: '',
        lastQuietOutcome: '',
        lastQuietAt: null,
        lastRunAt: null,
        consecutiveQuietSkips: 0,
      };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw miseError(500, `[${cleanId}] ${silenceFileName(mode)} 格式损坏`, 'CORRUPT_SILENCE_STATE');
    }
    return raw;
  }

  async function recordRunSilence(packId, { contentHash, outcome, unchangedSkip = false, mode = '' } = {}) {
    const cleanId = assertValidPackId(packId);
    return withPackLock(cleanId, async (dir) => {
      const file = path.join(dir, silenceFileName(mode));
      const prev = await getSilenceState(cleanId, { mode });
      const ts = new Date(now()).toISOString();
      let next;
      if (outcome === 'SKIPPED' && contentHash) {
        // Keep original lastQuietAt when continuing an unchanged quiet streak so heartbeat timer measures real quiet span!
        const sameStreak = unchangedSkip && prev.lastQuietHash === contentHash && prev.lastQuietAt;
        next = {
          lastQuietHash: contentHash,
          lastQuietOutcome: 'SKIPPED',
          lastQuietAt: sameStreak ? prev.lastQuietAt : ts,
          lastRunAt: ts,
          consecutiveQuietSkips: sameStreak ? (Number(prev.consecutiveQuietSkips) || 0) + 1 : 0,
        };
      } else {
        next = {
          lastQuietHash: '',
          lastQuietOutcome: String(outcome || ''),
          lastQuietAt: null,
          lastRunAt: ts,
          consecutiveQuietSkips: 0,
        };
      }
      await atomicWrite(file, JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  }

  async function getPackControlSummary(packId, { defaultMode: packDefaultMode, mode = '' } = {}) {
    const cleanId = assertValidPackId(packId);
    const [trustMode, mise, silenceState] = await Promise.all([
      getTrustMode(cleanId, { defaultMode: packDefaultMode }),
      getMise(cleanId, { mode }),
      getSilenceState(cleanId, { mode }),
    ]);
    return {
      packId: cleanId,
      trustMode,
      mise: mise
        ? {
          contentHash: mise.contentHash,
          generatedAt: mise.generatedAt,
          mode: mise.mode,
          sensorStatus: mise.sensor?.status || 'ok',
          headline: mise.sensor?.headline || '',
          warnings: mise.warnings || [],
          repoState: mise.repoState || null,
        }
        : null,
      silenceState,
    };
  }

  return {
    getTrustMode,
    setTrustMode,
    getMise,
    writeMiseIfChanged,
    getSilenceState,
    recordRunSilence,
    getPackControlSummary,
    packStateDir,
    createInitialTrustMode,
  };
}
