import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { autonomyDisplayText, autonomyKey, AUTONOMY_PROGRESS_PROMPT, AUTONOMY_PLANNING_PROMPT } from '../public/remote-autonomy.js';
import * as model from '../public/agent-model.js';
import * as composer from '../public/remote-composer.js';
import * as delivery from '../public/remote-delivery.js';
import * as commands from '../public/remote-command-output.js';

const source = fs.readFileSync(new URL('../public/remote.js', import.meta.url), 'utf8');
const draft = '分析下 BABA 当前投资价值';
const user = (id, text = draft) => ({ id, type: 'userMessage', content: [{ type: 'text', text }] });
const thread = () => ({
  id: 'thread-a', provider: 'codex', readOnly: true,
  tmux: { name: 'skills', available: true, status: 'done' },
  turns: [{ id: 'turn-old', status: 'completed', items: [user('user-old', 'Earlier question')] }],
});

function fixture(result = { submissionStatus: 'unconfirmed' }) {
  const input = { value: draft };
  const state = {
    provider: 'codex', thread: thread(), threads: [], attachments: [],
    pendingDeliveries: new Map(), protocolEpoch: 'epoch', commandReceiptTtlMs: 600_000,
  };
  const sent = [];
  let liveMessage = '';
  const context = vm.createContext({
    autonomyDisplayText, autonomyKey, AUTONOMY_PLANNING_PROMPT,
    chooseStopScope: async () => 'foreground',
    ...model, ...composer, ...delivery, ...commands,
    localStorage: { getItem: () => null, setItem() {} },
    state, crypto: { randomUUID: () => `command-${sent.length + 1}` },
    Date, setTimeout, clearTimeout,
    $: () => input,
    composerRequestGate: composer.createComposerRequestGate(),
    abortSpeechInput() {}, commandPendingMessage: () => '正在发送…',
    setLiveMessage(message) { liveMessage = message; state.liveMessage = message; },
    uploadAttachments: async () => [], attachmentMessage: ({ text }) => text,
    clearAttachments(attachments) {
      const sentIds = new Set(attachments.map((attachment) => attachment.id));
      state.attachments = state.attachments.filter((attachment) => !sentIds.has(attachment.id));
    },
    resizeComposer() {}, renderThreadList() {}, renderComposerState() {},
    scheduleThreadRender() {}, loadThreads: async () => {}, refreshActiveThread: async () => {},
    agentRequest: async (type, payload) => {
      sent.push({ type, ...payload });
      return typeof result === 'function' ? await result() : await result;
    },
    element(tag, className, text) {
      return { tag, className, textContent: text, children: [], addEventListener(type, callback) { this[type] = callback; }, append(...nodes) { this.children.push(...nodes); } };
    },
  });
  const constant = source.match(/^const SUBMISSION_UNCONFIRMED_MESSAGE = .*;$/m)?.[0] || '';
  vm.runInContext(constant + '\n'
    + source.slice(source.indexOf('function settleConfirmedDeliveries('), source.indexOf('\nfunction releaseThreadStream('))
    + '\n'
    + source.slice(source.indexOf('async function submitComposer('), source.indexOf('\nfunction toggleSpeechInput('))
    + '\n' + source.slice(source.indexOf('function itemNode('), source.indexOf('\nfunction agentOutputActions(')), context);
  return { context, state, input, sent, get message() { return liveMessage; } };
}

test('unconfirmed submission preserves the draft and a second manual send gets a new command', async () => {
  const f = fixture();
  await f.context.submitComposer();
  assert.equal(f.input.value, draft);
  assert.equal(f.state.thread.tmux.status, 'done');
  assert.match(f.message, /提交未确认.*可再次发送/);
  const attempt = [...f.state.pendingDeliveries.values()][0];
  assert.equal(attempt.commandId, f.sent[0].commandId);
  assert.equal(attempt.blockReason, 'submissionUnconfirmed');
  assert.equal(f.state.thread.turns.at(-1).items[0].delivery.submissionStatus, 'unconfirmed');
  await f.context.submitComposer();
  assert.equal(f.sent.length, 2);
  assert.notEqual(f.sent[0].commandId, f.sent[1].commandId);
  assert.equal(f.input.value, draft);
  assert.match(f.message, /提交未确认.*可再次发送/);
});

