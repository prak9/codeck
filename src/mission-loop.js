import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { COUNCIL_PROVIDER_IDS, getProviderAdapter, isCouncilProvider } from './provider-registry.js';

const exec = promisify(execFile);

const VALID_MISSION_ID = /^mission-[a-z0-9-]+$/i;
const MAX_TEXT_CHARS = 32_000;
const MAX_OUTPUT_CHARS = 60_000;
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 1_800_000;
const MAX_REVIEW_ROUNDS = 4;

export const ESCALATION_POLICIES = Object.freeze(['major_only', 'always_page', 'always_inbox']);
export const MAJOR_OUTCOMES = Object.freeze([
  'SURVIVES',
  'MAJOR_DISCONFIRMATION',
  'CRITIC_DISAGREE',
  'HARD_BLOCKER',
]);

const LEDGER_HEADER = [
  'timestamp',
  'mission_id',
  'bot_id',
  'topic',
  'outcome',
  'critic_verdict',
  'rounds',
  'lead_provider',
  'worker_provider',
  'critic_provider',
  'escalated',
  'page_url',
  'inbox_id',
  'summary',
].join('\t');

function missionError(status, message) {
  return Object.assign(new Error(message), { status });
}

function cleanTsvCell(value, max = 300) {
  const clean = String(value ?? '').replace(/[\t\r\n]+/gu, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function clipText(value, max = 1600) {
  const clean = String(value ?? '').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

async function atomicWriteFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, content, { mode: 0o600, encoding: 'utf8' });
    await fs.rename(temp, filePath);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

/**
 * Extract the last valid JSON object from model output (supports fenced ```json blocks or bare JSON).
 */
export function extractStructuredJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  const fenced = [...raw.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/giu)];
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(fenced[i][1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // Try earlier block.
    }
  }

  // Fallback: locate balanced JSON object starting from last closing brace.
  const end = raw.lastIndexOf('}');
  if (end === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = end; i >= 0; i -= 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '}') {
      depth += 1;
    } else if (ch === '{') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(raw.slice(i, end + 1));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export async function defaultProviderRunner({
  role = 'lead',
  provider,
  model = '',
  prompt,
  cwd,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env = {},
  addDirs = [],
}) {
  const adapter = getProviderAdapter(provider);
  const mode = role === 'worker' ? 'sandbox_write' : 'readonly';
  const spec = adapter?.missionExecSpec?.(prompt, { cwd, mode, addDirs, model }) || adapter?.councilExecSpec?.(prompt, cwd);
  if (!spec) throw new Error(`Provider ${provider} 不支持非交互任务执行`);
  const { stdout, stderr } = await exec(spec.command, spec.args, {
    cwd: cwd || process.cwd(),
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, ...spec.env, ...env },
  });
  const text = String(stdout || '').trim() || String(stderr || '').trim();
  if (!text) throw new Error(`${provider} 返回空输出`);
  return { output: text.slice(0, MAX_OUTPUT_CHARS), model: model || null };
}

export function buildLeadPrompt({
  title,
  objective,
  soulExcerpt = '',
  sensorSummary = '',
  recentLedger = [],
  constraints = [],
}) {
  const lines = [
    '你正在担任自主研究/工程组织中的【主管（Lead Agent）】。',
    '你的职责不是盲目干活，而是：基于传感器事实与历史墓志铭，决定今天是否值得立题、拆解单一可证伪假设派给下属 Worker、设定冷启动 Critic 的核验清单；若发现重大反证或硬阻塞，直接选择 escalate；若无高价值信号则选择 skip。',
    '',
    `主题：${title}`,
    `长期目标：\n${objective}`,
  ];
  if (soulExcerpt) {
    lines.push('', '## Bot SOUL 职责与准则', soulExcerpt);
  }
  if (constraints.length) {
    lines.push('', '## 硬约束（不可逾越）', ...constraints.map((c) => `- ${c}`));
  }
  if (sensorSummary) {
    lines.push('', '## 今日确定性传感器态势', sensorSummary);
  }
  if (recentLedger.length) {
    lines.push(
      '',
      '## 近期历史账本与已证伪墓志铭（严禁重复死路）',
      ...recentLedger.map((r) => `- [${r.timestamp}] ${r.topic} => ${r.outcome} (${r.criticVerdict || '-'}): ${r.summary}`),
    );
  }
  lines.push(
    '',
    '请严格输出一个 ```json 代码块，字段如下：',
    '```json',
    '{',
    '  "action": "explore | escalate | skip",',
    '  "topic": "短横线或简洁英文/中文选题标识",',
    '  "hypothesis": "单一可证伪假设",',
    '  "falsifier": "明确证伪条件",',
    '  "editableSurface": "允许改动的单一可调面或模块",',
    '  "workerBrief": "交给隔离沙盒 Worker 的精确执行与验证指令",',
    '  "criticChecklist": ["独立冷启动 Critic 必须逐项核对的硬指标/红线"],',
    '  "escalationOutcome": "若 action=escalate，填 MAJOR_DISCONFIRMATION 或 HARD_BLOCKER",',
    '  "reason": "为何选择此动作的简要依据"',
    '}',
    '```',
  );
  return lines.join('\n');
}

