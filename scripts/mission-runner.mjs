#!/usr/bin/env node
/**
 * Generic instance-configurable Mission Pack runner for Codeck.
 *
 * Loads a domain Mission Pack from ~/.codeck/mission-packs/<name>/ (or an explicit path),
 * enforces single-instance locking + cooldown backoff, and runs Codeck's generic Mission Loop
 * (Sensor -> Lead -> Sandboxed Worker <-> Cold-Start Heterogeneous Critic -> Graded Escalation).
 */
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
  acquirePackLock,
  checkPackCooldown,
  listMissionPacks,
  loadMissionPack,
  resolveCodeckDataDir,
  resolveEffectivePackSettings,
  runMissionPack,
  sanitizeSlug,
  writePackCooldownState,
} from '../src/mission-pack.js';

const USAGE = `用法：node scripts/mission-runner.mjs --pack <NAME|PATH> [options]
  --pack NAME|PATH           指定实例 Mission Pack 名称（默认查 ~/.codeck/mission-packs/<NAME>/）或目录/mission.json 路径
  --list                     列出当前 Codeck 实例已安装的 Mission Packs
  --mode NAME                运行 Pack 中声明的特定模式（如巡检/哨兵模式）
  --opt KEY=VALUE            传递给适配器 adapterOptions 的键值覆盖（可重复指定）
  --dry-run                  只读预检：运行传感器与配置校验，不调用模型、不改文件、不推 Inbox
  --offline                  显式允许离线模式（不连接 Codeck 服务，跳过健康检查、Bot SOUL、Pages 与 Inbox 推送）
  --cwd PATH                 覆盖工作目录
  --lead PROVIDER            覆盖主管引擎（codex|claude|agy|qodercli）
  --worker PROVIDER          覆盖沙盒执行引擎
  --critic PROVIDER          覆盖冷启动异构审稿引擎（传 none 关闭，传 on_survive 仅在 SURVIVES/反证升级时审稿）
  --critic-mode MODE         覆盖审稿触发模式：always | on_survive | off
  --no-critic                关闭外部 Critic，仅用确定性证据守门与沙盒验证直判
  --lead-model MODEL         覆盖主管模型名
  --worker-model MODEL       覆盖沙盒执行模型名
  --critic-model MODEL       覆盖审稿模型名
  --max-rounds N             覆盖 Critic 内部最多打回轮数
  --escalation POLICY        覆盖升级策略：major_only | always_page | always_inbox
  --folder NAME              覆盖 Codeck Pages 归档文件夹
  --bot NAME_OR_ID           覆盖关联工作台 Bot 名称或 ID
  --lead-session NAME        覆盖常驻主管会话名（设为空字符串可禁用常驻会话模式）
  --director-title TITLE     覆盖常驻主管汇报口吻头衔（如「研发总监」「运维主管」）
  --timeout SECONDS          覆盖单角色调用超时秒数
  --cooldown-minutes N       覆盖常规一轮结束后的最小冷却分钟数
  --blocker-cooldown-minutes N  覆盖遇 HARD_BLOCKER/SKIPPED/DEFERRED 时的防空转退避分钟数
  --max-silent-hours N       世界状态 mise.json 无变化时的零模型静默上限小时数（默认 24，0=永不空唤醒）
  --approve-dispatch         manual 模式下显式放行本轮 Worker 派发
  --force                    忽略冷却退避、manual 自动调度门禁与内容哈希静默，立即执行
  --ignore-health            忽略宿主机过载保护（默认遵循 /api/system/health）
  --print-soul               打印该 Mission Pack 附带的 SOUL.md 模板并退出
  --json                     输出完整 JSON 记录`;

function parseOptValue(raw) {
  const value = String(raw ?? '');
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value !== '' && /^-?\d+(?:\.\d+)?$/u.test(value)) return Number(value);
  return value;
}

