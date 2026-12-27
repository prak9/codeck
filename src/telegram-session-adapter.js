import { sessionTarget } from './telegram-sessions.js';
import { sessionRpc } from './session-rpc.js';
import { isTelegramProvider } from './provider-registry.js';

const isPendingThreadId = (id) => typeof id === 'string' && id.startsWith('tmux:');

function normalizeTelegramThread(thread, session, provider) {
  if (!thread || !session) return thread;
  const tmux = thread.tmux || {
    name: session.name,
    status: session.status,
    question: session.agent?.question || null,
    available: true,
  };
  if (provider !== 'agy' || !Array.isArray(thread.turns)) {
    return thread.tmux ? thread : { ...thread, tmux };
  }
  const active = session.status === 'working' || session.status === 'background';
  const nowMs = Date.now();
  const turns = thread.turns.map((turn, index) => {
    if (index < thread.turns.length - 1) {
      return turn?.status ? turn : { ...turn, status: 'completed' };
    }
    if (turn?.status === 'failed' || turn?.status === 'errored' || turn?.status === 'interrupted') {
      return turn;
    }
    if (active) return { ...turn, status: 'inProgress' };
    if (turn?.status === 'completed') return turn;
    const hasReplyOrError = Array.isArray(turn?.items)
      && turn.items.some((item) => item?.type === 'agentMessage' || item?.type === 'agentError');
    const withinGrace = Number.isFinite(turn?.createdAt) && (nowMs - turn.createdAt) < 15_000;
    return (!hasReplyOrError && withinGrace)
      ? { ...turn, status: 'inProgress' }
      : { ...turn, status: 'completed' };
  });
  return { ...thread, tmux, turns };
}

export function createTelegramSessionAdapter({ connection, list, read, pendingRequests, create, rpc = sessionRpc }) {
  async function validate(target) {
    const sessions = await list();
    const current = sessionTarget(sessions, target.tmuxSession, { allowAgy: true });
    const session = sessions.find(s => s.name === target.tmuxSession);
    const sameCreated = target.createdAt == null || session?.createdAt === target.createdAt;
    const upgradedAgyPending = target.provider === 'agy' && current.provider === 'agy'
      && isPendingThreadId(target.threadId) && target.createdAt != null && session?.createdAt === target.createdAt;
    if (current.provider !== target.provider
      || (!upgradedAgyPending && current.threadId !== target.threadId)
      || !sameCreated) {
      throw new Error('会话身份已变化');
    }
    return { current, session };
  }
  function interactionsFor(session, requests) {
    const target = { session: session.name, createdAt: session.createdAt, provider: session.agent.kind, threadId: session.agent.id };
    const interactions = [];

    const q = session?.agent?.question;
    if (q) {
      const label = q.prompt || q.question || '请选择';
      const options = (q.options || []).map(o => typeof o === 'string' ? o : o.label || o.text);
      interactions.push({ kind: 'question', id: q.id, native: true, label, options,
        text: `${label}\n${options.join('\n')}\n直接回复此消息：/answer 选项文字` });
    }
    for (const { provider, request } of requests) {
      if (provider !== target.provider || request.params?.threadId !== target.threadId) continue;
      if (/requestApproval$|^(execCommandApproval|applyPatchApproval)$/.test(request.method)) {
        interactions.push({ kind: 'approval', id: request.id, label: request.params?.reason || request.params?.command || 'Agent 请求权限审批',
          text: `${request.params?.reason || request.params?.command || 'Agent 请求权限审批'}\n直接回复此消息：/approve 同意，/deny 拒绝。` });
      } else if (request.method === 'item/tool/requestUserInput') {
        const questions = request.params?.questions || [];
        interactions.push({ kind: 'question', id: request.id, native: false, label: questions.map(q => q.question).join('\n'),
          options: questions.length === 1 ? (questions[0].options || []).map(o => o.label) : [],
          questionId: questions.length === 1 ? questions[0].id : null,
          text: `${questions.map(q => `${q.question}\n${(q.options || []).map(o => o.label).join(' / ')}`).join('\n')}\n${questions.length === 1 ? '直接回复此消息：/answer 答案' : '多项问题请在网页回答。'}` });
      }
    }
    return interactions.map(item => ({ ...item, target, actionable: item.kind === 'approval' || Boolean(item.native || item.questionId),
      key: JSON.stringify([target.session, target.createdAt, target.provider, target.threadId, item.kind, Boolean(item.native), item.id]),
    }));
  }
  async function snapshot(target) {
    const { current, session } = await validate(target);
    const value = await read(current);
    const liveSession = (await list()).find(s => s.name === current.tmuxSession && s.agent?.kind === current.provider && s.agent?.id === current.threadId) || session;
    const thread = normalizeTelegramThread(value?.thread, liveSession, current.provider);
    return { ...value, ...(thread ? { thread } : {}), interactions: liveSession ? interactionsFor(liveSession, pendingRequests()) : [] };
  }
  return { list, read: snapshot,
    async pending() {
      const requests = pendingRequests();
      return (await list()).filter(s => isTelegramProvider(s.agent?.kind) && s.agent.id)
        .flatMap(s => interactionsFor(s, requests));
    },
    async create(task) {
      if (!create) throw new Error('当前服务不支持新建任务');
      if ((await list()).some(s => s.name === task.name)) throw Object.assign(new Error('会话名已存在，不会重复创建或覆盖'), { notStarted: true });
      return create(task);
    },
    async act(kind, target, args) {
      const { current } = await validate(target);
      if (kind === 'send') return rpc(connection, { type: 'sendSessionMessage', ...current, text: args.text, commandId: args.commandId });
      if (kind === 'stop') return rpc(connection, { type: 'interruptSession', ...current, scope: 'foreground', commandId: args.commandId });
      const session = (await list()).find(s => s.name === current.tmuxSession && s.agent?.kind === current.provider && s.agent?.id === current.threadId);
      const live = session && interactionsFor(session, pendingRequests()).find(i => i.kind === (kind === 'approve' ? 'approval' : 'question')
        && String(i.id) === String(args.id) && (args.key == null || i.key === args.key));
      if (!live) throw new Error('询问已过期，不会回答另一个请求');
      if (kind === 'approve') return rpc(connection, { type: 'resolveApproval', ...current, requestId: live.id, decision: args.decision });
      if (kind !== 'answer') throw new Error('未知操作');
      if (live.native) return rpc(connection, { type: 'answerSessionQuestion', ...current, questionId: live.id, answer: args.answer }, { subscribe: true });
      if (!live.questionId) throw new Error('多项问题请在网页回答');
      return rpc(connection, { type: 'resolveInteraction', ...current, requestId: live.id, answers: { [live.questionId]: [args.answer] } });
    },
  };
}