export function buildWorkerPrompt({
  title,
  objective,
  leadPlan,
  round,
  priorCriticFeedback = null,
  constraints = [],
}) {
  const lines = [
    `你正在担任隔离沙盒中的【执行研究员（Worker Agent）】· 第 ${round} 轮。`,
    '只针对单一假设执行与验证，禁止凭记忆手敲任何指标数字，必须输出真实脚本/命令产出的证据与产物路径。',
    '',
    `主题：${title}`,
    `选题：${leadPlan.topic || title}`,
    `假设：${leadPlan.hypothesis || objective}`,
    `证伪条件：${leadPlan.falsifier || '未满足验收门禁即判 DIES'}`,
    ...(leadPlan.editableSurface ? [`允许可调面：${leadPlan.editableSurface}`] : []),
  ];
  if (constraints.length) {
    lines.push('', '## 沙盒硬约束', ...constraints.map((c) => `- ${c}`));
  }
  lines.push('', '## 主管派工说明', leadPlan.workerBrief || objective);
  if (priorCriticFeedback) {
    lines.push(
      '',
      '## 上轮冷启动 Critic 打回意见（请逐条修复，不要敷衍）',
      `- 上轮裁决：${priorCriticFeedback.verdict}`,
      `- 发现问题：\n${(priorCriticFeedback.findings || []).map((f) => `  - ${f}`).join('\n') || '  - （见修正要求）'}`,
      `- 修正要求：${priorCriticFeedback.revisionInstructions || priorCriticFeedback.summary || '补齐客观证据与缺口'}`,
    );
  }
  lines.push(
    '',
    '完成后请严格输出一个 ```json 代码块：',
    '```json',
    '{',
    '  "status": "completed | dies | blocked",',
    '  "claimedVerdict": "SURVIVES | DIES | MAJOR_DISCONFIRMATION | HARD_BLOCKER",',
    '  "summary": "客观可核验结论摘要（不超过 300 字）",',
    '  "metrics": { "key": "value" },',
    '  "artifacts": ["/absolute/path/to/evidence"],',
    '  "touchedFiles": ["relative/path"],',
    '  "verificationCommands": ["实际运行的验证命令"],',
    '  "verificationOutput": "关键验证输出原样摘录",',
    '  "nextTest": "下一步建议或关闭该轴的原因"',
    '}',
    '```',
  );
  return lines.join('\n');
}

/**
 * Cold-start heterogeneous Critic prompt: receives ZERO Builder reasoning history —
 * only objective rules, checklist, raw diff/files, and machine-verified evidence.
 */
export function buildColdStartCriticPrompt({
  title,
  objective,
  soulExcerpt = '',
  constraints = [],
  criticChecklist = [],
  hypothesis = '',
  falsifier = '',
  workerReport = {},
  rawEvidence = '',
}) {
  const lines = [
    '你正在担任【冷启动异构审稿人（Cold-Start Critic）】。',
    '你没有看到任何 Builder 的推理过程；你的唯一职责是严格按客观红线与机器证据尝试证伪该候选结论。',
    '绝对不要做礼貌性背书：缺少一手真实产物、存在过拟合/伪提升/越界修改/未通过硬门禁时，必须判 REVISE 或 REJECT。',
    '',
    `主题：${title}`,
    `总目标：${objective}`,
    ...(hypothesis ? [`待审假设：${hypothesis}`] : []),
    ...(falsifier ? [`预设证伪条件：${falsifier}`] : []),
  ];
  if (soulExcerpt) {
    lines.push('', '## 组织准则（SOUL）', soulExcerpt);
  }
  if (constraints.length) {
    lines.push('', '## 不可逾越红线', ...constraints.map((c) => `- ${c}`));
  }
  if (criticChecklist.length) {
    lines.push('', '## 必检清单', ...criticChecklist.map((c) => `- ${c}`));
  }
  lines.push(
    '',
    '## 待审结构化交付物（不含 Builder 推理链路）',
    '```json',
    JSON.stringify({
      claimedVerdict: workerReport.claimedVerdict || null,
      status: workerReport.status || null,
      summary: workerReport.summary || '',
      metrics: workerReport.metrics || {},
      artifacts: workerReport.artifacts || [],
      touchedFiles: workerReport.touchedFiles || [],
      verificationCommands: workerReport.verificationCommands || [],
      verificationOutput: clipText(workerReport.verificationOutput || '', 4000),
    }, null, 2),
    '```',
  );
  if (rawEvidence) {
    lines.push('', '## 独立机器核验/沙盒检查原始输出', clipText(rawEvidence, 5000));
  }
  lines.push(
    '',
    '请严格输出一个 ```json 代码块：',
    '```json',
    '{',
    '  "verdict": "AGREE | REVISE | REJECT | ESCALATE",',
    '  "escalationOutcome": "仅在 ESCALATE 时填写 MAJOR_DISCONFIRMATION 或 HARD_BLOCKER",',
    '  "confidence": 0.85,',
    '  "summary": "一句话独立裁决结论",',
    '  "findings": ["具体、可核验的问题或通过依据"],',
    '  "revisionInstructions": "若 verdict=REVISE，给出最小可执行的修复指令；否则留空"',
    '}',
    '```',
  );
  return lines.join('\n');
}

export function shouldEscalateOutcome(outcome, escalationPolicy = 'major_only') {
  const isMajor = MAJOR_OUTCOMES.includes(outcome);
  if (outcome === 'DEFERRED') {
    return { publishPage: false, pushInbox: false, escalated: false, reason: '节点过载已暂缓' };
  }
  if (escalationPolicy === 'always_inbox') {
    const escalated = outcome !== 'SKIPPED';
    return {
      publishPage: escalated,
      pushInbox: escalated,
      escalated,
      reason: escalated ? '策略为 always_inbox' : '无有效动作已静默跳过',
    };
  }
  if (escalationPolicy === 'always_page') {
    return {
      publishPage: true,
      pushInbox: isMajor,
      escalated: isMajor,
      reason: isMajor ? `命中重大升级终态（${outcome}）` : '常规结果已生成日报页，Inbox 保持静默',
    };
  }
  // Default: major_only
  return {
    publishPage: isMajor,
    pushInbox: isMajor,
    escalated: isMajor,
    reason: isMajor ? `命中重大升级终态（${outcome}）` : `常规终态（${outcome}）静默记账，不打扰 Inbox`,
  };
}