function parseArgs(argv) {
  const opts = {
    pack: '',
    list: false,
    mode: '',
    adapterOptions: {},
    dryRun: false,
    offline: false,
    force: false,
    approveDispatch: false,
    ignoreHealth: false,
    printSoul: false,
    json: false,
    help: false,
    overrides: {},
  };

  const nextFlagValue = (idx, flag, { allowEmpty = false } = {}) => {
    if (idx + 1 >= argv.length) throw new Error(`${flag} 缺少参数值\n${USAGE}`);
    const val = argv[idx + 1];
    if (typeof val !== 'string' || val.startsWith('--') || (!allowEmpty && !val.length)) {
      throw new Error(`${flag} 缺少有效参数值：${val}\n${USAGE}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--list') opts.list = true;
    else if (arg === '--pack') opts.pack = nextFlagValue(i++, arg);
    else if (arg === '--mode') opts.mode = nextFlagValue(i++, arg);
    else if (arg === '--opt') {
      const pair = nextFlagValue(i++, arg);
      const eq = pair.indexOf('=');
      if (eq <= 0) throw new Error(`--opt 必须为 KEY=VALUE 格式：${pair}`);
      opts.adapterOptions[pair.slice(0, eq).trim()] = parseOptValue(pair.slice(eq + 1));
    } else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--offline') opts.offline = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--approve-dispatch') opts.approveDispatch = true;
    else if (arg === '--ignore-health') opts.ignoreHealth = true;
    else if (arg === '--print-soul') opts.printSoul = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--cwd') opts.overrides.cwd = nextFlagValue(i++, arg);
    else if (arg === '--lead') opts.overrides.leadProvider = nextFlagValue(i++, arg);
    else if (arg === '--worker') opts.overrides.workerProvider = nextFlagValue(i++, arg);
    else if (arg === '--critic') opts.overrides.criticProvider = nextFlagValue(i++, arg);
    else if (arg === '--critic-mode') opts.overrides.criticMode = nextFlagValue(i++, arg);
    else if (arg === '--no-critic') opts.overrides.skipCritic = true;
    else if (arg === '--lead-model') opts.overrides.leadModel = nextFlagValue(i++, arg);
    else if (arg === '--worker-model') opts.overrides.workerModel = nextFlagValue(i++, arg);
    else if (arg === '--critic-model') opts.overrides.criticModel = nextFlagValue(i++, arg);
    else if (arg === '--max-rounds') opts.overrides.maxReviewRounds = Number(nextFlagValue(i++, arg));
    else if (arg === '--escalation') opts.overrides.escalationPolicy = nextFlagValue(i++, arg);
    else if (arg === '--folder') opts.overrides.folder = nextFlagValue(i++, arg);
    else if (arg === '--bot') opts.overrides.bot = nextFlagValue(i++, arg);
    else if (arg === '--lead-session') opts.overrides.leadSession = nextFlagValue(i++, arg, { allowEmpty: true });
    else if (arg === '--director-title') opts.overrides.directorTitle = nextFlagValue(i++, arg);
    else if (arg === '--timeout') opts.overrides.timeoutMs = Math.round(Number(nextFlagValue(i++, arg)) * 1000);
    else if (arg === '--cooldown-minutes') opts.overrides.cooldownMinutes = Number(nextFlagValue(i++, arg));
    else if (arg === '--blocker-cooldown-minutes') opts.overrides.blockerCooldownMinutes = Number(nextFlagValue(i++, arg));
    else if (arg === '--max-silent-hours') {
      const rawHours = nextFlagValue(i++, arg);
      const trimmed = rawHours.trim();
      const parsedHours = trimmed === '' ? Number.NaN : Number(trimmed);
      if (!Number.isFinite(parsedHours) || parsedHours < 0) {
        throw new Error(`--max-silent-hours 必须为 >= 0 的有限数字（收到：${rawHours}）`);
      }
      opts.overrides.unchangedSilenceMaxHours = parsedHours;
    }
    else throw new Error(`未知参数：${arg}\n${USAGE}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }

  const dataDir = resolveCodeckDataDir();
  if (opts.list) {
    const packs = await listMissionPacks({ dataDir });
    if (opts.json) {
      console.log(JSON.stringify({ packs }, null, 2));
      return;
    }
    if (!packs.length) {
      console.log(`当前实例尚未安装 Mission Pack（目录：${path.join(dataDir, 'mission-packs')}）`);
      return;
    }
    for (const p of packs) {
      const modes = p.modes.length ? ` modes=[${p.modes.join(',')}]` : '';
      const bot = p.bot ? ` bot=${p.bot}` : '';
      const session = p.leadSession ? ` session=${p.leadSession}` : '';
      console.log(`${p.id}\t${p.title}${bot}${session}${modes}`);
    }
    return;
  }

  if (!opts.pack) {
    throw new Error(`请指定 --pack <NAME|PATH> 或使用 --list 查看可用配置\n${USAGE}`);
  }

  const loaded = await loadMissionPack(opts.pack, { dataDir });
  if (opts.printSoul) {
    if (!loaded.soulMarkdown) {
      throw new Error(`Mission Pack「${loaded.id}」未提供 SOUL.md 模板`);
    }
    process.stdout.write(loaded.soulMarkdown);
    return;
  }

  const effective = resolveEffectivePackSettings(loaded, {
    mode: opts.mode,
    adapterOptions: opts.adapterOptions,
    overrides: opts.overrides,
  });

  const stateDir = path.join(os.homedir(), '.local', 'state', 'codeck-missions', loaded.id);
  const lockPath = path.join(stateDir, effective.mode ? `runner-${sanitizeSlug(effective.mode)}.lock` : 'runner.lock');
  const statePath = path.join(stateDir, 'state.json');

  const releaseLock = opts.dryRun ? async () => {} : await acquirePackLock(lockPath);
  if (!releaseLock) {
    console.log(`[${new Date().toISOString()}] ${loaded.id} already running, skip`);
    return;
  }

  try {
    if (!opts.dryRun && !effective.bypassCooldown && !opts.force) {
      const cd = await checkPackCooldown(statePath, {
        cooldownMinutes: effective.cooldownMinutes,
        blockerCooldownMinutes: effective.blockerCooldownMinutes,
      });
      if (cd.skip) {
        console.log(
          `[${new Date().toISOString()}] ${loaded.id} cooldown (${cd.outcome}, ${cd.elapsedMin.toFixed(1)}m / ${cd.waitMin}m), skip`,
        );
        return;
      }
    }

    let connection = null;
    if (!opts.offline) {
      try {
        connection = await loadClientConnection();
      } catch (error) {
        if (!opts.dryRun) {
          throw new Error(
            `无法连接 Codeck 客户端配置（${error.message}），已按零静默降级原则中止执行；如需离线运行请显式传 --offline 或 --dry-run`,
          );
        }
        connection = null;
      }
    } else if (!opts.dryRun && (effective.leadSession || effective.bot)) {
      throw new Error('已指定 --offline，无法使用需要 Codeck 连接的 --lead-session 或 --bot 配置');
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
        const pageUrl = typeof res.url === 'string' && res.url.startsWith('/')
          ? res.url
          : `/pages/${encodeURIComponent(res.id)}`;
        return {
          id: res.id,
          url: pageUrl,
          title: res.title,
          folder: res.folder || null,
        };
      }
      : null;

    let resolvedBot = null;
    let botSoulStore = null;
    let workstationShim = null;
    if (connection && effective.bot) {
      let bots = [];
      try {
        const res = await clientRequest(connection, '/api/workstation/bots');
        bots = Array.isArray(res?.bots) ? res.bots : [];
      } catch (error) {
        if (!opts.dryRun) {
          throw new Error(`无法从 Codeck 查询关联 Bot「${effective.bot}」（${error.message}），已中止以避免遗漏 SOUL.md 约束`);
        }
      }
      resolvedBot = bots.find((b) => b.id === effective.bot || b.name === effective.bot) || null;
      if (!resolvedBot && !opts.dryRun) {
        throw new Error(`未在 Codeck 找到配置的关联 Bot「${effective.bot}」，已中止以避免静默降级`);
      }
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
    }

    const pushInboxFn = connection
      ? async (proposalInput) => {
        const res = await clientRequest(connection, '/api/workstation/proposals', 'POST', {
          ...proposalInput,
          ...(resolvedBot?.id ? { botId: resolvedBot.id } : {}),
        });
        return { id: res.id || res.proposal?.id || null, created: res.created !== false };
      }
      : null;

    let missionRunner = undefined;
    let onComplete = null;
    if (connection && effective.leadSession) {
      const sessionLead = createSessionLeadRunner({
        connection,
        sessionName: effective.leadSession,
        directorTitle: effective.directorTitle,
        tempDir: path.join(stateDir, 'lead-exchange'),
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
            title: params.title || loaded.id,
            fullPrompt: params.prompt,
            sensorHeadline: firstLine,
            timeoutMs: params.timeoutMs,
          });
          return {
            output: res.output,
            humanBrief: res.humanBrief,
            structured: res.structured,
            realizedProvider: res.provider || null,
            model: params.model || null,
          };
        }
        return defaultProviderRunner(params);
      };
      onComplete = async (rec) => {
        if (rec.dryRun || rec.outcome === 'DEFERRED') return;
        // Skip updating the lead checkpoint when the sensor pre-filtered a quiet no-op run without waking the lead.
        const sensorOnlySkip = rec.outcome === 'SKIPPED' && !rec.leadPlan && (!Array.isArray(rec.rounds) || rec.rounds.length === 0);
        if (!sensorOnlySkip) {
          await sessionLead.updateCheckpoint(rec);
        }
        if (Array.isArray(rec.rounds) && rec.rounds.length > 0) {
          await sessionLead.postDebrief(rec);
        }
      };
    }

    const record = await runMissionPack({
      pack: loaded,
      dataDir,
      mode: opts.mode,
      adapterOptions: opts.adapterOptions,
      overrides: opts.overrides,
      botId: resolvedBot?.id || null,
      workstation: workstationShim,
      botSoulStore,
      healthMonitor,
      ...(missionRunner ? { runner: missionRunner } : {}),
      publishPageFn,
      pushInboxFn,
      onComplete,
      dryRun: opts.dryRun,
      force: opts.force,
      scheduled: !opts.force,
      approveDispatch: opts.approveDispatch,
      ignoreHealth: opts.ignoreHealth,
    });

    const skippedByTrustGate = record.trustGate?.allowed === false;
    const skippedByMiseUnchanged = Boolean(record.mise?.unchangedSkip);
    if (!opts.dryRun && effective.recordCooldown && !skippedByTrustGate && !skippedByMiseUnchanged) {
      await writePackCooldownState(statePath, record);
    }

    if (opts.json) {
      console.log(JSON.stringify(record, null, 2));
    } else {
      console.log(`[mission:${loaded.id}] ${record.id} | outcome=${record.outcome} | escalated=${record.escalation?.escalated ? 'YES' : 'no'} | rounds=${record.rounds.length}`);
      const criticTag = record.providers.critic.requested
        ? `${record.providers.critic.requested}${record.criticMode === 'on_survive' ? '(on_survive)' : ''}`
        : 'off';
      console.log(`  providers : Lead=${record.providers.lead.requested} / Worker=${record.providers.worker.requested} / Critic=${criticTag}`);
      if (record.trustMode) {
        console.log(`  trust/mise: mode=${record.trustMode.effectiveMode}(e${record.trustMode.epoch})${record.mise ? ` · mise=${record.mise.contentHash}${record.mise.unchangedSkip ? ' (unchanged-skip)' : ''}` : ''}`);
      }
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
  console.error(`[mission-runner] ERROR: ${error.message}`);
  process.exitCode = 1;
});
