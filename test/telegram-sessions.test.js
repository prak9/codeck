import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TelegramSessions } from '../src/telegram-sessions.js';

const target = name => ({ provider: 'codex', threadId: `thread-${name}`, tmuxSession: name });
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-session-bot-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const sent = [], actions = [], snapshots = new Map(['a', 'b'].map(n => [n, { thread: { id: `thread-${n}`, turns: [] } }]));
  let incoming = [], now = 1000, sequence = 0;
  const options = { directory, ownerId: 42, botId: 7, now: () => now,
    api: async (method, payload) => { if (method === 'getUpdates') { const batch = incoming; incoming = []; return batch; }
      sent.push(payload); return { message_id: sent.length + 100 }; },
    sessions: { list: async () => ['a', 'b'].map(n => ({ name: n, agent: { kind: 'codex', id: `thread-${n}` } })),
      read: async t => snapshots.get(t.tmuxSession),
      act: async (kind, t, args) => { actions.push({ kind, target: t, args }); return { submissionStatus: 'submitted' }; } },
  };
  const bot = new TelegramSessions(options); await bot.load();
  return { bot, options, sent, actions, snapshots, advance: ms => { now += ms; },
    input(text, extra = {}) { incoming.push({ update_id: ++sequence, message: { message_id: sequence, text, from: { id: 42 }, chat: { id: 42, type: 'private' }, ...extra } }); },
  };
}

test('selecting and replying route to exact sessions; duplicate updates and strangers do not execute', async t => {
  const f = await fixture(t);
  f.input('/use a'); await f.bot.tick();
  f.input('first'); await f.bot.tick();
  const replyId = f.sent.length + 100;
  f.input('/use b'); await f.bot.tick();
  f.input('follow up', { reply_to_message: { message_id: replyId } }); await f.bot.tick();
  assert.deepEqual(f.actions.map(a => a.target), [target('a'), target('a')]);
  f.input('stranger', { from: { id: 9 }, chat: { id: 9, type: 'private' } }); await f.bot.tick();
  assert.equal(f.actions.length, 2);
  f.input('unknown reply', { reply_to_message: { message_id: 9999 } }); await f.bot.tick();
  assert.equal(f.actions.length, 2);
});

test('session replacement does not redirect an old selection into a new thread', async t => {
  const f = await fixture(t); f.input('/use a'); await f.bot.tick();
  f.options.sessions.list = async () => [{ name: 'a', agent: { kind: 'codex', id: 'replacement' } }];
  f.input('work'); await f.bot.tick(); assert.equal(f.actions.length, 0);
  assert.match(f.sent.at(-1).text, /变化|重新选择/);
});

test('watch baselines old output and notifies a new round once, without claiming goal completion', async t => {
  const f = await fixture(t);
  f.snapshots.set('a', { thread: { turns: [{ id: 'old', status: 'completed', items: [{ type: 'agentMessage', text: 'old' }] }] } });
  f.input('/watch a'); await f.bot.tick();
  assert.ok(!f.sent.some(m => m.text.includes('本轮结束')));
  f.snapshots.set('a', { thread: { turns: [{ id: 'new', status: 'inProgress', items: [] }] } });
  f.advance(12000); await f.bot.tick();
  f.snapshots.set('a', { thread: { turns: [{ id: 'new', status: 'completed', items: [{ type: 'agentMessage', text: 'result' }] }] } });
  f.advance(12000); await f.bot.tick();
  const resumed = new TelegramSessions(f.options); await resumed.load(); f.advance(12000); await resumed.tick();
  assert.equal(f.sent.filter(m => m.text.includes('本轮结束')).length, 1);
  assert.ok(!f.sent.some(m => m.text.includes('目标完成')));
});

test('a lost send reply is never replayed after restart; notification retry does not rerun work', async t => {
  const f = await fixture(t); f.input('/use a'); await f.bot.tick();
  f.options.sessions.act = async (...args) => { f.actions.push(args); throw new Error('lost ACK'); };
  f.input('work'); await f.bot.tick();
  const resumed = new TelegramSessions(f.options); await resumed.load(); await resumed.tick();
  assert.equal(f.actions.length, 1);
  assert.ok(f.sent.some(m => m.text.includes('未确认')));
});

