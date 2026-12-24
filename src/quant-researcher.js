import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { getProviderAdapter } from './provider-registry.js';
import { createMissionLoop } from './mission-loop.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_PY_ROOT = '/home/x/py';
export const DEFAULT_WORKTREE_ROOT = '/tmp/py-research-worktrees';
export const DEFAULT_QUANT_ADD_DIRS = Object.freeze([
  '/data/_fast_bench_v2',
  '/data/_fast_bench_cv_x',
  '/tmp',
]);

export const QUANT_HARD_CONSTRAINTS = Object.freeze([
  '严守 /home/x/py/RESEARCH.md 红线：默认 Core-6（j, eb, pp, l, p, eg），严格保持 794 维纯线性单向量 XZ_ID.csv 推理，禁止分品种或日/夜盘硬编码分支。',
  '严禁 FIT-RMS 对齐、标签/预测归一化或拟合后系数调幅（2026-10-25 红线）。',
  '冻结控制面（sim.py、live_fill_*.py、feature.py、conf/features*、conf/wintest.conf、conf/stock_prop.csv、conf/research_splits.yaml、sh/run_cron.sh、exp/evaluator.py、exp/sandbox_guard.py、scripts/research、scripts/verify*、research_cli/）严禁修改。',
  '19 周历史回归轨（historical_regression_19w）已冻结，仅作防退化与快速初筛，绝不能单独授予实盘晋级权限；前瞻真盲盒轨（forward_shadow）才是唯一晋级依据。',
  '单次实验只改一个可调面（label_horizon / sample_policy / preprocess / model_selector / trade_policy / research_recipe），先跑 36s 快烟（quick_typical_1w）或 4-salt 对照，不通过直接判 DIES 剪枝。',
  '严禁凭记忆手敲任何回报、胜率或 p 值；所有数字必须来自真实脚本产物文件，且在隔离 scripts/research_sandbox.sh worktree 内执行，物理阻断 SSH/.17/git push。',
  '严格先读 journal/research_log.tsv 历史墓志铭，严禁重复已证伪死路（如固定 tick 钟 take_n_tick、cap64、弱化 G 矩阵的 burst GLS、纯缩量幻觉）。',
  '常规 DIES / 无高信号跳过必须静默记账不打扰人类；仅在通过全套门禁 + 冷启动异构 Critic 签发 AGREE（SURVIVES）、前瞻盲盒重大反证（MAJOR_DISCONFIRMATION）、多轮打回仍分歧（CRITIC_DISAGREE）或硬阻塞（HARD_BLOCKER）时升级至 Codeck Inbox。',
]);

export const QUANT_RESEARCHER_SOUL_MD = `# 量化研究员（Quant Lead） · SOUL

## 职责（Purpose）
每日无人值守推进 /home/x/py 高频期货（Core-6 纯线性 794d Ridge）的有界策略探索与前瞻盲盒复盘：
1. 每日收盘日报落盘后，通过确定性传感器刷新前瞻台账与跨周失效切片（排除纯执行残差切片）；
2. 从已证伪墓志铭之外挑选 1 个单一可调面、可证伪的高价值假设，在隔离 git worktree 沙盒内实现与快测/多窗 4-salt 验证；
3. 自动交由零推理上下文的冷启动异构 Critic 盲审，若 Critic 提出可修复硬伤则内部自动打回修订（最多 2 轮），不打扰人类；
4. 常规淘汰假设（DIES）静默记入账本与墓志铭；仅在候选通过全部硬门禁与 Critic AGREE（SURVIVES）、前瞻盲盒出现重大反证（MAJOR_DISCONFIRMATION）、内部僵持（CRITIC_DISAGREE）或硬阻塞（HARD_BLOCKER）时，生成 Codeck Page 并推送 1 张高密度 Inbox 拍板卡。

## 行为准则与偏好（Instructions）
- 严格遵守 /home/x/py/RESEARCH.md 全部口径、7 项 PASS BAR 与物理沙盒隔离边界。
- 先证伪后信服：任何候选必须同时经受 4-salt 一致性、1.2x 费率+0.5 tick 加压、Ex-J 非单点集中、邻域平台 >=50% 与零漂移对齐检验。
- 绝不因为某次样本内提升而放松门槛；宁可连续一周静默淘汰 0 推送，也绝不把“缩量幻觉”或“参数孤峰”塞进 Inbox。
- 永远不自动修改生产配置、不推送远程分支、不触碰 .17/.9 生产机。
- **主管沟通风格**：对老板说话要像真实量化研究总监——结论先行、直指业务判断、简洁克制（控制在 10～15 行内），把底层日志/哈希翻译成人话；**绝不在对话正文贴原始 JSON 代码块或铺天盖地的文件路径/mtime 墙**；给机器读的结构化决策统一静默写入指定的回执文件。

## 进化规则（Evolution Rules）
<!-- 经人工审批的夜间复盘规则将追加在此处，写入前自动备份 -->
`;