test('background-only stop chooses a scope; cancelling or switching sessions sends no interrupt', async () => {
  for (const scenario of ['foreground', 'cancel', 'switch']) {
    const f = fixture({}); f.input.value = ''; f.state.scopedSessionStop = true;
    f.state.thread.tmux.status = 'background';
    f.context.chooseStopScope = async background => {
      assert.equal(background, true);
      if (scenario === 'switch') f.state.thread = { ...thread(), id: 'another' };
      return scenario === 'cancel' ? null : 'foreground';
    };
    await f.context.submitComposer({ explicitInterrupt: true });
    assert.equal(f.sent.length, scenario === 'foreground' ? 1 : 0);
    if (f.sent.length) {
      assert.equal(f.sent[0].type, 'interruptSession'); assert.equal(f.sent[0].scope, 'foreground');
      assert.match(f.message, /后台任务保留/);
    }
  }
});

test('the progress shortcut sends its own prompt without touching the draft or attachments', async () => {
  const f = fixture({ submissionStatus: 'unconfirmed' });
  const progressPrompt = AUTONOMY_PROGRESS_PROMPT;
  const attachment = { id: 'attachment-1', path: '/uploads/report.txt', status: 'uploaded' };
  f.input.value = '我正在写另一条消息';
  f.state.attachments = [attachment];

  await f.context.submitComposer({ presetText: progressPrompt });

  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].text, progressPrompt);
  assert.equal(f.input.value, '我正在写另一条消息');
  assert.deepEqual(f.state.attachments, [attachment]);
  assert.equal(f.state.attachments[0], attachment);

  const attempt = [...f.state.pendingDeliveries.values()][0];
  f.input.value = progressPrompt;
  f.state.thread.receivedDeliveryIds = [attempt.commandId];
  f.context.settleConfirmedDeliveries();
  assert.equal(f.input.value, progressPrompt, 'a later shortcut receipt must not clear an identical draft');
});

test('Remote progress query preserves A, drafts and attachments', async () => {
  const f = fixture(); f.context.currentThreadWaitingForInput = () => false;
  f.context.PROGRESS_PROMPT = '当前进展如何？';
  vm.runInContext(source.slice(source.indexOf('async function askProgress('), source.indexOf('\nasync function toggleAutonomy(')), f.context);
  f.state.attachments = [{ id: 'keep', path: '/uploads/keep.txt' }];
  const runs = f.state.autonomyRuns = new Map([['current', { status: 'running' }]]);
  await f.context.askProgress();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].text, '当前进展如何？');
  assert.equal(f.input.value, draft); assert.equal(f.state.attachments[0].id, 'keep');
  assert.equal(f.state.autonomyRuns, runs); assert.equal(runs.get('current').status, 'running');
});

test('Remote progress query cannot approve a native question or bypass disabled controls', async () => {
  const f = fixture(); let focused = 0;
  f.context.currentThreadWaitingForInput = () => true;
  f.context.focusPendingAgentRequest = () => focused++;
  vm.runInContext(source.slice(source.indexOf('async function askProgress('), source.indexOf('\nasync function toggleAutonomy(')), f.context);
  await f.context.askProgress(); assert.equal(focused, 1); assert.equal(f.sent.length, 0);
  f.input.disabled = true; f.context.currentThreadWaitingForInput = () => false;
  await f.context.askProgress(); assert.equal(f.sent.length, 0);
});

