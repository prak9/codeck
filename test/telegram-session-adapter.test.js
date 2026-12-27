import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramSessionAdapter } from '../src/telegram-session-adapter.js';

for (const provider of ['codex', 'claude', 'qodercli', 'agy']) test(`${provider} uses existing session commands and never creates a model thread`, async () => {
  const calls = [];
  const target = { provider, threadId: 'thread', tmuxSession: 'work' };
  const adapter = createTelegramSessionAdapter({ connection: {},
    list: async () => [{ name: 'work', agent: { kind: provider, id: 'thread' } }],
    read: async () => ({ thread: { turns: [] } }), pendingRequests: () => [],
    rpc: async (_config, request) => { calls.push(request); return {}; },
  });
  await adapter.act('send', target, { text: 'hello', commandId: 'telegram-123' });
  await adapter.act('stop', target, { commandId: 'telegram-124' });
  assert.deepEqual(calls.map(c => c.type), ['sendSessionMessage', 'interruptSession']);
  assert.equal(calls[0].threadId, 'thread'); assert.equal(calls[1].scope, 'foreground');
  await assert.rejects(adapter.act('send', { ...target, threadId: 'replaced' }, { text: 'wrong' }), /变化/);
  assert.equal(calls.length, 2);
});

test('native question answers and approvals require the matching live request', async () => {
  let question = { id: 'q1', question: '选择？', options: [{ label: '继续' }] };
  const requests = [], calls = [];
  const target = { provider: 'qodercli', threadId: 't', tmuxSession: 's' };
  const adapter = createTelegramSessionAdapter({ connection: {},
    list: async () => [{ name: 's', agent: { kind: 'qodercli', id: 't', question } }],
    read: async () => ({ thread: { turns: [] } }), pendingRequests: () => requests,
    rpc: async (_c, request, options) => { calls.push({ request, options }); },
  });
  const live = (await adapter.read(target)).interactions[0];
  await adapter.act('answer', target, { ...live, answer: '继续' });
  assert.equal(calls[0].request.questionId, 'q1'); assert.equal(calls[0].options.subscribe, true);
  question = { ...question, id: 'q2' };
  await assert.rejects(adapter.act('answer', target, { ...live, answer: '继续' }), /过期/);
  requests.push({ provider: 'qodercli', request: { id: 12, method: 'item/commandExecution/requestApproval', params: { threadId: 't' } } });
  await adapter.act('approve', target, { id: 12, decision: 'decline' });
  assert.equal(calls.at(-1).request.decision, 'decline');
  requests.length = 0;
  await assert.rejects(adapter.act('approve', target, { id: 12, decision: 'accept' }), /过期/);
});

test('workstation and Telegram identify the same live question without fetching history; a recreated session cannot answer it', async () => {
  const request = { id: 7, method: 'item/tool/requestUserInput', params: { threadId: 'thread',
    questions: [{ id: 'unit', question: '使用哪一种口径？', options: [{ label: '季度' }] }] } };
  const session = { name: 'research', createdAt: 5, agent: { id: 'thread', kind: 'codex' } };
  const target = { tmuxSession: 'research', threadId: 'thread', provider: 'codex' };
  const calls = [];
  const adapter = createTelegramSessionAdapter({ connection: {}, list: async () => [session], read: async () => { throw Error('history read'); },
    pendingRequests: () => [{ provider: 'codex', request }], rpc: async (_, message) => calls.push(message) });
  const [pending] = await adapter.pending();
  assert.equal(pending.label, '使用哪一种口径？');
  assert.deepEqual(pending.options, ['季度']);
  await adapter.act('answer', target, { ...pending, answer: '季度' });
  assert.deepEqual(calls[0].answers, { unit: ['季度'] });
  session.createdAt = 6;
  await assert.rejects(adapter.act('answer', target, { ...pending, answer: '季度' }), /变化|过期/);
  assert.equal(calls.length, 1);
});