export function parseTsv(raw) {
  const lines = String(raw || '').trim().split('\n').filter(Boolean);
  if (lines.length < 2) return [];
  const header = lines[0].split('\t').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cols = line.split('\t');
    const row = {};
    for (let i = 0; i < header.length; i += 1) {
      row[header[i]] = cols[i] ?? '';
    }
    return row;
  });
}

export function sanitizeTopicSlug(raw) {
  const clean = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48);
  return clean || 'daily-hyp';
}

export function assessForwardShadow(ledgerRows = []) {
  const fwd = ledgerRows.filter((r) => r.track === 'forward_shadow');
  if (!fwd.length) {
    return {
      days: 0,
      weeks: 0,
      latestDate: null,
      dCore6: 0,
      dExJ: 0,
      redDays: 0,
      consecutiveRedTail: 0,
      severeDisconfirmation: false,
      reasons: [],
    };
  }
  const byDate = new Map();
  for (const row of fwd) {
    if (row.date) byDate.set(row.date, row);
  }
  const ordered = [...byDate.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const weeks = new Set(ordered.map((r) => r.week_id).filter(Boolean)).size;
  const dCore6 = Number(ordered.reduce((acc, r) => acc + (Number(r.d_core6_str) || 0), 0).toFixed(2));
  const dExJ = Number(ordered.reduce((acc, r) => acc + (Number(r.d_ex_j_str) || 0), 0).toFixed(2));
  const redDays = ordered.filter((r) => r.red_flag_status === 'RED').length;
  let consecutiveRedTail = 0;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    if (ordered[i].red_flag_status === 'RED') consecutiveRedTail += 1;
    else break;
  }
  const latest = ordered.at(-1);
  const reasons = [];
  if (redDays >= 4 && dCore6 <= -3000) {
    reasons.push(`前瞻盲盒累计 ${ordered.length} 日出现 ${redDays} 天 RED 且 dCore6=${dCore6}（dExJ=${dExJ}）`);
  }
  if (consecutiveRedTail >= 3) {
    reasons.push(`连续 ${consecutiveRedTail} 个前瞻交易日触发行为红灯 RED（最新 ${latest.date}: ${latest.red_flags || 'RED'}）`);
  }
  return {
    days: ordered.length,
    weeks,
    latestDate: latest?.date || null,
    latestStatus: latest?.red_flag_status || '',
    latestFlags: latest?.red_flags || '',
    dCore6,
    dExJ,
    redDays,
    consecutiveRedTail,
    severeDisconfirmation: reasons.length > 0,
    reasons,
  };
}

async function runExec(cmd, args, { cwd, timeoutMs = 120_000, env = {} } = {}) {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  return { stdout: String(stdout || ''), stderr: String(stderr || '') };
}

