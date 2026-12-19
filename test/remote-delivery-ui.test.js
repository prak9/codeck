import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { autonomyDisplayText } from '../public/remote-autonomy.js';
import {
  applyAcceptedUserMessage,
  findTmuxThreadTarget,
  normalizeAgentThread,
  reconcileAgentThreadRefresh,
} from '../public/agent-model.js';

import { withoutDismissedDeliveries } from '../public/remote-delivery.js';

const source = fs.readFileSync(new URL('../public/remote.js', import.meta.url), 'utf8');
function load(context, name) {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, name);
  vm.runInContext(source.slice(start, start + source.slice(start).search(/^}$/m) + 1), context);
}

test('a completed history snapshot clears the loading notice without needing new turns', () => {
  const ready = { id: 'thread', provider: 'qodercli', turns: [] };
  for (const notice of ['正在后台读取对话记录…', '读取失败，正在重试']) {
    const state = { thread: normalizeAgentThread('qodercli', { ...ready, historyLoading: true,
      ...(notice.includes('失败') ? { historyError: notice } : {}) }), liveMessage: notice };
    const context = vm.createContext({ state, normalizeAgentThread, reconcileAgentThreadRefresh,
      setLiveMessage: message => { state.liveMessage = message; },
      settleConfirmedDeliveries() {}, scheduleThreadRender() {}, updateTerminalActivity() {},
    });
    load(context, 'applyRefreshedThread');
    assert.equal(context.applyRefreshedThread('qodercli', ready), true);
    assert.equal(state.thread.historyLoading, undefined);
    assert.equal(state.thread.historyError, undefined);
    assert.equal(state.liveMessage, '');
  }
});

test('an unchanged transcript applies a receipt dismissal and a late send acknowledgement cannot undo it', () => {
  const actual = { id: 't', items: [{ id: 'anchor', type: 'userMessage', content: 'start' }] };
  const baseline = { commandId: 'command-old', text: 'progress', baselineVersion: 2,
    baselineUserMessageId: 'anchor', baselineTurnId: 't', baselineMatchingTextCount: 1 };
  const clean = normalizeAgentThread('agy', { id: 'label-thread', turns: [actual] });
  const state = { provider: 'agy', thread: applyAcceptedUserMessage(clean, baseline), pendingDeliveries: new Map() };
  const context = vm.createContext({ state, normalizeAgentThread, reconcileAgentThreadRefresh, withoutDismissedDeliveries,
    localStorage: {}, rememberDismissedDeliveries() {}, scheduleThreadRender() {} });
  load(context, 'applyRefreshedThread');
  load(context, 'settleConfirmedDeliveries');
  assert.equal(context.applyRefreshedThread('agy', { ...clean, dismissedDeliveryIds: ['command-old'] }), true);
  assert.deepEqual(state.thread.turns, clean.turns);
  assert.equal(applyAcceptedUserMessage(state.thread, baseline), state.thread);
});

test('unknown delivery has an explicit terminal-check warning instead of a waiting label', () => {
  const context = vm.createContext({
    autonomyDisplayText,
    userMessageText: () => 'Continue',
    element: (tag, className, text) => ({ tag, className, text, children: [], append(node) { this.children.push(node); } }),
  });
  load(context, 'itemNode');
  for (const status of ['accepted', 'unknown']) {
    const node = context.itemNode({ type: 'userMessage', delivery: { status } });
    assert.match(node.children[0].text, status === 'unknown' ? /状态未知.*可再次发送/ : /等待 Agent 确认/);
  }
});

test('a server restart marks unresolved Agent delivery bubbles as unknown consistently', () => {
  for (const provider of ['qodercli', 'codex', 'claude', 'shell']) {
    const pending = { id: 'delivery:command', type: 'userMessage', delivery: { status: 'accepted' } };
    const actual = { id: 'real', type: 'userMessage', content: 'Hello' };
    const state = { provider, thread: { turns: [{ id: 'turn', items: [actual, pending] }] } };
    const context = vm.createContext({ state });
    load(context, 'markRestartedDeliveries');
    context.markRestartedDeliveries();
    assert.equal(state.thread.turns[0].items[1].delivery.status, provider !== 'shell' ? 'unknown' : 'accepted');
    assert.equal(state.thread.turns[0].items[0], actual);
    assert.equal(pending.delivery.status, 'accepted', 'do not mutate an old snapshot');
  }
});

