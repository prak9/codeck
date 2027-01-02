import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clientRequest } from './codeck-client.js';
import { sessionRpc } from './session-rpc.js';
import { sessionTarget } from './telegram-sessions.js';
import { extractStructuredJson, resolveOutcomeMeta, sanitizePlainSummary } from './mission-loop.js';

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractLatestAgentReply(thread) {
  const turns = (Array.isArray(thread?.turns) ? thread.turns : []).filter((t) => !t?.deliveryOnly);
  if (!turns.length) return { text: '', status: '', turnId: null };
  const last = turns.at(-1);
  const items = (last?.items || []).filter(
    (item) => item?.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim(),
  );
  if (!items.length) return { text: '', status: String(last?.status || ''), turnId: last?.id || null };
  const finals = items.filter((item) => item.phase === 'final_answer');
  const chosen = finals.length ? finals : items;
  return {
    text: chosen.map((item) => item.text.trim()).join('\n\n'),
    status: String(last?.status || ''),
    turnId: last?.id || null,
  };
}

function isSessionBusy(session) {
  const state = String(session?.executionState || '');
  if (state && state !== 'idle') return true;
  if (session?.hasRunningProcess) return true;
  if (session?.agent?.commandMenu || session?.agent?.question || session?.agent?.hasBackgroundProcess) return true;
  return false;
}