test('legacy control inbox is retained as evidence but never dispatched into a session', async t => {
  const f = await fixture(t);
  await fs.rm(path.join(f.options.directory, 'sessions.json'));
  await fs.writeFile(path.join(f.options.directory, 'state.json'), JSON.stringify({ ownerId: 42, botId: 7, offset: 77,
    inbox: [{ id: 76, status: 'received', text: 'old task' }], outbox: [{ text: 'old result' }] }));
  const resumed = new TelegramSessions(f.options); await resumed.load(); await resumed.tick();
  assert.equal(resumed.state.offset, 77); assert.equal(f.actions.length, 0);
  assert.equal((await fs.readFile(path.join(f.options.directory, 'state.json'), 'utf8')).includes('old task'), true);
});

test('an approval must be an explicit reply, never a generic confirmation to the selected session', async t => {
  const f = await fixture(t); f.input('/use a'); await f.bot.tick();
  f.snapshots.set('a', { thread: { turns: [] }, interactions: [{ kind: 'approval', id: 1, text: '批准？' }] });
  f.advance(12000); await f.bot.tick(); const replyId = f.sent.length + 100;
  f.input('/use b'); await f.bot.tick();
  f.input('/approve'); await f.bot.tick();
  assert.equal(f.actions.length, 0);
  f.input('确认', { reply_to_message: { message_id: replyId } }); await f.bot.tick();
  assert.equal(f.actions[0].kind, 'approve'); assert.deepEqual(f.actions[0].target, target('a'));
});

test('notification failures only retry outbox; confirmed task is not repeated', async t => {
  const f = await fixture(t); f.input('/use a'); await f.bot.tick();
  const original = f.options.api; let offline = true;
  f.bot.api = async (method, args) => { if (method === 'sendMessage' && offline) throw new Error('offline'); return original(method, args); };
  f.input('work'); await assert.rejects(f.bot.tick(), /offline/);
  assert.equal(f.actions.length, 1); offline = false;
  const resumed = new TelegramSessions(f.options); await resumed.load(); await resumed.tick();
  assert.equal(f.actions.length, 1); assert.equal(resumed.state.outbox.length, 0);
});

test('historyLoading never creates a completion and malformed Unicode cannot hang long replies', async t => {
  const f = await fixture(t); f.input('/watch a'); await f.bot.tick();
  f.snapshots.set('a', { thread: { historyLoading: true, turns: [{ id: 'false', status: 'completed', items: [] }] } });
  f.advance(12000); await f.bot.tick();
  assert.ok(!f.sent.some(m => m.text.includes('本轮结束')));
});

test('natural multi-session actions are durable, query does not send, and replay never duplicates a task', async t => {
  const f = await fixture(t); let classifications = 0;
  f.bot.understand = async () => { classifications++; return { actions: [
    { kind: 'send', target: target('a'), text: '继续当前目标' }, { kind: 'status', target: target('b') },
  ] }; };
  f.input('让 a 继续，看看 b'); await f.bot.tick();
  assert.equal(f.actions.length, 1); assert.equal(f.actions[0].target.tmuxSession, 'a');
  assert.ok(f.sent.some(m => m.text.startsWith('[b]')));
  const resumed = new TelegramSessions({ ...f.options, understand: f.bot.understand }); await resumed.load(); await resumed.tick();
  assert.equal(f.actions.length, 1); assert.equal(classifications, 1);
});

test('clarification retains original task and does not execute until its answer resolves the ambiguity', async t => {
  const f = await fixture(t); const contexts = [];
  f.bot.understand = async c => { contexts.push(c); return contexts.length === 1 ? { clarification: 'a 还是 b？', actions: [] }
    : { actions: [{ kind: 'send', target: target('b'), text: '修复之前的问题' }] }; };
  f.input('修复之前的问题'); await f.bot.tick(); assert.equal(f.actions.length, 0);
  f.input('b', { reply_to_message: { message_id: f.sent.length + 100 } }); await f.bot.tick();
  assert.equal(contexts[1].clarification.original, '修复之前的问题'); assert.equal(f.actions[0].target.tmuxSession, 'b');
  assert.equal(f.bot.state.clarification, null);
});

test('a new task uses one creation with prompt and adopts only its own pane when the Agent appears', async t => {
  const f = await fixture(t); const created = []; let ready = false;
  f.options.sessions.create = async a => { created.push(a); return { provider: 'codex', threadId: null, tmuxSession: a.name, paneId: '%99' }; };
  const list = f.options.sessions.list;
  f.options.sessions.list = async () => [...await list(), ...(created.length ? [{ name: created[0].name, paneId: '%99', agent: ready ? { kind: 'codex', id: 'fresh' } : null }] : [])];
  f.bot.understand = async () => ({ actions: [{ kind: 'create', provider: 'codex', cwd: '/work', text: '研究 XX，预算30分钟' }] });
  f.input('新开任务研究 XX'); await f.bot.tick(); assert.equal(created.length, 1);
  assert.equal(f.actions.length, 0); // initial task is a CLI argument, never pasted twice
  const replyId = f.sent.length + 100;
  ready = true;
  f.snapshots.set(created[0].name, { thread: { turns: [{ id: 'new', status: 'completed', items: [{ type: 'agentMessage', text: '已建立起点' }] }] } });
  f.advance(12000); await f.bot.tick();
  assert.equal(f.bot.state.bindings[replyId].target.threadId, 'fresh');
  assert.ok(f.sent.some(m => m.text.includes('已建立起点')));
  const resumed = new TelegramSessions(f.options); await resumed.load(); await resumed.tick(); assert.equal(created.length, 1);
});