for (const provider of ['codex', 'claude', 'qodercli']) {
  test(`${provider} composer captures send-time order before a delayed response`, async () => {
    const f = fixture(() => {
      f.state.thread.turns[0].items.push({ id: 'answer-new', type: 'agentMessage', text: 'New output' });
      return { inputWasQueued: true, submissionStatus: 'submitted' };
    });
    f.state.provider = f.state.thread.provider = provider;
    f.state.thread.turns[0].items.push({ id: 'answer-old', type: 'agentMessage', text: 'Old output' });
    await f.context.submitComposer();
    assert.equal(f.sent[0].baselineLastItemId, 'answer-old');
    assert.deepEqual(Array.from(f.state.thread.turns[0].items, item => item.id), [
      'user-old', 'answer-old', `delivery:${f.sent[0].commandId}`, 'answer-new',
    ]);
  });
}

for (const message of [
  'Codex 终端中已有草稿，消息未发送。请先在终端处理草稿后重试。',
  '无法安全确认 Codex 输入框为空，消息未发送。请先在终端检查后重试。',
]) {
  test(`pre-paste rejection preserves the draft and attachments without successful feedback: ${message}`, async () => {
    const f = fixture(() => { throw new Error(message); });
    const originalDraft = `  ${draft}\n保留后续说明  `;
    const attachment = { id: 'attachment-1', path: '/uploads/report.txt', status: 'uploaded' };
    f.input.value = originalDraft;
    f.state.attachments = [attachment];
    f.state.threads = [structuredClone(f.state.thread)];
    const originalThread = structuredClone(f.state.thread);
    const originalListedThreads = structuredClone(f.state.threads);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await f.context.submitComposer();
      assert.equal(f.sent.length, attempt, 'a definitely unsent request may be attempted again');
      assert.equal(f.input.value, originalDraft);
      assert.deepEqual(f.state.attachments, [attachment]);
      assert.equal(f.state.attachments[0], attachment);
      assert.equal(f.state.pendingDeliveries.size, 0);
      assert.equal(f.context.composerRequestGate.pending, false);
      assert.equal(f.message, message);
      assert.deepEqual(f.state.thread, originalThread, 'no accepted message, checkpoint, or working state');
      assert.deepEqual(f.state.threads, originalListedThreads);
      assert.equal(f.state.thread.turns.flatMap((turn) => turn.items).filter((item) => item.delivery).length, 0);
    }
  });
}

for (const result of [{ submissionStatus: 'submitted' }, {}, { inputReceived: true }]) {
  test(`confirmed and legacy responses clear only the submitted draft: ${JSON.stringify(result)}`, async () => {
    const f = fixture(result);
    await f.context.submitComposer();
    assert.equal(f.input.value, '');
    assert.equal(f.state.pendingDeliveries.size, 0);
    const item = f.state.thread.turns.at(-1).items[0];
    assert.equal(item.delivery.status, result.inputReceived ? 'received' : 'accepted');
    const node = f.context.itemNode(item, f.state.thread.turns.at(-1));
    assert.equal(node.children.at(-1)?.textContent, result.inputReceived ? 'Agent 已接收' : '等待 Agent 确认');
  });
}

test('AGY received delivery badge clarifies queued turn wait while session is actively working', async () => {
  const f = fixture({ inputReceived: true });
  f.state.provider = 'agy';
  f.state.thread.provider = 'agy';
  f.state.thread.tmux.status = 'working';
  f.state.thread.liveOutput = '⠋ Running live AGY tool...';
  f.state.thread.turns[0].status = 'inProgress';
  await f.context.submitComposer();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].mode, 'followUp', 'working AGY turn must never steer with turnId');
  assert.equal(f.sent[0].turnId, undefined, 'omitting turnId preserves AgentHub receipt persistence');
  assert.equal(
    f.state.thread.turns[0].items.some((entry) => entry.type === 'terminalOutput' && entry.text.includes('Running live AGY tool')),
    true,
    'pre-send AGY liveOutput is checkpointed onto the active inProgress turn',
  );
  assert.equal(f.state.thread.turns.length, 2, 'follow-up delivery creates its own deliveryOnly turn');
  assert.equal(f.state.thread.turns[1].deliveryOnly, true);
  const item = f.state.thread.turns.at(-1).items[0];
  assert.equal(
    f.context.itemNode(item, f.state.thread.turns.at(-1)).children.at(-1)?.textContent,
    'Agent 已接收，等待当前轮完成后处理',
  );
  f.state.thread.tmux.status = 'done';
  assert.equal(
    f.context.itemNode(item, f.state.thread.turns.at(-1)).children.at(-1)?.textContent,
    'Agent 已接收',
  );
});