export async function runQuantSensor({
  pyRoot = DEFAULT_PY_ROOT,
  skipReflect = false,
  dryRun = false,
  execFn = runExec,
  readFileFn = (filePath) => fs.readFile(filePath, 'utf8'),
} = {}) {
  const researchScript = path.join(pyRoot, 'scripts', 'research');
  let reflectData = null;

  if (!skipReflect && !dryRun) {
    try {
      const refOut = await execFn('python3', [researchScript, 'reflect', 'daily', '--json'], {
        cwd: pyRoot,
        timeoutMs: 90_000,
      });
      reflectData = JSON.parse(refOut.stdout);
    } catch (error) {
      reflectData = { ok: false, error: error.message };
    }
  }

  const [statusOut, slicesOut, logRaw, ledgerRaw] = await Promise.all([
    execFn('python3', [researchScript, 'status', '--json'], { cwd: pyRoot, timeoutMs: 30_000 }),
    execFn('python3', [
      researchScript, 'reflect', 'slices',
      '--promoted-only', '--exclude-live-exec', '--limit', '8', '--json',
    ], { cwd: pyRoot, timeoutMs: 30_000 }),
    readFileFn(path.join(pyRoot, 'journal', 'research_log.tsv')).catch(() => ''),
    readFileFn(path.join(pyRoot, 'journal', 'daily_forward_ledger.tsv')).catch(() => ''),
  ]);

  const statusJson = JSON.parse(statusOut.stdout);
  const slicesJson = JSON.parse(slicesOut.stdout);
  const logRows = parseTsv(logRaw);
  const ledgerRows = parseTsv(ledgerRaw);

  const recentTombstones = logRows.slice(-12).reverse().map((r) => ({
    timestamp: r.timestamp,
    strategy: r.strategy,
    split: r.split,
    verdict: r.verdict,
    dstrDev: r.dstr_dev,
    saltsWin: r.salts_win,
    whatKilled: String(r.what_held_or_killed || '').slice(0, 220),
    nextTest: String(r.next_test || '').slice(0, 140),
  }));

  const forwardCheck = assessForwardShadow(ledgerRows);
  const statusData = statusJson.data || {};
  const freeGb = statusData.host_local?.data_free_gb ?? null;
  const promoteReady = Boolean(statusData.forward_shadow?.promote_ready);
  const topSlices = (slicesJson.data?.slices || []).slice(0, 6);

  if (freeGb !== null && freeGb < 20) {
    return {
      status: 'blocked',
      forceOutcome: 'HARD_BLOCKER',
      summary: `/data 剩余磁盘仅 ${freeGb} GB（低于 20 GB 安全线），已阻止今日自动探索，请先清理缓存目录。`,
      data: { statusData, forwardCheck, topSlices, recentTombstones, reflectData },
    };
  }

  const summaryLines = [
    `- **当前锁定 SOTA**：\`${statusData.latest_sota?.strategy || 'unknown'}\`（${statusData.latest_sota?.verdict || '-'}），历史累计实验 ${statusData.latest_sota?.total_experiments ?? logRows.length} 条；19w 历史回归轨已冻结=${Boolean(statusData.governance?.historical_19w_frozen)}`,
    `- **前瞻盲盒轨（forward_shadow）**：${forwardCheck.weeks} 周 / ${forwardCheck.days} 日（最新 ${forwardCheck.latestDate || '无'}），累计 dCore6=${forwardCheck.dCore6}，dExJ=${forwardCheck.dExJ}，RED=${forwardCheck.redDays} 天，晋级就绪=${promoteReady}`,
    `- **磁盘空间**：/data 剩余 ${freeGb ?? '?'} GB`,
  ];
  if (promoteReady) {
    summaryLines.push('- **[PROMOTE_READY]** 前瞻盲盒已满足 >=3 周且正收益无红灯，可评估触发 `scripts/research promote check --run-pytest` 并升级人工拍板！');
  }
  if (forwardCheck.severeDisconfirmation) {
    summaryLines.push(`- **[FORWARD_DISCONFIRMATION_SIGNAL]** ${forwardCheck.reasons.join('；')}`);
  }
  if (topSlices.length) {
    summaryLines.push('', '### Top 跨周模型可攻克失效切片（已剔除纯执行残差）');
    for (const s of topSlices) {
      summaryLines.push(`- \`${s.slice_key}\` (${s.trading_weeks}w/${s.trading_days}d, failures=${s.total_failures}/${s.total_cases}, impact=${s.total_loss_or_impact})`);
    }
  }
  if (recentTombstones.length) {
    summaryLines.push('', '### 近期已证伪墓志铭（严禁重复）');
    for (const t of recentTombstones.slice(0, 8)) {
      summaryLines.push(`- [${t.verdict}] \`${t.strategy}\` (${t.split}, dStr=${t.dstrDev}, salts=${t.saltsWin}): ${t.whatKilled}`);
    }
  }

  return {
    status: 'ok',
    forceOutcome: null,
    summary: summaryLines.join('\n'),
    data: {
      statusData,
      forwardCheck,
      promoteReady,
      topSlices,
      recentTombstones,
      reflectData,
    },
  };
}

