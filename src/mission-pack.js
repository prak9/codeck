import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getProviderAdapter } from './provider-registry.js';
import { CRITIC_MODES, createMissionLoop } from './mission-loop.js';
import {
  DEFAULT_UNCHANGED_SILENCE_MAX_HOURS,
  buildPackMiseSnapshot,
  createMissionPackStateStore,
  evaluateUnchangedSilence,
  parseNonNegativeHours,
} from './mission-mise.js';
import { TRUST_MODES, evaluateTrustGate, parseTrustModeStrict } from './trust-mode.js';

export const DEFAULT_PACKS_SUBDIR = 'mission-packs';
export const DEFAULT_KEEP_WORKTREE_OUTCOMES = Object.freeze([
  'SURVIVES',
  'CRITIC_DISAGREE',
  'HARD_BLOCKER',
]);

const VALID_PACK_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function resolveCodeckDataDir(dataDir) {
  return dataDir || process.env.CODECK_DATA_DIR || path.join(os.homedir(), '.codeck');
}

export function resolveMissionPacksDir(dataDir) {
  return path.join(resolveCodeckDataDir(dataDir), DEFAULT_PACKS_SUBDIR);
}

function parseNonNegativeHoursStrict(raw, label = 'unchangedSilenceMaxHours') {
  return parseNonNegativeHours(raw, { strict: true, label });
}

export function sanitizeSlug(raw, fallback = 'mission') {
  const clean = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/\.{2,}/gu, '-')
    .replace(/^[.-]+|[.-]+$/gu, '')
    .slice(0, 48);
  if (clean && VALID_PACK_ID.test(clean) && !clean.includes('..')) return clean;
  const fb = String(fallback || 'mission')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/\.{2,}/gu, '-')
    .replace(/^[.-]+|[.-]+$/gu, '')
    .slice(0, 48);
  return (fb && VALID_PACK_ID.test(fb) && !fb.includes('..')) ? fb : 'mission';
}

export function formatDateKey(date = new Date(), timeZone = 'Asia/Shanghai') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

export function renderMissionTemplate(text, vars = {}) {
  return String(text || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/gu, (_, key) => (
    vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
  ));
}

function normalizeTextField(value) {
  if (Array.isArray(value)) return value.map((line) => String(line ?? '')).join('\n').trim();
  return String(value || '').trim();
}

const DISABLED_CRITIC_TOKENS = new Set(['none', 'off', 'false', 'disabled']);
function parseStrictCriticMode(value, label = 'criticMode') {
  if (value === undefined || value === null) return '';
  const clean = String(value).trim().toLowerCase();
  if (!clean) return '';
  if (!CRITIC_MODES.includes(clean)) {
    throw new Error(`非法 ${label}：${value}（仅支持 ${CRITIC_MODES.join(' | ')}）`);
  }
  return clean;
}

function isDisabledCriticSpec(spec) {
  if (spec === false || spec === null) return true;
  if (typeof spec === 'string' && DISABLED_CRITIC_TOKENS.has(spec.trim().toLowerCase())) return true;
  if (spec && typeof spec === 'object') {
    const modeStr = String(spec.mode || '').trim().toLowerCase();
    if (spec.enabled === false || modeStr === 'off' || isDisabledCriticSpec(spec.provider)) return true;
  }
  return false;
}

function isOnSurviveCriticSpec(spec, explicitMode = '', providerSpec = '') {
  if (String(explicitMode || '').trim().toLowerCase() === 'on_survive') return true;
  if (typeof spec === 'string' && spec.trim().toLowerCase() === 'on_survive') return true;
  if (typeof providerSpec === 'string' && providerSpec.trim().toLowerCase() === 'on_survive') return true;
  if (spec && typeof spec === 'object') {
    if (String(spec.mode || '').trim().toLowerCase() === 'on_survive') return true;
    if (String(spec.provider || '').trim().toLowerCase() === 'on_survive') return true;
  }
  return false;
}

function cleanCriticFallbackProvider(provider) {
  const s = String(provider || '').trim();
  return s.toLowerCase() === 'on_survive' ? '' : s;
}

function normalizeRoleSpec(spec, fallbackProvider = '', fallbackModel = '', { allowDisable = false } = {}) {
  const safeFallback = allowDisable ? cleanCriticFallbackProvider(fallbackProvider) : String(fallbackProvider || '').trim();
  if (allowDisable && (spec === false || spec === null)) return { provider: 'none', model: '' };
  if (allowDisable && typeof spec === 'string' && spec.trim().toLowerCase() === 'on_survive') {
    return { provider: safeFallback, model: fallbackModel };
  }
  if (typeof spec === 'string') {
    return { provider: spec.trim() || safeFallback, model: fallbackModel };
  }
  const obj = spec && typeof spec === 'object' ? spec : {};
  const objProvider = allowDisable ? cleanCriticFallbackProvider(obj.provider) : String(obj.provider || '').trim();
  return {
    provider: objProvider || safeFallback,
    model: String(obj.model || fallbackModel || '').trim(),
  };
}

function resolvePackFile(packDir, fileRef) {
  const raw = String(fileRef || '').trim();
  if (!raw) return '';
  return path.isAbsolute(raw) ? raw : path.resolve(packDir, raw);
}