for (const command of ['/status', '/model', '/usage']) {
  test(`${command} output is available to its dialog while the Agent keeps working`, async () => {
    const output = command === '/model' ? 'Select Model and Effort' : 'Model: gpt-6-astra';
    const f = fixture({ terminalOutput: output, terminalWorking: true });
    f.input.value = command;
    f.state.thread.tmux.status = 'working';
    f.state.thread.turns[0].status = 'inProgress';
    await f.context.submitComposer();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].type, 'sendSessionMessage');
    assert.equal(f.sent[0].text, command);
    assert.equal(f.state.thread.tmux.commandOutput?.command, command);
    assert.equal(f.state.thread.tmux.commandOutput?.text, output);
    assert.equal(f.state.thread.tmux.status, 'working');
    assert.equal(f.state.thread.turns.length, 1);
    assert.equal(f.state.thread.turns[0].items.length, 1, 'local commands are not model messages');
    assert.equal(model.shouldShowTerminalActivity(f.state.thread), true);
    model.applyTmuxSnapshot(f.state.thread, { name: 'skills', status: 'working', available: true });
    assert.equal(f.state.thread.tmux.commandOutput?.text, output, 'working snapshots must not dismiss the dialog');
    assert.equal(f.input.value, '');
    assert.equal(f.state.pendingDeliveries.size, 0);
  });
}

test('a late unconfirmed response cannot alter another session or its draft', async () => {
  let resolve;
  const f = fixture(new Promise((done) => { resolve = done; }));
  const sending = f.context.submitComposer();
  await new Promise(setImmediate);
  assert.equal(f.sent.length, 1);
  f.state.thread = { ...thread(), id: 'thread-b', tmux: { name: 'other', status: 'done' } };
  f.input.value = 'New session draft';
  f.context.setLiveMessage('Other session');
  resolve({ submissionStatus: 'unconfirmed' });
  await sending;
  assert.equal(f.input.value, 'New session draft');
  assert.equal(f.message, 'Other session');
  assert.equal(f.state.thread.turns.length, 1);
  assert.equal([...f.state.pendingDeliveries.values()][0].blockReason, 'submissionUnconfirmed');
});

test('a late confirmed response cannot clear an identical draft in another session', async () => {
  let resolve;
  const f = fixture(new Promise((done) => { resolve = done; }));
  const sending = f.context.submitComposer();
  await new Promise(setImmediate);
  assert.equal(f.sent.length, 1);
  f.state.thread = { ...thread(), id: 'thread-b', tmux: { name: 'other', status: 'done' } };
  f.context.setLiveMessage('Other session');
  resolve({ submissionStatus: 'submitted' });
  await sending;
  assert.equal(f.input.value, draft);
  assert.equal(f.message, 'Other session');
});

test('restored unconfirmed transcript receipts allow a fresh same-text submission', async () => {
  const f = fixture();
  f.state.thread.turns.push({ id: 'receipt-turn', status: 'completed', deliveryOnly: true,
    items: [{ ...user('delivery:original-command'), delivery: { status: 'accepted', submissionStatus: 'unconfirmed' } }] });
  await f.context.submitComposer();
  assert.equal(f.sent.length, 1);
  assert.equal(f.input.value, draft);
  assert.match(f.message, /提交未确认.*可再次发送/);
  assert.notEqual(f.sent[0].commandId, 'original-command');
});