export function createQuantSandboxHarness({
  pyRoot = DEFAULT_PY_ROOT,
  worktreeRoot = DEFAULT_WORKTREE_ROOT,
  addDirs = DEFAULT_QUANT_ADD_DIRS,
  execFn = runExec,
  statFn = (p) => fs.stat(p),
} = {}) {
  const sandboxScript = path.join(pyRoot, 'scripts', 'research_sandbox.sh');
  let worktreeDir = null;
  let branchName = null;

  async function ensureWorktree(topic) {
    if (worktreeDir) return { worktreeDir, branchName };
    const slug = `${sanitizeTopicSlug(topic)}-${Date.now().toString(36).slice(-4)}`;
    const out = await execFn('bash', [sandboxScript, 'create', slug, worktreeRoot], {
      cwd: pyRoot,
      timeoutMs: 60_000,
    });
    const branchMatch = out.stdout.match(/branch\s*:\s*(\S+)/u);
    const dirMatch = out.stdout.match(/worktree\s*:\s*(\S+)/u);
    if (!dirMatch?.[1]) {
      throw new Error(`无法从 research_sandbox.sh 输出解析 worktree 路径：${out.stdout.slice(0, 300)}`);
    }
    worktreeDir = dirMatch[1];
    branchName = branchMatch?.[1] || `research/${slug}`;
    return { worktreeDir, branchName };
  }

  async function executeWorker({ provider, model = '', prompt, timeoutMs, leadPlan }) {
    const wt = await ensureWorktree(leadPlan?.topic || 'quant-daily');
    const adapter = getProviderAdapter(provider);
    const spec = adapter?.missionExecSpec?.(prompt, {
      cwd: wt.worktreeDir,
      mode: 'sandbox_write',
      addDirs: [...addDirs, wt.worktreeDir],
      model,
    }) || adapter?.councilExecSpec?.(prompt, wt.worktreeDir);
    if (!spec) throw new Error(`Provider ${provider} 不支持沙盒 Worker 执行`);

    const wrappedPromptNote = [
      `[隔离沙盒目录：${wt.worktreeDir} | 分支：${wt.branchName}]`,
      '注意：你正运行在 research_sandbox.sh 物理隔离沙盒内（SSH/.17/git push/核心控制面已被阻断）。',
      '请把探索脚本和验证结果写入隔离目录（如 explore/ 或 /data/_fast_bench_v2/auto_<topic>/），优先用 `python3 scripts/fast_eval_sota.py --split quick_typical_1w` 做 36s 基线对齐校验，并严格运行 `scripts/research verify ...` 或输出真实产物文件。',
      '',
      prompt,
    ].join('\n');

    const finalSpec = adapter?.missionExecSpec?.(wrappedPromptNote, {
      cwd: wt.worktreeDir,
      mode: 'sandbox_write',
      addDirs: [...addDirs, wt.worktreeDir],
      model,
    }) || spec;

    const { stdout, stderr } = await execFn(
      'bash',
      [sandboxScript, 'exec', wt.worktreeDir, '--', finalSpec.command, ...finalSpec.args],
      {
        cwd: pyRoot,
        timeoutMs,
        env: finalSpec.env || {},
      },
    );
    const text = String(stdout || '').trim() || String(stderr || '').trim();
    if (!text) throw new Error(`沙盒 Worker (${provider}) 返回空输出`);
    return { output: text, realizedProvider: provider, model: model || null, worktreeDir: wt.worktreeDir, branchName: wt.branchName };
  }

  async function collectEvidence({ leadPlan, workerReport }) {
    if (!worktreeDir) {
      return { worktreeCreated: false, sandboxGuard: { ok: false, violations: ['未创建隔离沙盒 worktree'] } };
    }
    const surface = String(leadPlan?.editableSurface || 'research_recipe').trim() || 'research_recipe';
    let sandboxGuard = null;
    try {
      const pyCheck = [
        'import json, sys',
        'from pathlib import Path',
        'from exp.sandbox_guard import check_git_worktree_diff, ALLOWED_EDITABLE_SURFACES',
        `surface = ${JSON.stringify(surface)}`,
        'if surface not in ALLOWED_EDITABLE_SURFACES: surface = "research_recipe"',
        `res = check_git_worktree_diff(Path(${JSON.stringify(worktreeDir)}), surface)`,
        'print(json.dumps(res, ensure_ascii=False))',
      ].join('\n');
      const guardOut = await execFn('python3', ['-c', pyCheck], { cwd: pyRoot, timeoutMs: 30_000 });
      sandboxGuard = JSON.parse(guardOut.stdout.trim());
    } catch (error) {
      sandboxGuard = { ok: false, violations: [`sandbox_guard 执行异常：${error.message}`] };
    }

    let gitDiffStat = '';
    try {
      const diffOut = await execFn('git', ['-C', worktreeDir, 'diff', '--stat', 'HEAD'], { cwd: pyRoot, timeoutMs: 15_000 });
      gitDiffStat = diffOut.stdout.trim();
    } catch {}

    const verifiedArtifacts = [];
    for (const art of (workerReport?.artifacts || []).slice(0, 12)) {
      const p = String(art || '').trim();
      if (!p) continue;
      try {
        const s = await statFn(p);
        verifiedArtifacts.push({ path: p, exists: true, bytes: s.size });
      } catch {
        verifiedArtifacts.push({ path: p, exists: false, bytes: 0 });
      }
    }

    const missingArtifactsCount = verifiedArtifacts.filter((a) => !a.exists).length;
    const claimed = String(workerReport?.claimedVerdict || '').toUpperCase();
    let hardVetoReason = '';
    if (sandboxGuard?.ok === false) {
      hardVetoReason = `沙盒控制面越界：${(sandboxGuard.violations || []).join('; ') || 'locked file touched'}`;
    } else if (claimed === 'SURVIVES' && verifiedArtifacts.length === 0) {
      hardVetoReason = '宣称 SURVIVES 但未提供任何真实磁盘证据产物路径（违反 RESEARCH.md HONESTY 红线）';
    } else if (claimed === 'SURVIVES' && missingArtifactsCount > 0) {
      hardVetoReason = `宣称 SURVIVES 但有 ${missingArtifactsCount} 个证据产物在磁盘上不存在`;
    }

    return {
      worktreeDir,
      branchName,
      sandboxGuard,
      sandboxViolationAlert: sandboxGuard?.ok === false
        ? '[SANDBOX_VIOLATION] 检测到越界修改受保护控制面文件，严禁签发 AGREE/SURVIVES，必须直接 REJECT！'
        : null,
      hardVetoReason: hardVetoReason || null,
      gitDiffStat,
      verifiedArtifacts,
      missingArtifactsCount,
    };
  }

  async function cleanup({ keep = false } = {}) {
    if (!worktreeDir || keep) return { cleaned: false, worktreeDir, branchName };
    try {
      await execFn('git', ['-C', pyRoot, 'worktree', 'remove', '--force', worktreeDir], {
        cwd: pyRoot,
        timeoutMs: 30_000,
      });
      return { cleaned: true, worktreeDir, branchName };
    } catch (error) {
      return { cleaned: false, worktreeDir, branchName, error: error.message };
    }
  }

  return {
    executeWorker,
    collectEvidence,
    cleanup,
    info: () => ({ worktreeDir, branchName }),
  };
}