async function resolvePackLocation(packRef, { dataDir } = {}) {
  const ref = String(packRef || '').trim();
  if (!ref) throw new Error('必须指定 Mission Pack 名称或路径（--pack）');

  const looksLikePath = ref.includes('/') || ref.includes(path.sep) || ref.endsWith('.json') || ref.startsWith('.');
  if (!looksLikePath) {
    if (!VALID_PACK_ID.test(ref)) {
      throw new Error(`非法 Mission Pack 名称：${ref}`);
    }
    const packDir = path.join(resolveMissionPacksDir(dataDir), ref);
    const configPath = path.join(packDir, 'mission.json');
    return { packDir, configPath };
  }

  const resolved = path.resolve(ref);
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new Error(`找不到 Mission Pack：${resolved}`);
  }
  if (stat.isDirectory()) {
    return { packDir: resolved, configPath: path.join(resolved, 'mission.json') };
  }
  return { packDir: path.dirname(resolved), configPath: resolved };
}

export async function listMissionPacks({ dataDir } = {}) {
  const root = resolveMissionPacksDir(dataDir);
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const packs = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const packDir = path.join(root, entry.name);
    const configPath = path.join(packDir, 'mission.json');
    try {
      const raw = JSON.parse(await fs.readFile(configPath, 'utf8'));
      const id = sanitizeSlug(raw.id || entry.name, entry.name);
      if (!VALID_PACK_ID.test(id) || id.includes('..')) continue;
      let defaultTrustMode = 'supervised';
      let configWarning = null;
      try {
        defaultTrustMode = parseTrustModeStrict(raw.trustMode, 'mission.json trustMode') || 'supervised';
      } catch (err) {
        defaultTrustMode = 'manual';
        configWarning = err.message;
      }
      packs.push({
        id,
        name: entry.name,
        dir: packDir,
        configPath,
        title: String(raw.title || entry.name),
        bot: raw.bot || null,
        leadSession: raw.leadSession || '',
        cwd: raw.cwd || '',
        defaultTrustMode,
        ...(configWarning ? { configWarning } : {}),
        modes: Object.keys(raw.modes && typeof raw.modes === 'object' ? raw.modes : {}),
        hasAdapter: Boolean(raw.adapter),
      });
    } catch {
      // Skip non-pack directories or unreadable configs.
    }
  }
  packs.sort((a, b) => a.id.localeCompare(b.id));
  return packs;
}