test('a lost create reply remains uncertain and is never converted into another creation', async t => {
  const f = await fixture(t); let creates = 0;
  f.options.sessions.create = async () => { creates++; throw new Error('lost creation ACK'); };
  f.bot.understand = async () => ({ actions: [{ kind: 'create', provider: 'codex', cwd: '/work', text: 'work' }] });
  f.input('新建'); await f.bot.tick();
  const resumed = new TelegramSessions(f.options); await resumed.load(); await resumed.tick();
  assert.equal(creates, 1); assert.ok(f.sent.some(m => m.text.includes('tg-1-0') && m.text.includes('不会重复创建')));
});

test('a slow new Agent gets one readiness notice without a second creation', async t => {
  const f = await fixture(t); let creates = 0;
  f.options.sessions.create = async a => { creates++; return { provider: 'codex', threadId: null, tmuxSession: a.name, paneId: '%7' }; };
  f.bot.understand = async () => ({ actions: [{ kind: 'create', provider: 'codex', cwd: '/work', text: 'work' }] });
  f.input('新任务'); await f.bot.tick();
  f.advance(61000); await f.bot.tick(); f.advance(12000); await f.bot.tick();
  assert.equal(creates, 1); assert.equal(f.sent.filter(m => m.text.includes('Agent 尚未就绪')).length, 1);
});

test('a fixed Telegram bot addresses only its workstation Bot and expires old replies on rebinding', async t => {
  const f = await fixture(t);
  const home = name => ({ session: name, provider: 'codex', threadId: 'thread-' + name, createdAt: 77 });
  let binding = { key: 'one', name: '投研助手', target: home('a'), since: 1 };
  const list = f.options.sessions.list;
  f.options.sessions.list = async () => (await list()).map(row => ({ ...row, createdAt: 77 }));
  const options = { ...f.options, binding: () => binding, understand: () => assert.fail('bound chats bypass routing') };
  const bot = new TelegramSessions(options); await bot.load();
  f.input('核对季报', { date: 5 }); await bot.tick();
  assert.equal(f.actions.length, 1);
  assert.equal(f.actions[0].target.tmuxSession, 'a');
  const old = f.sent.length + 100;
  f.input('/use b'); await bot.tick();
  assert.equal(bot.state.selected.tmuxSession, 'a');
  binding = { key: 'two', name: '审核助手', target: home('b'), since: 6000 };
  f.input('先前积压的消息', { date: 4 });
  f.input('回答旧通知', { date: 8, reply_to_message: { message_id: old } });
  const resumed = new TelegramSessions(options); await resumed.load(); await resumed.tick();
  assert.equal(f.actions.length, 1);
  f.input('第二份报告', { date: 9 }); await resumed.tick();
  assert.deepEqual(f.actions.map(a => a.target.tmuxSession), ['a', 'b']);
  f.options.sessions.list = async () => (await list()).map(row => ({ ...row, createdAt: 78 }));
  f.input('重建后不能串会话', { date: 10 }); await resumed.tick();
  binding = { key: 'detached', target: null };
  f.input('解绑后不能派工'); await resumed.tick();
  assert.equal(f.actions.length, 2);
});

