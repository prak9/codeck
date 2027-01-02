import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { COUNCIL_PROVIDER_IDS, getProviderAdapter, isCouncilProvider } from './provider-registry.js';
import { execWithTimeout, summarizeStderrTail } from './spawn-exec.js';

const VALID_MISSION_ID = /^mission-[a-z0-9-]+$/i;
const VALID_PAGE_FOLDER = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u;
const MAX_TEXT_CHARS = 32_000;
const MAX_OUTPUT_CHARS = 60_000;
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 2_400_000;
const MAX_REVIEW_ROUNDS = 4;

export const ESCALATION_POLICIES = Object.freeze(['major_only', 'always_page', 'always_inbox']);
export const CRITIC_MODES = Object.freeze(['always', 'on_survive', 'off']);
export const MAJOR_OUTCOMES = Object.freeze([
  'SURVIVES',
  'MAJOR_DISCONFIRMATION',
  'CRITIC_DISAGREE',
  'HARD_BLOCKER',
]);

export const OUTCOME_META = Object.freeze({
  SURVIVES: { label: '候选通过盲审', callout: 'TIP' },
  MAJOR_DISCONFIRMATION: { label: '重大反证告警', callout: 'CAUTION' },
  CRITIC_DISAGREE: { label: '审稿存在分歧', callout: 'WARNING' },
  HARD_BLOCKER: { label: '执行遇阻', callout: 'WARNING' },
  DIES: { label: '假设已证伪淘汰', callout: 'NOTE' },
  SKIPPED: { label: '静默跳过', callout: 'NOTE' },
  DEFERRED: { label: '暂缓执行', callout: 'NOTE' },
  DRY_RUN: { label: '预检模式', callout: 'NOTE' },
});

export function resolveOutcomeMeta(record) {
  const base = OUTCOME_META[record?.outcome] || { label: record?.outcome || '未知状态', callout: 'NOTE' };
  const hasCritic = Boolean(record?.providers?.critic?.requested);
  if (!hasCritic && record?.outcome === 'SURVIVES') {
    return { ...base, label: '候选通过验证' };
  }
  return base;
}

const ROLE_LABELS = Object.freeze({
  lead: '主管',
  worker: '沙盒研究员',
  critic: '冷启动审稿人',
});

export function sanitizePlainSummary(value, maxLen = 220) {
  const cleaned = String(value ?? '')
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/^\s*\[(SURVIVES|DIES|MAJOR_DISCONFIRMATION|CRITIC_DISAGREE|HARD_BLOCKER|SKIPPED|DEFERRED)\]\s*/iu, '')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/|\/)[^)]+\)/gu, '$1')
    .replace(/[*`#>]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1).trimEnd()}…` : cleaned;
}

export function classifyExecutionFailure(error) {
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error?.name === 'AbortError') {
    return 'runtime_error';
  }
  const msg = String(error?.message || error || '');
  if (error?.timedOut === true || error?.killed === true || error?.signal === 'SIGTERM' || error?.signal === 'SIGKILL' || error?.code === 'ETIMEDOUT' || /timed?\s*out|超时/iu.test(msg)) {
    return 'timeout';
  }
  if (/JSON|parse|结构化/iu.test(msg)) return 'parse_error';
  if (/ENOENT|EACCES|ECONN|network|proxy|fetch/iu.test(msg)) return 'infra_error';
  return 'runtime_error';
}

export function formatExecutionError(error, { role = 'worker', provider = '', timeoutMs = 0 } = {}) {
  if (error?.formatted === true && typeof error.message === 'string' && error.message.trim()) {
    return error.message.trim();
  }
  const roleLabel = ROLE_LABELS[role] || role;
  const providerTag = provider ? `（${provider}）` : '';
  const failureClass = classifyExecutionFailure(error);
  if (failureClass === 'timeout') {
    const mins = timeoutMs >= 60_000 ? `${Math.round(timeoutMs / 60_000)} 分钟` : `${Math.max(1, Math.round((timeoutMs || 60_000) / 1000))} 秒`;
    return `${roleLabel}${providerTag}执行超时（超过 ${mins} 预算被终止），建议收紧单轮研究范围并优先验证核心证伪点`;
  }
  const stderr = String(error?.stderr || '').trim();
  const rawMsg = String(error?.message || error || '未知执行错误').trim();
  let detail = stderr ? summarizeStderrTail(stderr, 240) : '';
  if (!detail) {
    if (/^Command failed:/u.test(rawMsg)) {
      detail = error?.code != null ? `子进程异常退出（退出码 ${error.code}）` : '子进程异常终止';
    } else {
      detail = rawMsg.split('\n')[0].trim();
    }
  }
  return `${roleLabel}${providerTag}执行失败：${clipText(sanitizePlainSummary(detail, 240) || '子进程异常终止', 240)}`;
}