test('switching sessions selects the target before its history request finishes', async () => {
  let finishOpening;
  let drawerCloses = 0;
  const renders = [];
  const target = {
    id: 'thread-2', provider: 'codex', readOnly: true,
    tmux: { name: 'session-2', title: 'Target', status: 'working', activityAt: 2 },
  };
  const state = {
    provider: 'codex', providers: ['codex'], protocolEpoch: 'epoch',
    activeThreadId: 'thread-1', threads: [target],
    thread: {
      id: 'thread-1', provider: 'codex', turns: [{ id: 'old-turn', items: [] }],
      tmux: { name: 'session-1', title: 'Old', status: 'working' },
    },
  };
  const context = vm.createContext({
    state, normalizeAgentThread, reconcileAgentThreadRefresh, findTmuxThreadTarget,
    resumableThreadCursor: () => null,
    agentRequest: () => new Promise((resolve) => { finishOpening = resolve; }),
    ...Object.fromEntries(['resetThreadHistory', 'resetThreadStream', 'rememberOpenedThread',
      'renderComposerState', 'setLiveMessage', 'settleConfirmedDeliveries', 'renderThreadList',
      'renderProviderControls'].map(name => [name, () => {}])),
    closeDrawer: () => { drawerCloses += 1; },
    scheduleThreadRender: force => renders.push({ force, id: state.thread?.id }),
    localStorage: { setItem() {} },
  });
  load(context, 'openThread');

  const opening = context.openThread('thread-2', { provider: 'codex', tmuxSession: 'session-2' });
  assert.equal(state.activeThreadId, 'thread-2');
  assert.equal(state.thread.id, 'thread-2');
  assert.equal(state.thread.tmux.name, 'session-2');
  assert.deepEqual(renders.at(-1), { force: true, id: 'thread-2' });
  assert.equal(drawerCloses, 1);

  finishOpening({ thread: { id: 'thread-2', provider: 'codex', turns: [{ id: 'new-turn', items: [] }] } });
  await opening;
  assert.deepEqual(Array.from(state.thread.turns, turn => turn.id), ['new-turn']);
});

test('Codex local model-switch prompts enter the Remote native dialog', () => {
  const question = { id: 'switch', question: 'Approaching rate limits', options: [{ label: 'Keep current model' }] };
  const state = { provider: 'codex', thread: { id: 'thread', tmux: { name: 'research', question } } };
  const context = vm.createContext({ state });
  load(context, 'nativeQuestionEntry');
  const entry = context.nativeQuestionEntry();
  assert.equal(entry.provider, 'codex');
  assert.equal(entry.request.id, 'switch');
  assert.equal(entry.request.params.questions[0].options, question.options);
  delete state.thread.tmux.question;
  assert.equal(context.nativeQuestionEntry(), null);
});

test('a native question opens while transcript history is loading and remains dismissible', () => {
  const dialog = { open: false, dataset: {}, showModal() { this.open = true; }, close() { this.open = false; } };
  const content = { replaceChildren() {} };
  const state = { connected: true, threadOpening: {}, threadHandoff: null, dismissedNativeQuestion: '' };
  const entry = { tmuxSession: 'qoder', request: { id: 'question', params: { threadId: 'thread' } } };
  const context = vm.createContext({ state, $: id => id === '#nativeQuestionDialog' ? dialog : content, interactionNode() {} });
  load(context, 'syncNativeQuestionDialog');
  load(context, 'dismissNativeQuestionDialog');
  context.syncNativeQuestionDialog(entry);
  assert.equal(dialog.open, true);
  state.threadOpening = null;
  state.threadHandoff = {};
  context.syncNativeQuestionDialog(entry);
  assert.equal(dialog.open, true);
  context.dismissNativeQuestionDialog();
  context.syncNativeQuestionDialog(entry);
  assert.equal(dialog.open, false, 'an explicitly dismissed question stays dismissed');
  context.syncNativeQuestionDialog({ ...entry, request: { ...entry.request, id: 'next-question' } });
  assert.equal(dialog.open, true);
  state.connected = false;
  context.syncNativeQuestionDialog(entry);
  assert.equal(dialog.open, false);
});