test('a real transcript removes the marker and releases the unconfirmed retry block', async () => {
  const f = fixture();
  await f.context.submitComposer();
  const original = thread();
  f.state.thread = model.reconcileAgentThreadRefresh(f.state.thread, {
    ...original, turns: [...original.turns, { id: 'turn-new', status: 'completed', items: [user('actual')] }],
  });
  f.context.settleConfirmedDeliveries();
  assert.equal(f.state.pendingDeliveries.size, 0);
  assert.equal(f.message, '');
  assert.equal(f.context.itemNode(f.state.thread.turns.at(-1).items[0], {}).children.length, 0);
});

test('Qoder input-log receipt releases a timed-out submission without dropping the visible message', async () => {
  const f = fixture();
  f.state.provider = f.state.thread.provider = 'qodercli';
  await f.context.submitComposer();
  const commandId = f.sent[0].commandId;
  const pending = f.state.thread.turns.at(-1).items[0];
  pending.delivery.status = 'received';
  f.state.thread.receivedDeliveryIds = [commandId];
  f.context.settleConfirmedDeliveries();
  assert.equal(f.state.pendingDeliveries.size, 0);
  assert.equal(f.message, '');
  assert.equal(f.input.value, '', 'clear only the original, now-received draft');
  assert.equal(f.state.thread.turns.at(-1).items[0], pending, 'receipt must not erase user input');
  assert.match(f.context.itemNode(pending, {}).children.at(-1)?.textContent, /已接收/);
});

for (const provider of ['codex', 'claude', 'qodercli']) {
  test(`${provider} confirmed submission clears only its old draft with the same shared rule`, async () => {
    const f = fixture();
    f.state.provider = f.state.thread.provider = provider;
    await f.context.submitComposer();
    f.state.thread.receivedDeliveryIds = [f.sent[0].commandId];
    f.context.settleConfirmedDeliveries();
    assert.equal(f.state.pendingDeliveries.size, 0);
    assert.equal(f.input.value, '');
    assert.equal(f.sent.length, 1);
  });

  test(`${provider} transcript confirmation after a lost send response settles without replay`, async () => {
    const f = fixture(() => { throw new Error('Agent 请求超时'); });
    f.state.provider = f.state.thread.provider = provider;
    await f.context.submitComposer();
    assert.equal(f.sent.length, 1);
    f.state.thread.turns.push({ id: 'turn-confirmed', status: 'completed', items: [user('actual-user')] });
    f.context.settleConfirmedDeliveries();
    assert.equal(f.state.pendingDeliveries.size, 0);
    assert.equal(f.input.value, '');
    assert.equal(f.sent.length, 1);
    assert.equal(f.message, '');
  });

  test(`${provider} a lost response after confirmation preserves newer input and attachments`, async () => {
    let reject;
    const f = fixture(new Promise((_, fail) => { reject = fail; }));
    f.state.provider = f.state.thread.provider = provider;
    const sentAttachment = { id: 'sent' };
    const newerAttachment = { id: 'new' };
    f.state.attachments = [sentAttachment];
    const sending = f.context.submitComposer();
    await new Promise(setImmediate);
    f.state.thread.turns.push({ id: 'turn-confirmed', status: 'completed', items: [user('actual-user')] });
    f.input.value = 'New draft';
    f.state.attachments.push(newerAttachment);
    reject(new Error('Agent 请求超时'));
    await sending;
    assert.equal(f.state.pendingDeliveries.size, 0);
    assert.equal(f.input.value, 'New draft');
    assert.deepEqual(f.state.attachments, [newerAttachment]);
    assert.equal(f.message, '');
    assert.equal(f.sent.length, 1);
  });
}

test('a late network failure cannot replace another session status', async () => {
  let reject;
  const f = fixture(new Promise((_, fail) => { reject = fail; }));
  const sending = f.context.submitComposer();
  await new Promise(setImmediate);
  f.state.thread = { ...thread(), id: 'other', tmux: { name: 'other' } };
  f.context.setLiveMessage('Other session status');
  reject(new Error('Agent 请求超时'));
  await sending;
  assert.equal(f.message, 'Other session status');
  assert.equal(f.state.pendingDeliveries.size, 1);
});