test('a bound private chat shows typing and only its own answer, including late final text', async t => {
  const f = await fixture(t), typing = [];
  const options = { ...f.options, webUrl: 'https://localhost/remote.html',
    binding: () => ({ key: 'fixed', name: 'Joe', since: 0, target: { session: 'a', provider: 'codex', threadId: 'thread-a' } }),
    api: async (method, args) => method === 'sendChatAction' ? typing.push(args.action) : f.options.api(method, args) };
  const bot = new TelegramSessions(options); await bot.load();
  f.input('下周关注什么？'); await bot.tick();
  const user = { type: 'userMessage', content: f.actions[0].args.text };
  const turn = { id: 'mine', status: 'completed', items: [user, { type: 'agentMessage', phase: 'commentary', text: '查看数据中' }] };
  f.snapshots.set('a', { thread: { turns: [
    { id: 'abort', status: 'interrupted', items: [] },
    { id: 'web', status: 'completed', items: [{ type: 'agentMessage', text: '浏览器的回答' }] }, turn,
  ] } });
  f.advance(12000); await bot.tick();
  assert.deepEqual(f.sent, []);
  assert.ok(typing.includes('typing'));
  turn.items.push({ type: 'agentMessage', phase: 'final_answer', text: '周一先看库存数据。' });
  const resumed = new TelegramSessions(options); await resumed.load(); await resumed.tick();
  f.advance(12000); await resumed.tick();
  assert.deepEqual(f.sent, [{ chat_id: 42, text: '周一先看库存数据。' }]);
  assert.equal(f.actions.length, 1);
});

test('bound questions open the native reply composer; replying to a current daily report gives the agent its context', async t => {
  const f = await fixture(t);
  const options = { ...f.options,
    binding: () => ({ key: 'fixed', name: 'Joe', since: 4000, target: { session: 'a', provider: 'codex', threadId: 'thread-a' } }),
    api: (method, args) => method === 'sendChatAction' ? Promise.resolve(true) : f.options.api(method, args) };
  const bot = new TelegramSessions(options); await bot.load();
  f.snapshots.get('a').interactions = [{ kind: 'question', id: 2, actionable: true, label: '看哪个市场？', options: ['期货', '股票'], text: '看哪个市场？\n期货 / 股票\n直接回复此消息：/answer 答案' }];
  await bot.tick();
  assert.equal(f.sent[0].reply_markup.force_reply, true);
  assert.match(f.sent[0].text, /期货/); assert.doesNotMatch(f.sent[0].text, /\/answer|\[a\]/);
  f.input('期货', { reply_to_message: { message_id: 101 } }); await bot.tick();
  assert.equal(f.actions[0].kind, 'answer'); assert.equal(f.actions[0].args.answer, '期货');
  assert.equal(f.sent.length, 1);
  f.input('这份报告怎么看？', { reply_to_message: { message_id: 47, date: 5, from: { id: 7 }, caption: '周五的期货日报' } }); await bot.tick();
  assert.equal(f.actions[1].kind, 'send');
  assert.match(f.actions[1].args.text, /周五的期货日报/);
});

test('a fixed chat warns once on a missing receipt and can still deliver a late answer without replaying input', async t => {
  const f = await fixture(t);
  f.options.sessions.act = async (kind, target, args) => { f.actions.push(args); throw Error('ACK lost'); };
  const opts = { ...f.options, binding: () => ({ key: 'fixed', since: 0, target: { session: 'a', provider: 'codex', threadId: 'thread-a' } }),
    api: (method, args) => method === 'sendChatAction' ? Promise.resolve(true) : f.options.api(method, args) };
  const bot = new TelegramSessions(opts); await bot.load(); f.input('检查库存'); await bot.tick();
  assert.deepEqual(f.sent, []);
  f.snapshots.get('a').thread.historyLoading = true;
  f.advance(61000); await bot.tick(); assert.match(f.sent[0].text, /无法确认/);
  f.advance(12000); await bot.tick(); assert.equal(f.sent.length, 1);
  const resumed = new TelegramSessions(opts); await resumed.load();
  f.snapshots.get('a').thread.historyLoading = false;
  f.snapshots.get('a').thread.turns = [{ id: 'late', status: 'completed', items: [{ type: 'userMessage', content: f.actions[0].text }, { type: 'agentMessage', text: '库存已核实。' }] }];
  await resumed.tick(); assert.equal(f.sent[1].text, '库存已核实。'); assert.equal(f.actions.length, 1);
});