export async function loadMissionPack(packRef, { dataDir } = {}) {
  const { packDir, configPath } = await resolvePackLocation(packRef, { dataDir });
  let raw;
  try {
    raw = JSON.parse(await fs.readFile(configPath, 'utf8'));
  } catch (error) {
    throw new Error(`读取 Mission Pack 配置失败（${configPath}）：${error.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Mission Pack 配置必须为 JSON 对象：${configPath}`);
  }

  const id = sanitizeSlug(raw.id || path.basename(packDir), 'mission');
  const lead = normalizeRoleSpec(raw.lead, raw.leadProvider || 'agy', raw.leadModel || '');
  const worker = normalizeRoleSpec(raw.worker, raw.workerProvider || lead.provider, raw.workerModel || '');
  const parsedRawCriticMode = parseStrictCriticMode(raw.criticMode, 'mission.json criticMode');
  const parsedRawSpecMode = (raw.critic && typeof raw.critic === 'object')
    ? parseStrictCriticMode(raw.critic.mode, 'mission.json critic.mode')
    : '';
  const skipCritic = Boolean(raw.skipCritic)
    || isDisabledCriticSpec(raw.critic)
    || isDisabledCriticSpec(raw.criticProvider)
    || parsedRawCriticMode === 'off'
    || parsedRawSpecMode === 'off';
  const criticOnSurvive = !skipCritic && (
    parsedRawCriticMode === 'on_survive'
    || (!parsedRawCriticMode && isOnSurviveCriticSpec(raw.critic, parsedRawSpecMode, raw.criticProvider))
  );
  const criticMode = skipCritic ? 'off' : (criticOnSurvive ? 'on_survive' : 'always');
  const cleanRawCriticProvider = cleanCriticFallbackProvider(raw.criticProvider);
  const criticExplicit = Boolean(
    (typeof raw.critic === 'string' && raw.critic.trim() && raw.critic.trim().toLowerCase() !== 'on_survive')
    || (raw.critic && typeof raw.critic === 'object' && cleanCriticFallbackProvider(raw.critic.provider))
    || cleanRawCriticProvider,
  );
  const defaultCritic = worker.provider === 'codex' ? 'agy' : 'codex';
  const critic = skipCritic
    ? { provider: 'none', model: '' }
    : normalizeRoleSpec(raw.critic, cleanRawCriticProvider || defaultCritic, raw.criticModel || '', { allowDisable: true });

  const soulPath = resolvePackFile(packDir, raw.soulFile || 'SOUL.md');
  let soulMarkdown = '';
  if (soulPath) {
    try {
      soulMarkdown = await fs.readFile(soulPath, 'utf8');
    } catch {
      if (raw.soulFile) {
        throw new Error(`找不到 Mission Pack 指定的 SOUL 文件：${soulPath}`);
      }
    }
  }

  let adapterModule = null;
  const adapterPath = resolvePackFile(packDir, raw.adapter);
  if (adapterPath) {
    try {
      adapterModule = await import(pathToFileURL(adapterPath).href);
    } catch (error) {
      throw new Error(`加载 Mission Pack 适配器失败（${adapterPath}）：${error.message}`);
    }
  }

  const config = {
    id,
    title: String(raw.title || `${id}（{{date}}）`),
    objective: normalizeTextField(raw.objective),
    constraints: Array.isArray(raw.constraints) ? raw.constraints.map((c) => String(c || '').trim()).filter(Boolean) : [],
    source: String(raw.source || `pack:${id}`).trim(),
    directorTitle: String(raw.directorTitle || '项目主管').trim(),
    bot: raw.bot ? String(raw.bot).trim() : null,
    leadSession: raw.leadSession ? String(raw.leadSession).trim() : '',
    cwd: raw.cwd ? resolvePackFile(packDir, raw.cwd) : '',
    folder: String(raw.folder || id.replace(/\./gu, '-')).trim(),
    lead,
    worker,
    critic,
    criticMode,
    skipCritic,
    criticExplicit,
    allowHomogeneousCritic: Boolean(raw.allowHomogeneousCritic),
    maxRounds: Number.isFinite(Number(raw.maxRounds)) ? Number(raw.maxRounds) : 2,
    escalation: String(raw.escalation || 'major_only').trim(),
    timeoutSec: Number.isFinite(Number(raw.timeoutSec)) ? Number(raw.timeoutSec) : 900,
    leadTimeoutSec: Number.isFinite(Number(raw.leadTimeoutSec)) ? Number(raw.leadTimeoutSec) : null,
    workerTimeoutSec: Number.isFinite(Number(raw.workerTimeoutSec)) ? Number(raw.workerTimeoutSec) : null,
    criticTimeoutSec: Number.isFinite(Number(raw.criticTimeoutSec)) ? Number(raw.criticTimeoutSec) : null,
    cooldownMinutes: Number.isFinite(Number(raw.cooldownMinutes)) ? Number(raw.cooldownMinutes) : 10,
    blockerCooldownMinutes: Number.isFinite(Number(raw.blockerCooldownMinutes)) ? Number(raw.blockerCooldownMinutes) : 180,
    defaultTrustMode: parseTrustModeStrict(raw.trustMode, 'mission.json trustMode') || 'supervised',
    unchangedSilenceMaxHours: parseNonNegativeHoursStrict(raw.unchangedSilenceMaxHours, 'mission.json unchangedSilenceMaxHours')
      ?? DEFAULT_UNCHANGED_SILENCE_MAX_HOURS,
    timeZone: String(raw.timeZone || 'Asia/Shanghai').trim(),
    keepWorktreeOutcomes: Array.isArray(raw.keepWorktreeOutcomes) && raw.keepWorktreeOutcomes.length
      ? raw.keepWorktreeOutcomes.map((v) => String(v).trim()).filter(Boolean)
      : [...DEFAULT_KEEP_WORKTREE_OUTCOMES],
    adapterPath: adapterPath || null,
    adapterOptions: raw.adapterOptions && typeof raw.adapterOptions === 'object' && !Array.isArray(raw.adapterOptions)
      ? { ...raw.adapterOptions }
      : {},
    modes: raw.modes && typeof raw.modes === 'object' && !Array.isArray(raw.modes) ? { ...raw.modes } : {},
  };

  return {
    id,
    dir: packDir,
    configPath,
    config,
    soulMarkdown,
    adapterModule,
  };
}

export async function acquirePackLock(lockFile, { staleEmptyMs = 10_000, maxAttempts = 5 } = {}) {
  await fs.mkdir(path.dirname(lockFile), { recursive: true, mode: 0o700 });

  const createLock = async () => {
    let handle = null;
    try {
      handle = await fs.open(lockFile, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n');
      const stat = await handle.stat();
      await handle.close();
      handle = null;
      const lockIno = stat.ino;
      return async () => {
        try {
          const cur = await fs.stat(lockFile);
          if (cur.ino !== lockIno) return;
        } catch {
          return;
        }
        await fs.rm(lockFile, { force: true }).catch(() => {});
      };
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => {});
        await fs.rm(lockFile, { force: true }).catch(() => {});
        throw error;
      }
      if (error?.code === 'EEXIST') return null;
      throw error;
    }
  };

  const inspectFileState = async (targetFile) => {
    try {
      const text = await fs.readFile(targetFile, 'utf8');
      let raw = null;
      try { raw = text.trim() ? JSON.parse(text) : null; } catch { raw = null; }
      if (raw && Number.isSafeInteger(raw.pid) && raw.pid > 0) {
        try {
          process.kill(raw.pid, 0);
          return 'alive';
        } catch (killErr) {
          return killErr?.code === 'ESRCH' ? 'stale' : 'alive';
        }
      }
      const stat = await fs.stat(targetFile);
      return (Date.now() - stat.mtimeMs >= staleEmptyMs) ? 'stale' : 'alive';
    } catch (readErr) {
      return readErr?.code === 'ENOENT' ? 'missing' : 'alive';
    }
  };

  const retireStaleFile = async (targetFile) => {
    const staleCopy = `${targetFile}.stale.${crypto.randomUUID()}`;
    try {
      await fs.rename(targetFile, staleCopy);
      await fs.rm(staleCopy, { force: true }).catch(() => {});
      return true;
    } catch (renameErr) {
      return renameErr?.code === 'ENOENT';
    }
  };

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const acquired = await createLock();
    if (acquired) return acquired;

    const status = await inspectFileState(lockFile);
    if (status === 'missing') continue;
    if (status !== 'stale') return null;

    // Serialize stale-lock recovery with a PID/inode-tracked `.recover` lockfile and
    // acquire the fresh `lockFile` inside the critical section before releasing `.recover`.
    const recoverFile = `${lockFile}.recover`;
    let recoverHandle = null;
    let recIno = null;
    try {
      recoverHandle = await fs.open(recoverFile, 'wx', 0o600);
      await recoverHandle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n');
      recIno = (await recoverHandle.stat()).ino;
      await recoverHandle.close();
      recoverHandle = null;
    } catch (recErr) {
      if (recoverHandle) {
        await recoverHandle.close().catch(() => {});
        await fs.rm(recoverFile, { force: true }).catch(() => {});
      }
      if (recErr?.code === 'EEXIST') {
        if (await inspectFileState(recoverFile) === 'stale') {
          await retireStaleFile(recoverFile);
        } else {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        continue;
      }
      return null;
    }

    try {
      const confirmed = await inspectFileState(lockFile);
      if (confirmed === 'stale') {
        if (!await retireStaleFile(lockFile)) return null;
      }
      if (confirmed === 'stale' || confirmed === 'missing') {
        const won = await createLock();
        if (won) return won;
      }
    } finally {
      try {
        const cur = await fs.stat(recoverFile);
        if (recIno != null && cur.ino === recIno) {
          await fs.rm(recoverFile, { force: true }).catch(() => {});
        }
      } catch {}
    }
  }
  return null;
}