export function renderMissionMarkdown(record) {
  const lines = [
    `# 自主任务报告：${record.title}`,
    '',
    `- **Mission ID**：\`${record.id}\``,
    `- **执行时间**：${record.createdAt}`,
    `- **最终终态**：\`${record.outcome}\`（${record.escalation?.escalated ? '已升级至 Inbox 拍板' : '静默归档'}）`,
    `- **组织角色**：Lead \`${record.providers.lead.requested}\`（实跑 \`${record.providers.lead.realized || '—'}\`） / Worker \`${record.providers.worker.requested}\`（实跑 \`${record.providers.worker.realized || '—'}\`） / Cold-Start Critic \`${record.providers.critic.requested}\`（实跑 \`${record.providers.critic.realized || '—'}\`）`,
    `- **内部互审轮次**：${record.rounds.length} 轮（上限 ${record.maxReviewRounds + 1} 轮）`,
    ...(record.botName ? [`- **归属 Bot**：${record.botName}（\`${record.botId}\`）`] : []),
    ...(record.cwd ? [`- **工作目录**：\`${record.cwd}\``] : []),
    '',
  ];

  if (record.sensor?.summary) {
    lines.push('## 1. 传感器态势', '', record.sensor.summary, '');
  }

  if (record.leadPlan) {
    lines.push(
      '## 2. 主管立题（Lead Plan）',
      '',
      `- **动作**：\`${record.leadPlan.action}\``,
      ...(record.leadPlan.topic ? [`- **选题**：\`${record.leadPlan.topic}\``] : []),
      ...(record.leadPlan.hypothesis ? [`- **假设**：${record.leadPlan.hypothesis}`] : []),
      ...(record.leadPlan.falsifier ? [`- **证伪条件**：${record.leadPlan.falsifier}`] : []),
      ...(record.leadPlan.editableSurface ? [`- **可调面**：\`${record.leadPlan.editableSurface}\``] : []),
      ...(record.leadPlan.reason ? [`- **依据**：${record.leadPlan.reason}`] : []),
      '',
    );
  }

  if (record.rounds.length) {
    lines.push('## 3. Worker 执行与异构 Critic 盲审记录', '');
    for (const round of record.rounds) {
      lines.push(`### 第 ${round.round} 轮`);
      lines.push(
        `- **Worker（\`${round.worker.realizedProvider || round.worker.requestedProvider}\`）**：状态 \`${round.worker.status}\` · 宣称 \`${round.worker.parsed?.claimedVerdict || '-'}\` · 耗时 ${round.worker.durationMs}ms`,
      );
      if (round.worker.parsed?.summary) {
        lines.push(`  - 摘要：${round.worker.parsed.summary}`);
      }
      if (round.worker.parsed?.artifacts?.length) {
        lines.push(`  - 证据产物：${round.worker.parsed.artifacts.map((a) => `\`${a}\``).join(', ')}`);
      }
      if (round.worker.error) {
        lines.push(`  - Worker 错误：${round.worker.error}`);
      }
      if (round.critic) {
        lines.push(
          `- **Cold-Start Critic（\`${round.critic.realizedProvider || round.critic.requestedProvider}\`）**：裁决 \`${round.critic.verdict}\` · 耗时 ${round.critic.durationMs}ms`,
        );
        if (round.critic.summary) lines.push(`  - 裁决说明：${round.critic.summary}`);
        for (const finding of round.critic.findings || []) {
          lines.push(`  - 核查条目：${finding}`);
        }
        if (round.critic.error) {
          lines.push(`  - Critic 错误：${round.critic.error}（未静默替换）`);
        }
      }
      lines.push('');
    }
  }

  lines.push(
    '## 4. 升级与决策摘要',
    '',
    `- **结论摘要**：${record.summary}`,
    `- **升级判定**：${record.escalation?.reason || '—'}`,
    '',
  );

  return `${lines.join('\n').trim()}\n`;
}