for (const answered of [false, true]) test(`opening preserves a question ${answered ? 'removed' : 'received'} while history loads`, async () => {
  let finishOpening;
  const question = { id: 'question-new', question: 'Continue?', options: [{ label: 'Yes' }] };
  const target = { id: 'thread', provider: 'qodercli', tmux: { name: 'qoder', ...(answered ? { question } : {}) } };
  const state = { provider: 'qodercli', threads: [target], thread: null };
  const context = vm.createContext({
    state, normalizeAgentThread, reconcileAgentThreadRefresh, findTmuxThreadTarget,
    resumableThreadCursor: () => null,
    agentRequest: () => new Promise(resolve => { finishOpening = resolve; }),
    ...Object.fromEntries(['resetThreadHistory', 'resetThreadStream', 'rememberOpenedThread',
      'renderComposerState', 'setLiveMessage', 'settleConfirmedDeliveries', 'renderThreadList',
      'scheduleThreadRender', 'closeDrawer'].map(name => [name, () => {}])),
  });
  load(context, 'openThread');
  const opening = context.openThread('thread', { provider: 'qodercli', tmuxSession: 'qoder' });
  state.threads = [{ ...target, tmux: { name: 'qoder', ...(answered ? {} : { question }) } }];
  state.thread.tmux = { ...state.threads[0].tmux };
  finishOpening({ thread: { id: 'thread', turns: [] } });
  await opening;
  assert.deepEqual(state.thread.tmux.question, answered ? undefined : question);
});

test('switching back to a recent session restores its view and stream cursor immediately', async () => {
  let finishOpening;
  let requestPayload;
  const oldCursor = { epoch: 'epoch', sequence: 7 };
  const targetCursor = { epoch: 'epoch', sequence: 11 };
  const oldThread = {
    id: 'thread-1', provider: 'codex', turns: [{ id: 'old-turn', items: [] }],
    tmux: { name: 'session-1', title: 'Old', status: 'working' },
  };
  const cachedThread = {
    id: 'thread-2', provider: 'codex', turns: [{ id: 'cached-turn', items: [] }],
    tmux: { name: 'session-2', title: 'Cached', status: 'done' },
  };
  const target = {
    id: 'thread-2', provider: 'codex', readOnly: true,
    tmux: { name: 'session-2', title: 'Target', status: 'working', activityAt: 3 },
  };
  const state = {
    provider: 'codex', providers: ['codex'], protocolEpoch: 'epoch', streamVersion: 2,
    activeThreadId: 'thread-1', threads: [target], thread: oldThread,
    threadStreamKey: 'codex:thread-1:session-1', threadStreamCursor: oldCursor,
    threadStreamSnapshot: oldThread, threadStreamResyncing: false, threadStreamHealthy: true,
    threadCompletionRefreshUntil: 0,
    threadViewCache: new Map([['codex:thread-2:session-2', {
      thread: cachedThread, cursor: targetCursor, snapshot: cachedThread,
    }]]),
  };
  const context = vm.createContext({
    state, normalizeAgentThread, reconcileAgentThreadRefresh, findTmuxThreadTarget,
    THREAD_VIEW_CACHE_LIMIT: 6,
    agentRequest: (_type, payload) => {
      requestPayload = payload;
      return new Promise(resolve => { finishOpening = resolve; });
    },
    ...Object.fromEntries(['resetThreadHistory', 'rememberOpenedThread', 'renderComposerState',
      'setLiveMessage', 'settleConfirmedDeliveries', 'renderThreadList', 'scheduleThreadRender',
      'closeDrawer', 'renderProviderControls'].map(name => [name, () => {}])),
    localStorage: { setItem() {} },
  });
  for (const name of ['streamTargetKey', 'cacheCurrentThreadView', 'resetThreadStream',
    'resumableThreadCursor', 'openThread']) load(context, name);

  const opening = context.openThread('thread-2', { provider: 'codex', tmuxSession: 'session-2' });
  assert.deepEqual(Array.from(state.thread.turns, turn => turn.id), ['cached-turn']);
  assert.deepEqual(requestPayload.streamCursor, targetCursor);
  assert.equal(state.threadViewCache.get('codex:thread-1:session-1').thread, oldThread);

  finishOpening({ resumed: true });
  await opening;
  assert.deepEqual(Array.from(state.thread.turns, turn => turn.id), ['cached-turn']);
});