export async function runQuantResearcherMission({
  pyRoot = DEFAULT_PY_ROOT,
  worktreeRoot = DEFAULT_WORKTREE_ROOT,
  missionsDir,
  botId = null,
  workstation = null,
  botSoulStore = null,
  pageStore = null,
  workstationInbox = null,
  healthMonitor = null,
  leadProvider = 'agy',
  workerProvider = 'agy',
  criticProvider = 'codex',
  leadModel = '',
  workerModel = '',
  criticModel = '',
  allowHomogeneousCritic = false,
  maxReviewRounds = 2,
  escalationPolicy = 'major_only',
  folder = 'quant-research',
  timeoutMs = 900_000,
  skipReflect = false,
  checkForwardOnly = false,
  dryRun = false,
  ignoreHealth = false,
  dateKey = new Date().toISOString().slice(0, 10),
  runner = undefined,
  execFn = runExec,
  readFileFn = undefined,
  statFn = undefined,
  publishPageFn = null,
  pushInboxFn = null,
  onComplete = null,
  now = () => Date.now(),
} = {}) {
  const missionLoop = createMissionLoop({
    directory: missionsDir,
    workstation,
    botSoulStore,
    pageStore,
    workstationInbox,
    healthMonitor,
    ...(runner ? { runner } : {}),
    now,
  });

  const sandbox = createQuantSandboxHarness({
    pyRoot,
    worktreeRoot,
    execFn,
    ...(statFn ? { statFn } : {}),
  });

  const sensor = async ({ dryRun: isDry }) => {
    const res = await runQuantSensor({
      pyRoot,
      skipReflect,
      dryRun: isDry,
      execFn,
      ...(readFileFn ? { readFileFn } : {}),
    });
    if (checkForwardOnly && !res.forceOutcome) {
      if (res.data?.promoteReady) {
        return {
          ...res,
          forceOutcome: 'SURVIVES',
          summary: `前瞻真盲盒轨已满足晋级条件（${res.data.forwardCheck.weeks}w/${res.data.forwardCheck.days}d, dCore6=${res.data.forwardCheck.dCore6}, dExJ=${res.data.forwardCheck.dExJ}, RED=0），建议人工执行 promote check 拍板。\n\n${res.summary}`,
        };
      }
      if (res.data?.forwardCheck?.severeDisconfirmation) {
        return {
          ...res,
          forceOutcome: 'MAJOR_DISCONFIRMATION',
          summary: `前瞻真盲盒轨触发重大反证告警：${res.data.forwardCheck.reasons.join('；')}\n\n${res.summary}`,
        };
      }
      return {
        ...res,
        forceOutcome: 'SKIPPED',
        summary: `前瞻盲盒例行核查正常/尚未满窗（${res.data?.forwardCheck?.weeks ?? 0}w/${res.data?.forwardCheck?.days ?? 0}d），静默记账。`,
      };
    }
    return res;
  };

  let record;
  try {
    record = await missionLoop.run({
      title: `每日量化策略探索（${dateKey}）`,
      objective: [
        '基于 /home/x/py/RESEARCH.md 铁律与今日跨周失效切片，设计并验证 1 个单一可调面、可证伪的 Core-6 高频策略改进假设（或核查前瞻盲盒重大反证）。',
        '严禁重复 journal/research_log.tsv 中的已证伪路线；优先验证最便宜能改排序的对照实验；通过冷启动异构 Critic 核验后才可判 SURVIVES。',
      ].join('\n'),
      botId,
      cwd: pyRoot,
      leadProvider,
      workerProvider,
      criticProvider,
      leadModel,
      workerModel,
      criticModel,
      allowHomogeneousCritic,
      maxReviewRounds,
      escalationPolicy,
      folder,
      source: 'quant_researcher',
      dedupeKey: (rec) => {
        const topicPart = sanitizeTopicSlug(rec.leadPlan?.topic || (checkForwardOnly ? 'forward' : 'explore'));
        return `quant-researcher:${dateKey}:${rec.outcome}:${topicPart}`;
      },
      constraints: [...QUANT_HARD_CONSTRAINTS],
      timeoutMs,
      ignoreHealth,
      dryRun,
      sensor,
      workerExecutor: checkForwardOnly ? null : sandbox.executeWorker,
      evidenceCollector: checkForwardOnly ? null : sandbox.collectEvidence,
      publishPageFn,
      pushInboxFn,
      onComplete,
    });
  } finally {
    const keepWorktree = Boolean(record && ['SURVIVES', 'CRITIC_DISAGREE', 'HARD_BLOCKER'].includes(record.outcome));
    await sandbox.cleanup({ keep: keepWorktree });
  }

  return {
    ...record,
    sandbox: sandbox.info(),
  };
}
