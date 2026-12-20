import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AGENT_PROVIDER_IDS, getProviderAdapter } from './provider-registry.js';
import { sessionExecutionState } from '../public/execution-status.js';

const exec = promisify(execFile);

const DEFAULT_THRESHOLDS = Object.freeze({
  maxLoadPerCore: 1.5,
  warnLoadPerCore: 1.0,
  maxMemoryUsedRatio: 0.9,
  warnMemoryUsedRatio: 0.8,
  maxActiveSessions: Number(process.env.CODECK_HEALTH_MAX_SESSIONS) || 80,
  warnActiveSessions: Number(process.env.CODECK_HEALTH_WARN_SESSIONS) || 50,
  maxWorkingSessions: Number(process.env.CODECK_HEALTH_MAX_WORKING) || 24,
  staleWorktreeHours: 72,
  providerProbeTtlMs: 60_000,
});

async function defaultProbeBinary(binary) {
  try {
    const { stdout } = await exec('which', [binary], { timeout: 2_000 });
    const resolved = stdout.trim().split('\n')[0] || '';
    return { available: Boolean(resolved), path: resolved || null };
  } catch {
    return { available: false, path: null };
  }
}

async function defaultListPanes() {
  try {
    const { stdout } = await exec('tmux', ['list-panes', '-a', '-F', '#{session_name}\t#{pane_id}\t#{pane_dead}\t#{pane_current_command}'], { timeout: 3_000 });
    return stdout.trim().split('\n').filter(Boolean).map((line) => {
      const [session, paneId, dead, command] = line.split('\t');
      return { session, paneId, dead: dead === '1', command: command || '' };
    });
  } catch {
    return [];
  }
}

async function scanStaleWorktrees(worktreeRoot, activeCwds, staleMs, nowMs) {
  if (!worktreeRoot) return { total: 0, staleCount: 0, stalePaths: [] };
  let entries;
  try {
    entries = await fs.readdir(worktreeRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return { total: 0, staleCount: 0, stalePaths: [] };
    return { total: 0, staleCount: 0, stalePaths: [], error: error.message };
  }
  const activeSet = new Set(activeCwds.map((cwd) => path.resolve(cwd)));
  const stalePaths = [];
  let total = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    total += 1;
    const full = path.resolve(worktreeRoot, entry.name);
    const inUse = [...activeSet].some((cwd) => cwd === full || cwd.startsWith(full + path.sep));
    if (inUse) continue;
    try {
      const stat = await fs.stat(full);
      if (nowMs - stat.mtimeMs >= staleMs) stalePaths.push(full);
    } catch {
      // Ignore concurrent removal.
    }
  }
  return { total, staleCount: stalePaths.length, stalePaths };
}