for (const provider of ['codex', 'claude', 'qodercli']) {
test(`${provider} server restart does not downgrade an observed input receipt`, () => {
  const item = { id: 'delivery:one', type: 'userMessage', delivery: { status: 'received' } };
  const state = { provider, thread: { turns: [{ items: [item] }] } };
  const context = vm.createContext({ state });
  load(context, 'markRestartedDeliveries');
  context.markRestartedDeliveries();
  assert.equal(state.thread.turns[0].items[0].delivery.status, 'received');
});

test(`${provider} reopening after a restart preserves unknown input until it is confirmed`, async () => {
  const renders = [];
  const state = { provider, threads: [], protocolEpoch: 'new', thread: {
    id: 'thread-1', provider, turns: [{ id: 'delivery-turn:command-1', deliveryOnly: true, items: [{
      id: 'delivery:command-1', type: 'userMessage', content: 'Continue',
      delivery: { status: 'unknown', commandId: 'command-1' },
    }] }],
  } };
  const context = vm.createContext({
    state, normalizeAgentThread, reconcileAgentThreadRefresh,
    findTmuxThreadTarget: () => null, resumableThreadCursor: () => null,
    agentRequest: async (_type, params) => ({ thread: { id: params.threadId, turns: [] } }),
    ...Object.fromEntries(['resetThreadHistory', 'resetThreadStream', 'rememberOpenedThread',
      'renderComposerState', 'setLiveMessage', 'settleConfirmedDeliveries', 'renderThreadList',
      'closeDrawer'].map(name => [name, () => {}])),
    scheduleThreadRender: force => renders.push(force),
  });
  load(context, 'openThread');
  await context.openThread('thread-1', { quiet: true });
  assert.equal(renders.at(-1), false, 'quiet same-session reconnect must preserve reading position');
  assert.equal(state.thread.turns[0]?.items[0]?.delivery?.status, 'unknown');
  await context.openThread('another-thread');
  assert.equal(state.thread.turns.length, 0, 'do not carry pending input into a different session');
});
}

test('AGY client refresh settles coalesced newline-joined user messages without leaving residual delivery turns', () => {
  const anchor = { id: '1738', items: [{ id: 'agy-step-1738', type: 'userMessage', content: [{ type: 'text', text: '进度' }] }] };
  let thread = normalizeAgentThread('agy', { id: 'research-id', turns: [anchor] });
  for (const n of [0, 1, 2]) {
    thread = applyAcceptedUserMessage(thread, {
      commandId: 'cmd-' + n, text: '本机空间集中清理下', baselineVersion: 2,
      baselineUserMessageId: 'agy-step-1738', baselineTurnId: '1738', baselineMatchingTextCount: n, inputReceived: true,
    });
  }
  const refreshed = {
    id: 'research-id',
    turns: [
      anchor,
      { id: '1746', items: [{ id: 'agy-step-1746', type: 'userMessage', content: [{ type: 'text', text: '本机空间集中清理下\n本机空间集中清理下' }] }] },
    ],
  };
  const reconciled = reconcileAgentThreadRefresh(thread, normalizeAgentThread('agy', refreshed));
  assert.deepEqual(
    reconciled.turns.flatMap(t => t.items).filter(i => i.delivery).map(i => i.id),
    ['delivery:cmd-2'],
  );
});

test('AGY received delivery exposes a manual dismiss control once stale and the session is idle', () => {
  const makeNode = (status, dismissible) => {
    const state = { provider: 'agy', thread: { id: 'skills-id', tmux: { name: 'skills', status } } };
    const context = vm.createContext({
      state, autonomyDisplayText, userMessageText: () => 'hello',
      dismissDelivery() {},
      element: (tag, className, text) => ({
        tag, className, text, children: [], listeners: [],
        append(node) { this.children.push(node); },
        addEventListener(type, fn) { this.listeners.push({ type, fn }); },
      }),
    });
    load(context, 'itemNode');
    return context.itemNode({
      id: 'delivery:cmd-1', type: 'userMessage',
      delivery: { status: 'received', commandId: 'cmd-1', ...(dismissible ? { dismissible: true } : {}) },
    });
  };
  assert.equal(makeNode('done', false).children.some(child => child.className === 'delivery-dismiss'), false);
  assert.equal(makeNode('working', true).children.some(child => child.className === 'delivery-dismiss'), false);
  assert.equal(makeNode('done', true).children.some(child => child.className === 'delivery-dismiss'), true);
});