export async function readRecentMissionLedger(directory, { botId = null, limit = 15 } = {}) {
  if (!directory) return [];
  const ledgerPath = path.join(directory, 'ledger.tsv');
  let raw;
  try {
    raw = await fs.readFile(ledgerPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const lines = raw.trim().split('\n').slice(1).filter(Boolean);
  const rows = [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cols = lines[i].split('\t');
    const row = {
      timestamp: cols[0] || '',
      missionId: cols[1] || '',
      botId: cols[2] || '',
      topic: cols[3] || '',
      outcome: cols[4] || '',
      criticVerdict: cols[5] || '',
      rounds: Number(cols[6] || 0),
      leadProvider: cols[7] || '',
      workerProvider: cols[8] || '',
      criticProvider: cols[9] || '',
      escalated: cols[10] === 'true',
      pageUrl: cols[11] || '',
      inboxId: cols[12] || '',
      summary: cols[13] || '',
    };
    if (botId && row.botId !== botId) continue;
    rows.push(row);
    if (rows.length >= limit) break;
  }
  return rows;
}

export function createMissionLoop({
  directory,
  workstation = null,
  botSoulStore = null,
  pageStore = null,
  workstationInbox = null,
  healthMonitor = null,
  runner = defaultProviderRunner,
  now = () => Date.now(),
} = {}) {
  async function saveRecord(record) {
    if (!directory) return;
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await atomicWriteFile(path.join(directory, `${record.id}.json`), JSON.stringify(record, null, 2));
    const ledgerPath = path.join(directory, 'ledger.tsv');
    let needsHeader = false;
    try {
      await fs.access(ledgerPath);
    } catch {
      needsHeader = true;
    }
    const lastRound = record.rounds.at(-1);
    const line = [
      cleanTsvCell(record.createdAt, 40),
      cleanTsvCell(record.id, 64),
      cleanTsvCell(record.botId || '', 64),
      cleanTsvCell(record.leadPlan?.topic || record.title, 100),
      cleanTsvCell(record.outcome, 40),
      cleanTsvCell(lastRound?.critic?.verdict || '', 24),
      String(record.rounds.length),
      cleanTsvCell(record.providers.lead.realized || record.providers.lead.requested, 24),
      cleanTsvCell(record.providers.worker.realized || record.providers.worker.requested, 24),
      cleanTsvCell(record.providers.critic.realized || record.providers.critic.requested, 24),
      record.escalation?.escalated ? 'true' : 'false',
      cleanTsvCell(record.page?.url || '', 200),
      cleanTsvCell(record.inbox?.id || '', 64),
      cleanTsvCell(record.summary, 300),
    ].join('\t');
    await fs.appendFile(ledgerPath, `${needsHeader ? `${LEDGER_HEADER}\n` : ''}${line}\n`, { mode: 0o600, encoding: 'utf8' });
  }

  function resolveBot(botRef) {
    if (!botRef || !workstation) return null;
    const clean = String(botRef).trim();
    if (!clean) return null;
    const byId = workstation.bot?.(clean);
    if (byId) return byId;
    const byName = workstation.listBots?.().find((b) => b.name === clean) || null;
    if (!byName) throw missionError(404, `未找到对应的工作台 Bot：${clean}`);
    return byName;
  }

  async function resolveRoleProviders({ leadProvider, workerProvider, criticProvider, allowHomogeneousCritic = false }) {
    let available = [...COUNCIL_PROVIDER_IDS];
    if (typeof healthMonitor?.snapshot === 'function') {
      const snap = await healthMonitor.snapshot().catch(() => null);
      const probed = COUNCIL_PROVIDER_IDS.filter((id) => snap?.providers?.[id]?.available);
      if (probed.length) available = probed;
    }

    const pickLead = leadProvider ? String(leadProvider).trim() : (available.includes('codex') ? 'codex' : available[0] || 'codex');
    if (!isCouncilProvider(pickLead)) throw missionError(400, `不支持的 Lead 引擎：${pickLead}`);

    const pickWorker = workerProvider ? String(workerProvider).trim() : pickLead;
    if (!isCouncilProvider(pickWorker)) throw missionError(400, `不支持的 Worker 引擎：${pickWorker}`);

    let pickCritic = criticProvider ? String(criticProvider).trim() : '';
    if (!pickCritic) {
      pickCritic = available.find((id) => id !== pickWorker && id !== pickLead)
        || available.find((id) => id !== pickWorker)
        || COUNCIL_PROVIDER_IDS.find((id) => id !== pickWorker)
        || 'claude';
    }
    if (!isCouncilProvider(pickCritic)) throw missionError(400, `不支持的 Critic 引擎：${pickCritic}`);
    if (!allowHomogeneousCritic && pickCritic === pickWorker) {
      throw missionError(400, `异构 Critic 引擎（${pickCritic}）不能与 Worker 引擎相同，避免同源盲区`);
    }
    return { lead: pickLead, worker: pickWorker, critic: pickCritic };
  }

  async function run({
    title = '',
    objective = '',
    botId = null,
    cwd = '',
    leadProvider = '',
    workerProvider = '',
    criticProvider = '',
    leadModel = '',
    workerModel = '',
    criticModel = '',
    allowHomogeneousCritic = false,
    maxReviewRounds = 2,
    escalationPolicy = 'major_only',
    folder = 'missions',
    source = 'mission_loop',
    dedupeKey = null,
    constraints = [],
    timeoutMs = DEFAULT_TIMEOUT_MS,
    ignoreHealth = false,
    dryRun = false,
    sensor = null,
    workerExecutor = null,
    evidenceCollector = null,
    publishPageFn = null,
    pushInboxFn = null,
    onComplete = null,
  } = {}) {
    const bot = resolveBot(botId);
    const botMission = bot?.missionConfig && typeof bot.missionConfig === 'object' ? bot.missionConfig : {};

    const cleanObjective = String(objective || bot?.purpose || '').trim();
    if (!cleanObjective) throw missionError(400, '请提供任务长期目标（objective）');
    if (cleanObjective.length > MAX_TEXT_CHARS) throw missionError(400, `objective 不能超过 ${MAX_TEXT_CHARS} 字`);
    const cleanTitle = String(title || bot?.name || cleanObjective.split('\n')[0]).trim().slice(0, 160);
    const effectiveCwd = String(cwd || botMission.cwd || '').trim();
    const effectivePolicy = String(escalationPolicy || botMission.escalationPolicy || 'major_only').trim();
    if (!ESCALATION_POLICIES.includes(effectivePolicy)) {
      throw missionError(400, `不支持的升级策略：${effectivePolicy}`);
    }
    const boundedRounds = Math.min(MAX_REVIEW_ROUNDS, Math.max(0, Number.isFinite(Number(maxReviewRounds)) ? Math.floor(Number(maxReviewRounds)) : 2));
    const boundedTimeout = Math.min(MAX_TIMEOUT_MS, Math.max(1_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));

    const providers = await resolveRoleProviders({
      leadProvider: leadProvider || botMission.leadProvider || '',
      workerProvider: workerProvider || botMission.workerProvider || '',
      criticProvider: criticProvider || botMission.criticProvider || '',
      allowHomogeneousCritic,
    });

    const models = {
      lead: String(leadModel || botMission.leadModel || '').trim(),
      worker: String(workerModel || botMission.workerModel || '').trim(),
      critic: String(criticModel || botMission.criticModel || '').trim(),
    };
    const startedMs = now();
    const id = `mission-${new Date(startedMs).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomUUID().slice(0, 6)}`;
    const record = {
      id,
      title: cleanTitle,
      objective: cleanObjective,
      botId: bot?.id || null,
      botName: bot?.name || null,
      cwd: effectiveCwd,
      createdAt: new Date(startedMs).toISOString(),
      durationMs: 0,
      dryRun: Boolean(dryRun),
      escalationPolicy: effectivePolicy,
      maxReviewRounds: boundedRounds,
      providers: {
        lead: { requested: providers.lead, realized: null, model: null },
        worker: { requested: providers.worker, realized: null, model: null },
        critic: { requested: providers.critic, realized: null, model: null },
      },
      sensor: null,
      leadPlan: null,
      rounds: [],
      outcome: 'SKIPPED',
      summary: '',
      escalation: { publishPage: false, pushInbox: false, escalated: false, reason: '' },
      page: null,
      inbox: null,
      markdown: '',
    };

    // Stage 0a: Host health guard
    if (!ignoreHealth && !dryRun && typeof healthMonitor?.shouldDeferNonUrgent === 'function') {
      const guard = await healthMonitor.shouldDeferNonUrgent().catch(() => ({ defer: false }));
      if (guard?.defer) {
        record.outcome = 'DEFERRED';
        record.summary = `宿主机过载，已静默暂缓本轮自主探索：${guard.reason || '负载过高'}`;
        record.escalation = shouldEscalateOutcome(record.outcome, effectivePolicy);
        record.durationMs = Math.max(0, now() - startedMs);
        record.markdown = renderMissionMarkdown(record);
        await saveRecord(record);
        return record;
      }
    }

    const soulExcerpt = bot && botSoulStore ? await botSoulStore.promptExcerpt(bot.id, 2400).catch(() => '') : '';
    const recentLedger = await readRecentMissionLedger(directory, { botId: bot?.id || null, limit: 12 }).catch(() => []);

    // Stage 0b: Deterministic sensor
    let sensorResult = { status: 'ok', summary: '', data: null, forceOutcome: null };
    if (typeof sensor === 'function') {
      try {
        const res = await sensor({ cwd: effectiveCwd, bot, recentLedger, dryRun });
        if (res && typeof res === 'object') sensorResult = { status: 'ok', summary: '', data: null, forceOutcome: null, ...res };
      } catch (error) {
        record.sensor = { status: 'error', summary: `传感器执行失败：${error.message}`, data: null };
        record.outcome = 'HARD_BLOCKER';
        record.summary = `确定性传感器故障，需排查：${error.message}`;
        return finalizeRecord();
      }
    }
    record.sensor = {
      status: sensorResult.status || 'ok',
      summary: String(sensorResult.summary || ''),
      data: sensorResult.data ?? null,
    };

    if (dryRun) {
      record.outcome = sensorResult.forceOutcome || 'DRY_RUN';
      record.summary = `Dry-Run 预检完成：Lead=${providers.lead} / Worker=${providers.worker} / Critic=${providers.critic}（异构）；策略=${effectivePolicy}；${record.sensor.summary || '无传感器阻塞'}`;
      record.escalation = { publishPage: false, pushInbox: false, escalated: false, reason: 'Dry-Run 不写入外部状态或 Inbox' };
      record.durationMs = Math.max(0, now() - startedMs);
      record.markdown = renderMissionMarkdown(record);
      return record;
    }

    if (sensorResult.forceOutcome) {
      record.outcome = sensorResult.forceOutcome;
      record.summary = sensorResult.summary || `传感器直接判定终态：${sensorResult.forceOutcome}`;
      return finalizeRecord();
    }

    // Stage 1: Lead Planning
    const leadPrompt = buildLeadPrompt({
      title: cleanTitle,
      objective: cleanObjective,
      soulExcerpt,
      sensorSummary: record.sensor.summary,
      recentLedger,
      constraints,
    });
    const leadStart = now();
    let leadRaw = '';
    let leadStructured = null;
    let leadExecutiveBrief = '';
    try {
      const res = await runner({
        role: 'lead',
        provider: providers.lead,
        model: models.lead,
        prompt: leadPrompt,
        title: cleanTitle,
        sensorSummary: record.sensor.summary,
        cwd: effectiveCwd,
        timeoutMs: boundedTimeout,
      });
      leadRaw = typeof res === 'string' ? res : String(res?.output || '');
      leadStructured = res && typeof res === 'object' && res.structured && typeof res.structured === 'object'
        ? res.structured
        : null;
      leadExecutiveBrief = res && typeof res === 'object' && typeof res.humanBrief === 'string'
        ? res.humanBrief.trim()
        : '';
      record.providers.lead.realized = providers.lead;
      record.providers.lead.model = res?.model || null;
    } catch (error) {
      if (error?.defer) {
        record.outcome = 'DEFERRED';
        record.summary = error.message || `主管会话当前忙碌，已静默暂缓本轮`;
        return finalizeRecord();
      }
      record.outcome = 'HARD_BLOCKER';
      record.summary = `主管引擎（${providers.lead}）执行失败（未静默降级）：${error.message}`;
      return finalizeRecord();
    }
    const parsedLead = leadStructured || extractStructuredJson(leadRaw);
    if (!parsedLead || !['explore', 'escalate', 'skip'].includes(String(parsedLead.action || '').toLowerCase())) {
      record.leadPlan = { action: 'invalid', rawExcerpt: clipText(leadRaw, 800), durationMs: Math.max(0, now() - leadStart) };
      record.outcome = 'HARD_BLOCKER';
      record.summary = `主管引擎（${providers.lead}）未返回合法结构化决策 JSON，已按 fail-closed 拦截`;
      return finalizeRecord();
    }
    const leadAction = String(parsedLead.action).toLowerCase();
    record.leadPlan = {
      action: leadAction,
      topic: String(parsedLead.topic || cleanTitle).trim(),
      hypothesis: String(parsedLead.hypothesis || '').trim(),
      falsifier: String(parsedLead.falsifier || '').trim(),
      editableSurface: String(parsedLead.editableSurface || '').trim(),
      workerBrief: String(parsedLead.workerBrief || '').trim(),
      criticChecklist: Array.isArray(parsedLead.criticChecklist) ? parsedLead.criticChecklist.map((x) => String(x)) : [],
      escalationOutcome: String(parsedLead.escalationOutcome || '').trim(),
      reason: String(parsedLead.reason || '').trim(),
      ...(leadExecutiveBrief ? { executiveBrief: clipText(leadExecutiveBrief, 2400) } : {}),
      durationMs: Math.max(0, now() - leadStart),
    };

    if (leadAction === 'skip') {
      record.outcome = 'SKIPPED';
      record.summary = record.leadPlan.reason || '主管研判今日无值得投入预算的新假设，静默跳过';
      return finalizeRecord();
    }
    if (leadAction === 'escalate') {
      record.outcome = ['MAJOR_DISCONFIRMATION', 'HARD_BLOCKER'].includes(record.leadPlan.escalationOutcome)
        ? record.leadPlan.escalationOutcome
        : 'MAJOR_DISCONFIRMATION';
      record.summary = record.leadPlan.reason || '主管在态势监测中发现重大反证或硬阻塞，升级人工拍板';
      return finalizeRecord();
    }

    // Stage 2 & 3: Bounded Worker <-> Cold-Start Heterogeneous Critic loop
    let priorCritic = null;
    for (let round = 1; round <= boundedRounds + 1; round += 1) {
      const workerPrompt = buildWorkerPrompt({
        title: cleanTitle,
        objective: cleanObjective,
        leadPlan: record.leadPlan,
        round,
        priorCriticFeedback: priorCritic,
        constraints,
      });

      const workerStart = now();
      const workerEntry = {
        requestedProvider: providers.worker,
        realizedProvider: null,
        model: null,
        status: 'failed',
        durationMs: 0,
        parsed: null,
        rawExcerpt: '',
        error: null,
      };

      try {
        const wRes = typeof workerExecutor === 'function'
          ? await workerExecutor({
            provider: providers.worker,
            model: models.worker,
            prompt: workerPrompt,
            cwd: effectiveCwd,
            timeoutMs: boundedTimeout,
            round,
            leadPlan: record.leadPlan,
            runner,
          })
          : await runner({
            role: 'worker',
            provider: providers.worker,
            model: models.worker,
            prompt: workerPrompt,
            cwd: effectiveCwd,
            timeoutMs: boundedTimeout,
          });
        const wOutput = typeof wRes === 'string' ? wRes : String(wRes?.output || '');
        workerEntry.realizedProvider = wRes?.realizedProvider || providers.worker;
        workerEntry.model = wRes?.model || null;
        workerEntry.durationMs = Math.max(0, now() - workerStart);
        workerEntry.rawExcerpt = clipText(wOutput, 1600);
        workerEntry.parsed = wRes?.structured || extractStructuredJson(wOutput) || {
          status: 'completed',
          claimedVerdict: 'DIES',
          summary: clipText(wOutput, 400),
          artifacts: [],
          touchedFiles: [],
          verificationOutput: clipText(wOutput, 1600),
        };
        workerEntry.status = String(workerEntry.parsed.status || 'completed');
        record.providers.worker.realized = workerEntry.realizedProvider;
        record.providers.worker.model = workerEntry.model;
      } catch (error) {
        workerEntry.durationMs = Math.max(0, now() - workerStart);
        workerEntry.error = error.message;
        record.rounds.push({ round, worker: workerEntry, critic: null });
        record.outcome = 'HARD_BLOCKER';
        record.summary = `第 ${round} 轮 Worker（${providers.worker}）执行失败：${error.message}`;
        return finalizeRecord();
      }

      // Optional external read-only machine evidence check before Critic
      let rawEvidence = '';
      let hardVetoReason = '';
      if (typeof evidenceCollector === 'function') {
        try {
          const collected = await evidenceCollector({
            cwd: effectiveCwd,
            round,
            leadPlan: record.leadPlan,
            workerReport: workerEntry.parsed,
          });
          if (typeof collected === 'string') {
            rawEvidence = collected;
          } else if (collected && typeof collected === 'object') {
            if (typeof collected.hardVetoReason === 'string' && collected.hardVetoReason.trim()) {
              hardVetoReason = collected.hardVetoReason.trim();
            }
            rawEvidence = typeof collected.text === 'string'
              ? collected.text
              : JSON.stringify(collected, null, 2);
          }
        } catch (error) {
          rawEvidence = `[EVIDENCE_COLLECTOR_ERROR] ${error.message}`;
          hardVetoReason = `客观证据校验器执行异常：${error.message}`;
        }
      }

      // Stage 3: Cold-Start Heterogeneous Critic (ZERO Builder reasoning context)
      const criticPrompt = buildColdStartCriticPrompt({
        title: cleanTitle,
        objective: cleanObjective,
        soulExcerpt,
        constraints,
        criticChecklist: record.leadPlan.criticChecklist,
        hypothesis: record.leadPlan.hypothesis,
        falsifier: record.leadPlan.falsifier,
        workerReport: workerEntry.parsed,
        rawEvidence,
      });

      const criticStart = now();
      const criticEntry = {
        requestedProvider: providers.critic,
        realizedProvider: null,
        model: null,
        verdict: 'ESCALATE',
        confidence: null,
        summary: '',
        findings: [],
        revisionInstructions: '',
        escalationOutcome: '',
        durationMs: 0,
        error: null,
      };

      try {
        const cRes = await runner({
          role: 'critic',
          provider: providers.critic,
          model: models.critic,
          prompt: criticPrompt,
          cwd: effectiveCwd,
          timeoutMs: boundedTimeout,
        });
        const cOutput = typeof cRes === 'string' ? cRes : String(cRes?.output || '');
        criticEntry.realizedProvider = providers.critic;
        criticEntry.model = cRes?.model || null;
        criticEntry.durationMs = Math.max(0, now() - criticStart);
        record.providers.critic.realized = providers.critic;
        record.providers.critic.model = criticEntry.model;

        const parsedCritic = extractStructuredJson(cOutput);
        const verdict = String(parsedCritic?.verdict || '').toUpperCase();
        if (!['AGREE', 'REVISE', 'REJECT', 'ESCALATE'].includes(verdict)) {
          criticEntry.verdict = 'ESCALATE';
          criticEntry.escalationOutcome = 'HARD_BLOCKER';
          criticEntry.summary = `冷启动 Critic（${providers.critic}）未输出合法裁决 JSON，按 fail-closed 拦截`;
          criticEntry.findings = [clipText(cOutput, 500)];
        } else {
          criticEntry.verdict = verdict;
          criticEntry.confidence = Number.isFinite(Number(parsedCritic.confidence)) ? Number(parsedCritic.confidence) : null;
          criticEntry.summary = String(parsedCritic.summary || '').trim();
          criticEntry.findings = Array.isArray(parsedCritic.findings) ? parsedCritic.findings.map((f) => String(f)) : [];
          criticEntry.revisionInstructions = String(parsedCritic.revisionInstructions || '').trim();
          criticEntry.escalationOutcome = String(parsedCritic.escalationOutcome || '').trim();
        }
      } catch (error) {
        criticEntry.durationMs = Math.max(0, now() - criticStart);
        criticEntry.verdict = 'ESCALATE';
        criticEntry.escalationOutcome = 'HARD_BLOCKER';
        criticEntry.error = error.message;
        criticEntry.summary = `冷启动 Critic（${providers.critic}）执行失败（未静默降级）：${error.message}`;
      }

      if (hardVetoReason && criticEntry.verdict === 'AGREE') {
        criticEntry.verdict = 'REJECT';
        criticEntry.findings = [`[HARD_VETO] ${hardVetoReason}`, ...(criticEntry.findings || [])];
        criticEntry.summary = `确定性守门硬否决（覆盖 Critic AGREE）：${hardVetoReason}`;
      }

      record.rounds.push({ round, worker: workerEntry, critic: criticEntry });

      if (criticEntry.verdict === 'AGREE') {
        const claimed = String(workerEntry.parsed?.claimedVerdict || '').toUpperCase();
        if (claimed === 'DIES' || workerEntry.status === 'dies') {
          record.outcome = 'DIES';
          record.summary = workerEntry.parsed?.summary || criticEntry.summary || '假设已被客观验证证伪（Critic 复核一致），静默入墓志铭';
        } else if (claimed === 'MAJOR_DISCONFIRMATION') {
          record.outcome = 'MAJOR_DISCONFIRMATION';
          record.summary = workerEntry.parsed?.summary || criticEntry.summary || '发现重大反证，经异构 Critic 复核一致，升级拍板';
        } else {
          record.outcome = 'SURVIVES';
          record.summary = workerEntry.parsed?.summary || criticEntry.summary || '候选策略通过全部门禁与冷启动异构 Critic 复核';
        }
        break;
      }

      if (criticEntry.verdict === 'REJECT') {
        record.outcome = 'DIES';
        record.summary = criticEntry.summary || '冷启动 Critic 证伪并否决该候选，静默记入墓志铭';
        break;
      }

      if (criticEntry.verdict === 'ESCALATE') {
        record.outcome = ['MAJOR_DISCONFIRMATION', 'HARD_BLOCKER', 'CRITIC_DISAGREE'].includes(criticEntry.escalationOutcome)
          ? criticEntry.escalationOutcome
          : (criticEntry.error ? 'HARD_BLOCKER' : 'MAJOR_DISCONFIRMATION');
        record.summary = criticEntry.summary || '异构 Critic 触发重大升级，需人工拍板';
        break;
      }

      // criticEntry.verdict === 'REVISE'
      priorCritic = criticEntry;
      if (round > boundedRounds) {
        record.outcome = 'CRITIC_DISAGREE';
        record.summary = `经 ${round} 轮内部打回后 Worker 与 Critic 仍存分歧：${criticEntry.summary || criticEntry.findings[0] || '详见报告'}`;
        break;
      }
    }

    return finalizeRecord();

    async function finalizeRecord() {
      record.durationMs = Math.max(0, now() - startedMs);
      record.escalation = shouldEscalateOutcome(record.outcome, effectivePolicy);
      record.markdown = renderMissionMarkdown(record);

      if (record.escalation.publishPage) {
        const pagePayload = {
          title: `[${record.outcome}] ${record.title}`,
          layout: 'markdown',
          folder: folder || 'missions',
          markdown: record.markdown,
          source: { key: `mission:${record.id}` },
        };
        try {
          if (typeof publishPageFn === 'function') {
            record.page = await publishPageFn(pagePayload, record);
          } else if (pageStore) {
            const published = await pageStore.publish(pagePayload);
            record.page = { id: published.id, url: published.url, title: published.title, folder: published.folder || null };
          }
        } catch (error) {
          record.page = { error: error.message };
        }
      }

      if (record.escalation.pushInbox) {
        const lastRound = record.rounds.at(-1);
        const summarizeForInbox = (raw, maxLen) => {
          const clean = String(raw || '').trim();
          if (!clean) return '';
          // Strip raw diagnostic sub-tables when a full published Page already carries them.
          const cutHeading = record.page?.url ? clean.search(/\n###\s+/u) : -1;
          const trimmed = (cutHeading > 80 ? clean.slice(0, cutHeading) : clean).trim();
          if (trimmed.length <= maxLen) return trimmed;
          return `${trimmed.slice(0, maxLen - 1).trimEnd()}…`;
        };
        const inboxSummary = [
          `【终态】${record.outcome}（内部互审 ${record.rounds.length} 轮 · Lead:${providers.lead} / Worker:${providers.worker} / Critic:${providers.critic}）`,
          record.leadPlan?.hypothesis ? `【假设】${record.leadPlan.hypothesis}` : '',
          `【结论】${summarizeForInbox(record.summary, record.page?.url ? 680 : 1400)}`,
          lastRound?.critic?.summary ? `【异构 Critic】${lastRound.critic.verdict} — ${summarizeForInbox(lastRound.critic.summary, 320)}` : '',
        ].filter(Boolean).join('\n');
        const evidenceText = [
          record.page?.url ? `报告页：${record.page.url}` : '',
          ...(lastRound?.worker?.parsed?.artifacts || []).slice(0, 3),
        ].filter(Boolean).join(' | ') || `Mission ${record.id}`;

        const resolvedDedupeKey = typeof dedupeKey === 'function'
          ? String(dedupeKey(record) || '').trim() || `mission:${record.id}`
          : (dedupeKey || `mission:${record.id}`);
        const proposalInput = {
          kind: 'finding',
          title: `[${record.outcome}] ${record.title}`.slice(0, 250),
          summary: inboxSummary.slice(0, 3800),
          evidence: evidenceText.slice(0, 3800),
          source,
          ...(bot?.id ? { botId: bot.id } : {}),
          ...(record.page?.url ? { url: record.page.url } : {}),
          dedupeKey: resolvedDedupeKey.slice(0, 250),
        };
        try {
          if (typeof pushInboxFn === 'function') {
            record.inbox = await pushInboxFn(proposalInput, record);
          } else if (workstationInbox) {
            const created = await workstationInbox.createProposal(proposalInput);
            record.inbox = { id: created.proposal?.id || null, created: Boolean(created.created) };
          }
        } catch (error) {
          record.inbox = { error: error.message };
        }
      }

      if (typeof onComplete === 'function') {
        try {
          await onComplete(record);
        } catch {}
      }

      await saveRecord(record);
      return record;
    }
  }

  async function list({ botId = null, escalatedOnly = false, limit = 30 } = {}) {
    if (!directory) return [];
    let files;
    try {
      files = await fs.readdir(directory);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    const items = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const id = file.slice(0, -5);
      if (!VALID_MISSION_ID.test(id)) continue;
      try {
        const parsed = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
        if (botId && parsed.botId !== botId && parsed.botName !== botId) continue;
        if (escalatedOnly && !parsed.escalation?.escalated) continue;
        items.push({
          id: parsed.id,
          title: parsed.title,
          botId: parsed.botId || null,
          botName: parsed.botName || null,
          createdAt: parsed.createdAt,
          durationMs: parsed.durationMs || 0,
          outcome: parsed.outcome,
          rounds: Array.isArray(parsed.rounds) ? parsed.rounds.length : 0,
          providers: parsed.providers,
          escalation: parsed.escalation,
          summary: parsed.summary || '',
          page: parsed.page || null,
          inbox: parsed.inbox || null,
        });
      } catch {
        // Ignore malformed entries.
      }
    }
    const capped = Math.min(200, Math.max(1, Number(limit) || 30));
    return items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, capped);
  }

  async function get(id) {
    if (!VALID_MISSION_ID.test(id || '')) throw missionError(400, 'Mission ID 格式无效');
    if (!directory) return null;
    try {
      return JSON.parse(await fs.readFile(path.join(directory, `${id}.json`), 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  return { run, list, get };
}

export function mountMissionLoopRoutes(app, { ownerOnly, missionLoop }) {
  app.get('/api/missions', ownerOnly, async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const escalatedOnly = req.query.escalatedOnly === '1' || req.query.escalatedOnly === 'true';
      res.json({
        missions: await missionLoop.list({
          botId: req.query.botId ? String(req.query.botId) : null,
          escalatedOnly,
          limit: req.query.limit,
        }),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/missions/:id', ownerOnly, async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const record = await missionLoop.get(req.params.id);
      if (!record) return res.status(404).json({ error: 'Mission 记录不存在' });
      res.json(record);
    } catch (error) {
      if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  app.post('/api/missions', ownerOnly, async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const body = req.body || {};
      const record = await missionLoop.run({
        title: body.title,
        objective: body.objective || body.prompt,
        botId: body.botId,
        cwd: body.cwd,
        leadProvider: body.leadProvider,
        workerProvider: body.workerProvider,
        criticProvider: body.criticProvider,
        allowHomogeneousCritic: Boolean(body.allowHomogeneousCritic),
        maxReviewRounds: body.maxReviewRounds,
        escalationPolicy: body.escalationPolicy,
        folder: body.folder,
        source: body.source || 'mission_api',
        dedupeKey: body.dedupeKey,
        constraints: Array.isArray(body.constraints) ? body.constraints : [],
        timeoutMs: body.timeoutMs,
        ignoreHealth: Boolean(body.ignoreHealth),
        dryRun: Boolean(body.dryRun),
      });
      res.status(201).json(record);
    } catch (error) {
      if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });
}