export function createNodeHealthMonitor({
  listSessions = async () => [],
  listPanes = defaultListPanes,
  probeBinary = defaultProbeBinary,
  worktreeRoot = null,
  thresholds = {},
  systemMetrics = () => ({
    cores: Math.max(1, os.cpus()?.length || 1),
    loadavg: os.loadavg(),
    totalMem: os.totalmem(),
    freeMem: os.freemem(),
    uptimeSeconds: Math.round(os.uptime()),
  }),
  now = () => Date.now(),
} = {}) {
  const limits = { ...DEFAULT_THRESHOLDS, ...thresholds };
  let providerCache = { expiresAt: 0, data: null };

  async function inspectProviders() {
    const current = now();
    if (providerCache.data && current < providerCache.expiresAt) return providerCache.data;
    const entries = await Promise.all(AGENT_PROVIDER_IDS.map(async (id) => {
      const adapter = getProviderAdapter(id);
      const result = await probeBinary(adapter.binary).catch(() => ({ available: false, path: null }));
      return [id, { available: Boolean(result?.available), binary: adapter.binary, path: result?.path || null }];
    }));
    const data = Object.fromEntries(entries);
    providerCache = { expiresAt: current + limits.providerProbeTtlMs, data };
    return data;
  }

  async function snapshot({ refreshProviders = false } = {}) {
    if (refreshProviders) providerCache = { expiresAt: 0, data: null };
    const current = now();
    const metrics = systemMetrics();
    const cores = Math.max(1, Number(metrics.cores) || 1);
    const [load1 = 0, load5 = 0, load15 = 0] = Array.isArray(metrics.loadavg) ? metrics.loadavg : [0, 0, 0];
    const loadPerCore = Number((load1 / cores).toFixed(3));
    const totalBytes = Math.max(1, Number(metrics.totalMem) || 1);
    const freeBytes = Math.max(0, Math.min(totalBytes, Number(metrics.freeMem) || 0));
    const usedBytes = totalBytes - freeBytes;
    const usedRatio = Number((usedBytes / totalBytes).toFixed(3));

    const [sessions, panes, providers] = await Promise.all([
      Promise.resolve().then(() => listSessions()).catch(() => []),
      Promise.resolve().then(() => listPanes()).catch(() => []),
      inspectProviders(),
    ]);

    let working = 0;
    let idle = 0;
    const activeCwds = [];
    for (const session of sessions) {
      const state = sessionExecutionState(session);
      if (state === 'working' || state === 'background') working += 1;
      else idle += 1;
      const cwd = session.cwd || session.agent?.cwd;
      if (typeof cwd === 'string' && cwd) activeCwds.push(cwd);
    }
    const zombiePanes = panes.filter((pane) => pane.dead).map((pane) => ({
      session: pane.session,
      paneId: pane.paneId,
      command: pane.command,
    }));

    const worktrees = await scanStaleWorktrees(
      worktreeRoot,
      activeCwds,
      limits.staleWorktreeHours * 3_600_000,
      current,
    );

    const warnings = [];
    const deferReasons = [];
    if (loadPerCore >= limits.maxLoadPerCore) {
      const msg = `CPU 负载过高（1m=${load1.toFixed(2)}，${loadPerCore}x/${cores}核）`;
      warnings.push(msg);
      deferReasons.push(msg);
    } else if (loadPerCore >= limits.warnLoadPerCore) {
      warnings.push(`CPU 负载偏高（1m=${load1.toFixed(2)}，${loadPerCore}x/${cores}核）`);
    }

    if (usedRatio >= limits.maxMemoryUsedRatio) {
      const msg = `内存占用过高（${Math.round(usedRatio * 100)}%）`;
      warnings.push(msg);
      deferReasons.push(msg);
    } else if (usedRatio >= limits.warnMemoryUsedRatio) {
      warnings.push(`内存占用偏高（${Math.round(usedRatio * 100)}%）`);
    }

    if (working >= limits.maxWorkingSessions) {
      const msg = `运行中会话数已达上限（${working}/${limits.maxWorkingSessions}）`;
      warnings.push(msg);
      deferReasons.push(msg);
    }

    if (sessions.length >= limits.maxActiveSessions) {
      const msg = `活跃会话数已达上限（${sessions.length}/${limits.maxActiveSessions}）`;
      warnings.push(msg);
      deferReasons.push(msg);
    } else if (sessions.length >= limits.warnActiveSessions) {
      warnings.push(`活跃会话数较多（${sessions.length}）`);
    }

    if (zombiePanes.length) {
      warnings.push(`检测到 ${zombiePanes.length} 个已退出/僵尸 pane`);
    }
    if (worktrees.staleCount) {
      warnings.push(`检测到 ${worktrees.staleCount} 个超过 ${limits.staleWorktreeHours}h 未关联活跃会话的孤立 worktree`);
    }

    const deferNonUrgent = deferReasons.length > 0;
    const status = deferNonUrgent ? 'overloaded' : (warnings.length ? 'degraded' : 'healthy');

    return {
      status,
      checkedAt: new Date(current).toISOString(),
      uptimeSeconds: Number(metrics.uptimeSeconds || 0),
      deferNonUrgent,
      deferReasons,
      warnings,
      thresholds: {
        maxLoadPerCore: limits.maxLoadPerCore,
        maxMemoryUsedRatio: limits.maxMemoryUsedRatio,
        maxActiveSessions: limits.maxActiveSessions,
        maxWorkingSessions: limits.maxWorkingSessions,
      },
      cpu: { cores, load1: Number(load1.toFixed(2)), load5: Number(load5.toFixed(2)), load15: Number(load15.toFixed(2)), loadPerCore },
      memory: { totalBytes, freeBytes, usedBytes, usedRatio },
      sessions: { total: sessions.length, working, idle, zombiePanes },
      worktrees,
      providers,
    };
  }

  async function shouldDeferNonUrgent() {
    const snap = await snapshot();
    return {
      defer: snap.deferNonUrgent,
      status: snap.status,
      reason: snap.deferReasons.join('；') || null,
      snapshot: snap,
    };
  }

  return { snapshot, shouldDeferNonUrgent };
}

export function mountNodeHealthRoutes(app, { ownerOnly, healthMonitor }) {
  app.get('/api/system/health', ownerOnly, async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const refreshProviders = req.query.refresh === '1' || req.query.refresh === 'true';
      res.json(await healthMonitor.snapshot({ refreshProviders }));
    } catch (error) {
      next(error);
    }
  });
}
