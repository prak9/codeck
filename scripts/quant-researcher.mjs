#!/usr/bin/env node
/**
 * Daily autonomous Quant Researcher runner for Codeck + /home/x/py.
 *
 * Uses Codeck's generic Mission Loop (Lead -> Sandboxed Worker -> Cold-Start Heterogeneous Critic -> Graded Escalation)
 * and publishes Codeck Pages + Inbox cards ONLY when escalation criteria trigger (SURVIVES / MAJOR_DISCONFIRMATION /
 * CRITIC_DISAGREE / HARD_BLOCKER). Routine DIES / SKIPPED / DEFERRED runs stay silent in the mission ledger.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Ensure user-local CLIs (agy, codex, claude, qodercli, python3) are reachable even under minimal cron PATH.
const REQUIRED_PATHS = [path.join(os.homedir(), '.local', 'bin'), '/usr/local/bin', '/usr/bin', '/bin'];
const currentPathParts = String(process.env.PATH || '').split(':').filter(Boolean);
process.env.PATH = [...new Set([...REQUIRED_PATHS, ...currentPathParts])].join(':');
import { loadClientConnection, clientRequest } from '../src/codeck-client.js';
import { defaultProviderRunner } from '../src/mission-loop.js';
import { createSessionLeadRunner } from '../src/session-lead-runner.js';
import {
  DEFAULT_PY_ROOT,
  DEFAULT_WORKTREE_ROOT,
  QUANT_RESEARCHER_SOUL_MD,
  runQuantResearcherMission,
} from '../src/quant-researcher.js';

const USAGE = `用法：node scripts/quant-researcher.mjs [options]
  --dry-run                  只读运行真实传感器与配置预检，不调用模型、不改文件、不推 Inbox
  --check-forward-only       仅做前瞻盲盒轨（forward_shadow）晋级/重大反证哨兵核查（零 LLM 消耗）
  --skip-reflect             跳过 scripts/research reflect daily 刷新步骤
  --py-root PATH             py 量化仓库路径（默认 ${DEFAULT_PY_ROOT}）
  --worktree-root PATH       隔离沙盒 worktree 根目录（默认 ${DEFAULT_WORKTREE_ROOT}）
  --lead PROVIDER            主管引擎（默认 agy；可选 codex|claude|agy|qodercli）
  --worker PROVIDER          沙盒执行引擎（默认与 --lead 相同）
  --critic PROVIDER          冷启动异构审稿引擎（默认 codex，须与 --worker 异构）
  --lead-model MODEL         可选主管模型名（如 gemini-4-neon-high）
  --worker-model MODEL       可选沙盒执行模型名
  --critic-model MODEL       可选审稿模型名（如 codex 使用 gpt-6-luna）
  --max-rounds N             Critic 内部最多打回轮数（默认 2）
  --escalation POLICY        major_only（默认）| always_page | always_inbox
  --folder NAME              Codeck Pages 归档文件夹（默认 quant-research）
  --bot NAME_OR_ID           可选关联工作台 Bot 名称或 ID
  --lead-session NAME        可选常驻主管会话名（如 quant-lead）；启用后主管立题与实验收尾回报直接在该会话内完成并可见
  --timeout SECONDS          单角色调用超时秒数（默认 900）
  --cooldown-minutes N       常规一轮结束后的最小冷却分钟数（默认 10，支持 7x24 连续推进）
  --blocker-cooldown-minutes N  遇到 HARD_BLOCKER / SKIPPED 时的防空转退避分钟数（默认 180）
  --force                    忽略冷却退避立即执行
  --ignore-health            忽略宿主机过载保护（默认遵循 /api/system/health）
  --print-soul               打印推荐的量化研究员 SOUL.md 模板并退出
  --json                     输出完整 JSON 记录`;

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    checkForwardOnly: false,
    skipReflect: false,
    pyRoot: DEFAULT_PY_ROOT,
    worktreeRoot: DEFAULT_WORKTREE_ROOT,
    lead: 'agy',
    worker: '',
    critic: '',
    leadModel: '',
    workerModel: '',
    criticModel: '',
    maxRounds: 2,
    escalation: 'major_only',
    folder: 'quant-research',
    bot: null,
    leadSession: '',
    timeoutSec: 900,
    cooldownMinutes: 10,
    blockerCooldownMinutes: 180,
    force: false,
    ignoreHealth: false,
    printSoul: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--check-forward-only') opts.checkForwardOnly = true;
    else if (arg === '--skip-reflect') opts.skipReflect = true;
    else if (arg === '--ignore-health') opts.ignoreHealth = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--cooldown-minutes') opts.cooldownMinutes = Number(argv[++i]);
    else if (arg === '--blocker-cooldown-minutes') opts.blockerCooldownMinutes = Number(argv[++i]);
    else if (arg === '--print-soul') opts.printSoul = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--py-root') opts.pyRoot = argv[++i];
    else if (arg === '--worktree-root') opts.worktreeRoot = argv[++i];
    else if (arg === '--lead') opts.lead = argv[++i];
    else if (arg === '--worker') opts.worker = argv[++i];
    else if (arg === '--critic') opts.critic = argv[++i];
    else if (arg === '--lead-model') opts.leadModel = argv[++i];
    else if (arg === '--worker-model') opts.workerModel = argv[++i];
    else if (arg === '--critic-model') opts.criticModel = argv[++i];
    else if (arg === '--max-rounds') opts.maxRounds = Number(argv[++i]);
    else if (arg === '--escalation') opts.escalation = argv[++i];
    else if (arg === '--folder') opts.folder = argv[++i];
    else if (arg === '--bot') opts.bot = argv[++i];
    else if (arg === '--lead-session') opts.leadSession = argv[++i];
    else if (arg === '--timeout') opts.timeoutSec = Number(argv[++i]);
    else throw new Error(`未知参数：${arg}\n${USAGE}`);
  }
  if (!opts.worker) opts.worker = opts.lead;
  if (!opts.critic) {
    opts.critic = opts.worker === 'codex' ? 'agy' : 'codex';
  }
  if (opts.critic === 'codex' && !opts.criticModel) {
    opts.criticModel = 'gpt-6-luna';
  }
  return opts;
}

async function acquireLock(lockFile) {
  await fs.mkdir(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  try {
    const handle = await fs.open(lockFile, 'wx', 0o600);
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n');
    return async () => {
      await handle.close().catch(() => {});
      await fs.rm(lockFile, { force: true }).catch(() => {});
    };
  } catch (error) {
    if (error?.code === 'EEXIST') {
      try {
        const raw = JSON.parse(await fs.readFile(lockFile, 'utf8'));
        if (raw?.pid) {
          try {
            process.kill(raw.pid, 0);
            return null; // Alive lock holder
          } catch {
            // Stale lockfile from crashed process; remove and retry once.
            await fs.rm(lockFile, { force: true }).catch(() => {});
            return acquireLock(lockFile);
          }
        }
      } catch {}
      return null;
    }
    throw error;
  }
}

function cstDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  if (opts.printSoul) {
    process.stdout.write(QUANT_RESEARCHER_SOUL_MD);
    return;
  }

  const stateDir = path.join(os.homedir(), '.local', 'state', 'codeck-quant-researcher');
  const lockPath = path.join(stateDir, 'runner.lock');
  const statePath = path.join(stateDir, 'state.json');
  const releaseLock = opts.dryRun ? async () => {} : await acquireLock(lockPath);
  if (!releaseLock) {
    console.log(`[${new Date().toISOString()}] quant-researcher already running, skip`);
    return;
  }

  try {
    if (!opts.dryRun && !opts.checkForwardOnly && !opts.force) {
      try {
        const prev = JSON.parse(await fs.readFile(statePath, 'utf8'));
        const finishedMs = Date.parse(prev?.finishedAt || '');
        if (Number.isFinite(finishedMs)) {
          const isBackoffOutcome = ['HARD_BLOCKER', 'SKIPPED', 'DEFERRED'].includes(prev.outcome);
          const waitMin = isBackoffOutcome ? opts.blockerCooldownMinutes : opts.cooldownMinutes;
          const elapsedMin = (Date.now() - finishedMs) / 60_000;
          if (waitMin > 0 && elapsedMin < waitMin) {
            console.log(
              `[${new Date().toISOString()}] quant-researcher cooldown (${prev.outcome}, ${elapsedMin.toFixed(1)}m / ${waitMin}m), skip`,
            );
            return;
          }
        }
      } catch {}
    }

    const dataDir = process.env.CODECK_DATA_DIR || path.join(os.homedir(), '.codeck');
    const missionsDir = path.join(dataDir, 'missions');

    let connection = null;
    try {
      connection = await loadClientConnection();
    } catch {
      connection = null;
    }

    const healthMonitor = connection
      ? {
        shouldDeferNonUrgent: async () => {
          const snap = await clientRequest(connection, '/api/system/health');
          return {
            defer: Boolean(snap?.deferNonUrgent),
            status: snap?.status || 'healthy',
            reason: Array.isArray(snap?.deferReasons) ? snap.deferReasons.join('；') : null,
            snapshot: snap,
          };
        },
        snapshot: async () => clientRequest(connection, '/api/system/health'),
      }
      : null;

    const publishPageFn = connection
      ? async (payload) => {
        const res = await clientRequest(connection, '/api/pages/publish', 'POST', payload);
        return {
          id: res.id,
          url: new URL(res.url, connection.url).href,
          title: res.title,
          folder: res.folder || null,
        };
      }
      : null;

    const pushInboxFn = connection
      ? async (proposalInput) => {
        const res = await clientRequest(connection, '/api/workstation/proposals', 'POST', {
          ...proposalInput,
          ...(opts.bot ? { bot: opts.bot } : {}),
        });
        return { id: res.id || res.proposal?.id || null, created: res.created !== false };
      }
      : null;

    let resolvedBot = null;
    let botSoulStore = null;
    let workstationShim = null;
    if (connection && opts.bot) {
      try {
        const { bots = [] } = await clientRequest(connection, '/api/workstation/bots');
        resolvedBot = bots.find((b) => b.id === opts.bot || b.name === opts.bot) || null;
        if (resolvedBot) {
          workstationShim = {
            bot: (id) => (id === resolvedBot.id ? resolvedBot : null),
            listBots: () => [resolvedBot],
          };
          botSoulStore = {
            promptExcerpt: async (id, maxChars = 2400) => {
              const soul = await clientRequest(connection, `/api/workstation/bots/${encodeURIComponent(id)}/soul`);
              const cleaned = String(soul?.content || '').replace(/<!--[\s\S]*?-->/gu, '').trim();
              return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
            },
          };
        }
      } catch {}
    }

    let sessionLead = null;
    let missionRunner = undefined;
    let onComplete = null;
    if (connection && opts.leadSession) {
      sessionLead = createSessionLeadRunner({
        connection,
        sessionName: opts.leadSession,
      });
      missionRunner = async (params) => {
        if (params.role === 'lead') {
          const firstLine = String(params.sensorSummary || '')
            .split('\n')
            .filter((l) => l.trim().startsWith('- '))
            .slice(0, 2)
            .map((l) => l.replace(/^-\s*/, '').replace(/\*\*/g, ''))
            .join(' | ');
          const res = await sessionLead.runLeadDecision({
            title: params.title || '每日量化策略探索',
            fullPrompt: params.prompt,
            sensorHeadline: firstLine,
            timeoutMs: params.timeoutMs,
          });
          return {
            output: res.output,
            humanBrief: res.humanBrief,
            structured: res.structured,
            model: params.model || null,
          };
        }
        return defaultProviderRunner(params);
      };
      onComplete = async (rec) => {
        if (rec.dryRun || rec.outcome === 'DEFERRED') return;
        await sessionLead.updateCheckpoint(rec);
        if (Array.isArray(rec.rounds) && rec.rounds.length > 0) {
          await sessionLead.postDebrief(rec);
        }
      };
    }

    const record = await runQuantResearcherMission({
      pyRoot: opts.pyRoot,
      worktreeRoot: opts.worktreeRoot,
      missionsDir,
      botId: resolvedBot?.id || null,
      workstation: workstationShim,
      botSoulStore,
      leadProvider: opts.lead,
      workerProvider: opts.worker,
      criticProvider: opts.critic,
      leadModel: opts.leadModel,
      workerModel: opts.workerModel,
      criticModel: opts.criticModel,
      maxReviewRounds: opts.maxRounds,
      escalationPolicy: opts.escalation,
      folder: opts.folder,
      timeoutMs: Math.round(opts.timeoutSec * 1000),
      skipReflect: opts.skipReflect,
      checkForwardOnly: opts.checkForwardOnly,
      dryRun: opts.dryRun,
      ignoreHealth: opts.ignoreHealth,
      dateKey: cstDateKey(),
      healthMonitor,
      ...(missionRunner ? { runner: missionRunner } : {}),
      publishPageFn,
      pushInboxFn,
      onComplete,
    });

    if (!opts.dryRun && !opts.checkForwardOnly) {
      await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(statePath, JSON.stringify({
        missionId: record.id,
        outcome: record.outcome,
        topic: record.leadPlan?.topic || '',
        escalated: Boolean(record.escalation?.escalated),
        finishedAt: new Date().toISOString(),
      }, null, 2) + '\n', { mode: 0o600 });
    }

    if (opts.json) {
      console.log(JSON.stringify(record, null, 2));
    } else {
      console.log(`[quant-researcher] ${record.id} | outcome=${record.outcome} | escalated=${record.escalation?.escalated ? 'YES' : 'no'} | rounds=${record.rounds.length}`);
      console.log(`  providers : Lead=${record.providers.lead.requested} / Worker=${record.providers.worker.requested} / Critic=${record.providers.critic.requested}`);
      console.log(`  summary   : ${record.summary}`);
      if (record.page?.url) console.log(`  page      : ${record.page.url}`);
      if (record.inbox?.id) console.log(`  inbox     : ${record.inbox.id}`);
      if (record.sensor?.summary && opts.dryRun) {
        console.log('\n--- Sensor Snapshot ---\n' + record.sensor.summary);
      }
    }
  } finally {
    await releaseLock();
  }
}

main().catch((error) => {
  console.error(`[quant-researcher] ERROR: ${error.message}`);
  process.exitCode = 1;
});