export async function checkPackCooldown(statePath, {
  cooldownMinutes = 10,
  blockerCooldownMinutes = 180,
  now = () => Date.now(),
} = {}) {
  try {
    const prev = JSON.parse(await fs.readFile(statePath, 'utf8'));
    const finishedMs = Date.parse(prev?.finishedAt || '');
    if (!Number.isFinite(finishedMs)) return { skip: false };
    const isBackoffOutcome = ['HARD_BLOCKER', 'SKIPPED', 'DEFERRED'].includes(prev.outcome);
    const waitMin = isBackoffOutcome ? Number(blockerCooldownMinutes) : Number(cooldownMinutes);
    const elapsedMin = (now() - finishedMs) / 60_000;
    if (waitMin > 0 && elapsedMin < waitMin) {
      return { skip: true, outcome: prev.outcome, elapsedMin, waitMin };
    }
  } catch {}
  return { skip: false };
}

export async function writePackCooldownState(statePath, record, { now = () => Date.now() } = {}) {
  await fs.mkdir(path.dirname(statePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(statePath, JSON.stringify({
    missionId: record.id,
    outcome: record.outcome,
    topic: record.leadPlan?.topic || '',
    escalated: Boolean(record.escalation?.escalated),
    finishedAt: new Date(now()).toISOString(),
  }, null, 2) + '\n', { mode: 0o600 });
}

export function resolveEffectivePackSettings(loaded, { mode = '', adapterOptions = {}, overrides = {} } = {}) {
  const cfg = loaded.config;
  const cleanMode = String(mode || '').trim();
  const modeCfg = cleanMode ? cfg.modes?.[cleanMode] : null;
  if (cleanMode && !modeCfg) {
    const available = Object.keys(cfg.modes || {});
    throw new Error(`Mission Pack「${loaded.id}」未定义模式「${cleanMode}」${available.length ? `（可选：${available.join(', ')}）` : ''}`);
  }

  const modeLead = modeCfg?.lead !== undefined || modeCfg?.leadProvider
    ? normalizeRoleSpec(modeCfg.lead, modeCfg.leadProvider || '', modeCfg.leadModel || '')
    : null;
  const modeWorker = modeCfg?.worker !== undefined || modeCfg?.workerProvider
    ? normalizeRoleSpec(modeCfg.worker, modeCfg.workerProvider || '', modeCfg.workerModel || '')
    : null;
  const modeHasCritic = modeCfg?.critic !== undefined || modeCfg?.criticProvider !== undefined || modeCfg?.skipCritic !== undefined || modeCfg?.criticMode !== undefined;
  const parsedModeCriticMode = parseStrictCriticMode(modeCfg?.criticMode, `modes.${cleanMode}.criticMode`);
  const parsedModeSpecMode = (modeCfg?.critic && typeof modeCfg.critic === 'object')
    ? parseStrictCriticMode(modeCfg.critic.mode, `modes.${cleanMode}.critic.mode`)
    : '';
  const modeCriticDisabled = Boolean(modeCfg?.skipCritic)
    || isDisabledCriticSpec(modeCfg?.critic)
    || isDisabledCriticSpec(modeCfg?.criticProvider)
    || parsedModeCriticMode === 'off'
    || parsedModeSpecMode === 'off';
  const modeExplicitMode = parsedModeCriticMode
    || parsedModeSpecMode
    || (isOnSurviveCriticSpec(modeCfg?.critic, '', modeCfg?.criticProvider) ? 'on_survive' : '');
  const modeCritic = modeHasCritic && !modeCriticDisabled
    ? normalizeRoleSpec(modeCfg.critic, modeCfg.criticProvider || '', modeCfg.criticModel || '', { allowDisable: true })
    : null;

  const parsedOverrideCriticMode = parseStrictCriticMode(overrides.criticMode, '--critic-mode');
  const overrideHasCritic = overrides.criticProvider !== undefined || overrides.skipCritic !== undefined || overrides.criticMode !== undefined;
  const overrideCriticDisabled = Boolean(overrides.skipCritic)
    || isDisabledCriticSpec(overrides.criticProvider)
    || parsedOverrideCriticMode === 'off';
  const overrideExplicitMode = parsedOverrideCriticMode
    || (isOnSurviveCriticSpec(overrides.criticProvider) ? 'on_survive' : '');

  const leadProvider = String(overrides.leadProvider || modeLead?.provider || cfg.lead.provider || 'agy').trim();
  const workerProvider = String(overrides.workerProvider || modeWorker?.provider || cfg.worker.provider || leadProvider).trim();
  const defaultCritic = workerProvider === 'codex' ? 'agy' : 'codex';

  const modeResolvedCriticMode = !modeHasCritic
    ? (cfg.criticMode || (cfg.skipCritic ? 'off' : 'always'))
    : (modeCriticDisabled
      ? 'off'
      : (modeExplicitMode || (cfg.criticMode === 'on_survive' ? 'on_survive' : 'always')));

  const skipCritic = overrideHasCritic
    ? overrideCriticDisabled
    : (modeResolvedCriticMode === 'off');

  const criticMode = skipCritic
    ? 'off'
    : (overrideHasCritic
      ? (overrideExplicitMode || (modeResolvedCriticMode === 'on_survive' ? 'on_survive' : 'always'))
      : modeResolvedCriticMode);

  let criticProvider;
  if (skipCritic) {
    criticProvider = 'none';
  } else if (cleanCriticFallbackProvider(overrides.criticProvider)) {
    criticProvider = cleanCriticFallbackProvider(overrides.criticProvider);
  } else if (modeCritic?.provider) {
    criticProvider = modeCritic.provider;
  } else if (cfg.criticExplicit && cfg.critic.provider && !isDisabledCriticSpec(cfg.critic.provider)) {
    criticProvider = cfg.critic.provider;
  } else {
    criticProvider = defaultCritic;
  }
  const cfgLeadOwner = String(cfg.lead.provider || 'agy').trim();
  const cfgWorkerOwner = String(cfg.worker.provider || cfgLeadOwner).trim();
  const cfgCriticOwner = (cfg.criticExplicit && cfg.critic.provider && !isDisabledCriticSpec(cfg.critic.provider))
    ? String(cfg.critic.provider).trim()
    : (cfgWorkerOwner === 'codex' ? 'agy' : 'codex');

  const modeLeadOwner = String(modeLead?.provider || cfgLeadOwner).trim();
  const modeWorkerOwner = String(modeWorker?.provider || cfgWorkerOwner).trim();
  const modeCriticOwner = String(
    modeCritic?.provider
      || ((cfg.criticExplicit && cfg.critic.provider && !isDisabledCriticSpec(cfg.critic.provider))
        ? cfg.critic.provider
        : (modeWorkerOwner === 'codex' ? 'agy' : 'codex')),
  ).trim();

  const resolveRoleModel = (effectiveProvider, overrideModel, modeRole, modeOwner, cfgRole, cfgOwner) => {
    if (overrideModel !== undefined && overrideModel !== null) return String(overrideModel).trim();
    if (modeRole && effectiveProvider === modeOwner) {
      if (modeRole.model) return String(modeRole.model).trim();
      if (modeRole.provider) return '';
    }
    if (cfgRole?.model && effectiveProvider === cfgOwner) {
      return String(cfgRole.model).trim();
    }
    return '';
  };
  const leadModel = resolveRoleModel(leadProvider, overrides.leadModel, modeLead, modeLeadOwner, cfg.lead, cfgLeadOwner);
  const workerModel = resolveRoleModel(workerProvider, overrides.workerModel, modeWorker, modeWorkerOwner, cfg.worker, cfgWorkerOwner);
  const criticModel = skipCritic
    ? ''
    : resolveRoleModel(criticProvider, overrides.criticModel, modeCritic, modeCriticOwner, cfg.critic, cfgCriticOwner);

  const mergedAdapterOptions = {
    ...cfg.adapterOptions,
    ...(modeCfg?.adapterOptions && typeof modeCfg.adapterOptions === 'object' ? modeCfg.adapterOptions : {}),
    ...(adapterOptions && typeof adapterOptions === 'object' ? adapterOptions : {}),
  };

  return {
    mode: cleanMode,
    modeCfg: modeCfg || {},
    titleTemplate: modeCfg?.title || cfg.title,
    objectiveTemplate: modeCfg?.objective ? normalizeTextField(modeCfg.objective) : cfg.objective,
    constraints: Array.isArray(modeCfg?.constraints) ? modeCfg.constraints : cfg.constraints,
    source: String(overrides.source || modeCfg?.source || cfg.source).trim(),
    directorTitle: String(overrides.directorTitle || modeCfg?.directorTitle || cfg.directorTitle || '项目主管').trim(),
    bot: overrides.bot !== undefined ? overrides.bot : (modeCfg?.bot ?? cfg.bot),
    leadSession: String(overrides.leadSession ?? modeCfg?.leadSession ?? cfg.leadSession ?? '').trim(),
    cwd: String(overrides.cwd || modeCfg?.cwd || cfg.cwd || process.cwd()).trim(),
    folder: String(overrides.folder || modeCfg?.folder || cfg.folder || loaded.id.replace(/\./gu, '-')).trim(),
    leadProvider,
    workerProvider,
    criticProvider,
    criticMode,
    skipCritic,
    leadModel,
    workerModel,
    criticModel,
    allowHomogeneousCritic: Boolean(overrides.allowHomogeneousCritic ?? modeCfg?.allowHomogeneousCritic ?? cfg.allowHomogeneousCritic),
    maxReviewRounds: Number.isFinite(Number(overrides.maxReviewRounds))
      ? Number(overrides.maxReviewRounds)
      : (Number.isFinite(Number(modeCfg?.maxRounds)) ? Number(modeCfg.maxRounds) : cfg.maxRounds),
    escalationPolicy: String(overrides.escalationPolicy || modeCfg?.escalation || cfg.escalation || 'major_only').trim(),
    timeoutMs: Number.isFinite(Number(overrides.timeoutMs))
      ? Number(overrides.timeoutMs)
      : Math.round((Number.isFinite(Number(modeCfg?.timeoutSec)) ? Number(modeCfg.timeoutSec) : cfg.timeoutSec) * 1000),
    leadTimeoutMs: Number.isFinite(Number(overrides.leadTimeoutMs))
      ? Number(overrides.leadTimeoutMs)
      : (Number.isFinite(Number(overrides.timeoutMs))
        ? 0
        : (Number.isFinite(Number(modeCfg?.leadTimeoutSec ?? cfg.leadTimeoutSec))
          ? Math.round(Number(modeCfg?.leadTimeoutSec ?? cfg.leadTimeoutSec) * 1000)
          : 0)),
    workerTimeoutMs: Number.isFinite(Number(overrides.workerTimeoutMs))
      ? Number(overrides.workerTimeoutMs)
      : (Number.isFinite(Number(overrides.timeoutMs))
        ? 0
        : (Number.isFinite(Number(modeCfg?.workerTimeoutSec ?? cfg.workerTimeoutSec))
          ? Math.round(Number(modeCfg?.workerTimeoutSec ?? cfg.workerTimeoutSec) * 1000)
          : 0)),
    criticTimeoutMs: Number.isFinite(Number(overrides.criticTimeoutMs))
      ? Number(overrides.criticTimeoutMs)
      : (Number.isFinite(Number(overrides.timeoutMs))
        ? 0
        : (Number.isFinite(Number(modeCfg?.criticTimeoutSec ?? cfg.criticTimeoutSec))
          ? Math.round(Number(modeCfg?.criticTimeoutSec ?? cfg.criticTimeoutSec) * 1000)
          : 0)),
    cooldownMinutes: Number.isFinite(Number(overrides.cooldownMinutes)) ? Number(overrides.cooldownMinutes) : cfg.cooldownMinutes,
    blockerCooldownMinutes: Number.isFinite(Number(overrides.blockerCooldownMinutes))
      ? Number(overrides.blockerCooldownMinutes)
      : cfg.blockerCooldownMinutes,
    defaultTrustMode: parseTrustModeStrict(overrides.trustMode, 'overrides.trustMode')
      || parseTrustModeStrict(modeCfg?.trustMode, `modes.${cleanMode}.trustMode`)
      || cfg.defaultTrustMode,
    unchangedSilenceMaxHours: parseNonNegativeHoursStrict(overrides.unchangedSilenceMaxHours, 'overrides.unchangedSilenceMaxHours')
      ?? parseNonNegativeHoursStrict(modeCfg?.unchangedSilenceMaxHours, `modes.${cleanMode}.unchangedSilenceMaxHours`)
      ?? cfg.unchangedSilenceMaxHours,
    bypassCooldown: Boolean(modeCfg?.bypassCooldown),
    recordCooldown: modeCfg?.recordCooldown !== undefined ? Boolean(modeCfg.recordCooldown) : !cleanMode,
    skipWorker: Boolean(modeCfg?.skipWorker),
    keepWorktreeOutcomes: Array.isArray(modeCfg?.keepWorktreeOutcomes) ? modeCfg.keepWorktreeOutcomes : cfg.keepWorktreeOutcomes,
    timeZone: cfg.timeZone,
    adapterOptions: mergedAdapterOptions,
  };
}

export async function runMissionPack({
  pack,
  dataDir,
  missionsDir,
  mode = '',
  adapterOptions = {},
  overrides = {},
  botId = null,
  workstation = null,
  botSoulStore = null,
  pageStore = null,
  workstationInbox = null,
  healthMonitor = null,
  packStateStore = null,
  runner = undefined,
  publishPageFn = null,
  pushInboxFn = null,
  onComplete = null,
  dateKey = '',
  dryRun = false,
  force = false,
  scheduled = false,
  approveDispatch = false,
  ignoreHealth = false,
  now = () => Date.now(),
} = {}) {
  const loaded = typeof pack === 'string' ? await loadMissionPack(pack, { dataDir }) : pack;
  if (!loaded || !loaded.config) throw new Error('无效的 Mission Pack 对象');

  const effective = resolveEffectivePackSettings(loaded, { mode, adapterOptions, overrides });
  const resolvedDateKey = dateKey || formatDateKey(new Date(now()), effective.timeZone);
  const templateVars = { date: resolvedDateKey, pack: loaded.id, mode: effective.mode || 'default' };
  const title = renderMissionTemplate(effective.titleTemplate, templateVars);
  const objective = renderMissionTemplate(effective.objectiveTemplate, templateVars);
  const resolvedMissionsDir = missionsDir || path.join(resolveCodeckDataDir(dataDir), 'missions');
  const stateStore = packStateStore || createMissionPackStateStore({
    missionsDir: resolvedMissionsDir,
    defaultMode: effective.defaultTrustMode,
    now,
  });
  const initialTrust = await stateStore.getTrustMode(loaded.id, { defaultMode: effective.defaultTrustMode });
  let latestTrust = initialTrust;
  const effectEpoch = initialTrust.epoch;

  // Trust Dial Gate 1: In `manual` mode, scheduled automatic runs skip immediately without waking sensors or LLMs.
  if (scheduled && !force && !dryRun) {
    const schedGate = evaluateTrustGate(initialTrust, 'schedule');
    if (!schedGate.allowed) {
      return {
        id: `mission-${loaded.id}-manual-skip`,
        packId: loaded.id,
        mode: effective.mode || null,
        criticMode: effective.criticMode,
        outcome: 'SKIPPED',
        summary: schedGate.reason,
        rounds: [],
        providers: {
          lead: { requested: effective.leadProvider, realized: null, model: null },
          worker: { requested: effective.workerProvider, realized: null, model: null },
          critic: { requested: effective.skipCritic ? null : effective.criticProvider, realized: null, model: null },
        },
        escalation: { publishPage: false, pushInbox: false, escalated: false, reason: schedGate.code },
        trustMode: initialTrust,
        trustGate: { action: 'schedule', allowed: false, code: schedGate.code, reason: schedGate.reason },
        mise: null,
      };
    }
  }

  let adapter = null;
  if (loaded.adapterModule) {
    const factory = loaded.adapterModule.createMissionAdapter || loaded.adapterModule.default;
    if (typeof factory !== 'function') {
      throw new Error(`Mission Pack 适配器必须导出 createMissionAdapter(ctx) 或默认工厂函数：${loaded.config.adapterPath}`);
    }
    adapter = await factory({
      packId: loaded.id,
      packDir: loaded.dir,
      config: loaded.config,
      effective,
      adapterOptions: effective.adapterOptions,
      mode: effective.mode,
      dateKey: resolvedDateKey,
      cwd: effective.cwd,
      getProviderAdapter,
      sanitizeSlug,
      now,
    });
  }

  const missionLoop = createMissionLoop({
    directory: resolvedMissionsDir,
    workstation,
    botSoulStore,
    pageStore,
    workstationInbox,
    healthMonitor,
    ...(runner ? { runner } : {}),
    now,
  });

  let latestMise = null;
  let miseWriteResult = null;
  let miseUnchangedSkip = false;

  const sensor = async (ctx) => {
    const baseResult = typeof adapter?.sensor === 'function'
      ? await adapter.sensor({
        ...ctx,
        mode: effective.mode,
        options: effective.adapterOptions,
        dateKey: resolvedDateKey,
      })
      : { status: 'ok', summary: '', data: null, forceOutcome: null };
    const normalized = (baseResult && typeof baseResult === 'object')
      ? { status: 'ok', summary: '', data: null, forceOutcome: null, ...baseResult }
      : { status: 'ok', summary: '', data: null, forceOutcome: null };

    latestMise = await buildPackMiseSnapshot({
      packId: loaded.id,
      mode: effective.mode,
      cwd: effective.cwd,
      trustMode: initialTrust,
      sensorResult: normalized,
      recentLedger: ctx?.recentLedger || [],
      now,
    });
    if (!dryRun) {
      miseWriteResult = await stateStore.writeMiseIfChanged(loaded.id, latestMise);
    }

    // Content-hash silence guard: if world state is 100% unchanged since last quiet SKIPPED run,
    // skip with ZERO LLM calls AND skip persisting duplicate mission JSON / ledger.tsv rows
    // (silence-state.json tracks consecutiveQuietSkips & lastRunAt cleanly without evicting recentLedger).
    if (!dryRun && !normalized.forceOutcome && !effective.bypassCooldown && !force) {
      const silenceState = await stateStore.getSilenceState(loaded.id, { mode: effective.mode });
      const silence = evaluateUnchangedSilence({
        mise: latestMise,
        silenceState,
        maxSilentHours: effective.unchangedSilenceMaxHours,
        force,
        now,
      });
      if (silence.skip) {
        miseUnchangedSkip = true;
        return {
          ...normalized,
          forceOutcome: 'SKIPPED',
          skipRecordSave: true,
          summary: silence.reason,
        };
      }
    }

    return normalized;
  };

  // Trust Dial Gate 2: Re-read latest trust-mode.json before EVERY Worker dispatch round
  // (catches manual mode OR mid-flight epoch bump; --approve-dispatch waives ONLY MANUAL_MODE_GATE, NEVER STALE_EPOCH!).
  const beforeWorkerDispatch = async ({ leadPlan, round = 1, pushInbox }) => {
    const freshTrust = await stateStore.getTrustMode(loaded.id, { defaultMode: effective.defaultTrustMode });
    latestTrust = freshTrust;
    const gate = evaluateTrustGate(freshTrust, 'dispatch', effectEpoch);
    if (gate.allowed) return { allow: true };
    if (approveDispatch && gate.code === 'MANUAL_MODE_GATE') return { allow: true };
    let inboxProposalId = null;
    let inboxCreated = false;
    let inboxError = null;
    try {
      const topic = sanitizeSlug(leadPlan?.topic || 'plan');
      const created = await pushInbox({
        kind: 'task',
        source: 'mission_pack_gate',
        title: `派工待批准 · ${loaded.id} / ${leadPlan?.topic || title}`.slice(0, 250),
        summary: `${gate.reason}\n\n轮次：Round ${round}\n假设：${leadPlan?.hypothesis || '（未提供）'}\n证伪条件：${leadPlan?.falsifier || '（未提供）'}\n\n主管建议：${leadPlan?.executiveSummary || leadPlan?.reason || ''}`.slice(0, 3800),
        evidence: `packId: ${loaded.id} · mode: ${freshTrust.effectiveMode}(e${freshTrust.epoch}) · CLI: codeck mission pack run ${loaded.id} --force --approve-dispatch`.slice(0, 3800),
        dispatchMode: 'none',
        dedupeKey: `mission-dispatch-gate:${loaded.id}:${resolvedDateKey}:${topic}:r${round}:e${freshTrust.epoch}`.slice(0, 250),
      });
      inboxProposalId = created?.id || created?.proposal?.id || null;
      inboxCreated = created?.created !== false;
    } catch (err) {
      inboxError = err?.message || String(err);
    }
    return {
      allow: false,
      outcome: 'DEFERRED',
      code: gate.code,
      reason: gate.reason,
      inboxProposalId,
      inboxCreated,
      ...(inboxError ? { inboxError } : {}),
    };
  };

  const dedupeKey = typeof adapter?.dedupeKey === 'function'
    ? (rec) => adapter.dedupeKey(rec, { dateKey: resolvedDateKey, mode: effective.mode, packId: loaded.id })
    : (rec) => {
      const topicPart = sanitizeSlug(rec.leadPlan?.topic || effective.mode || 'run');
      return `${loaded.id}:${resolvedDateKey}:${rec.outcome}:${topicPart}`;
    };

  let record;
  try {
    record = await missionLoop.run({
      title,
      objective,
      botId,
      cwd: effective.cwd,
      leadProvider: effective.leadProvider,
      workerProvider: effective.workerProvider,
      criticProvider: effective.criticProvider,
      criticMode: effective.criticMode,
      skipCritic: effective.skipCritic,
      leadModel: effective.leadModel,
      workerModel: effective.workerModel,
      criticModel: effective.criticModel,
      allowHomogeneousCritic: effective.allowHomogeneousCritic,
      maxReviewRounds: effective.maxReviewRounds,
      escalationPolicy: effective.escalationPolicy,
      folder: effective.folder,
      source: effective.source,
      dedupeKey,
      constraints: [...effective.constraints],
      timeoutMs: effective.timeoutMs,
      leadTimeoutMs: effective.leadTimeoutMs,
      workerTimeoutMs: effective.workerTimeoutMs,
      criticTimeoutMs: effective.criticTimeoutMs,
      ignoreHealth,
      dryRun,
      sensor,
      beforeWorkerDispatch,
      workerExecutor: (!effective.skipWorker && typeof adapter?.workerExecutor === 'function') ? adapter.workerExecutor : null,
      evidenceCollector: (!effective.skipWorker && typeof adapter?.evidenceCollector === 'function') ? adapter.evidenceCollector : null,
      publishPageFn,
      pushInboxFn,
      onComplete,
    });
  } finally {
    if (typeof adapter?.cleanup === 'function') {
      const keep = Boolean(record && effective.keepWorktreeOutcomes.includes(record.outcome));
      await adapter.cleanup({ record, keep });
    }
  }

  let silenceError = null;
  if (!dryRun && effective.recordCooldown && latestMise) {
    try {
      await stateStore.recordRunSilence(loaded.id, {
        contentHash: latestMise.contentHash,
        outcome: record.outcome,
        unchangedSkip: miseUnchangedSkip,
        mode: effective.mode,
      });
    } catch (err) {
      silenceError = err?.message || String(err);
    }
  }

  const extra = typeof adapter?.extraMeta === 'function' ? await adapter.extraMeta(record) : null;
  return {
    ...record,
    packId: loaded.id,
    mode: effective.mode || null,
    trustMode: latestTrust,
    mise: latestMise
      ? {
        contentHash: latestMise.contentHash,
        changed: miseWriteResult?.changed ?? false,
        path: miseWriteResult?.path || null,
        unchangedSkip: miseUnchangedSkip,
        warnings: latestMise.warnings || [],
        ...(silenceError ? { silenceError } : {}),
      }
      : null,
    ...(extra && typeof extra === 'object' ? extra : {}),
  };
}