function formatDurationHuman(ms) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${min} 分 ${rem} 秒` : `${min} 分钟`;
}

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

  // Fallback: scan closing braces from right to left and locate balanced JSON objects.
  // Cap candidate probes to avoid O(N^2) stalls on pathological large outputs with many unmatched `}`.
  let scanned = 0;
  for (let end = raw.lastIndexOf('}'); end !== -1 && scanned < 256; end = end > 0 ? raw.lastIndexOf('}', end - 1) : -1) {
    scanned += 1;
    let depth = 0;
    let inString = false;
    for (let i = end; i >= 0; i -= 1) {
      const ch = raw[i];
      if (ch === '"') {
        let backslashes = 0;
        for (let j = i - 1; j >= 0 && raw[j] === '\\'; j -= 1) backslashes += 1;
        if (backslashes % 2 === 0) inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '}') {
        depth += 1;
      } else if (ch === '{') {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(raw.slice(i, end + 1));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
          } catch {
            // Continue searching earlier closing braces.
          }
          break;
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
  let stdout = '';
  let stderr = '';
  try {
    const out = await execWithTimeout(spec.command, spec.args, {
      cwd: cwd || process.cwd(),
      timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, ...spec.env, ...env },
    });
    stdout = out.stdout;
    stderr = out.stderr;
  } catch (error) {
    const wrapped = new Error(formatExecutionError(error, { role, provider, timeoutMs }));
    wrapped.formatted = true;
    wrapped.cause = error;
    wrapped.failureClass = classifyExecutionFailure(error);
    wrapped.timedOut = Boolean(error?.timedOut);
    wrapped.killed = Boolean(error?.killed);
    wrapped.signal = error?.signal || null;
    wrapped.code = error?.code ?? null;
    throw wrapped;
  }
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
  workerTimeoutMs = DEFAULT_TIMEOUT_MS,
  criticEnabled = true,
}) {
  const workerBudgetMin = Math.max(5, Math.round((Number(workerTimeoutMs) || DEFAULT_TIMEOUT_MS) / 60_000));
  const targetFinishMin = Math.max(3, Math.round(workerBudgetMin * 0.65));
  const lines = [
    '你正在担任自主研究/工程组织中的【主管（Lead Agent）】。',
    criticEnabled
      ? '你的职责不是盲目干活，而是：基于传感器事实与历史墓志铭，决定今天是否值得立题、拆解单一可证伪假设派给下属 Worker、设定冷启动 Critic 的核验清单；若发现重大反证或硬阻塞，直接选择 escalate；若无高价值信号则选择 skip。'
      : '你的职责不是盲目干活，而是：基于传感器事实与历史墓志铭，决定今天是否值得立题、拆解单一可证伪假设派给下属 Worker、设定客观硬指标验收清单；若发现重大反证或硬阻塞，直接选择 escalate；若无高价值信号则选择 skip。',
    '',
    '## 高质量派工与高管汇报铁律',
    `- **时间预算守卫（防超时）**：下属 Worker 单轮硬超时为 ${workerBudgetMin} 分钟；你的 workerBrief 必须按「先证伪后展开」设计为 **${targetFinishMin} 分钟内可稳定落盘** 的最小可行验证路径（3～5 个核心证伪步骤，任一硬门槛失败即止损判 DIES），严禁一口气塞入过多外围长文阅读或全量扫库。`,
    '- **高管表达纪律**：executiveSummary 与 reason 面向老板，结论先行、全说人话，把内部英文代码/字段翻译成直观业务语言，严禁堆砌文件路径或哈希。',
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
    '  "executiveSummary": "面向老板的一句话纯中文结论（<=120字，不含Markdown和英文内部代号）",',
    '  "decisionNeeded": "需要老板拍板的具体问题与选项；若无需老板操作请留空字符串",',
    '  "hypothesis": "单一可证伪假设",',
    '  "falsifier": "明确证伪条件",',
    '  "editableSurface": "允许改动的单一可调面或模块",',
    '  "workerBrief": "交给隔离沙盒 Worker 的精确、精干、限时可落盘的执行与证伪指令",',
    criticEnabled
      ? '  "criticChecklist": ["独立冷启动 Critic 必须逐项核对的 3-5 条客观硬指标/红线"],'
      : '  "criticChecklist": ["客观硬指标与红线核验清单（3-5 条）"],',
    '  "escalationOutcome": "若 action=escalate，填 MAJOR_DISCONFIRMATION 或 HARD_BLOCKER",',
    '  "reason": "为何选择此动作的简要业务依据"',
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
  workerTimeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const workerBudgetMin = Math.max(5, Math.round((Number(workerTimeoutMs) || DEFAULT_TIMEOUT_MS) / 60_000));
  const lines = [
    `你正在担任隔离沙盒中的【执行研究员（Worker Agent）】· 第 ${round} 轮。`,
    `时间预算：本轮硬超时 ${workerBudgetMin} 分钟。请按「先证伪核心红线 → 先落盘真实产物文件 → 再补细节」推进，宁可交付精炼且 100% 一手核验的结论，绝不因贪大求全导致超时零产出。`,
    '只针对单一假设执行与验证，禁止凭记忆手敲任何指标数字，必须输出真实脚本/命令/一手信源产出的证据与产物路径。',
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
      '## 上轮冷启动 Critic 打回意见（增量修补：保留上轮已验证通过的数据与文件，仅精准补齐下列缺口）',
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
    '  "summary": "面向老板的客观人话结论摘要（不超过 260 字，写清关键数字与判断）",',
    '  "keyFindings": ["3-5 条简洁可读的核心发现或证伪依据"],',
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
  evidenceMarkdown = '',
}) {
  const lines = [
    '你正在担任【冷启动异构审稿人（Cold-Start Critic）】。',
    '你没有看到任何 Builder 的推理过程；你的唯一职责是严格按客观红线与机器读取的一手产物尝试证伪该候选结论。',
    '绝对不要做礼貌性背书：缺少一手真实产物、核心数字无出处、存在过拟合/伪提升/越界修改/未通过硬门禁时，必须判 REVISE 或 REJECT。',
    '请对必检清单逐项给出 PASS / FAIL / UNVERIFIED 判定；只要任一项为 FAIL 或存在 fatalFlaws，严禁签发 AGREE。',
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
    lines.push('', '## 必检清单（必须逐项核验）', ...criticChecklist.map((c) => `- ${c}`));
  }
  lines.push(
    '',
    '## 待审结构化交付物（不含 Builder 推理链路）',
    '```json',
    JSON.stringify({
      claimedVerdict: workerReport.claimedVerdict || null,
      status: workerReport.status || null,
      summary: workerReport.summary || '',
      keyFindings: Array.isArray(workerReport.keyFindings) ? workerReport.keyFindings : [],
      metrics: workerReport.metrics || {},
      artifacts: workerReport.artifacts || [],
      touchedFiles: workerReport.touchedFiles || [],
      verificationCommands: workerReport.verificationCommands || [],
      verificationOutput: clipText(workerReport.verificationOutput || '', 4000),
    }, null, 2),
    '```',
  );
  if (evidenceMarkdown) {
    lines.push('', '## 机器独立读取的主产物原文（请重点核查其数字口径、信源与逻辑硬伤）', clipText(evidenceMarkdown, 12_000));
  }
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
    '  "summary": "面向老板的一句话独立裁决结论（人话、直指关键）",',
    '  "checklistResults": [{ "item": "核查项", "status": "PASS | FAIL | UNVERIFIED", "note": "客观依据" }],',
    '  "fatalFlaws": ["硬伤列表；无硬伤为空数组"],',
    '  "findings": ["具体、可核验的问题或通过依据"],',
    '  "revisionInstructions": "若 verdict=REVISE，给出最小可执行的修复指令；否则留空"',
    '}',
    '```',
  );
  return lines.join('\n');
}

