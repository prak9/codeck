import crypto from 'node:crypto';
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

/**
 * Run a Lead prompt inside a persistent live Codeck tmux Agent session (e.g. `quant-lead`),
 * so the owner can open that session in Web/Remote/iOS and see the Lead's complete thinking,
 * planning, and post-experiment debriefs as a continuous conversation.
 */
export function createSessionLeadRunner({
  connection,
  sessionName,
  request = clientRequest,
  rpc = sessionRpc,
  sleep = defaultSleep,
  pollIntervalMs = 5_000,
  initialWaitMs = 5_000,
  now = () => Date.now(),
} = {}) {
  const cleanName = String(sessionName || '').trim();
  if (!cleanName) throw new Error('sessionName 不能为空');

  async function findLiveSession() {
    const res = await request(connection, '/api/sessions');
    const sessions = res?.sessions || [];
    const live = sessions.find((s) => s.name === cleanName) || null;
    return { sessions, live };
  }

  async function runTurn({ prompt, timeoutMs = 420_000, expectJson = false, commandPrefix = 'mission-lead' } = {}) {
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
          if (reply.text) lastText = reply.text;
          if (!busy && reply.text) {
            const hasValidJson = !expectJson || Boolean(extractStructuredJson(reply.text));
            if (['completed', 'failed', 'errored', 'interrupted'].includes(reply.status) && hasValidJson) {
              return { output: reply.text, provider: target.provider, threadId: target.threadId, turnId: reply.turnId, commandId };
            }
            idleStable += 1;
            if (idleStable >= 2) {
              return { output: reply.text, provider: target.provider, threadId: target.threadId, turnId: reply.turnId, commandId };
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
      return { output: lastText, provider: target.provider, threadId: target.threadId, turnId: null, commandId };
    }
    throw new Error(`等待主管会话「${cleanName}」回复超时（commandId: ${commandId}）`);
  }

  async function postDebrief(record, { timeoutMs = 120_000 } = {}) {
    if (!record || !Array.isArray(record.rounds) || record.rounds.length === 0) return null;
    const lastRound = record.rounds.at(-1);
    const lines = [
      `【沙盒实验与异构 Critic 盲审回执 · ${record.id}】`,
      `- 选题：${record.leadPlan?.topic || record.title}`,
      `- 最终终态：${record.outcome}（共 ${record.rounds.length} 轮互审，${record.escalation?.escalated ? '已升级 Inbox' : '静默归档'}）`,
      `- Worker（${record.providers?.worker?.realized || record.providers?.worker?.requested}）：${lastRound?.worker?.parsed?.summary || lastRound?.worker?.error || '—'}`,
      `- Cold-Start Critic（${record.providers?.critic?.realized || record.providers?.critic?.requested}）：${lastRound?.critic?.verdict || '—'} — ${lastRound?.critic?.summary || '—'}`,
      ...(record.page?.url ? [`- 报告页：${record.page.url}`] : []),
      ...(record.inbox?.id ? [`- Inbox 拍板卡：${record.inbox.id}`] : []),
      '',
      '请用 3 句以内简短确认已收悉本轮结果，并记下对下一轮立题最关键的 1 条教训（无需再执行任何工具或脚本）。',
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
      const text = [
        `[${record.outcome}] ${record.leadPlan?.topic || record.title}`,
        record.summary || '',
        record.page?.url ? `Page: ${record.page.url}` : '',
        record.inbox?.id ? `Inbox: ${record.inbox.id}` : '',
      ].filter(Boolean).join(' · ').slice(0, 1200);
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
    postDebrief,
    updateCheckpoint,
  };
}