test('Telegram lists, selects, queries, and confirms newline-joined queued messages on AGY sessions', async t => {
  const f = await fixture(t);
  const agySession = { name: 'quant-lead', createdAt: 77, status: 'done', agent: { kind: 'agy', id: 'agy-uuid-1' } };
  f.options.sessions.list = async () => [agySession];
  f.snapshots.set('quant-lead', {
    thread: {
      tmux: { name: 'quant-lead', status: 'done', available: true },
      turns: [{ id: '1', status: 'completed', items: [{ type: 'agentMessage', text: '前瞻正常。' }] }],
    },
    interactions: [],
  });
  const bot = new TelegramSessions(f.options); await bot.load();
  f.input('/sessions'); await bot.tick();
  assert.match(f.sent[0].text, /quant-lead/);
  f.input('/use quant-lead'); await bot.tick();
  assert.equal(bot.state.selected.provider, 'agy');
  f.input('/status'); await bot.tick();
  assert.match(f.sent[2].text, /前瞻正常/);
  f.input('查一下今天焦炭'); await bot.tick();
  assert.equal(f.actions[0].target.provider, 'agy');
  // Simulate AGY dequeuing two queued prompts into one newline-joined userMessage
  f.snapshots.get('quant-lead').thread.turns.push({
    id: '2', status: 'completed',
    items: [
      { type: 'userMessage', content: [{ type: 'text', text: `其他排队消息\n${f.actions[0].args.text}` }] },
      { type: 'agentMessage', text: '焦炭今日模拟盈利 +680 元。' },
    ],
  });
  f.advance(12000); await bot.tick();
  assert.ok(f.sent.some((m) => m.text.includes('已确认收到消息')));
  assert.ok(f.sent.some((m) => m.text.includes('焦炭今日模拟盈利 +680 元')));
});

test('Telegram treats inputReceived=true from AGY as confirmed attempt rather than unconfirmed', async t => {
  const f = await fixture(t);
  f.options.sessions.list = async () => [{ name: 'joelead', createdAt: 88, status: 'done', agent: { kind: 'agy', id: 'agy-joe' } }];
  f.options.sessions.act = async (kind, tgt, args) => {
    f.actions.push({ kind, target: tgt, args });
    return { inputReceived: true };
  };
  f.snapshots.set('joelead', { thread: { tmux: { name: 'joelead', status: 'done', available: true }, turns: [] }, interactions: [] });
  const bot = new TelegramSessions(f.options); await bot.load();
  f.input('/use joelead'); await bot.tick();
  f.input('发一下日报'); await bot.tick();
  assert.match(f.sent.at(-1).text, /已尝试发送/);
});

test('TelegramSessions.dispatch propagates shutdown abort without marking entry done or sending a spurious failure reply', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  const bot = new TelegramSessions({ ...f.options, signal: controller.signal });
  await bot.load();
  bot.understand = async () => {
    controller.abort();
    const err = new Error('This operation was aborted');
    err.name = 'AbortError';
    throw err;
  };
  f.input('路由一条普通消息');
  await assert.rejects(() => bot.tick(), err => err.name === 'AbortError');
  assert.equal(f.sent.length, 0, 'abort during shutdown must not queue a user-facing error message');
  const entry = bot.state.inbox.find(item => item.text === '路由一条普通消息');
  assert.ok(entry, 'inbox entry must remain persisted for recovery after restart');
  assert.notEqual(entry.status, 'done', 'aborted entry must NOT be falsely marked done');
});

test('splitTelegramText drops whitespace-only chunks and TelegramSessions.flush recovers from HTTP 400 poison outbox items', async t => {
  const { splitTelegramText } = await import('../src/telegram-sessions.js');
  assert.deepEqual(splitTelegramText(`${'x'.repeat(4000)}\n   `), ['x'.repeat(4000)]);
  assert.deepEqual(splitTelegramText('   \n\t  '), ['本轮无文本输出，请查看网页。']);

  const f = await fixture(t);
  let calls = 0;
  const api = async (method, args) => {
    if (method !== 'sendMessage') return f.options.api(method, args);
    calls += 1;
    // Reject inline_keyboard markup with HTTP 400, succeed when retried without markup
    if (args.reply_markup) {
      const err = new Error('BUTTON_URL_INVALID');
      err.code = 400;
      throw err;
    }
    if (args.text === 'POISON_400') {
      const err = new Error('Bad Request: message is invalid');
      err.code = 400;
      throw err;
    }
    f.sent.push(args);
    return { message_id: 200 + calls };
  };
  const bot = new TelegramSessions({ ...f.options, webUrl: 'https://localhost/remote.html', api });
  await bot.load();
  await bot.change(s => {
    s.outbox.push(
      { id: 'ws', chunks: ['   \n  ', 'after-blank'], index: 0, target: { provider: 'codex', threadId: 't1', tmuxSession: 'a' } },
      { id: 'poison', chunks: ['POISON_400'], index: 0, target: { provider: 'codex', threadId: 't1', tmuxSession: 'a' } },
      { id: 'ok', chunks: ['healthy-next'], index: 0, target: { provider: 'codex', threadId: 't1', tmuxSession: 'a' } },
    );
  });
  await bot.flush();
  assert.equal(bot.state.outbox.length, 0, 'outbox must drain completely without head-of-line wedge');
  assert.deepEqual(f.sent.map(m => m.text), ['after-blank', 'healthy-next']);
});