export function shouldEscalateOutcome(outcome, escalationPolicy = 'major_only', { deferReason = '' } = {}) {
  const isMajor = MAJOR_OUTCOMES.includes(outcome);
  if (outcome === 'DEFERRED') {
    return { publishPage: false, pushInbox: false, escalated: false, reason: deferReason || '节点过载已暂缓' };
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
  const hasCritic = Boolean(record.providers?.critic?.requested);
  const meta = resolveOutcomeMeta(record);
  const lastRound = record.rounds.at(-1);
  const lastCriticRan = Boolean(
    lastRound?.critic && (lastRound.critic.invoked === true || lastRound.critic.realizedProvider || lastRound.critic.error),
  );
  const topicText = record.leadPlan?.topic && record.leadPlan.topic !== record.title ? record.leadPlan.topic : '';
  const headline = record.summary || record.leadPlan?.executiveSummary || '已完成本轮研判。';
  const decisionNeeded = String(record.leadPlan?.decisionNeeded || '').trim();
  const criticText = lastRound?.critic
    ? (!lastCriticRan
      ? (lastRound.critic.verdict === 'REJECT'
        ? `确定性门禁否决 · ${sanitizePlainSummary(lastRound.critic.summary, 80)}`
        : (record.criticMode === 'on_survive'
          ? '按需跳过（on_survive）'
          : '已关闭（确定性守门直判）'))
      : `${lastRound.critic.verdict}${lastRound.critic.summary ? ` · ${sanitizePlainSummary(lastRound.critic.summary, 80)}` : ''}`)
    : (hasCritic ? '未进入审稿' : '已关闭');
  const roundsCell = hasCritic
    ? `${record.rounds.length} / ${record.maxReviewRounds + 1} 轮`
    : `${record.rounds.length} 轮`;

  const lines = [
    `# ${record.title}${topicText ? ` · ${topicText}` : ''}`,
    '',
    `> [!${meta.callout}]`,
    `> **${meta.label}**：${headline}`,
    ...(decisionNeeded ? [`> **需要你拍板**：${decisionNeeded}`] : []),
    '',
    `| 结论状态 | 核心选题 | 内部轮次 | 总耗时 | ${hasCritic ? '异构审稿结论' : '门禁核验'} |`,
    '| :--- | :--- | :--- | :--- | :--- |',
    `| **${meta.label}** (\`${record.outcome}\`) | ${topicText || '—'} | ${roundsCell} | ${formatDurationHuman(record.durationMs)} | ${criticText.replace(/\|/gu, '／')} |`,
    '',
  ];

  // Section 1: Director's executive brief & thesis
  if (record.leadPlan?.executiveBrief) {
    lines.push('## 一、主管核心汇报', '', record.leadPlan.executiveBrief.trim(), '');
  } else if (record.leadPlan && record.leadPlan.action !== 'invalid') {
    lines.push(
      '## 一、主管立题与判断',
      '',
      ...(record.leadPlan.executiveSummary ? [`- **一句话判断**：${record.leadPlan.executiveSummary}`] : []),
      ...(record.leadPlan.hypothesis ? [`- **核心假设**：${record.leadPlan.hypothesis}`] : []),
      ...(record.leadPlan.falsifier ? [`- **证伪红线**：${record.leadPlan.falsifier}`] : []),
      ...(record.leadPlan.reason ? [`- **立题依据**：${record.leadPlan.reason}`] : []),
      '',
    );
  }

  // Section 2: Inline primary research / dossier report (so the owner reads the full report right here!)
  if (record.inlineReportMarkdown) {
    lines.push('## 二、深度研究简报', '', record.inlineReportMarkdown.trim(), '');
  }

  // Section 3: Execution & Cold-Start Critic review summary
  if (record.rounds.length) {
    lines.push(`## ${record.inlineReportMarkdown ? '三' : '二'}、${hasCritic ? '沙盒验证与冷启动异构审稿' : '沙盒验证与确定性门禁'}`, '');
    for (const round of record.rounds) {
      lines.push(`### 第 ${round.round} 轮（耗时 ${formatDurationHuman(round.worker.durationMs + (round.critic?.durationMs || 0))}）`);
      if (round.worker.error) {
        lines.push(`- **执行结果**：${round.worker.error}`);
      } else {
        lines.push(`- **沙盒研究员**：${round.worker.parsed?.summary || '已完成验证'}（自评 \`${round.worker.parsed?.claimedVerdict || '-'}\`）`);
        for (const item of (round.worker.parsed?.keyFindings || []).slice(0, 5)) {
          lines.push(`  - ${item}`);
        }
      }
      if (round.critic) {
        const roundCriticRan = Boolean(round.critic.invoked === true || round.critic.realizedProvider || round.critic.error);
        if (!roundCriticRan) {
          lines.push(round.critic.verdict === 'REJECT'
            ? `- **确定性门禁**：**REJECT** — ${round.critic.summary || '确定性证据守门硬否决'}`
            : `- **审稿门禁**：${round.critic.summary || '已关闭外部 Critic，按确定性守门与沙盒验证直判'}`);
        } else {
          lines.push(`- **冷启动审稿人（\`${round.critic.realizedProvider || round.critic.requestedProvider || 'off'}\`）**：**${round.critic.verdict}**${round.critic.summary ? ` — ${round.critic.summary}` : ''}`);
        }
        const checks = Array.isArray(round.critic.checklistResults) ? round.critic.checklistResults : [];
        if (checks.length) {
          lines.push('', '| 必检项 | 判定 | 核查依据 |', '| :--- | :--- | :--- |');
          for (const c of checks) {
            const st = String(c.status || 'UNVERIFIED').toUpperCase();
            const badge = st === 'PASS' ? '✅ PASS' : st === 'FAIL' ? '❌ FAIL' : '⚠️ UNVERIFIED';
            lines.push(`| ${String(c.item || '-').replace(/\|/gu, '／')} | ${badge} | ${String(c.note || '-').replace(/\|/gu, '／')} |`);
          }
          lines.push('');
        }
        for (const flaw of (round.critic.fatalFlaws || [])) {
          lines.push(`  - **硬伤**：${flaw}`);
        }
        for (const finding of (round.critic.findings || []).slice(0, 6)) {
          lines.push(`  - ${finding}`);
        }
        if (round.critic.error) {
          lines.push(`  - 审稿引擎异常：${round.critic.error}（未静默降级）`);
        }
      }
      lines.push('');
    }
  }

  // Collapsible technical appendix: keep raw telemetry, IDs, disk paths, and full sensor dumps out of the executive fold
  const techLines = [
    `- **Mission ID**：\`${record.id}\``,
    `- **执行时间**：${record.createdAt}`,
    `- **升级判定**：${record.escalation?.reason || '—'}`,
    `- **引擎实跑**：Lead \`${record.providers.lead.requested}\`→\`${record.providers.lead.realized || '—'}\` / Worker \`${record.providers.worker.requested}\`→\`${record.providers.worker.realized || '—'}\` / Critic \`${record.providers.critic.requested || 'off'}\`→\`${record.providers.critic.realized || '—'}\``,
    ...(record.botName ? [`- **归属 Bot**：${record.botName}（\`${record.botId}\`）`] : []),
    ...(record.cwd ? [`- **工作目录**：\`${record.cwd}\``] : []),
    ...(record.leadPlan?.editableSurface ? [`- **可调面**：\`${record.leadPlan.editableSurface}\``] : []),
  ];
  const artifacts = [...new Set(record.rounds.flatMap((r) => r.worker?.parsed?.artifacts || []))];
  if (artifacts.length) {
    techLines.push(`- **磁盘产物**：${artifacts.map((a) => `\`${a}\``).join('、')}`);
  }
  if (record.leadPlan?.hypothesis && record.leadPlan?.executiveBrief) {
    techLines.push('', '### 主管结构化立题', `- **假设**：${record.leadPlan.hypothesis}`, ...(record.leadPlan.falsifier ? [`- **证伪条件**：${record.leadPlan.falsifier}`] : []));
  }
  if (record.sensor?.summary) {
    techLines.push('', '### 原始传感器态势', '', record.sensor.summary);
  }

  lines.push(
    '<details>',
    '<summary>技术审计与原始态势（点击展开）</summary>',
    '',
    ...techLines,
    '',
    '</details>',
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
    const lastCriticRan = Boolean(
      lastRound?.critic && (lastRound.critic.invoked === true || lastRound.critic.realizedProvider || lastRound.critic.error),
    );
    const criticCol = record.providers.critic.realized
      || (record.criticMode === 'on_survive' && lastRound?.critic && !lastCriticRan
        ? 'on_survive:skipped'
        : (record.providers.critic.requested || 'off'));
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
      cleanTsvCell(criticCol, 24),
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

  async function resolveRoleProviders({
    leadProvider,
    workerProvider,
    criticProvider,
    skipCritic = false,
    allowHomogeneousCritic = false,
  }) {
    let available = [...COUNCIL_PROVIDER_IDS];
    if (typeof healthMonitor?.snapshot === 'function') {
      const snap = await healthMonitor.snapshot().catch(() => null);
      const probed = COUNCIL_PROVIDER_IDS.filter((id) => snap?.providers?.[id]?.available);
      if (probed.length) available = probed;
    }

    const pickDefaultCritic = (leadId, workerId) => (
      available.find((id) => id !== workerId && id !== leadId)
      || available.find((id) => id !== workerId)
      || COUNCIL_PROVIDER_IDS.find((id) => id !== workerId)
      || 'claude'
    );

    const pickLead = leadProvider ? String(leadProvider).trim() : (available.includes('codex') ? 'codex' : available[0] || 'codex');
    if (!isCouncilProvider(pickLead)) throw missionError(400, `不支持的 Lead 引擎：${pickLead}`);

    const pickWorker = workerProvider ? String(workerProvider).trim() : pickLead;
    if (!isCouncilProvider(pickWorker)) throw missionError(400, `不支持的 Worker 引擎：${pickWorker}`);

    const rawCritic = criticProvider === false || criticProvider === null ? 'none' : String(criticProvider || '').trim();
    if (skipCritic || ['none', 'off', 'false', 'disabled'].includes(rawCritic.toLowerCase())) {
      return { lead: pickLead, worker: pickWorker, critic: null, available, pickDefaultCritic };
    }

    let pickCritic = rawCritic || pickDefaultCritic(pickLead, pickWorker);
    if (!isCouncilProvider(pickCritic)) throw missionError(400, `不支持的 Critic 引擎：${pickCritic}`);
    if (!allowHomogeneousCritic && pickCritic === pickWorker) {
      throw missionError(400, `异构 Critic 引擎（${pickCritic}）不能与 Worker 引擎相同，避免同源盲区`);
    }
    return { lead: pickLead, worker: pickWorker, critic: pickCritic, available, pickDefaultCritic };
  }

  async function run({
    title = '',
    objective = '',
    botId = null,
    cwd = '',
    leadProvider = '',
    workerProvider = '',
    criticProvider = '',
    criticMode = '',
    skipCritic = undefined,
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
    leadTimeoutMs = 0,
    workerTimeoutMs = 0,
    criticTimeoutMs = 0,
    ignoreHealth = false,
    dryRun = false,
    sensor = null,
    beforeWorkerDispatch = null,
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
    const effectiveFolder = String(folder || 'missions').trim();
    if (!VALID_PAGE_FOLDER.test(effectiveFolder)) {
      throw missionError(400, `无效的 Pages 文件夹名：${effectiveFolder}（仅支持字母、数字、下划线和短横线，最长 64 字符）`);
    }
    const boundedRounds = Math.min(MAX_REVIEW_ROUNDS, Math.max(0, Number.isFinite(Number(maxReviewRounds)) ? Math.floor(Number(maxReviewRounds)) : 2));
    const clampTimeout = (v, fallback) => Math.min(MAX_TIMEOUT_MS, Math.max(1_000, Number(v) || fallback));
    const boundedTimeout = clampTimeout(timeoutMs, DEFAULT_TIMEOUT_MS);
    const effectiveLeadTimeout = clampTimeout(leadTimeoutMs, boundedTimeout);
    const effectiveWorkerTimeout = clampTimeout(workerTimeoutMs, boundedTimeout);
    const effectiveCriticTimeout = clampTimeout(criticTimeoutMs, boundedTimeout);

    const normalizedCritic = typeof criticProvider === 'string' ? criticProvider.trim() : criticProvider;
    const isOnSurviveToken = (val) => typeof val === 'string' && val.trim().toLowerCase() === 'on_survive';
    const isDisabledCriticToken = (val) => val === false || val === null
      || (typeof val === 'string' && ['none', 'off', 'false', 'disabled'].includes(val.trim().toLowerCase()));
    const callerMode = String(criticMode || '').trim().toLowerCase();
    if (callerMode && !CRITIC_MODES.includes(callerMode)) {
      throw missionError(400, `不支持的 Critic 模式：${callerMode}（支持 always | on_survive | off）`);
    }
    const botMode = String(botMission.criticMode || '').trim().toLowerCase();
    if (botMode && !CRITIC_MODES.includes(botMode)) {
      throw missionError(400, `Bot 配置了不支持的 Critic 模式：${botMode}（支持 always | on_survive | off）`);
    }
    const inheritedCritic = botMission.criticProvider ?? '';
    const hasExplicitCritic = normalizedCritic !== '' && normalizedCritic !== undefined && !isOnSurviveToken(normalizedCritic);
    const botDisabled = Boolean(botMission.skipCritic) || botMode === 'off' || isDisabledCriticToken(inheritedCritic);
    const botOnSurvive = !botDisabled && (botMode === 'on_survive' || isOnSurviveToken(inheritedCritic));

    let effectiveSkipCritic;
    let desiredCriticMode;
    if (skipCritic === true || callerMode === 'off' || isDisabledCriticToken(normalizedCritic)) {
      effectiveSkipCritic = true;
      desiredCriticMode = 'off';
    } else if (callerMode) {
      effectiveSkipCritic = false;
      desiredCriticMode = callerMode;
    } else if (isOnSurviveToken(normalizedCritic)) {
      effectiveSkipCritic = false;
      desiredCriticMode = 'on_survive';
    } else if (hasExplicitCritic || skipCritic === false) {
      effectiveSkipCritic = false;
      desiredCriticMode = botOnSurvive ? 'on_survive' : 'always';
    } else {
      effectiveSkipCritic = botDisabled;
      desiredCriticMode = botDisabled ? 'off' : (botOnSurvive ? 'on_survive' : 'always');
    }

    const resolvedCriticInput = hasExplicitCritic
      ? normalizedCritic
      : ((isDisabledCriticToken(inheritedCritic) || isOnSurviveToken(inheritedCritic)) ? '' : inheritedCritic);
    const providers = await resolveRoleProviders({
      leadProvider: leadProvider || botMission.leadProvider || '',
      workerProvider: workerProvider || botMission.workerProvider || '',
      criticProvider: resolvedCriticInput,
      skipCritic: effectiveSkipCritic,
      allowHomogeneousCritic,
    });
    const effectiveCriticMode = !providers.critic ? 'off' : desiredCriticMode;

    const botLeadOwner = String(
      botMission.leadProvider || (providers.available.includes('codex') ? 'codex' : providers.available[0] || 'codex'),
    ).trim();
    const botWorkerOwner = String(botMission.workerProvider || botLeadOwner).trim();
    const botCriticOwner = (isDisabledCriticToken(botMission.criticProvider) || botMission.skipCritic === true)
      ? ''
      : ((isOnSurviveToken(botMission.criticProvider) ? '' : String(botMission.criticProvider || '').trim())
        || providers.pickDefaultCritic(botLeadOwner, botWorkerOwner));

    const inheritBotModel = (explicitModel, effectiveProvider, botOwnerProvider, botModel) => {
      const cleanExplicit = String(explicitModel || '').trim();
      if (cleanExplicit) return cleanExplicit;
      const cleanBotModel = String(botModel || '').trim();
      if (!cleanBotModel) return '';
      return effectiveProvider && botOwnerProvider && effectiveProvider === botOwnerProvider ? cleanBotModel : '';
    };
    const models = {
      lead: inheritBotModel(leadModel, providers.lead, botLeadOwner, botMission.leadModel),
      worker: inheritBotModel(workerModel, providers.worker, botWorkerOwner, botMission.workerModel),
      critic: providers.critic
        ? inheritBotModel(criticModel, providers.critic, botCriticOwner, botMission.criticModel)
        : '',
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
      criticMode: effectiveCriticMode,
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
      const criticDesc = !providers.critic
        ? '已关闭'
        : (effectiveCriticMode === 'on_survive' ? `${providers.critic}（按需异构 · on_survive）` : `${providers.critic}（异构）`);
      record.summary = `Dry-Run 预检完成：Lead=${providers.lead} / Worker=${providers.worker} / Critic=${criticDesc}；策略=${effectivePolicy}；${record.sensor.summary || '无传感器阻塞'}`;
      record.escalation = { publishPage: false, pushInbox: false, escalated: false, reason: 'Dry-Run 不写入外部状态或 Inbox' };
      record.durationMs = Math.max(0, now() - startedMs);
      record.markdown = renderMissionMarkdown(record);
      return record;
    }

    if (sensorResult.forceOutcome) {
      record.outcome = sensorResult.forceOutcome;
      record.summary = sensorResult.summary || `传感器直接判定终态：${sensorResult.forceOutcome}`;
      if (sensorResult.skipRecordSave && record.outcome === 'SKIPPED') {
        record.durationMs = Math.max(0, now() - startedMs);
        record.escalation = { publishPage: false, pushInbox: false, escalated: false, reason: 'mise 内容哈希未变，零模型静默跳过（未追加冗余账本）' };
        record.markdown = renderMissionMarkdown(record);
        return record;
      }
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
      workerTimeoutMs: effectiveWorkerTimeout,
      criticEnabled: Boolean(providers.critic),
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
        timeoutMs: effectiveLeadTimeout,
      });
      leadRaw = typeof res === 'string' ? res : String(res?.output || '');
      leadStructured = res && typeof res === 'object' && res.structured && typeof res.structured === 'object'
        ? res.structured
        : null;
      leadExecutiveBrief = res && typeof res === 'object' && typeof res.humanBrief === 'string'
        ? res.humanBrief.trim()
        : '';
      record.providers.lead.realized = res?.realizedProvider || providers.lead;
      record.providers.lead.model = res?.model || null;
    } catch (error) {
      if (error?.defer) {
        record.outcome = 'DEFERRED';
        record.summary = error.message || `主管会话当前忙碌，已静默暂缓本轮`;
        return finalizeRecord();
      }
      record.failureClass = error?.failureClass || classifyExecutionFailure(error);
      record.outcome = 'HARD_BLOCKER';
      record.summary = formatExecutionError(error, { role: 'lead', provider: providers.lead, timeoutMs: effectiveLeadTimeout });
      return finalizeRecord();
    }
    const parsedLead = leadStructured || extractStructuredJson(leadRaw);
    if (!parsedLead || !['explore', 'escalate', 'skip'].includes(String(parsedLead.action || '').toLowerCase())) {
      record.leadPlan = { action: 'invalid', rawExcerpt: clipText(leadRaw, 800), durationMs: Math.max(0, now() - leadStart) };
      record.failureClass = 'parse_error';
      record.outcome = 'HARD_BLOCKER';
      record.summary = `主管引擎（${providers.lead}）未返回合法结构化决策 JSON，已按 fail-closed 拦截`;
      return finalizeRecord();
    }
    const leadAction = String(parsedLead.action).toLowerCase();
    record.leadPlan = {
      action: leadAction,
      topic: String(parsedLead.topic || cleanTitle).trim(),
      executiveSummary: sanitizePlainSummary(parsedLead.executiveSummary || '', 180),
      decisionNeeded: sanitizePlainSummary(parsedLead.decisionNeeded || '', 260),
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
      record.summary = record.leadPlan.executiveSummary || record.leadPlan.reason || '主管研判今日无值得投入预算的新假设，静默跳过';
      return finalizeRecord();
    }
    if (leadAction === 'escalate') {
      record.outcome = ['MAJOR_DISCONFIRMATION', 'HARD_BLOCKER'].includes(record.leadPlan.escalationOutcome)
        ? record.leadPlan.escalationOutcome
        : 'MAJOR_DISCONFIRMATION';
      record.summary = record.leadPlan.executiveSummary || record.leadPlan.reason || '主管在态势监测中发现重大反证或硬阻塞，升级人工拍板';
      return finalizeRecord();
    }

    // Stage 2 & 3: Bounded Worker <-> Cold-Start Heterogeneous Critic loop
    let priorCritic = null;
    for (let round = 1; round <= boundedRounds + 1; round += 1) {
      if (typeof beforeWorkerDispatch === 'function') {
        const gateRes = await beforeWorkerDispatch({
          leadPlan: record.leadPlan,
          round,
          record,
          pushInbox: async (payload) => {
            if (typeof pushInboxFn === 'function') return pushInboxFn(payload);
            if (workstationInbox && typeof workstationInbox.createProposal === 'function') {
              const created = await workstationInbox.createProposal(payload);
              return { id: created?.proposal?.id || created?.id || null, created: created?.created !== false };
            }
            return null;
          },
        });
        if (gateRes && gateRes.allow === false) {
          record.trustGate = {
            action: 'dispatch',
            allowed: false,
            round,
            code: gateRes.code || 'DISPATCH_BLOCKED',
            reason: gateRes.reason || '',
            ...(gateRes.inboxProposalId ? { inboxProposalId: gateRes.inboxProposalId } : {}),
            ...(gateRes.inboxError ? { inboxError: gateRes.inboxError } : {}),
          };
          record.outcome = gateRes.outcome || 'DEFERRED';
          record.summary = gateRes.reason || '派发前信任门禁拦截，已挂起等待人工确认';
          if (gateRes.inboxProposalId) {
            record.inbox = { id: gateRes.inboxProposalId, created: gateRes.inboxCreated !== false };
          } else if (gateRes.inboxError) {
            record.inbox = { error: gateRes.inboxError };
          }
          return finalizeRecord();
        }
      }

      const workerPrompt = buildWorkerPrompt({
        title: cleanTitle,
        objective: cleanObjective,
        leadPlan: record.leadPlan,
        round,
        priorCriticFeedback: priorCritic,
        constraints,
        workerTimeoutMs: effectiveWorkerTimeout,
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
            timeoutMs: effectiveWorkerTimeout,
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
            timeoutMs: effectiveWorkerTimeout,
          });
        const wOutput = typeof wRes === 'string' ? wRes : String(wRes?.output || '');
        workerEntry.realizedProvider = wRes?.realizedProvider || providers.worker;
        workerEntry.model = wRes?.model || null;
        workerEntry.durationMs = Math.max(0, now() - workerStart);
        workerEntry.rawExcerpt = clipText(wOutput, 1600);
        const parsedWorker = wRes?.structured || extractStructuredJson(wOutput);
        if (!parsedWorker) {
          workerEntry.parseError = true;
          workerEntry.status = 'parse_error';
          workerEntry.error = `沙盒研究员（${workerEntry.realizedProvider}）未返回合法结构化结果 JSON`;
          record.providers.worker.realized = workerEntry.realizedProvider;
          record.providers.worker.model = workerEntry.model;
          record.rounds.push({ round, worker: workerEntry, critic: null });
          record.failureClass = 'parse_error';
          record.outcome = 'HARD_BLOCKER';
          record.summary = `第 ${round} 轮${workerEntry.error}`;
          return finalizeRecord();
        }
        workerEntry.parsed = parsedWorker;
        workerEntry.status = String(workerEntry.parsed.status || 'completed');
        record.providers.worker.realized = workerEntry.realizedProvider;
        record.providers.worker.model = workerEntry.model;
      } catch (error) {
        workerEntry.durationMs = Math.max(0, now() - workerStart);
        const cleanErr = formatExecutionError(error, { role: 'worker', provider: providers.worker, timeoutMs: effectiveWorkerTimeout });
        workerEntry.error = cleanErr;
        workerEntry.failureClass = error?.failureClass || classifyExecutionFailure(error);
        record.rounds.push({ round, worker: workerEntry, critic: null });
        record.failureClass = workerEntry.failureClass;
        record.outcome = 'HARD_BLOCKER';
        record.summary = `第 ${round} 轮${cleanErr}`;
        return finalizeRecord();
      }

      // Optional external read-only machine evidence check before Critic
      let rawEvidence = '';
      let evidenceMarkdown = '';
      let hardVetoReason = '';
      let evidenceCollectorError = '';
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
            if (typeof collected.evidenceMarkdown === 'string' && collected.evidenceMarkdown.trim()) {
              evidenceMarkdown = collected.evidenceMarkdown.trim();
            }
            if (typeof collected.inlineReportMarkdown === 'string' && collected.inlineReportMarkdown.trim()) {
              record.inlineReportMarkdown = collected.inlineReportMarkdown.trim();
            } else if (evidenceMarkdown) {
              record.inlineReportMarkdown = evidenceMarkdown;
            }
            const { evidenceMarkdown: _em, inlineReportMarkdown: _im, ...restCollected } = collected;
            rawEvidence = typeof collected.text === 'string'
              ? collected.text
              : JSON.stringify(restCollected, null, 2);
          }
        } catch (error) {
          rawEvidence = `[EVIDENCE_COLLECTOR_ERROR] ${error.message}`;
          evidenceCollectorError = `客观证据校验器执行异常：${error.message}`;
          hardVetoReason = evidenceCollectorError;
        }
      }

      const resolveWorkerOutcome = (criticNote = '') => {
        const claimed = String(workerEntry.parsed?.claimedVerdict || '').toUpperCase();
        if (claimed === 'DIES' || workerEntry.status === 'dies') {
          return {
            outcome: 'DIES',
            summary: workerEntry.parsed?.summary || criticNote || '假设已被客观验证证伪，静默入墓志铭',
          };
        }
        if (claimed === 'HARD_BLOCKER' || workerEntry.status === 'blocked') {
          return {
            outcome: 'HARD_BLOCKER',
            summary: workerEntry.parsed?.summary || criticNote || '沙盒执行遇到环境/权限硬阻塞，需人工介入',
          };
        }
        if (claimed === 'MAJOR_DISCONFIRMATION') {
          return {
            outcome: 'MAJOR_DISCONFIRMATION',
            summary: workerEntry.parsed?.summary || criticNote || '发现重大反证，升级拍板',
          };
        }
        if (claimed === 'SURVIVES') {
          return {
            outcome: 'SURVIVES',
            summary: workerEntry.parsed?.summary || criticNote || '候选方案通过门禁验证',
          };
        }
        return {
          outcome: 'HARD_BLOCKER',
          summary: workerEntry.parsed?.summary || criticNote || `沙盒研究员未输出合法终态判定（${claimed || '空'}），按 fail-closed 拦截`,
        };
      };

      // Stage 3: Cold-Start Heterogeneous Critic (skipped when Critic is off, or on non-escalating round-1 outcomes in on_survive mode)
      const preliminary = resolveWorkerOutcome();
      const onSurviveSkip = Boolean(
        providers.critic
        && effectiveCriticMode === 'on_survive'
        && !priorCritic
        && !evidenceCollectorError
        && preliminary.outcome !== 'MAJOR_DISCONFIRMATION'
        && (hardVetoReason || preliminary.outcome !== 'SURVIVES'),
      );
      if (!providers.critic || onSurviveSkip) {
        const criticEntry = {
          requestedProvider: onSurviveSkip ? providers.critic : null,
          realizedProvider: null,
          invoked: false,
          model: null,
          verdict: hardVetoReason ? 'REJECT' : 'SKIPPED',
          confidence: null,
          summary: hardVetoReason
            ? `确定性守门硬否决：${hardVetoReason}`
            : (onSurviveSkip
              ? `按需审稿模式（on_survive）：当前结论为 ${preliminary.outcome}，免调外部 Critic 零额外消耗`
              : '已关闭 Critic 审稿，按确定性证据守门与沙盒验证结论裁决'),
          checklistResults: [],
          fatalFlaws: [],
          findings: hardVetoReason ? [`[HARD_VETO] ${hardVetoReason}`] : [],
          revisionInstructions: '',
          escalationOutcome: '',
          durationMs: 0,
          error: null,
        };
        record.rounds.push({ round, worker: workerEntry, critic: criticEntry });
        if (hardVetoReason) {
          record.outcome = 'DIES';
          record.summary = criticEntry.summary;
        } else {
          record.outcome = preliminary.outcome;
          record.summary = preliminary.summary;
        }
        break;
      }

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
        evidenceMarkdown,
      });

      const criticStart = now();
      const criticEntry = {
        requestedProvider: providers.critic,
        realizedProvider: null,
        invoked: true,
        model: null,
        verdict: 'ESCALATE',
        confidence: null,
        summary: '',
        checklistResults: [],
        fatalFlaws: [],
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
          timeoutMs: effectiveCriticTimeout,
        });
        const cOutput = typeof cRes === 'string' ? cRes : String(cRes?.output || '');
        const realizedCritic = cRes?.realizedProvider || providers.critic;
        criticEntry.realizedProvider = realizedCritic;
        criticEntry.model = cRes?.model || null;
        criticEntry.durationMs = Math.max(0, now() - criticStart);
        record.providers.critic.realized = realizedCritic;
        record.providers.critic.model = criticEntry.model;

        const parsedCritic = extractStructuredJson(cOutput);
        const verdict = String(parsedCritic?.verdict || '').toUpperCase();
        if (!['AGREE', 'REVISE', 'REJECT', 'ESCALATE'].includes(verdict)) {
          criticEntry.verdict = 'ESCALATE';
          criticEntry.escalationOutcome = 'HARD_BLOCKER';
          criticEntry.summary = `冷启动 Critic（${realizedCritic}）未输出合法裁决 JSON，按 fail-closed 拦截`;
          criticEntry.findings = [clipText(cOutput, 500)];
        } else {
          criticEntry.verdict = verdict;
          criticEntry.confidence = Number.isFinite(Number(parsedCritic.confidence)) ? Number(parsedCritic.confidence) : null;
          criticEntry.summary = String(parsedCritic.summary || '').trim();
          criticEntry.checklistResults = Array.isArray(parsedCritic.checklistResults)
            ? parsedCritic.checklistResults.filter((x) => x && typeof x === 'object').map((x) => ({
              item: String(x.item || '').trim(),
              status: String(x.status || 'UNVERIFIED').toUpperCase(),
              note: String(x.note || '').trim(),
            }))
            : [];
          criticEntry.fatalFlaws = Array.isArray(parsedCritic.fatalFlaws)
            ? parsedCritic.fatalFlaws.map((f) => String(f || '').trim()).filter(Boolean)
            : [];
          criticEntry.findings = Array.isArray(parsedCritic.findings) ? parsedCritic.findings.map((f) => String(f)) : [];
          criticEntry.revisionInstructions = String(parsedCritic.revisionInstructions || '').trim();
          criticEntry.escalationOutcome = String(parsedCritic.escalationOutcome || '').trim();

          // Fail-closed checklist guard: Critic cannot sign AGREE if any checklist item is FAIL or fatalFlaws exist
          const failedChecks = criticEntry.checklistResults.filter((c) => c.status === 'FAIL');
          const claimed = String(workerEntry.parsed?.claimedVerdict || '').toUpperCase();
          const exemptFromChecklistGuard = claimed === 'DIES' || workerEntry.status === 'dies'
            || claimed === 'HARD_BLOCKER' || workerEntry.status === 'blocked';
          if (criticEntry.verdict === 'AGREE' && !exemptFromChecklistGuard && (failedChecks.length > 0 || criticEntry.fatalFlaws.length > 0)) {
            criticEntry.verdict = round <= boundedRounds ? 'REVISE' : 'REJECT';
            const reasonBits = [
              ...failedChecks.map((c) => `未通过「${c.item}」：${c.note || 'FAIL'}`),
              ...criticEntry.fatalFlaws,
            ];
            criticEntry.findings = [`[CHECKLIST_GUARD] 审稿清单存在未通过项，禁止签发 AGREE：${reasonBits.join('；')}`, ...criticEntry.findings];
            criticEntry.revisionInstructions = criticEntry.revisionInstructions || `请逐项补齐未通过核查项：${reasonBits.join('；')}`;
            criticEntry.summary = `审稿清单存在未通过硬项（自动拦截 AGREE）：${reasonBits[0] || criticEntry.summary}`;
          }
        }
      } catch (error) {
        criticEntry.durationMs = Math.max(0, now() - criticStart);
        criticEntry.verdict = 'ESCALATE';
        criticEntry.escalationOutcome = 'HARD_BLOCKER';
        const cleanCriticErr = formatExecutionError(error, { role: 'critic', provider: providers.critic, timeoutMs: effectiveCriticTimeout });
        criticEntry.error = cleanCriticErr;
        criticEntry.summary = `${cleanCriticErr}（未静默降级）`;
      }

      if (hardVetoReason && criticEntry.verdict === 'AGREE') {
        criticEntry.verdict = 'REJECT';
        criticEntry.findings = [`[HARD_VETO] ${hardVetoReason}`, ...(criticEntry.findings || [])];
        criticEntry.summary = `确定性守门硬否决（覆盖 Critic AGREE）：${hardVetoReason}`;
      }

      record.rounds.push({ round, worker: workerEntry, critic: criticEntry });

      if (criticEntry.verdict === 'AGREE') {
        const decided = resolveWorkerOutcome(criticEntry.summary);
        record.outcome = decided.outcome;
        record.summary = decided.summary;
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
      const deferReason = record.outcome === 'DEFERRED' && record.trustGate
        ? `信任门禁拦截（${record.trustGate.code || 'DISPATCH_BLOCKED'}）`
        : '';
      record.escalation = shouldEscalateOutcome(record.outcome, effectivePolicy, { deferReason });
      record.markdown = renderMissionMarkdown(record);

      if (record.escalation.publishPage) {
        const pagePayload = {
          title: `[${record.outcome}] ${record.title}`,
          layout: 'markdown',
          folder: effectiveFolder,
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
        const hasCritic = Boolean(record.providers?.critic?.requested);
        const lastRound = record.rounds.at(-1);
        const meta = resolveOutcomeMeta(record);
        const summarizeForInbox = (raw, maxLen) => {
          const clean = String(raw || '').trim();
          if (!clean) return '';
          const cutHeading = record.page?.url ? clean.search(/\n###\s+/u) : -1;
          const trimmed = sanitizePlainSummary(cutHeading > 80 ? clean.slice(0, cutHeading) : clean, maxLen);
          return trimmed;
        };
        const decisionLine = sanitizePlainSummary(record.leadPlan?.decisionNeeded || '', 260);
        const topicSuffix = record.leadPlan?.topic && record.leadPlan.topic !== record.title
          ? ` · ${record.leadPlan.topic}`
          : '';
        const lastCriticRan = Boolean(
          lastRound?.critic && (lastRound.critic.invoked === true || lastRound.critic.realizedProvider || lastRound.critic.error),
        );
        const gateLine = lastCriticRan && lastRound?.critic?.summary
          ? `- **异构审稿**：${lastRound.critic.verdict} — ${summarizeForInbox(lastRound.critic.summary, 240)}`
          : (!lastCriticRan && lastRound?.critic?.verdict === 'REJECT' && lastRound.critic.summary
            ? `- **确定性门禁**：${summarizeForInbox(lastRound.critic.summary, 240)}`
            : '');
        const inboxSummary = [
          `**${meta.label}**：${summarizeForInbox(record.summary, record.page?.url ? 420 : 900)}`,
          record.leadPlan?.executiveSummary && record.leadPlan.executiveSummary !== record.summary
            ? `- **主管判断**：${sanitizePlainSummary(record.leadPlan.executiveSummary, 220)}`
            : (record.leadPlan?.hypothesis ? `- **核心假设**：${sanitizePlainSummary(record.leadPlan.hypothesis, 220)}` : ''),
          gateLine,
          decisionLine ? `- **需要你拍板**：${decisionLine}` : '',
        ].filter(Boolean).join('\n');
        const evidenceText = record.page?.url
          ? `完整简报：${record.page.url}`
          : ((lastRound?.worker?.parsed?.artifacts || []).slice(0, 2).join(' | ') || `Mission ${record.id}`);

        const resolvedDedupeKey = typeof dedupeKey === 'function'
          ? String(dedupeKey(record) || '').trim() || `mission:${record.id}`
          : (dedupeKey || `mission:${record.id}`);
        const proposalInput = {
          kind: 'finding',
          title: `[${record.outcome}] ${record.title}${topicSuffix}`.slice(0, 250),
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

export function mountMissionLoopRoutes(app, {
  ownerOnly,
  missionLoop,
  listPacks = null,
  packStateStore = null,
} = {}) {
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

  if (typeof listPacks === 'function' && packStateStore) {
    app.get('/api/missions/packs', ownerOnly, async (_req, res, next) => {
      res.set('Cache-Control', 'private, no-store');
      try {
        const installed = await listPacks();
        const packs = await Promise.all(installed.map(async (p) => {
          const control = await packStateStore.getPackControlSummary(p.id, { defaultMode: p.defaultTrustMode });
          return {
            ...p,
            trustMode: control.trustMode,
            mise: control.mise,
            silenceState: control.silenceState,
          };
        }));
        res.json({ packs });
      } catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message });
        next(error);
      }
    });

    app.get('/api/missions/packs/:packId/mise', ownerOnly, async (req, res, next) => {
      res.set('Cache-Control', 'private, no-store');
      try {
        const packId = String(req.params.packId || '').trim();
        packStateStore.packStateDir(packId);
        const mode = typeof req.query.mode === 'string' ? req.query.mode.trim() : '';
        const installed = await listPacks();
        const installedPack = installed.find((p) => p.id === packId) || null;
        const [trustMode, mise, silenceState] = await Promise.all([
          packStateStore.getTrustMode(packId, { defaultMode: installedPack?.defaultTrustMode }),
          packStateStore.getMise(packId, { mode }),
          packStateStore.getSilenceState(packId, { mode }),
        ]);
        if (!installedPack && !mise) {
          return res.status(404).json({ error: `未找到 Mission Pack：${packId}` });
        }
        res.json({ packId, trustMode, mise, silenceState });
      } catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message });
        next(error);
      }
    });

    app.post('/api/missions/packs/:packId/mode', ownerOnly, async (req, res, next) => {
      res.set('Cache-Control', 'private, no-store');
      try {
        const packId = String(req.params.packId || '').trim();
        packStateStore.packStateDir(packId);
        const installed = await listPacks();
        const installedPack = installed.find((p) => p.id === packId) || null;
        if (!installedPack) {
          return res.status(404).json({ error: `未找到已安装的 Mission Pack：${packId}` });
        }
        const { mode, reason } = req.body || {};
        const trustMode = await packStateStore.setTrustMode(packId, mode, {
          requestedBy: 'owner',
          reason: typeof reason === 'string' ? reason : '',
          defaultMode: installedPack.defaultTrustMode,
        });
        res.json({ packId, trustMode });
      } catch (error) {
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message });
        next(error);
      }
    });
  }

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
        criticMode: body.criticMode,
        skipCritic: body.skipCritic != null ? Boolean(body.skipCritic) : undefined,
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