test('a late Qoder input receipt preserves a newer draft and never sends or interrupts again', async () => {
  const f = fixture();
  f.state.provider = f.state.thread.provider = 'qodercli';
  await f.context.submitComposer();
  f.input.value = '下一条尚未发送';
  f.state.thread.receivedDeliveryIds = [f.sent[0].commandId];
  f.context.settleConfirmedDeliveries();
  assert.equal(f.input.value, '下一条尚未发送');
  assert.equal(f.sent.length, 1);
  assert.equal(f.state.pendingDeliveries.size, 0);
});

test('Qoder input receipts update even when the transcript and pane have not changed', () => {
  const current = { ...thread(), provider: 'qodercli' };
  const refreshed = model.reconcileAgentThreadRefresh(current, {
    ...current, receivedDeliveryIds: ['command-1'],
  });
  assert.notEqual(refreshed, current);
  assert.deepEqual(refreshed.receivedDeliveryIds, ['command-1']);
  assert.equal(refreshed.turns, current.turns);
});

test('Qoder confirmation before the send response settles once and preserves new attachments', async () => {
  let resolve;
  const f = fixture(new Promise(done => { resolve = done; }));
  f.state.provider = f.state.thread.provider = 'qodercli';
  const sentAttachment = { id: 'sent', status: 'uploaded' };
  const newAttachment = { id: 'new', status: 'uploaded' };
  f.state.attachments = [sentAttachment];
  const sending = f.context.submitComposer();
  await new Promise(setImmediate);
  f.state.thread.receivedDeliveryIds = [f.sent[0].commandId];
  f.state.attachments.push(newAttachment);
  f.context.settleConfirmedDeliveries();
  assert.equal(f.input.value, draft, 'wait for the in-flight send response');
  resolve({ submissionStatus: 'unconfirmed' });
  await sending;
  assert.equal(f.input.value, '');
  assert.deepEqual(f.state.attachments, [newAttachment]);
  assert.equal(f.state.pendingDeliveries.size, 0);
  assert.equal(f.sent.length, 1);
  assert.equal(f.message, '');
});

test('clicking send just as Qoder confirms the old draft cannot become a duplicate or Stop', async () => {
  const f = fixture();
  f.state.provider = f.state.thread.provider = 'qodercli';
  await f.context.submitComposer();
  f.state.thread.tmux.status = 'working';
  f.state.thread.receivedDeliveryIds = [f.sent[0].commandId];
  await f.context.submitComposer({ explicitInterrupt: true });
  assert.equal(f.sent.length, 1);
  assert.equal(f.input.value, '');
});

test('unconfirmed receipts cannot block later intentional repetition after a real transcript confirms them', async () => {
  const f = fixture({ submissionStatus: 'submitted' });
  const original = thread();
  const baseline = model.userMessageDeliveryBaseline(original, draft);
  f.state.thread.turns.push({ id: 'receipt-turn', status: 'completed', deliveryOnly: true,
    items: [{ ...user('delivery:original-command'), delivery: { status: 'accepted', submissionStatus: 'unconfirmed', ...baseline } }] });
  f.state.thread.turns.push({ id: 'turn-real', status: 'completed', items: [user('actual')] });
  await f.context.submitComposer();
  assert.equal(f.sent.length, 1);
  assert.equal(f.input.value, '');
});

test('unconfirmed status remains metadata until a real transcript replaces the message', () => {
  const before = thread();
  const accepted = model.applyAcceptedUserMessage(before, {
    text: draft, commandId: 'test-command', submissionStatus: 'unconfirmed',
    ...model.userMessageDeliveryBaseline(before, draft),
  });
  assert.equal(accepted.turns.at(-1).items[0].delivery.submissionStatus, 'unconfirmed');
  const refreshed = model.reconcileAgentThreadRefresh(accepted, {
    ...before, turns: [...before.turns, { id: 'turn-new', status: 'inProgress', items: [user('actual')] }],
  });
  assert.equal(refreshed.turns.flatMap(t => t.items).filter(i => model.userMessageText(i) === draft).length, 1);
  assert.equal(refreshed.turns.flatMap(t => t.items).some(i => i.delivery), false);
});