function stripJsonCodeBlocks(text) {
  return String(text || '')
    .replace(/```(?:json)?\s*\n[\s\S]*?```/giu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

async function readDecisionFile(filePath) {
  if (!filePath) return null;
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function buildDirectorTurnPrompt({
  title,
  briefFile,
  sensorHeadline = '',
  timeLabel = '',
}) {
  const cleanHeadline = sanitizePlainSummary(sensorHeadline, 200);
  const lines = [
    `【${timeLabel || '例行巡检'} · ${title}】`,
    ...(cleanHeadline ? [`速览：${cleanHeadline}`] : []),
    `态势简报已整理到 ${briefFile}，请查阅后用自然简练的主管口吻汇报（首句直接给核心结论、最多 3 条人话要点、末尾写清是否需要我拍板，控制在 12 行内；对话里不出现 JSON、英文代码字段或日志墙）。`,
  ];
  return lines.join('\n');
}

/**
 * Run a Lead turn inside a persistent live Codeck tmux Agent session (e.g. a dedicated lead session),
 * keeping the chat strictly natural & director-like while exchanging machine-readable
 * orchestration receipts via a sidecar JSON file (zero raw JSON in the conversation!).
 */
export function createSessionLeadRunner({
  connection,
  sessionName,
  directorTitle = '项目主管',
  request = clientRequest,
  rpc = sessionRpc,
  sleep = defaultSleep,
  pollIntervalMs = 5_000,
  initialWaitMs = 5_000,
  tempDir = null,
  now = () => Date.now(),
} = {}) {
  const cleanName = String(sessionName || '').trim();
  if (!cleanName) throw new Error('sessionName 不能为空');
  const cleanDirectorTitle = String(directorTitle || '项目主管').trim() || '项目主管';

  async function findLiveSession() {
    const res = await request(connection, '/api/sessions');
    const sessions = res?.sessions || [];
    const live = sessions.find((s) => s.name === cleanName) || null;
    return { sessions, live };
  }

  async function runTurn({
    prompt,
    timeoutMs = 420_000,
    expectJson = false,
    decisionFile = null,
    commandPrefix = 'mission-lead',
  } = {}) {
    const { sessions, live } = await findLiveSession();
    if (!live || !live.agent?.id || !live.agent?.kind) {
      throw new Error(`主管会话「${cleanName}」不存在或 Agent 尚未就绪`);
    }
    if (isSessionBusy(live)) {
      throw Object.assign(
        new Error(`主管会话「${cleanName}」当前正在执行或人工交互中（${live.executionState || 'busy'}），已暂缓本轮防打断`),
        { defer: true },
      );
    }

    const target = sessionTarget(sessions, cleanName, { allowAgy: true });
    let initialTurns = null;
    let baselineErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const opened = await rpc(connection, { type: 'openThread', ...target, readOnly: true });
        initialTurns = (opened?.thread?.turns || []).filter((t) => !t?.deliveryOnly);
        baselineErr = null;
        break;
      } catch (error) {
        baselineErr = error;
        if (attempt === 0) await sleep(Math.min(1_000, pollIntervalMs));
      }
    }
    if (baselineErr) {
      throw new Error(`无法读取主管会话「${cleanName}」基线历史（未发送任务）：${baselineErr.message}`);
    }
    const beforeTurns = initialTurns.length;
    const beforeTurnIds = new Set(initialTurns.filter((t) => t?.id != null).map((t) => t.id));

    const commandId = `${commandPrefix}-${crypto.randomUUID().slice(0, 12)}`;
    await rpc(connection, {
      type: 'sendSessionMessage',
      ...target,
      text: prompt,
      commandId,
    });

    const deadline = now() + Math.max(10_000, Number(timeoutMs) || 420_000);
    let idleStable = 0;
    let lastText = '';
    let lastTurnId = null;
    if (initialWaitMs > 0) await sleep(initialWaitMs);

    while (now() < deadline) {
      try {
        const { live: cur } = await findLiveSession();
        const busy = !cur || isSessionBusy(cur);
        const opened = await rpc(connection, { type: 'openThread', ...target, readOnly: true });
        const thread = opened?.thread || {};
        const turns = (thread.turns || []).filter((t) => !t?.deliveryOnly);
        const latestTurn = turns.at(-1) || null;
        const hasNewTurn = Boolean(latestTurn) && (
          latestTurn.id != null
            ? !beforeTurnIds.has(latestTurn.id)
            : turns.length > beforeTurns
        );
        if (hasNewTurn) {
          const reply = extractLatestAgentReply(thread);
          if (reply.text) {
            lastText = reply.text;
            lastTurnId = reply.turnId;
          }
          if (!busy && reply.text) {
            const fileDecision = decisionFile ? await readDecisionFile(decisionFile) : null;
            const inlineDecision = expectJson && !fileDecision ? extractStructuredJson(reply.text) : null;
            const structured = fileDecision || inlineDecision || null;
            const ready = !expectJson || Boolean(structured);
            if (['completed', 'failed', 'errored', 'interrupted'].includes(reply.status) && ready) {
              return {
                output: reply.text,
                humanBrief: stripJsonCodeBlocks(reply.text) || reply.text,
                structured,
                provider: target.provider,
                threadId: target.threadId,
                turnId: reply.turnId,
                commandId,
              };
            }
            idleStable += 1;
            if (idleStable >= 2) {
              return {
                output: reply.text,
                humanBrief: stripJsonCodeBlocks(reply.text) || reply.text,
                structured,
                provider: target.provider,
                threadId: target.threadId,
                turnId: reply.turnId,
                commandId,
              };
            }
          } else {
            idleStable = 0;
          }
        }
      } catch {
        // Transient read error while session settles; continue until deadline.
      }
      await sleep(pollIntervalMs);
    }

    if (lastText) {
      const fileDecision = decisionFile ? await readDecisionFile(decisionFile) : null;
      const structured = fileDecision || (expectJson ? extractStructuredJson(lastText) : null);
      if (!expectJson || structured) {
        return {
          output: lastText,
          humanBrief: stripJsonCodeBlocks(lastText) || lastText,
          structured,
          provider: target.provider,
          threadId: target.threadId,
          turnId: lastTurnId,
          commandId,
        };
      }
    }
    throw new Error(`等待主管会话「${cleanName}」回复超时（commandId: ${commandId}）`);
  }

  /**
   * High-level Lead decision turn: writes the verbose sensor brief to a sidecar file,
   * sends a clean executive prompt into the live session, and reads the machine decision
   * back from a sidecar JSON receipt so the conversation stays 100% human & director-like.
   */
  async function runLeadDecision({
    title = '例行巡检',
    fullPrompt = '',
    sensorHeadline = '',
    timeoutMs = 420_000,
  } = {}) {
    let exchangeDir;
    let ephemeralDir = false;
    if (tempDir) {
      await fs.mkdir(tempDir, { recursive: true, mode: 0o700 });
      const st = await fs.lstat(tempDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Lead 交换目录不能为符号链接或非目录：${tempDir}`);
      }
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw new Error(`Lead 交换目录属主不匹配当前用户：${tempDir}`);
      }
      if ((st.mode & 0o077) !== 0) {
        await fs.chmod(tempDir, 0o700);
      }
      exchangeDir = tempDir;
    } else {
      exchangeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-lead-'));
      ephemeralDir = true;
    }
    const token = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;
    const briefFile = path.join(exchangeDir, `brief-${token}.md`);
    const decisionFile = path.join(exchangeDir, `decision-${token}.json`);
    const briefContent = [
      String(fullPrompt || '').trim(),
      '',
      '---',
      '## 后台回执与对话要求（仅供你执行，勿复述到对话中）',
      `1. 请将结构化决策 JSON 静默写入文件：\`${decisionFile}\``,
      '   字段：action("explore"|"escalate"|"skip"), topic, executiveSummary(<=120字纯中文人话结论), decisionNeeded(需老板拍板的具体问题，无则留空""), hypothesis, falsifier, editableSurface, workerBrief(精干限时可落盘), criticChecklist(3-5条硬指标string[]), escalationOutcome("MAJOR_DISCONFIRMATION"|"HARD_BLOCKER"|""), reason',
      `2. 对话回复完全面向老板，像真实${cleanDirectorTitle}那样干净克制地汇报（全文严格 <= 12 行）：`,
      '   - 首句直接加粗给出核心结论；',
      '   - 最多 3 条业务人话要点（把英文内部代码、切片键、指标代号翻译成直观中文）；',
      '   - 最后一行明确写「需要你拍板：…」或「你无需操作，我将继续推进…」；',
      '   - 严禁输出 JSON 代码块、字段名、命令行日志或大段磁盘路径墙。',
      '',
    ].join('\n');
    await fs.writeFile(briefFile, briefContent, { mode: 0o600, encoding: 'utf8' });

    const timeLabel = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(now()));

    const prompt = buildDirectorTurnPrompt({
      title,
      briefFile,
      sensorHeadline,
      timeLabel,
    });

    try {
      const res = await runTurn({
        prompt,
        timeoutMs,
        expectJson: true,
        decisionFile,
        commandPrefix: 'mission-lead',
      });
      return res;
    } finally {
      await fs.rm(decisionFile, { force: true }).catch(() => {});
      await fs.rm(briefFile, { force: true }).catch(() => {});
      if (ephemeralDir) await fs.rm(exchangeDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function postDebrief(record, { timeoutMs = 120_000 } = {}) {
    if (!record || !Array.isArray(record.rounds) || record.rounds.length === 0) return null;
    const hasCritic = Boolean(record.providers?.critic?.requested);
    const lastRound = record.rounds.at(-1);
    const lastCriticRan = Boolean(
      lastRound?.critic && (lastRound.critic.invoked === true || lastRound.critic.realizedProvider || lastRound.critic.error),
    );
    const meta = resolveOutcomeMeta(record);
    const failedChecks = (lastRound?.critic?.checklistResults || [])
      .filter((c) => c.status === 'FAIL')
      .map((c) => `${c.item}（${c.note || '未通过'}）`)
      .slice(0, 3);
    const reviewLine = lastCriticRan
      ? `- 异构审稿人裁决：${lastRound?.critic?.verdict || '未进入审稿'}${lastRound?.critic?.summary ? `（${sanitizePlainSummary(lastRound.critic.summary, 240)}）` : ''}`
      : (!lastRound?.critic
        ? `- ${hasCritic ? '异构审稿人裁决：未进入审稿' : '确定性门禁：未进入（沙盒执行未完成）'}`
        : (lastRound.critic.verdict === 'REJECT'
          ? `- 确定性门禁：否决（${sanitizePlainSummary(lastRound.critic.summary, 240)}）`
          : (record.criticMode === 'on_survive'
            ? `- 按需异构审稿（on_survive）：免调外部 Critic（${sanitizePlainSummary(lastRound.critic.summary, 180)}）`
            : (record.outcome === 'SURVIVES'
              ? '- 确定性门禁：通过（已关闭外部 Critic）'
              : '- 确定性门禁：已关闭外部 Critic，按沙盒验证结论直判'))));
    const anyCriticRan = record.rounds.some((r) => Boolean(
      r?.critic && (r.critic.invoked === true || r.critic.realizedProvider || r.critic.error),
    ));
    const roundDesc = anyCriticRan ? `共 ${record.rounds.length} 轮互审` : `共 ${record.rounds.length} 轮执行`;
    const lines = [
      `【团队实验交卷 · ${record.leadPlan?.topic || record.title}】`,
      `- 沙盒研究员结论：${sanitizePlainSummary(lastRound?.worker?.parsed?.summary || lastRound?.worker?.error || '—', 320)}`,
      reviewLine,
      ...(failedChecks.length ? [`- 审稿未通过项：${failedChecks.join('；')}`] : []),
      `- 终态判定：${meta.label}（${roundDesc}，${record.escalation?.escalated ? '已推老板 Inbox 拍板' : '已静默入账'}）`,
      ...(record.page?.url ? [`- 完整简报页：${record.page.url}`] : []),
      '',
      `请以${cleanDirectorTitle}的口吻给老板写一段简短复盘（严格 4～6 行、全说人话、不贴 JSON 或命令行报错）：① 一句话交代结果；② 成立/证伪/遇阻的真正业务根因；③ 下一轮的具体改进方案及是否需要老板拍板。`,
    ];
    try {
      return await runTurn({
        prompt: lines.join('\n'),
        timeoutMs,
        expectJson: false,
        commandPrefix: 'mission-debrief',
      });
    } catch {
      return null;
    }
  }

  async function updateCheckpoint(record) {
    try {
      const { sessions, live } = await findLiveSession();
      if (!live?.agent?.id) return false;
      const target = sessionTarget(sessions, cleanName, { allowAgy: true });
      const hasCritic = Boolean(record.providers?.critic?.requested);
      const meta = resolveOutcomeMeta(record);
      const lastRound = Array.isArray(record.rounds) ? record.rounds.at(-1) : null;
      const lastCriticRan = Boolean(
        lastRound?.critic && (lastRound.critic.invoked === true || lastRound.critic.realizedProvider || lastRound.critic.error),
      );
      const cleanHeadline = sanitizePlainSummary(
        record.leadPlan?.executiveSummary || record.summary || record.leadPlan?.executiveBrief || '',
        180,
      );
      const topic = record.leadPlan?.topic || record.title;
      const text = [
        `[${record.outcome}] ${topic}`,
        cleanHeadline,
      ].filter(Boolean).join(' · ').slice(0, 400);

      const decisionNeeded = sanitizePlainSummary(record.leadPlan?.decisionNeeded || '', 300);
      const needsUser = decisionNeeded || (record.escalation?.escalated ? cleanHeadline : '');
      const verified = lastCriticRan && lastRound?.critic?.summary
        ? `冷启动审稿 ${lastRound.critic.verdict}：${sanitizePlainSummary(lastRound.critic.summary, 220)}`
        : (!lastCriticRan && lastRound?.critic?.verdict === 'REJECT' && lastRound.critic.summary
          ? `确定性门禁否决：${sanitizePlainSummary(lastRound.critic.summary, 220)}`
          : (!lastCriticRan && lastRound?.critic?.verdict === 'SKIPPED' && record.outcome === 'SURVIVES' && lastRound?.worker?.parsed?.summary
            ? `确定性门禁通过：${sanitizePlainSummary(lastRound.worker.parsed.summary, 220)}`
            : ''));
      const next = sanitizePlainSummary(
        lastRound?.worker?.parsed?.nextTest
          || (record.failureClass === 'timeout' ? '已识别单轮超时，下轮将收紧为最小证伪路径重跑' : ''),
        220,
      );
      const evidence = [];
      if (record.page?.url && /^(?:https:\/\/|\/pages\/)/u.test(record.page.url)) {
        evidence.push({
          label: sanitizePlainSummary(record.page.title || record.title, 120) || '任务简报',
          url: record.page.url,
        });
      }

      const progress = {
        goal: sanitizePlainSummary(record.title, 160),
        current: `${meta.label}${cleanHeadline ? `：${cleanHeadline}` : ''}`,
        ...(verified ? { verified } : {}),
        ...(next ? { next } : {}),
        ...(needsUser ? { needsUser } : {}),
        ...(evidence.length ? { evidence } : {}),
      };

      await request(connection, `/api/sessions/${encodeURIComponent(cleanName)}/checkpoint`, 'PUT', {
        text,
        threadId: target.threadId,
        progress,
      });
      return true;
    } catch {
      return false;
    }
  }

  return {
    sessionName: cleanName,
    runTurn,
    runLeadDecision,
    postDebrief,
    updateCheckpoint,
  };
}
