import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clientRequest } from './codeck-client.js';
import { sessionRpc } from './session-rpc.js';
import { sessionTarget } from './telegram-sessions.js';
import { extractStructuredJson } from './mission-loop.js';

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractLatestAgentReply(thread) {
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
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
  if (state === 'working' || state === 'background') return true;
  if (session?.hasRunningProcess) return true;
  if (session?.agent?.commandMenu) return true;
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
  const lines = [
    `【${timeLabel || '例行巡检'} · ${title}】`,
    ...(sensorHeadline ? [`速览：${sensorHeadline}`] : []),
    `详细简报与后台回执路径已整理到 ${briefFile}，请你查阅后直接用自然的主管口吻跟我汇报当前判断、派工决定或下一步计划（对话里不要出现 JSON、代码字段或原始日志墙）。`,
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
  tempDir = path.join(os.tmpdir(), 'codeck-lead-exchange'),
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
    let beforeTurns = 0;
    try {
      const opened = await rpc(connection, { type: 'openThread', ...target, readOnly: true });
      beforeTurns = (opened?.thread?.turns || []).length;
    } catch {}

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
        const turns = thread.turns || [];
        if (turns.length > beforeTurns) {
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
      return {
        output: lastText,
        humanBrief: stripJsonCodeBlocks(lastText) || lastText,
        structured: fileDecision || (expectJson ? extractStructuredJson(lastText) : null),
        provider: target.provider,
        threadId: target.threadId,
        turnId: lastTurnId,
        commandId,
      };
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
    await fs.mkdir(tempDir, { recursive: true, mode: 0o700 });
    const token = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;
    const briefFile = path.join(tempDir, `brief-${token}.md`);
    const decisionFile = path.join(tempDir, `decision-${token}.json`);
    const briefContent = [
      String(fullPrompt || '').trim(),
      '',
      '---',
      '## 后台回执与对话要求（仅供你执行，勿复述到对话中）',
      `1. 请将结构化决策 JSON 静默写入文件：\`${decisionFile}\``,
      '   字段：action("explore"|"escalate"|"skip"), topic, hypothesis, falsifier, editableSurface, workerBrief, criticChecklist(string[]), escalationOutcome("MAJOR_DISCONFIRMATION"|"HARD_BLOCKER"|""), reason',
      `2. 对话回复完全面向老板，像真实${cleanDirectorTitle}那样自然、简洁地汇报（结论先行、说人话、讲判断与下一步），严禁在对话里输出任何 JSON 代码块、字段名或长日志堆砌。`,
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
    }
  }

  async function postDebrief(record, { timeoutMs = 120_000 } = {}) {
    if (!record || !Array.isArray(record.rounds) || record.rounds.length === 0) return null;
    const lastRound = record.rounds.at(-1);
    const lines = [
      `【团队实验交卷 · ${record.leadPlan?.topic || record.title}】`,
      `- 沙盒研究员（${record.providers?.worker?.realized || record.providers?.worker?.requested}）结果：${lastRound?.worker?.parsed?.summary || lastRound?.worker?.error || '—'}`,
      `- 异构审稿人（${record.providers?.critic?.realized || record.providers?.critic?.requested}）裁决：${lastRound?.critic?.verdict || '—'}（${lastRound?.critic?.summary || '—'}）`,
      `- 终态判定：${record.outcome}（共 ${record.rounds.length} 轮互审，${record.escalation?.escalated ? '已推老板 Inbox 拍板' : '已静默入账'}）`,
      ...(record.page?.url ? [`- 完整实验报告：${record.page.url}`] : []),
      '',
      `请以${cleanDirectorTitle}的口吻，给老板写一段简短复盘（3～5 句、不要贴 JSON）：这次假设为什么成立或被证伪、审稿人抓到了什么关键点、以及你对下一轮方向的调整。`,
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
      const headline = (record.leadPlan?.executiveBrief || record.summary || '')
        .replace(/\s+/gu, ' ')
        .trim();
      const text = [
        `[${record.outcome}] ${record.leadPlan?.topic || record.title}`,
        headline,
        record.page?.url ? `Page: ${record.page.url}` : '',
        record.inbox?.id ? `Inbox: ${record.inbox.id}` : '',
      ].filter(Boolean).join(' · ').slice(0, 900);
      await request(connection, `/api/sessions/${encodeURIComponent(cleanName)}/checkpoint`, 'PUT', {
        text,
        threadId: target.threadId,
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