test('a real same-id item event must remove stale optimistic delivery metadata', () => {
  const before = thread();
  before.turns[0].items.push({ ...user('actual'), delivery: { status: 'accepted', submissionStatus: 'unconfirmed' } });
  const refreshed = model.applyAgentEvent(before, 'item/completed', {
    threadId: before.id, turnId: 'turn-old', item: user('actual'),
  });
  assert.equal(refreshed.turns[0].items.at(-1).delivery, undefined);
});

test('a real turn event replaces the optimistic receipt without duplicate messages', () => {
  const before = thread();
  const accepted = model.applyAcceptedUserMessage(before, {
    text: draft, commandId: 'test-command', ...model.userMessageDeliveryBaseline(before, draft),
  });
  const refreshed = model.applyAgentEvent(accepted, 'turn/started', {
    threadId: before.id, turn: { id: 'turn-new', status: 'inProgress', items: [user('actual')] },
  });
  assert.equal(refreshed.turns.flatMap(t => t.items).filter(i => model.userMessageText(i) === draft).length, 1);
  assert.equal(refreshed.turns.flatMap(t => t.items).some(i => i.delivery), false);
});

for (const provider of ['codex', 'claude', 'qodercli']) {
  test(`${provider} successful send during temporary identity loss clears the original draft after recovery`, async () => {
    let resolve;
    const f = fixture(new Promise(done => { resolve = done; }));
    f.state.provider = f.state.thread.provider = provider;
    const original = f.state.thread;
    const sending = f.context.submitComposer();
    await new Promise(setImmediate);
    f.state.thread = { ...original, id: 'pending-identity', tmux: { ...original.tmux, available: false } };
    resolve({ submissionStatus: 'submitted' });
    await sending;
    assert.equal(f.input.value, draft, 'identity must be restored before touching the composer');
    f.state.thread = original;
    f.context.settleConfirmedDeliveries();
    assert.equal(f.input.value, '', 'a successful response must not lose its pending draft cleanup');
    assert.equal(f.state.pendingDeliveries.size, 0);
    assert.equal(f.sent.length, 1);
  });
}

test('deferred successful cleanup preserves a newer draft and newer attachments', async () => {
  let resolve;
  const f = fixture(new Promise(done => { resolve = done; }));
  const original = f.state.thread;
  const sentAttachment = { id: 'old', status: 'uploaded' }, nextAttachment = { id: 'next' };
  f.state.attachments = [sentAttachment];
  const sending = f.context.submitComposer();
  await new Promise(setImmediate);
  f.state.thread = { ...original, id: 'pending-identity' };
  f.input.value = '下一条草稿'; f.state.attachments.push(nextAttachment);
  resolve({ submissionStatus: 'submitted' }); await sending;
  f.state.thread = original; f.context.settleConfirmedDeliveries();
  assert.equal(f.input.value, '下一条草稿');
  assert.deepEqual(f.state.attachments, [nextAttachment]);
  assert.equal(f.state.pendingDeliveries.size, 0);
});

test('explicitly clearing an unconfirmed receipt releases its draft for a fresh manual send', async () => {
  const f = fixture();
  await f.context.submitComposer();
  const item = f.state.thread.turns.at(-1).items[0];
  const button = f.context.itemNode(item, {}).children.find(node => node.className === 'delivery-dismiss');
  assert.ok(button);
  const original = f.context.agentRequest;
  f.context.agentRequest = async (type, payload) => {
    if (type !== 'dismissSessionDelivery') return original(type, payload);
    assert.equal(payload.deliveryId, item.delivery.commandId);
    return { dismissedDeliveryIds: [payload.deliveryId] };
  };
  await button.click();
  assert.equal(f.sent.length, 1);
  assert.equal(f.input.value, draft);
  assert.equal(f.state.pendingDeliveries.size, 0);
  await f.context.submitComposer();
  assert.equal(f.sent.length, 2);
  assert.notEqual(f.sent[0].commandId, f.sent[1].commandId);
});