test('AGY snapshots normalize tail turn status from live tmux status and expose native questions', async () => {
  const session = {
    name: 'quant-lead', createdAt: 100, status: 'working',
    agent: { kind: 'agy', id: 'uuid-1', question: { id: 'q-agy', prompt: '批准方案？', options: ['同意', '拒绝'] } },
  };
  const target = { provider: 'agy', threadId: 'uuid-1', tmuxSession: 'quant-lead', createdAt: 100 };
  const rawTurns = [
    { id: '1', items: [{ id: 'agy-step-1', type: 'userMessage', content: [{ type: 'text', text: '旧问题' }] }, { id: 'agy-step-2', type: 'agentMessage', text: '旧回答' }] },
    { id: '3', items: [{ id: 'agy-step-3', type: 'userMessage', content: [{ type: 'text', text: '新问题' }] }, { id: 'agy-step-4', type: 'agentMessage', text: '中间输出' }] },
  ];
  const adapter = createTelegramSessionAdapter({
    connection: {},
    list: async () => [session],
    read: async () => ({ thread: { id: 'uuid-1', turns: rawTurns } }),
    pendingRequests: () => [],
    rpc: async () => ({}),
  });

  const whileWorking = await adapter.read(target);
  assert.equal(whileWorking.thread.tmux.status, 'working');
  assert.equal(whileWorking.thread.turns[0].status, 'completed');
  assert.equal(whileWorking.thread.turns[1].status, 'inProgress');
  assert.equal(whileWorking.interactions.length, 1);
  assert.equal(whileWorking.interactions[0].id, 'q-agy');

  const pending = await adapter.pending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].target.provider, 'agy');

  session.status = 'done';
  delete session.agent.question;
  const afterDone = await adapter.read(target);
  assert.equal(afterDone.thread.tmux.status, 'done');
  assert.equal(afterDone.thread.turns[1].status, 'completed');

  // Empty AGY tail turn older than 15s grace window when session is idle must finalize as completed
  const staleTurn = { id: '4', createdAt: Date.now() - 30_000, items: [{ id: 'u4', type: 'userMessage', content: [{ type: 'text', text: '被取消' }] }] };
  const freshTurn = { id: '5', createdAt: Date.now() - 2_000, items: [{ id: 'u5', type: 'userMessage', content: [{ type: 'text', text: '刚发送' }] }] };
  const adapterStale = createTelegramSessionAdapter({
    connection: {},
    list: async () => [{ ...session, status: 'done' }],
    read: async () => ({ thread: { id: 'uuid-1', turns: [staleTurn] } }),
    pendingRequests: () => [],
    rpc: async () => ({}),
  });
  assert.equal((await adapterStale.read(target)).thread.turns[0].status, 'completed');
  const adapterFresh = createTelegramSessionAdapter({
    connection: {},
    list: async () => [{ ...session, status: 'done' }],
    read: async () => ({ thread: { id: 'uuid-1', turns: [freshTurn] } }),
    pendingRequests: () => [],
    rpc: async () => ({}),
  });
  assert.equal((await adapterFresh.read(target)).thread.turns[0].status, 'inProgress');

  // Reconcile DB-provided statuses with live tmux state:
  // 1) interim DB 'completed' while tmux is still working -> 'inProgress' (never prematurely fire Telegram)
  // 2) stale DB 'inProgress' once tmux is done past grace -> 'completed' (never hang Telegram for 180s)
  const dbCompletedWhileWorking = createTelegramSessionAdapter({
    connection: {},
    list: async () => [{ ...session, status: 'working' }],
    read: async () => ({ thread: { id: 'uuid-1', turns: [{ id: '6', status: 'completed', items: [{ id: 'a6', type: 'agentMessage', text: '先查一下' }] }] } }),
    pendingRequests: () => [],
    rpc: async () => ({}),
  });
  assert.equal((await dbCompletedWhileWorking.read(target)).thread.turns[0].status, 'inProgress');

  const dbInProgressWhileIdle = createTelegramSessionAdapter({
    connection: {},
    list: async () => [{ ...session, status: 'done' }],
    read: async () => ({ thread: { id: 'uuid-1', turns: [{ ...staleTurn, status: 'inProgress' }] } }),
    pendingRequests: () => [],
    rpc: async () => ({}),
  });
  assert.equal((await dbInProgressWhileIdle.read(target)).thread.turns[0].status, 'completed');

  // 3) live working session overrides transient failed/interrupted DB status so mid-turn retries never drop final replies
  const dbFailedWhileWorking = createTelegramSessionAdapter({
    connection: {},
    list: async () => [{ ...session, status: 'working' }],
    read: async () => ({ thread: { id: 'uuid-1', turns: [{ id: '7', status: 'failed', items: [{ id: 'u7', type: 'userMessage', content: [{ type: 'text', text: '重试中' }] }] }] } }),
    pendingRequests: () => [],
    rpc: async () => ({}),
  });
  assert.equal((await dbFailedWhileWorking.read(target)).thread.turns[0].status, 'inProgress');

  // 4) once idle, terminal failed/interrupted status is preserved
  const dbFailedWhileIdle = createTelegramSessionAdapter({
    connection: {},
    list: async () => [{ ...session, status: 'done' }],
    read: async () => ({ thread: { id: 'uuid-1', turns: [{ id: '7', status: 'failed', items: [{ id: 'u7', type: 'userMessage', content: [{ type: 'text', text: '失败了' }] }] }] } }),
    pendingRequests: () => [],
    rpc: async () => ({}),
  });
  assert.equal((await dbFailedWhileIdle.read(target)).thread.turns[0].status, 'failed');
});
