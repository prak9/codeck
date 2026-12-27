import { EventEmitter } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentHub, AgentRegistry } from '../src/agent-connection.js';
import { createSnapshotFeed } from '../src/snapshot-feed.js';
import { applySnapshotPatch, createSnapshotPatch } from '../public/snapshot-patch.js';
import { SdkAgentBackend } from '../src/sdk-agent-backend.js';
import { CodexAgentBackend } from '../src/agent-backends.js';
import { AUTONOMY_PROGRESS_PROMPT } from '../public/remote-autonomy.js';
import { sendSessionMessage } from '../src/tmux.js';
import { isUserMessageDeliveryConfirmed, normalizeAgentThread } from '../public/agent-model.js';

class FakeSocket extends EventEmitter {
  OPEN = 1;
  readyState = this.OPEN;
  sent = [];

  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.emit('close'); }
}

class FakeBackend extends EventEmitter {
  constructor(provider) {
    super();
    this.provider = provider;
    this.label = provider === 'codex' ? 'Codex' : provider === 'claude' ? 'Claude Code' : 'QoderCLI';
    this.calls = [];
    this.responses = [];
    this.capabilities = {
      structuredTranscript: true,
      liveEvents: true,
      directTmuxInput: true,
      slashCommands: true,
      attachments: true,
    };
  }

  async listThreads() {
    this.calls.push({ method: 'listThreads' });
    return { data: [{ id: `${this.provider}-thread`, preview: `A ${this.provider} thread` }] };
  }

  async openThread(threadId, options) {
    this.calls.push({ method: 'openThread', threadId, options });
    return { thread: { id: threadId, turns: this.turns ? [...this.turns] : [] } };
  }

  async newThread(params) {
    this.calls.push({ method: 'newThread', params });
    return { thread: { id: `${this.provider}-new`, cwd: params.cwd }, turn: { id: 'turn-new' } };
  }

  async sendMessage(params) {
    this.calls.push({ method: 'sendMessage', params });
    return { turn: { id: params.turnId || 'turn-next' } };
  }

  recordSessionMessage(params) {
    this.calls.push({ method: 'recordSessionMessage', params });
  }

  async interruptTurn(params) {
    this.calls.push({ method: 'interruptTurn', params });
    return {};
  }

  async respond(id, result) { this.responses.push({ id, result }); }
}

class FakeSnapshotFeed {
  subscriptions = new Set();
  invalidations = [];
  refreshes = [];
  resumable = false;

  subscribe(resource, listener, onError = () => {}) {
    const subscription = { mode: 'snapshot', resource, listener, onError };
    this.subscriptions.add(subscription);
    return () => this.subscriptions.delete(subscription);
  }

  subscribeFrom(resource, cursor, listener, onError = () => {}) {
    const subscription = { mode: 'delta', resource, cursor, listener, onError };
    this.subscriptions.add(subscription);
    return () => this.subscriptions.delete(subscription);
  }

  canResume() { return this.resumable; }

  publish(resource, event) {
    for (const subscription of this.subscriptions) {
      if (JSON.stringify(subscription.resource) === JSON.stringify(resource)) subscription.listener(event);
    }
  }

  fail(resource, error) {
    for (const subscription of this.subscriptions) {
      if (JSON.stringify(subscription.resource) === JSON.stringify(resource)) subscription.onError(error);
    }
  }

  invalidate(resource) {
    this.invalidations.push(resource);
    return Promise.resolve();
  }

  refreshSubscribed(matches = () => true) {
    for (const subscription of this.subscriptions) {
      if (matches(subscription.resource)) this.refreshes.push(subscription.resource);
    }
    return Promise.resolve();
  }
}

async function waitFor(check) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('condition was not reached');
}

function send(socket, message) {
  socket.emit('message', Buffer.from(JSON.stringify(message)), false);
}

function setup({
  listTmuxSessions, sendTmuxMessage, selectTmuxModel, selectTmuxCommand, dismissTmuxCommand, interruptTmuxSession, answerTmuxQuestion,
  sessionFeed, threadFeed, protocolEpoch = 'test-epoch',
} = {}) {
  const backends = Object.fromEntries(['codex', 'claude', 'qodercli'].map((provider) => [provider, new FakeBackend(provider)]));
  const registry = new AgentRegistry(backends, {
    listTmuxSessions, sendTmuxMessage, selectTmuxModel, selectTmuxCommand, dismissTmuxCommand, interruptTmuxSession, answerTmuxQuestion,
  });
  const hub = new AgentHub(registry, {
    defaultCwd: '/srv/codeck', hostname: 'devbox', sessionFeed, threadFeed, protocolEpoch,
  });
  return { backends, registry, hub };
}

test('Agent heartbeat replies without backend work or an RPC result', async () => {
  const { hub, backends } = setup();
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  socket.sent.length = 0;
  send(socket, { type: 'ping', id: 9 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(socket.sent, [{ type: 'pong', id: 9 }]);
  for (const backend of Object.values(backends)) assert.deepEqual(backend.calls, []);
  socket.close();
});

test('native question answers are bound to the active provider/thread/tmux subscription', async () => {
  const calls = [];
  const sessionFeed = new FakeSnapshotFeed();
  const { hub } = setup({ sessionFeed, answerTmuxQuestion: async params => { calls.push(params); return { submitted: true }; } });
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  send(socket, { type: 'openThread', id: 1, provider: 'qodercli', threadId: 'thread', tmuxSession: 'qoder', readOnly: true });
  await waitFor(() => socket.sent.some(message => message.id === 1));
  const answer = { type: 'answerSessionQuestion', provider: 'qodercli', threadId: 'thread', tmuxSession: 'qoder',
    questionId: 'question', answer: 'Skip scan' };
  send(socket, { ...answer, id: 2, tmuxSession: 'other' });
  send(socket, { ...answer, id: 3, provider: 'codex' });
  send(socket, { ...answer, id: 4 });
  await waitFor(() => socket.sent.some(message => message.id === 4));
  assert.equal(socket.sent.find(message => message.id === 2).ok, false);
  assert.equal(socket.sent.find(message => message.id === 3).ok, false);
  assert.deepEqual(calls, [{ provider: 'qodercli', threadId: 'thread', sessionName: 'qoder', questionId: 'question', answer: 'Skip scan' }]);
  assert.ok(sessionFeed.invalidations.includes('sessions'));
  socket.close();
});

test('latest-output requests neither create nor replace a thread subscription', async () => {
  const threadFeed = new FakeSnapshotFeed();
  const { backends, hub } = setup({ threadFeed });
  backends.codex.readLatestAgentOutput = async (threadId) => {
    backends.codex.calls.push({ method: 'readLatestAgentOutput', threadId });
    return { text: 'Complete reply\n  with whitespace' };
  };
  const socket = new FakeSocket();
  hub.handleConnection(socket, { streamVersion: 2 });

  send(socket, { type: 'readLatestAgentOutput', id: 1, provider: 'codex', threadId: ' thread-1 ' });
  await waitFor(() => socket.sent.some((message) => message.id === 1));
  assert.deepEqual(socket.sent.find((message) => message.id === 1), {
    id: 1, ok: true, result: { text: 'Complete reply\n  with whitespace' },
  });
  assert.equal(threadFeed.subscriptions.size, 0);

  send(socket, { type: 'openThread', id: 2, provider: 'claude', threadId: 'existing', readOnly: true });
  await waitFor(() => socket.sent.some((message) => message.id === 2));
  const subscription = [...threadFeed.subscriptions][0];
  send(socket, { type: 'readLatestAgentOutput', id: 3, provider: 'codex', threadId: 'thread-1' });
  await waitFor(() => socket.sent.some((message) => message.id === 3));
  assert.deepEqual([...threadFeed.subscriptions], [subscription]);
  assert.deepEqual(backends.codex.calls, [
    { method: 'readLatestAgentOutput', threadId: 'thread-1' },
    { method: 'readLatestAgentOutput', threadId: 'thread-1' },
  ]);
  socket.close();
});

test('latest-output RPC uses existing read-only SDK history without starting a query', async () => {
  for (const provider of ['claude', 'qodercli']) {
    const backend = new SdkAgentBackend({
      provider, label: provider,
      query: () => { assert.fail('a read request cannot start an Agent query'); },
      getSessionInfo: async (sessionId) => ({ sessionId, cwd: '/srv/project' }),
      getSessionMessages: async () => [
        { type: 'user', uuid: 'user-1', message: { content: 'Question' } },
        { type: 'assistant', uuid: 'agent-1', message: { content: [
          { type: 'text', text: 'First part' },
          { type: 'tool_use', id: 'tool-1', input: { secret: 'tool payload' } },
          { type: 'text', text: 'Second part' },
        ] } },
        { type: 'user', uuid: 'user-2', message: { content: 'No reply yet' } },
      ],
    });
    const hub = new AgentHub(new AgentRegistry({ [provider]: backend }));
    const socket = new FakeSocket();
    hub.handleConnection(socket, { streamVersion: 2 });
    send(socket, { type: 'readLatestAgentOutput', id: 1, provider, threadId: 'thread-1' });
    await waitFor(() => socket.sent.some((message) => message.id === 1));
    assert.deepEqual(socket.sent.find((message) => message.id === 1), {
      id: 1, ok: true, result: { text: 'First part\n\nSecond part' },
    });
    socket.close();
    backend.close();
  }
});

test('latest-output requests validate provider and thread identity', async () => {
  const { hub } = setup();
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  send(socket, { type: 'readLatestAgentOutput', id: 1, provider: 'unknown', threadId: 'thread-1' });
  send(socket, { type: 'readLatestAgentOutput', id: 2, provider: 'codex', threadId: ' ' });
  await waitFor(() => socket.sent.some((message) => message.id === 1)
    && socket.sent.some((message) => message.id === 2));
  assert.match(socket.sent.find((message) => message.id === 1).error, /Unknown provider/);
  assert.match(socket.sent.find((message) => message.id === 2).error, /Thread is required/);
  socket.close();
});

test('lists only the selected provider sessions that still exist in tmux', async () => {
  const listTmuxSessions = async () => [
    {
      name: 'newer-codex', createdAt: 3_000, activityAt: 30_000, hasRunningProcess: true,
      agent: { kind: 'codex', id: 'codex-live-new', name: 'Mobile review' },
    },
    {
      name: 'claude-work', createdAt: 2_000, activityAt: 20_000, hasRunningProcess: false,
      agent: { kind: 'claude', id: 'claude-live', name: 'Claude task' },
    },
    {
      name: 'older-codex', createdAt: 1_000, activityAt: 10_000, hasRunningProcess: false,
      agent: { kind: 'codex', id: 'codex-live-old', name: null },
    },
    { name: 'shell', createdAt: 500, activityAt: 5_000, hasRunningProcess: false, agent: null },
  ];
  const { backends, registry } = setup({ listTmuxSessions });
  backends.codex.listThreads = async () => ({ data: [
    { id: 'codex-stale', name: 'Exited history' },
    { id: 'codex-live-old', name: 'Old backend title' },
    { id: 'codex-live-new', name: 'New backend title' },
  ] });

  const result = await registry.listThreads('codex');

  assert.deepEqual(result.data.map((thread) => thread.id), ['codex-live-new', 'codex-live-old']);
  assert.deepEqual(result.data.map((thread) => thread.tmux), [
    {
      name: 'newer-codex', title: 'Mobile review', activityAt: 30_000,
      status: 'working', available: true,
    },
    {
      name: 'older-codex', title: 'older-codex', activityAt: 10_000,
      status: 'done', available: true,
    },
  ]);
});

test('matches a newly started tmux agent to its local SDK session without guessing across projects', async () => {
  const listTmuxSessions = async () => [
    {
      name: 'qoder-project', createdAt: 1_000, activityAt: 9_000, hasRunningProcess: false,
      agent: { kind: 'qodercli', id: null, name: 'qoder-project', cwd: '/srv/project', startedAt: 1_700_000_000_000, matchByStart: true },
    },
  ];
  const { backends, registry } = setup({ listTmuxSessions });
  backends.qodercli.listThreads = async () => ({ data: [
    { id: 'wrong-project', cwd: '/srv/other', createdAt: 1_700_000_001 },
    { id: 'too-old', cwd: '/srv/project', createdAt: 1_699_999_700 },
    { id: 'qoder-live', cwd: '/srv/project', createdAt: 1_700_000_015 },
  ] });

  const result = await registry.listThreads('qodercli');

  assert.deepEqual(result.data.map((thread) => thread.id), ['qoder-live']);
  assert.equal(result.data[0].tmux.name, 'qoder-project');
});

test('does not bind a bare Qoder resume to a nearby temporary transcript', async () => {
  const listTmuxSessions = async () => [
    {
      name: 'qoder-resume', createdAt: 1_000, activityAt: 9_000, hasRunningProcess: false,
      agent: {
        kind: 'qodercli', id: null, name: 'qoder-resume', cwd: '/srv/project',
        startedAt: 1_700_000_000_000, matchByStart: false,
      },
    },
  ];
  const { backends, registry } = setup({ listTmuxSessions });
  backends.qodercli.listThreads = async () => ({ data: [
    { id: 'temporary-session', cwd: '/srv/project', createdAt: 1_700_000_001 },
    { id: 'actual-session', cwd: '/srv/project', createdAt: 1_700_000_030 },
  ] });

  const result = await registry.listThreads('qodercli');

  assert.equal(result.data[0].id, 'tmux:qodercli:qoder-resume');
  assert.equal(result.data[0].tmux.available, false);
});

test('advertises and routes all three providers through one owner-scoped socket', async () => {
  const { backends, hub } = setup();
  const socket = new FakeSocket();
  hub.handleConnection(socket);

  assert.deepEqual(socket.sent[0], {
    type: 'ready',
    defaultCwd: '/srv/codeck',
    hostname: 'devbox',
    scopedSessionStop: true,
    protocol: { version: 1, epoch: 'test-epoch', commandReceiptTtlMs: 600_000 },
    providers: [
      { id: 'codex', label: 'Codex', capabilities: { ...backends.codex.capabilities, modelSelection: false, dismissCommands: [] } },
      { id: 'claude', label: 'Claude Code', capabilities: { ...backends.claude.capabilities, modelSelection: false, dismissCommands: [] } },
      { id: 'qodercli', label: 'QoderCLI', capabilities: { ...backends.qodercli.capabilities, modelSelection: false, dismissCommands: [] } },
    ],
  });

  for (const [index, provider] of ['codex', 'claude', 'qodercli'].entries()) {
    send(socket, { type: 'listThreads', id: index + 1, provider });
  }
  await waitFor(() => socket.sent.filter((message) => message.ok).length === 3);
  assert.equal(backends.codex.calls[0].method, 'listThreads');
  assert.equal(backends.claude.calls[0].method, 'listThreads');
  assert.equal(backends.qodercli.calls[0].method, 'listThreads');
  assert.equal(socket.sent.find((message) => message.id === 3).result.data[0].id, 'qodercli-thread');
});

test('streams shared session snapshots with an epoch and sequence', () => {
  const sessionFeed = new FakeSnapshotFeed();
  const { hub } = setup({ sessionFeed });
  const socket = new FakeSocket();
  hub.handleConnection(socket);

  const snapshot = { sessions: [{ name: 'skills', status: 'working' }], capabilities: { canManage: true } };
  sessionFeed.publish('sessions', { epoch: 'test-epoch', sequence: 7, snapshot });

  assert.deepEqual(socket.sent.at(-1), {
    type: 'sessionsSnapshot', version: 1,
    stream: { epoch: 'test-epoch', sequence: 7 },
    snapshot,
  });
  socket.close();
  assert.equal(sessionFeed.subscriptions.size, 0);
});

test('a V2 client subscribes sessions from its cursor and receives patches', async () => {
  const sessionFeed = new FakeSnapshotFeed();
  const { hub } = setup({ sessionFeed });
  const socket = new FakeSocket();
  hub.handleConnection(socket, { streamVersion: 2 });

  assert.equal(socket.sent[0].protocol.version, 2);
  assert.equal(sessionFeed.subscriptions.size, 0, 'V2 waits for the client cursor');
  const cursor = { epoch: 'test-epoch', sequence: 6 };
  send(socket, { type: 'subscribeSessions', cursor });
  await waitFor(() => sessionFeed.subscriptions.size === 1);
  assert.deepEqual([...sessionFeed.subscriptions][0], {
    mode: 'delta', resource: 'sessions', cursor,
    listener: [...sessionFeed.subscriptions][0].listener,
    onError: [...sessionFeed.subscriptions][0].onError,
  });

  sessionFeed.publish('sessions', {
    kind: 'delta', epoch: 'test-epoch', baseSequence: 6, sequence: 7,
    patch: [{ op: 'set', path: ['sessions', 0, 'status'], value: 'working' }],
    snapshot: { sessions: [{ name: 'skills', status: 'working' }] },
  });
  assert.deepEqual(socket.sent.at(-1), {
    type: 'sessionsPatch', version: 2,
    stream: { epoch: 'test-epoch', baseSequence: 6, sequence: 7 },
    patch: [{ op: 'set', path: ['sessions', 0, 'status'], value: 'working' }],
  });
});

test('a resumable V2 tmux thread skips another full backend load', async () => {
  const threadFeed = new FakeSnapshotFeed();
  threadFeed.resumable = true;
  const { backends, hub } = setup({ threadFeed });
  const socket = new FakeSocket();
  hub.handleConnection(socket, { streamVersion: 2 });
  const cursor = { epoch: 'test-epoch', sequence: 12 };

  send(socket, {
    type: 'openThread', id: 1, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'research', readOnly: true, streamCursor: cursor,
  });
  await waitFor(() => socket.sent.some((message) => message.id === 1));

  assert.equal(backends.codex.calls.length, 0);
  assert.deepEqual(socket.sent.find((message) => message.id === 1).result, {
    resumed: true, stream: cursor,
  });
  const subscription = [...threadFeed.subscriptions][0];
  assert.equal(subscription.mode, 'delta');
  assert.deepEqual(subscription.cursor, cursor);
});

test('V2 thread patches apply directly to the thread snapshot exposed to clients', async () => {
  const threadFeed = new FakeSnapshotFeed();
  const { hub } = setup({ threadFeed });
  const socket = new FakeSocket();
  hub.handleConnection(socket, { streamVersion: 2 });
  const target = { provider: 'codex', threadId: 'thread-1', tmuxSession: 'research' };
  send(socket, { type: 'openThread', id: 1, ...target, readOnly: true });
  await waitFor(() => socket.sent.some((message) => message.id === 1));

  const before = {
    thread: {
      id: 'thread-1',
      turns: [{
        id: 'turn-1', status: 'inProgress',
        items: [{ id: 'answer-1', type: 'agentMessage', text: 'partial' }],
      }],
    },
  };
  const after = structuredClone(before);
  after.thread.turns[0].items[0].text += ' answer';
  threadFeed.publish(target, {
    kind: 'snapshot', epoch: 'test-epoch', sequence: 1, snapshot: before,
  });
  const full = socket.sent.at(-1);
  threadFeed.publish(target, {
    kind: 'delta', epoch: 'test-epoch', baseSequence: 1, sequence: 2,
    patch: createSnapshotPatch(before, after), snapshot: after,
  });
  const delta = socket.sent.at(-1);

  assert.equal(full.type, 'threadSnapshot');
  assert.equal(delta.type, 'threadPatch');
  assert.deepEqual(applySnapshotPatch(full.thread, delta.patch), after.thread);
});

test('thread snapshot streams stay bound to provider, thread and tmux session', async () => {
  const threadFeed = new FakeSnapshotFeed();
  const { backends, hub } = setup({ threadFeed });
  const socket = new FakeSocket();
  hub.handleConnection(socket);

  send(socket, {
    type: 'openThread', id: 1, provider: 'codex', threadId: 'shared-thread',
    tmuxSession: 'skills', readOnly: true,
  });
  await waitFor(() => socket.sent.some((message) => message.id === 1));
  const target = { provider: 'codex', threadId: 'shared-thread', tmuxSession: 'skills' };
  assert.deepEqual(backends.codex.calls[0], {
    method: 'openThread', threadId: 'shared-thread',
    options: { readOnly: true, progressive: true },
  });
  threadFeed.publish(target, {
    epoch: 'test-epoch', sequence: 2,
    snapshot: { thread: { id: 'shared-thread', turns: [{ id: 'turn-1', items: [] }] } },
  });

  assert.deepEqual(socket.sent.at(-1), {
    type: 'threadSnapshot', version: 1, target,
    stream: { epoch: 'test-epoch', sequence: 2 },
    thread: { id: 'shared-thread', turns: [{ id: 'turn-1', items: [] }] },
  });

  send(socket, {
    type: 'openThread', id: 2, provider: 'codex', threadId: 'shared-thread',
    tmuxSession: 'codeck', readOnly: true,
  });
  await waitFor(() => socket.sent.some((message) => message.id === 2));
  const count = socket.sent.length;
  threadFeed.publish(target, {
    epoch: 'test-epoch', sequence: 3,
    snapshot: { thread: { id: 'shared-thread', turns: [] } },
  });
  assert.equal(socket.sent.length, count);
});

test('a progressive Codex reply is followed by the exact subscribed transcript', async () => {
  let registry;
  const threadFeed = createSnapshotFeed(
    ({ provider, threadId }) => registry.openThread(provider, threadId, { readOnly: true }),
    { epoch: 'test-epoch', intervalMs: 60_000 },
  );
  const setupResult = setup({ threadFeed });
  ({ registry } = setupResult);
  const { backends, hub } = setupResult;
  backends.codex.openThread = async (threadId, options) => {
    backends.codex.calls.push({ method: 'openThread', threadId, options });
    const count = options?.progressive ? 20 : 80;
    return {
      thread: {
        id: threadId,
        turns: Array.from({ length: count }, (_, index) => ({ id: `turn-${index}`, items: [] })),
      },
    };
  };
  const socket = new FakeSocket();
  hub.handleConnection(socket);

  send(socket, {
    type: 'openThread', id: 1, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'report', readOnly: true,
  });
  await waitFor(() => socket.sent.some((message) => message.id === 1));
  await waitFor(() => socket.sent.some((message) => message.type === 'threadSnapshot'));

  assert.equal(socket.sent.find((message) => message.id === 1).result.thread.turns.length, 20);
  assert.equal(socket.sent.find((message) => message.type === 'threadSnapshot').thread.turns.length, 80);
  assert.deepEqual(backends.codex.calls.map((call) => call.options), [
    { readOnly: true, progressive: true },
    { readOnly: true },
  ]);
  socket.close();
  threadFeed.close();
});

test('a fresh open reply is never overwritten by an older retained feed snapshot', async (t) => {
  for (const streamVersion of [1, 2]) {
    let value = { thread: { id: 'thread-1', turns: [{ id: 'old', items: [] }] } };
    let release;
    let gate;
    const threadFeed = createSnapshotFeed(async () => { await gate; return value; }, { intervalMs: 60_000 });
    t.after(() => threadFeed.close());
    const target = { provider: 'codex', threadId: 'thread-1', tmuxSession: 'report' };
    const retain = threadFeed.subscribeFrom(target, null, () => {});
    await threadFeed.refresh(target);
    retain();
    gate = new Promise(resolve => { release = resolve; });
    const { backends, hub } = setup({ threadFeed });
    backends.codex.openThread = async () => ({ thread: { id: 'thread-1', turns: [{ id: 'old', items: [] }, { id: 'new', items: [] }] } });
    value = await backends.codex.openThread();
    const socket = new FakeSocket();
    hub.handleConnection(socket, { streamVersion });
    send(socket, { type: 'openThread', id: 1, ...target, readOnly: true });
    await waitFor(() => socket.sent.some(message => message.id === 1));
    const stale = socket.sent.filter(message => message.type === 'threadSnapshot' && !message.thread.turns.some(turn => turn.id === 'new'));
    release();
    await waitFor(() => socket.sent.some(message => message.type === 'threadSnapshot' && message.thread.turns.some(turn => turn.id === 'new')));
    assert.deepEqual(stale, [], `V${streamVersion}: no cached rollback after the fresh RPC reply`);
    socket.close();
  }
});

test('tmux activity transitions wake the transcript subscription at start and completion', async () => {
  const sessionFeed = new FakeSnapshotFeed();
  const threadFeed = new FakeSnapshotFeed();
  const { hub } = setup({ sessionFeed, threadFeed });
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  const target = { provider: 'qodercli', threadId: 'thread-1', tmuxSession: 'research' };
  send(socket, { type: 'openThread', id: 1, ...target, readOnly: true });
  await waitFor(() => socket.sent.some((message) => message.id === 1));

  sessionFeed.publish('sessions', {
    epoch: 'test-epoch', sequence: 1,
    snapshot: { sessions: [{ name: 'research', status: 'done' }] },
  });
  sessionFeed.publish('sessions', {
    epoch: 'test-epoch', sequence: 2,
    snapshot: { sessions: [{ name: 'research', status: 'working' }] },
  });
  sessionFeed.publish('sessions', {
    epoch: 'test-epoch', sequence: 3,
    snapshot: { sessions: [{ name: 'research', status: 'done' }] },
  });

  assert.deepEqual(threadFeed.refreshes, [target]);
  assert.deepEqual(threadFeed.invalidations, [target]);
});

test('a completed provider turn immediately reconciles its subscribed transcript', async () => {
  const threadFeed = new FakeSnapshotFeed();
  const { backends, hub } = setup({ threadFeed });
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  const target = { provider: 'codex', threadId: 'thread-1', tmuxSession: 'skills' };

  send(socket, { type: 'openThread', id: 1, ...target, readOnly: true });
  await waitFor(() => socket.sent.some((message) => message.id === 1));
  backends.codex.emit('notification', {
    method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1' } },
  });
  await waitFor(() => threadFeed.invalidations.length === 1);

  assert.deepEqual(threadFeed.invalidations, [target]);
});

test('a client can release an active transcript subscription', async () => {
  const threadFeed = new FakeSnapshotFeed();
  const { hub } = setup({ threadFeed });
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  send(socket, {
    type: 'openThread', id: 1, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'skills', readOnly: true,
  });
  await waitFor(() => socket.sent.some((message) => message.id === 1));
  assert.equal(threadFeed.subscriptions.size, 1);

  send(socket, { type: 'unsubscribeThread', id: 2 });
  await waitFor(() => socket.sent.some((message) => message.id === 2));

  assert.equal(threadFeed.subscriptions.size, 0);
});

test('deduplicates a retried tmux send by command id', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const messages = [];
  const { hub } = setup({
    sendTmuxMessage: async (params) => {
      messages.push(params);
      await gate;
      return { terminalWorking: true };
    },
  });
  const first = new FakeSocket();
  const retry = new FakeSocket();
  hub.handleConnection(first);
  hub.handleConnection(retry);
  const request = {
    type: 'sendSessionMessage', provider: 'claude', threadId: 'thread-1',
    tmuxSession: 'work', text: 'Review mobile', commandId: 'command-12345678',
  };

  send(first, { ...request, id: 1 });
  send(retry, { ...request, id: 2 });
  await waitFor(() => messages.length === 1);
  release();
  await waitFor(() => first.sent.some((message) => message.id === 1)
    && retry.sent.some((message) => message.id === 2));

  assert.equal(messages.length, 1);
  assert.deepEqual(first.sent.find((message) => message.id === 1).result, {
    terminalWorking: true,
    command: { id: 'command-12345678', status: 'accepted' },
  });
  assert.deepEqual(retry.sent.find((message) => message.id === 2).result,
    first.sent.find((message) => message.id === 1).result);
});

test('restores accepted no-turn tmux messages after reconnect until the transcript catches up', async () => {
  const anchor = {
    id: 'user-anchor', type: 'userMessage',
    content: [{ type: 'text', text: 'Start the long task' }],
  };
  const actual = [];
  const threadFeed = new FakeSnapshotFeed();
  const { backends, hub } = setup({
    sendTmuxMessage: async () => ({ terminalWorking: true }),
    threadFeed,
  });
  backends.codex.openThread = async (threadId, options) => {
    backends.codex.calls.push({ method: 'openThread', threadId, options });
    return {
      thread: {
        id: threadId,
        turns: [{ id: 'turn-interrupted', status: 'interrupted', items: [anchor, ...actual] }],
      },
    };
  };

  const first = new FakeSocket();
  hub.handleConnection(first);
  send(first, {
    type: 'openThread', id: 1, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'research', readOnly: true,
  });
  await waitFor(() => first.sent.some((message) => message.id === 1));
  send(first, {
    type: 'sendSessionMessage', id: 2, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'research', text: '怎么样了', commandId: 'command-no-turn-1',
    baselineVersion: 2, baselineUserMessageId: 'user-anchor',
    baselineTurnId: 'turn-interrupted', baselineMatchingTextCount: 0,
  });
  await waitFor(() => first.sent.some((message) => message.id === 2));
  const target = { provider: 'codex', threadId: 'thread-1', tmuxSession: 'research' };
  threadFeed.publish(target, {
    epoch: 'test-epoch', sequence: 2,
    snapshot: {
      thread: {
        id: 'thread-1',
        turns: [{ id: 'turn-interrupted', status: 'interrupted', items: [anchor] }],
      },
    },
  });
  assert.deepEqual(first.sent.at(-1).thread.turns.flatMap((turn) => turn.items)
    .filter((item) => item.delivery)
    .map((item) => item.id), ['delivery:command-no-turn-1']);
  first.close();

  const second = new FakeSocket();
  hub.handleConnection(second);
  send(second, {
    type: 'openThread', id: 3, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'research', readOnly: true,
  });
  await waitFor(() => second.sent.some((message) => message.id === 3));
  let opened = second.sent.find((message) => message.id === 3).result.thread;
  assert.deepEqual(opened.turns.flatMap((turn) => turn.items)
    .filter((item) => item.delivery)
    .map((item) => item.content[0].text), ['怎么样了']);

  send(second, {
    type: 'sendSessionMessage', id: 4, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'research', text: '怎么样了', commandId: 'command-no-turn-2',
    baselineVersion: 2, baselineUserMessageId: 'user-anchor',
    baselineTurnId: 'turn-interrupted', baselineMatchingTextCount: 1,
  });
  await waitFor(() => second.sent.some((message) => message.id === 4));
  second.close();

  actual.push({
    id: 'user-actual-1', type: 'userMessage',
    content: [{ type: 'text', text: '怎么样了' }],
  });
  const third = new FakeSocket();
  hub.handleConnection(third);
  send(third, {
    type: 'openThread', id: 5, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'research', readOnly: true,
  });
  await waitFor(() => third.sent.some((message) => message.id === 5));
  opened = third.sent.find((message) => message.id === 5).result.thread;
  assert.deepEqual(opened.turns.flatMap((turn) => turn.items)
    .filter((item) => item.delivery)
    .map((item) => item.id), ['delivery:command-no-turn-2']);

  actual.push({
    id: 'user-actual-2', type: 'userMessage',
    content: [{ type: 'text', text: '怎么样了' }],
  });
  const fourth = new FakeSocket();
  hub.handleConnection(fourth);
  send(fourth, {
    type: 'openThread', id: 6, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'research', readOnly: true,
  });
  await waitFor(() => fourth.sent.some((message) => message.id === 6));
  opened = fourth.sent.find((message) => message.id === 6).result.thread;
  assert.equal(opened.turns.flatMap((turn) => turn.items)
    .filter((item) => item.delivery).length, 0);
});

test('Qoder not-sent is an explicit error, never a delivery receipt', async () => {
  const { backends, hub } = setup({ sendTmuxMessage: async () => ({ submissionStatus: 'not-sent' }) });
  const socket = new FakeSocket(); hub.handleConnection(socket);
  send(socket, { type: 'sendSessionMessage', id: 1, provider: 'qodercli', threadId: 'thread-1',
    tmuxSession: 'work', text: 'First\nSecond', commandId: 'no-injection' });
  await waitFor(() => socket.sent.some(message => message.id === 1));
  assert.match(socket.sent.find(message => message.id === 1).error || '', /未注入/);
  assert.equal(backends.qodercli.calls.some(call => call.method === 'recordSessionMessage'), false);
  socket.close();
});

for (const [provider, submissionStatus] of [
  ['codex', 'submitted'], ['codex', 'unconfirmed'], ['codex', undefined], ['codex', 'unknown'],
  ['claude', undefined], ['qodercli', undefined], ['qodercli', 'submitted'], ['qodercli', 'unconfirmed'],
  ['qodercli', 'attempted'],
]) {
  test(`${provider} retains ${submissionStatus ?? 'missing'} submission status across cold reconnect without another tmux injection`, async () => {
    const threadFeed = new FakeSnapshotFeed();
    const messages = [];
    const { backends, hub } = setup({
      threadFeed,
      sendTmuxMessage: async (params) => {
        messages.push(params);
        return { terminalWorking: true, submissionStatus };
      },
    });
    const expectedStatus = provider !== 'codex' && submissionStatus === undefined
      ? undefined : submissionStatus === 'submitted' ? 'submitted' : 'unconfirmed';
    const backend = backends[provider];
    const anchor = {
      id: 'user-anchor', type: 'userMessage', content: [{ type: 'text', text: 'Start' }],
    };
    backend.turns = [{ id: 'turn-1', status: 'completed', items: [anchor] }];
    const target = { provider, threadId: 'thread-1', tmuxSession: 'skills' };
    const request = {
      type: 'sendSessionMessage', ...target, text: 'Check the skills implementation',
      commandId: 'command-submission-1', baselineVersion: 2,
      baselineUserMessageId: 'user-anchor', baselineTurnId: 'turn-1', baselineMatchingTextCount: 0,
    };
    const first = new FakeSocket();
    hub.handleConnection(first, { streamVersion: 2 });
    send(first, { ...request, id: 1 });
    await waitFor(() => first.sent.some((message) => message.id === 1));
    const accepted = first.sent.find((message) => message.id === 1);
    assert.equal(accepted.ok, true);
    assert.equal(accepted.result.command.status, 'accepted', 'transport acceptance is not transcript confirmation');
    first.close();

    const second = new FakeSocket();
    hub.handleConnection(second, { streamVersion: 2 });
    send(second, { type: 'openThread', ...target, readOnly: true, id: 2 });
    await waitFor(() => second.sent.some((message) => message.id === 2));
    const opened = second.sent.find((message) => message.id === 2).result.thread;
    const pending = opened.turns.flatMap((turn) => turn.items).filter((item) => item.delivery);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].delivery.status, 'accepted');
    assert.equal(pending[0].delivery.submissionStatus, expectedStatus);

    send(second, { ...request, id: 3 });
    await waitFor(() => second.sent.some((message) => message.id === 3));
    assert.deepEqual(second.sent.find((message) => message.id === 3).result, accepted.result);
    assert.equal(messages.length, 1, 'a retry must not paste or submit again');
    const recorded = backend.calls.filter((call) => call.method === 'recordSessionMessage');
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].params.submissionStatus, expectedStatus);

    threadFeed.publish(target, {
      kind: 'snapshot', epoch: 'test-epoch', sequence: 1,
      snapshot: { thread: { id: 'thread-1', turns: backend.turns } },
    });
    assert.equal(second.sent.at(-1).thread.turns.flatMap((turn) => turn.items)
      .find((item) => item.delivery).delivery.submissionStatus, expectedStatus);

    backend.turns = [{ id: 'turn-1', status: 'completed', items: [anchor, {
      id: 'user-actual', type: 'userMessage', content: [{ type: 'text', text: request.text }],
    }] }];
    threadFeed.publish(target, {
      kind: 'snapshot', epoch: 'test-epoch', sequence: 2,
      snapshot: { thread: { id: 'thread-1', turns: backend.turns } },
    });
    assert.equal(second.sent.at(-1).thread.turns.flatMap((turn) => turn.items)
      .some((item) => item.delivery), false, 'only the actual user message clears the pending marker');
    assert.equal(hub.sessionMessageReceipts.size, 0);
    send(second, { ...request, id: 4 });
    await waitFor(() => second.sent.some((message) => message.id === 4));
    assert.deepEqual(second.sent.find((message) => message.id === 4).result, accepted.result);
    assert.equal(messages.length, 1, 'a retry after transcript confirmation must not inject again');
    assert.equal(hub.sessionMessageReceipts.size, 0, 'replaying the command cannot recreate a settled receipt');
    second.close();
  });
}

test('Qoder captures its source boundary before injection and accepts source receipts after compaction', async () => {
  const calls = [];
  const threadFeed = new FakeSnapshotFeed();
  const { backends, hub } = setup({ threadFeed, sendTmuxMessage: async () => {
    calls.push('inject'); return { submissionStatus: 'unconfirmed' };
  } });
  backends.qodercli.prepareSessionMessage = async () => { calls.push('prepare'); return { offset: 42 }; };
  backends.qodercli.recordSessionMessage = params => {
    calls.push('record'); assert.deepEqual(params.deliveryBaseline, { offset: 42 });
  };
  const target = { provider: 'qodercli', threadId: 'qoder-1', tmuxSession: 'qoder' };
  const socket = new FakeSocket();
  hub.handleConnection(socket, { streamVersion: 2 });
  send(socket, { type: 'sendSessionMessage', id: 1, ...target,
    text: 'Continue', commandId: 'command-qoder', baselineVersion: 2,
    baselineUserMessageId: 'old-user', baselineTurnId: 'old-turn', baselineMatchingTextCount: 0,
  });
  await waitFor(() => socket.sent.some(message => message.id === 1));
  assert.equal(socket.sent.find(message => message.id === 1).ok, true);
  assert.deepEqual(calls, ['prepare', 'inject', 'record']);
  threadFeed.publish(target, { kind: 'snapshot', epoch: 'test', sequence: 1, snapshot: { thread: {
    id: target.threadId, turns: [], truncated: true, unconfirmedDeliveryIds: ['command-qoder'],
  } } });
  assert.equal(socket.sent.at(-1).thread.turns[0].items[0].delivery.status, 'unknown');
  threadFeed.publish(target, { kind: 'snapshot', epoch: 'test', sequence: 2, snapshot: { thread: {
    id: target.threadId, turns: [], truncated: true, receivedDeliveryIds: ['command-qoder'],
  } } });
  assert.equal(socket.sent.at(-1).thread.turns[0].items[0].delivery.status, 'received');
  assert.equal(socket.sent.at(-1).thread.turns[0].items[0].delivery.submissionStatus, 'submitted');
  assert.equal(hub.sessionMessageReceipts.size, 1, 'keep the message until the real transcript replaces it');
  threadFeed.publish(target, { kind: 'snapshot', epoch: 'test', sequence: 1, snapshot: { thread: {
    id: target.threadId, turns: [], truncated: true,
    deliveryConfirmations: [{ commandId: 'command-qoder', itemId: 'actual-user' }],
  } } });
  assert.equal(hub.sessionMessageReceipts.size, 0);
  assert.equal(socket.sent.at(-1).thread.turns.flatMap(turn => turn.items).some(item => item.delivery), false);
  socket.close();
});

test('Codex no-turn receipt recovers a missed completed-turn input and notifies the subscribed feed', async () => {
  const anchor = { id: 'anchor', type: 'userMessage', content: [{ type: 'text', text: 'Start' }] };
  const actual = { id: 'actual', type: 'userMessage', content: [{ type: 'text', text: '可以' }] };
  const output = { id: 'output', type: 'agentMessage', text: 'Earlier answer' };
  const old = { id: 'turn', status: 'completed', items: [anchor, output] };
  const app = new EventEmitter();
  let release;
  let fullReads = 0;
  app.close = () => {};
  app.request = async (method, params) => {
    if (method === 'thread/read') return { thread: { id: 'thread' } };
    if (method === 'thread/items/list') return new Promise(resolve => { release = () => resolve({
      data: [actual, output, anchor].map(item => ({ turnId: 'turn', item })),
    }); });
    if (params.itemsView === 'full') fullReads++;
    return { data: [old] };
  };
  const backend = new CodexAgentBackend(app);
  let sends = 0;
  const registry = new AgentRegistry({ codex: backend }, {
    sendTmuxMessage: async () => { sends++; return { submissionStatus: 'submitted' }; },
  });
  const feed = new FakeSnapshotFeed();
  const hub = new AgentHub(registry, { threadFeed: feed });
  const socket = new FakeSocket();
  hub.handleConnection(socket, { streamVersion: 2 });
  const target = { provider: 'codex', threadId: 'thread', tmuxSession: 'research' };
  await backend.openThread('thread', { readOnly: true });
  send(socket, { id: 1, type: 'sendSessionMessage', ...target, commandId: 'command-recovery', text: '可以',
    baselineVersion: 2, baselineUserMessageId: 'anchor', baselineTurnId: 'turn', baselineMatchingTextCount: 0,
  });
  await waitFor(() => socket.sent.some(message => message.id === 1));
  send(socket, { id: 2, type: 'openThread', ...target, readOnly: true });
  await waitFor(() => socket.sent.some(message => message.id === 2));
  assert.equal(socket.sent.find(message => message.id === 2).result.thread.turns
    .flatMap(turn => turn.items).some(item => item.delivery), true, 'openThread must return before the held page');
  const invalidations = feed.invalidations.length;
  release();
  await waitFor(() => feed.invalidations.length > invalidations);
  const recovered = await backend.openThread('thread', { readOnly: true });
  feed.publish(target, { kind: 'snapshot', epoch: 'test', sequence: 1, snapshot: recovered });
  assert.equal(hub.sessionMessageReceipts.size, 0);
  const final = socket.sent.at(-1).thread;
  assert.deepEqual(final.turns[0].items.map(item => item.id), ['anchor', 'output', 'actual']);
  assert.deepEqual(final.deliveryConfirmations, [{ commandId: 'command-recovery', itemId: 'actual' }]);
  assert.equal(sends, 1);
  assert.equal(fullReads, 1, 'recovery must not force another full transcript read');
  socket.close();
  backend.close();
});

test('Codex reconnect restores confirmation hints without injecting terminal input', async () => {
  const anchor = { id: 'anchor', type: 'userMessage', content: [{ type: 'text', text: 'Start' }] };
  const actual = { id: 'actual', type: 'userMessage', content: [{ type: 'text', text: '可以' }] };
  const app = new EventEmitter();
  app.close = () => {};
  app.request = async method => method === 'thread/read' ? { thread: { id: 'thread' } }
    : { data: [{ id: 'turn', status: 'completed', items: [anchor, actual] }] };
  const backend = new CodexAgentBackend(app);
  let injections = 0;
  const registry = new AgentRegistry({ codex: backend }, { sendTmuxMessage: async () => { injections++; } });
  const hub = new AgentHub(registry);
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  const hint = { commandId: 'command-restored', text: '可以', baselineVersion: 2,
    baselineUserMessageId: 'anchor', baselineTurnId: 'turn', baselineMatchingTextCount: 0 };
  send(socket, { id: 1, type: 'openThread', provider: 'codex', threadId: 'thread', readOnly: true,
    tmuxSession: 'research', deliveryReceipts: [hint] });
  await waitFor(() => socket.sent.some(message => message.id === 1));
  const response = socket.sent.find(message => message.id === 1);
  assert.equal(response.ok, true);
  assert.deepEqual(response.result.thread.deliveryConfirmations, [{ commandId: hint.commandId, itemId: 'actual' }]);
  assert.equal(injections, 0);
  socket.close();
  backend.close();
});

test('AGY retires only a duplicate answered progress check after the conversation moves on', async () => {
  for (const text of [AUTONOMY_PROGRESS_PROMPT, '执行下一步']) {
    const agy = new FakeBackend('agy');
    const sent = [];
    const hub = new AgentHub(new AgentRegistry({ agy }, { sendTmuxMessage: async input => {
      sent.push(input.text);
      return text === AUTONOMY_PROGRESS_PROMPT ? {} : { inputReceived: true };
    } }));
    const socket = new FakeSocket();
    hub.handleConnection(socket);
    const target = { provider: 'agy', threadId: 'conversation', tmuxSession: 'label' };
    const request = async (id, type, payload = {}) => {
      send(socket, { id, type, ...target, ...payload });
      await waitFor(() => socket.sent.some(message => message.id === id));
      const reply = socket.sent.find(message => message.id === id);
      assert.equal(reply.ok, true, reply.error);
      return reply.result.thread;
    };
    const user = (id, content) => ({ id, items: [{ id: 'u-' + id, type: 'userMessage', content }] });
    const pending = thread => thread.turns.flatMap(turn => turn.items).filter(item => item.delivery).map(item => item.delivery.commandId);
    agy.turns = [user('725', '最初的消息')];
    for (const n of [0, 1]) {
      await request(n + 1, 'sendSessionMessage', { commandId: 'command-' + n, text, baselineVersion: 2,
        baselineTurnId: '725', baselineUserMessageId: 'u-725', baselineMatchingTextCount: n });
    }
    agy.turns.push(user('800', text));
    agy.turns.push(user('858', '新的事情'));
    const queued = await request(3, 'openThread');
    assert.deepEqual(pending(queued), ['command-1'], 'a later user alone is insufficient');
    assert.equal(queued.turns.flatMap(turn => turn.items).find(i => i.delivery).delivery.status,
      text === AUTONOMY_PROGRESS_PROMPT ? 'accepted' : 'received');
    agy.turns.pop();
    agy.turns[1].items.push({ id: 'answer', type: 'agentMessage', text: '已核验进展' });
    assert.deepEqual(pending(await request(4, 'openThread')), ['command-1'], 'the second check may still receive a reply');
    agy.turns.push(user('858', '新的事情'));
    const latest = await request(5, 'openThread');
    if (text === AUTONOMY_PROGRESS_PROMPT) {
      assert.deepEqual(latest.dismissedDeliveryIds, ['command-1']);
      assert.deepEqual(latest.turns, agy.turns);
    } else {
      assert.deepEqual(pending(latest), ['command-1']);
      agy.turns.push(user('910', text));
      assert.deepEqual((await request(6, 'openThread')).turns, agy.turns);
    }
    assert.deepEqual(sent, [text, text]);
    socket.close();
  }
});

test('AGY reconnect can retire a client-held progress receipt after a service restart without sending', async () => {
  const agy = new FakeBackend('agy');
  agy.turns = [
    { id: 'before', items: [{ type: 'userMessage', id: 'u1', content: 'start' }] },
    { id: 'answered', items: [{ type: 'userMessage', id: 'u2', content: AUTONOMY_PROGRESS_PROMPT },
      { type: 'agentMessage', id: 'a2', text: 'progress' }] },
    { id: 'later', items: [{ type: 'userMessage', id: 'u3', content: 'next' }] },
  ];
  const hub = new AgentHub(new AgentRegistry({ agy }, { sendTmuxMessage: () => assert.fail('must not inject') }));
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  send(socket, { id: 1, type: 'openThread', provider: 'agy', threadId: 'conversation', tmuxSession: 'label', readOnly: true,
    deliveryReceipts: [{ commandId: 'command-old', text: AUTONOMY_PROGRESS_PROMPT, baselineVersion: 2,
      baselineUserMessageId: 'u1', baselineTurnId: 'before', baselineMatchingTextCount: 1 }] });
  await waitFor(() => socket.sent.some(message => message.id === 1));
  const thread = socket.sent.find(m => m.id === 1).result.thread;
  assert.deepEqual(thread.dismissedDeliveryIds, ['command-old']);
  assert.deepEqual(thread.turns, agy.turns);
  socket.close();
});

test('a late tmux send result cannot recreate a dismissed receipt', async () => {
  let release;
  const { hub } = setup({ sendTmuxMessage: () => new Promise(resolve => { release = resolve; }) });
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  const target = { provider: 'codex', threadId: 'conversation', tmuxSession: 'work' };
  send(socket, { id: 1, type: 'sendSessionMessage', ...target, commandId: 'command-late', text: 'work',
    baselineVersion: 2, baselineMatchingTextCount: 0 });
  await waitFor(() => release);
  send(socket, { id: 2, type: 'dismissSessionDelivery', ...target, deliveryId: 'command-late' });
  await waitFor(() => socket.sent.some(m => m.id === 2 && m.ok));
  release({});
  await waitFor(() => socket.sent.some(m => m.id === 1 && m.ok));
  send(socket, { id: 3, type: 'openThread', ...target });
  await waitFor(() => socket.sent.some(m => m.id === 3));
  const thread = socket.sent.find(m => m.id === 3).result.thread;
  assert.deepEqual(thread.dismissedDeliveryIds, ['command-late']);
  assert.deepEqual(thread.turns, []);
  socket.close();
});

test('AGY with no transcript confirmation stops waiting, refreshes subscribers and still accepts late evidence', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const feed = new FakeSnapshotFeed(), agy = new FakeBackend('agy');
  const hub = new AgentHub(new AgentRegistry({ agy }, { sendTmuxMessage: async () => ({}) }), { threadFeed: feed });
  const socket = new FakeSocket();
  hub.handleConnection(socket, { streamVersion: 2 });
  const target = { provider: 'agy', threadId: 'conversation', tmuxSession: 'label' };
  agy.turns = [{ id: 'turn', items: [{ id: 'anchor', type: 'userMessage', content: 'start' }] }];
  send(socket, { id: 1, type: 'sendSessionMessage', ...target, commandId: 'command-late', text: 'work', baselineVersion: 2,
    baselineUserMessageId: 'anchor', baselineTurnId: 'turn', baselineMatchingTextCount: 0 });
  await new Promise(setImmediate);
  assert.equal(socket.sent.find(m => m.id === 1)?.ok, true);
  const publish = sequence => feed.publish(target, { kind: 'snapshot', sequence, epoch: 'test',
    snapshot: { thread: { id: target.threadId, turns: agy.turns } } });
  const latest = () => socket.sent.findLast(m => m.type === 'threadSnapshot').thread;
  publish(1);
  assert.equal(latest().turns.at(-1).items[0].delivery.status, 'accepted');
  const invalidations = feed.invalidations.length;
  t.mock.timers.tick(60_001);
  assert.deepEqual(feed.invalidations.slice(invalidations), [target]);
  publish(2);
  assert.equal(latest().turns.at(-1).items[0].delivery.status, 'unknown');
  agy.turns.push({ id: 'next', items: [{ id: 'actual', type: 'userMessage', content: 'work' }] });
  publish(3);
  assert.deepEqual(latest().turns, agy.turns);
  socket.close();
});

test('edited-message receipts restore at their anchor and can be dismissed without confirming or resending', async () => {
  const app = new EventEmitter(); app.close = () => {};
  const short = '？按钮不希望干扰agent当前节奏';
  const turns = [
    { id: 'before', status: 'completed', items: [{ id: 'anchor', type: 'userMessage', content: 'Previous' },
      { id: 'output', type: 'agentMessage', text: 'Working' }] },
    { id: 'after', status: 'completed', items: [{ id: 'actual', type: 'userMessage', content: `${short} A按钮则是进入自主模式` }] },
  ];
  app.request = async method => method === 'thread/read' ? { thread: { id: 'thread' } }
    : method === 'thread/items/list' ? { data: [] } : { data: [...turns].reverse() };
  const backend = new CodexAgentBackend(app);
  const registry = new AgentRegistry({ codex: backend }, { sendTmuxMessage: () => assert.fail('must not resend') });
  const hub = new AgentHub(registry); const socket = new FakeSocket(); hub.handleConnection(socket);
  const target = { provider: 'codex', threadId: 'thread', tmuxSession: 'work' };
  const hint = { commandId: 'command-edited', text: short, baselineVersion: 2,
    baselineUserMessageId: 'anchor', baselineTurnId: 'before', baselineLastItemId: 'output', baselineMatchingTextCount: 0 };
  const request = async (id, type, payload = {}) => {
    send(socket, { id, type, ...target, ...payload }); await waitFor(() => socket.sent.some(message => message.id === id));
    return socket.sent.find(message => message.id === id);
  };
  const opened = await request(1, 'openThread', { readOnly: true, deliveryReceipts: [hint] });
  assert.deepEqual(opened.result.thread.deliveryConfirmations, []);
  assert.equal(opened.result.thread.turns[0].items.at(-1).id, 'delivery:command-edited');
  assert.equal(opened.result.thread.turns.at(-1).id, 'after');
  assert.equal((await request(2, 'dismissSessionDelivery', { deliveryId: hint.commandId, tmuxSession: 'wrong' })).ok, false);
  assert.equal((await request(3, 'dismissSessionDelivery', { deliveryId: hint.commandId })).ok, true);
  const reopened = await request(4, 'openThread', { readOnly: true, deliveryReceipts: [hint] });
  assert.deepEqual(reopened.result.thread.dismissedDeliveryIds, [hint.commandId]);
  assert.equal(reopened.result.thread.turns.flatMap(turn => turn.items).some(item => item.delivery), false);
  assert.equal(backend.deliveryRecovery.receipts.size, 0);
  assert.deepEqual(reopened.result.thread.deliveryConfirmations, []);
  socket.close(); backend.close();
});

test('receipt dismissal reaches another V2 subscriber even when the backend snapshot is unchanged', async () => {
  const feed = new FakeSnapshotFeed();
  const { hub, backends } = setup({ threadFeed: feed });
  const target = { provider: 'codex', threadId: 'thread', tmuxSession: 'work' };
  backends.codex.turns = [{ id: 'turn', items: [{ id: 'anchor', type: 'userMessage', content: 'Start' }] }];
  const hint = { commandId: 'command-dismiss', text: 'unknown', baselineVersion: 2,
    baselineUserMessageId: 'anchor', baselineTurnId: 'turn', baselineMatchingTextCount: 0 };
  const sockets = [new FakeSocket(), new FakeSocket()];
  for (const socket of sockets) {
    hub.handleConnection(socket, { streamVersion: 2 });
    send(socket, { id: 1, type: 'openThread', ...target, readOnly: true, deliveryReceipts: [hint] });
    await waitFor(() => socket.sent.some(message => message.id === 1));
  }
  send(sockets[0], { id: 2, type: 'dismissSessionDelivery', ...target, deliveryId: hint.commandId });
  await waitFor(() => sockets[0].sent.some(message => message.id === 2));
  feed.publish(target, { kind: 'synchronized', epoch: 'test-epoch', sequence: 1,
    snapshot: { thread: { id: 'thread', turns: backends.codex.turns } } });
  for (const socket of sockets) {
    const clean = socket.sent.findLast(message => message.type === 'threadSnapshot').thread;
    assert.deepEqual(clean.dismissedDeliveryIds, [hint.commandId]);
    assert.equal(clean.turns.flatMap(turn => turn.items).some(item => item.delivery), false);
    socket.close();
  }
});

test('restored Codex hints remain unknown without transcript evidence and reject malformed batches atomically', async () => {
  const app = new EventEmitter();
  app.close = () => {};
  app.request = async method => method === 'thread/read' ? { thread: { id: 'thread' } } : { data: [] };
  const backend = new CodexAgentBackend(app);
  const registry = new AgentRegistry({ codex: backend }, { sendTmuxMessage: async () => { throw new Error('must not send'); } });
  const hub = new AgentHub(registry);
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  const target = { type: 'openThread', provider: 'codex', threadId: 'thread', readOnly: true, tmuxSession: 'research' };
  const hint = { commandId: 'command-restored', text: '可以', baselineVersion: 2,
    baselineUserMessageId: 'anchor', baselineTurnId: 'turn', baselineMatchingTextCount: 0,
    submissionStatus: 'submitted', itemId: 'forged-confirmation' };
  send(socket, { ...target, id: 1, deliveryReceipts: [hint, { ...hint, commandId: 'bad' }] });
  await waitFor(() => socket.sent.some(message => message.id === 1));
  assert.equal(socket.sent.find(message => message.id === 1).ok, false);
  assert.equal(backend.deliveryRecovery.receipts.size, 0);
  for (const id of [2, 3]) {
    send(socket, { ...target, id, deliveryReceipts: [hint] });
    await waitFor(() => socket.sent.some(message => message.id === id));
    const thread = socket.sent.find(message => message.id === id).result.thread;
    assert.deepEqual(thread.deliveryConfirmations, []);
    assert.deepEqual(thread.unconfirmedDeliveryIds, ['command-restored']);
    assert.equal(thread.turns.flatMap(turn => turn.items).find(item => item.delivery)?.delivery.status, 'unknown');
  }
  assert.equal(backend.deliveryRecovery.receipts.size, 1);
  socket.close();
  backend.close();
});

test('Codex submitted receipts need evidence even when their anchors leave the window', async () => {
  const { resolvedForTest } = await import('../src/agent-connection.js');
  assert.equal(resolvedForTest({ truncated: true, turns: [] }, {
    provider: 'codex', baselineVersion: 2, baselineUserMessageId: 'old', baselineMatchingTextCount: 0,
    text: '可以', submissionStatus: 'submitted',
  }), false);
});

test('Codex cold reconnect clears an unconfirmed old-turn delivery only after a matching real user in a new turn', async () => {
  const text = 'Check the skills implementation';
  const user = (id) => ({ id, type: 'userMessage', content: [{ type: 'text', text }] });
  let turns = [{ id: 'turn-old', status: 'inProgress', items: [user('user-anchor')] }];
  const appServer = new EventEmitter();
  appServer.request = async (method, params) => method === 'thread/read'
    ? { thread: { id: 'thread-1' } }
    : { data: [...turns].reverse().slice(0, params.limit), nextCursor: null };
  appServer.close = () => {};
  const backend = new CodexAgentBackend(appServer);
  let injections = 0;
  const registry = new AgentRegistry({ codex: backend }, {
    sendTmuxMessage: async () => { injections += 1; return { submissionStatus: 'unconfirmed' }; },
  });
  const hub = new AgentHub(registry);
  const target = { provider: 'codex', threadId: 'thread-1', tmuxSession: 'skills' };
  const request = {
    type: 'sendSessionMessage', ...target, text, turnId: 'turn-old', mode: 'steer',
    commandId: 'command-cross-turn', baselineVersion: 2,
    baselineUserMessageId: 'user-anchor', baselineTurnId: 'turn-old', baselineMatchingTextCount: 0,
  };
  const first = new FakeSocket();
  hub.handleConnection(first);
  send(first, { type: 'openThread', ...target, readOnly: true, id: 1 });
  await waitFor(() => first.sent.some((message) => message.id === 1));
  send(first, { ...request, id: 2 });
  await waitFor(() => first.sent.some((message) => message.id === 2));
  const pending = (await backend.openThread('thread-1', { readOnly: true })).thread.turns
    .flatMap((turn) => turn.items).filter((item) => item.delivery);
  assert.equal(pending.length, 1, 'identical text at the original baseline is not confirmation');
  assert.equal(pending[0].delivery.baselineUserMessageId, 'user-anchor');
  first.close();

  turns = [
    { ...turns[0], status: 'completed' },
    { id: 'turn-new', status: 'inProgress', items: [user('user-actual')] },
  ];
  appServer.emit('notification', {
    method: 'turn/started', params: { threadId: 'thread-1', turn: turns[1] },
  });
  const second = new FakeSocket();
  hub.handleConnection(second);
  send(second, { type: 'openThread', ...target, readOnly: true, id: 3 });
  await waitFor(() => second.sent.some((message) => message.id === 3));
  const opened = normalizeAgentThread('codex', second.sent.find((message) => message.id === 3).result.thread);
  assert.equal(opened.turns.flatMap((turn) => turn.items).some((item) => item.delivery), false);
  assert.equal(isUserMessageDeliveryConfirmed(opened, request), true);
  assert.deepEqual(backend.userMessages.get('thread-1').get('turn-old').items.map((item) => item.id), ['user-anchor']);
  send(second, { ...request, id: 4 });
  await waitFor(() => second.sent.some((message) => message.id === 4));
  assert.equal(injections, 1);
  second.close();
  backend.close();
});

for (const [draftState, turnId] of [['existing', null], ['existing', 'turn-old'], ['unknown', null]]) {
  test(`Codex ${draftState} composer replacement creates one ${turnId ? 'backend' : 'Hub'} delivery across reconnects`, async (t) => {
    const text = '怎么样了';
    const oldDraft = '分析下BABA当前投资价值 推送到notion';
    const user = (id, content) => ({ id, type: 'userMessage', content: [{ type: 'text', text: content }] });
    const turns = [{
      id: 'turn-old', status: 'completed',
      items: [user('user-earlier', text), user('user-anchor', 'Previous task')],
    }];
    const appServer = new EventEmitter();
    appServer.request = async (method, params) => method === 'thread/read'
      ? { thread: { id: 'thread-1' } }
      : { data: [...turns].reverse().slice(0, params.limit), nextCursor: null };
    appServer.close = () => {};
    const backend = new CodexAgentBackend(appServer);
    t.after(() => backend.close());
    const recorded = [];
    const recordSessionMessage = backend.recordSessionMessage.bind(backend);
    backend.recordSessionMessage = (params) => { recorded.push(params); return recordSessionMessage(params); };

    let composer = oldDraft;
    let unknown = draftState === 'unknown';
    let attempts = 0;
    const buffers = new Map();
    const inputs = [];
    const registry = new AgentRegistry({ codex: backend }, {
      sendTmuxMessage: (params) => {
        attempts += 1;
        return sendSessionMessage(params, {
          listTmuxSessions: async () => [{
            name: 'draft-fixture', hasRunningProcess: false,
            agent: { kind: 'codex', id: 'thread-1', paneId: '%7' },
          }],
          capturePane: async () => unknown ? 'unrecognized screen' : `» ${composer}\n\n  gpt-6-astra · /project`,
          loadBuffer: async (name, value) => { buffers.set(name, value); },
          execTmux: async (args) => {
            if (args.includes('paste-buffer')) {
              inputs.push('paste');
              const name = args[args.indexOf('-b') + 1];
              composer += buffers.get(name);
              buffers.delete(name);
            }
            if (args.includes('send-keys')) {
              inputs.push('key');
              if (args.includes('C-u')) composer = '';
              if (args.at(-1) === 'Enter') {
                assert.equal(composer, text, 'only the new message is submitted');
                composer = '';
              }
            }
            if (args[0] === 'delete-buffer') buffers.delete(args[args.indexOf('-b') + 1]);
            return { stdout: '' };
          },
          waitForPaste: async () => {}, waitForSubmit: async () => {},
          invalidatePaneSnapshot: () => {},
        });
      },
    });
    const hub = new AgentHub(registry);
    const connect = () => {
      const socket = new FakeSocket();
      hub.handleConnection(socket);
      t.after(() => socket.close());
      return socket;
    };
    const rpc = async (socket, message) => {
      send(socket, message);
      await waitFor(() => socket.sent.some((reply) => reply.id === message.id));
      return socket.sent.find((reply) => reply.id === message.id);
    };
    const target = { provider: 'codex', threadId: 'thread-1', tmuxSession: 'draft-fixture' };
    const request = {
      type: 'sendSessionMessage', ...target, text,
      ...(turnId ? { turnId, mode: 'steer' } : {}),
      commandId: 'command-existing-draft', baselineVersion: 2,
      baselineUserMessageId: 'user-anchor', baselineTurnId: 'turn-old', baselineMatchingTextCount: 0,
    };
    const first = connect();
    const retry = connect();
    const [accepted, duplicate] = await Promise.all([
      rpc(first, { ...request, id: 1 }), rpc(retry, { ...request, id: 2 }),
    ]);
    assert.equal(accepted.ok, true);
    assert.equal(accepted.result.submissionStatus, unknown ? 'unconfirmed' : 'submitted');
    assert.deepEqual(duplicate.result, accepted.result);
    assert.equal(attempts, 1, 'concurrent retries share a single replacement/send');
    assert.equal(composer, '');
    assert.deepEqual(inputs, ['key', 'paste', 'key']);
    assert.equal(recorded.length, 1);
    assert.equal(buffers.size, 0);
    assert.deepEqual((await rpc(retry, { ...request, id: 6 })).result, accepted.result);
    assert.equal(attempts, 1, 'a reconnect does not clear or send again');

    // A later quotation/combined message is not proof of the exact requested input.
    turns.push({ id: 'turn-combined', status: 'completed', items: [user('user-combined', `${oldDraft}\n${text}`)] });
    const cold = connect();
    const combined = normalizeAgentThread('codex',
      (await rpc(cold, { type: 'openThread', ...target, readOnly: true, id: 7 })).result.thread);
    assert.equal(combined.turns.flatMap((turn) => turn.items).filter((item) => item.delivery).length, 1);
    assert.equal(isUserMessageDeliveryConfirmed(combined, request), false);

    turns.push({ id: 'turn-actual', status: 'completed', items: [user('user-actual', text)] });
    const confirmed = normalizeAgentThread('codex',
      (await rpc(cold, { type: 'openThread', ...target, readOnly: true, id: 8 })).result.thread);
    assert.equal(confirmed.turns.flatMap((turn) => turn.items).some((item) => item.delivery), false);
    assert.equal(isUserMessageDeliveryConfirmed(confirmed, request), true);
    assert.equal(hub.sessionMessageReceipts.size, 0);
    assert.deepEqual(inputs, ['key', 'paste', 'key']);
  });
}

test('a terminal identity reply appended to an accepted message settles its server receipt', async () => {
  const anchor = {
    id: 'user-anchor', type: 'userMessage', content: [{ type: 'text', text: 'Start' }],
  };
  const { backends, hub } = setup({ sendTmuxMessage: async () => ({ terminalWorking: true }) });
  backends.codex.turns = [{ id: 'turn-old', status: 'completed', items: [anchor] }];
  const first = new FakeSocket();
  hub.handleConnection(first);
  send(first, {
    type: 'openThread', id: 1, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'codeck', readOnly: true,
  });
  await waitFor(() => first.sent.some((message) => message.id === 1));
  send(first, {
    type: 'sendSessionMessage', id: 2, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'codeck', text: '提交并推送', commandId: 'command-terminal-reply',
    baselineVersion: 2, baselineUserMessageId: 'user-anchor',
    baselineTurnId: 'turn-old', baselineMatchingTextCount: 0,
  });
  await waitFor(() => first.sent.some((message) => message.id === 2));
  first.close();

  backends.codex.turns = [
    { id: 'turn-old', status: 'completed', items: [anchor] },
    {
      id: 'turn-new', status: 'completed',
      items: [{
        id: 'user-actual', type: 'userMessage',
        content: [{ type: 'text', text: '提交并推送0;276;0c' }],
      }],
    },
  ];
  const second = new FakeSocket();
  hub.handleConnection(second);
  send(second, {
    type: 'openThread', id: 3, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'codeck', readOnly: true,
  });
  await waitFor(() => second.sent.some((message) => message.id === 3));
  const opened = second.sent.find((message) => message.id === 3).result.thread;

  assert.equal(opened.turns.flatMap((turn) => turn.items)
    .filter((item) => item.delivery).length, 0);
});

test('a restored legacy queued input follows existing output in its original turn', async () => {
  const anchor = {
    id: 'user-anchor', type: 'userMessage',
    content: [{ type: 'text', text: 'Start reviewing' }],
  };
  const answer = { id: 'answer-1', type: 'agentMessage', text: 'Review complete.' };
  const { backends, hub } = setup({
    sendTmuxMessage: async () => ({ inputWasQueued: true }),
  });
  backends.claude.openThread = async (threadId, options) => {
    backends.claude.calls.push({ method: 'openThread', threadId, options });
    return {
      thread: {
        id: threadId,
        turns: [{ id: 'turn-running', status: 'completed', items: [anchor, answer] }],
      },
    };
  };

  const first = new FakeSocket();
  hub.handleConnection(first);
  send(first, {
    type: 'openThread', id: 1, provider: 'claude', threadId: 'claude-thread',
    tmuxSession: 'claude', readOnly: true,
  });
  await waitFor(() => first.sent.some((message) => message.id === 1));
  send(first, {
    type: 'sendSessionMessage', id: 2, provider: 'claude', threadId: 'claude-thread',
    tmuxSession: 'claude', text: 'Also check the receipt path', commandId: 'command-queued-1',
    baselineVersion: 2, baselineUserMessageId: 'user-anchor',
    baselineTurnId: 'turn-running', baselineMatchingTextCount: 0,
  });
  await waitFor(() => first.sent.some((message) => message.id === 2));
  first.close();

  const second = new FakeSocket();
  hub.handleConnection(second);
  send(second, {
    type: 'openThread', id: 3, provider: 'claude', threadId: 'claude-thread',
    tmuxSession: 'claude', readOnly: true,
  });
  await waitFor(() => second.sent.some((message) => message.id === 3));
  const turns = second.sent.find((message) => message.id === 3).result.thread.turns;

  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].items.map((item) => item.type), [
    'userMessage', 'agentMessage', 'userMessage',
  ]);
  assert.equal(turns[0].items.at(-1).delivery.status, 'accepted');
  assert.equal(turns[0].items[1].text, 'Review complete.');
});

for (const provider of ['codex', 'claude', 'qodercli']) {
test(`${provider} reconnect restores queued receipts at their send-time output anchor, not before old output`, async () => {
  const { backends, hub } = setup({ sendTmuxMessage: async () => ({ inputWasQueued: true }) });
  const original = [
    { id: 'user-anchor', type: 'userMessage', content: [{ type: 'text', text: 'Start' }] },
    { id: 'answer-old', type: 'agentMessage', text: '我先核对当前任务' },
    { id: 'tool-old', type: 'commandExecution', command: 'pwd', status: 'completed' },
  ];
  backends[provider].turns = [{ id: 'turn-running', status: 'completed', items: original }];
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  for (const [index, text] of ['进展正常吗', '咋样了'].entries()) {
    send(socket, {
      type: 'sendSessionMessage', id: index + 1, provider, threadId: 'qoder-thread',
      tmuxSession: 'qoder', text, commandId: `command-order-${index}`,
      baselineVersion: 2, baselineUserMessageId: 'user-anchor', baselineTurnId: 'turn-running',
      baselineLastItemId: 'tool-old', baselineMatchingTextCount: 0,
    });
    await waitFor(() => socket.sent.some(message => message.id === index + 1));
  }
  socket.close();
  backends[provider].turns = [{ ...backends[provider].turns[0], items: [...original,
    { id: 'answer-new', type: 'agentMessage', text: 'Later output' }],
  }];
  const reconnected = new FakeSocket();
  hub.handleConnection(reconnected);
  for (const id of [3, 4]) {
    send(reconnected, { type: 'openThread', id, provider, threadId: 'qoder-thread', tmuxSession: 'qoder', readOnly: true });
    await waitFor(() => reconnected.sent.some(message => message.id === id));
    const items = reconnected.sent.find(message => message.id === id).result.thread.turns[0].items;
    assert.deepEqual(items.map(item => item.id), [
      'user-anchor', 'answer-old', 'tool-old', 'delivery:command-order-0', 'delivery:command-order-1', 'answer-new',
    ]);
    assert.equal(items[4].delivery.baselineLastItemId, 'tool-old');
  }
  assert.deepEqual(original.map(item => item.id), ['user-anchor', 'answer-old', 'tool-old'], 'restoration must not mutate the cached transcript');
  reconnected.close();
});
}

test('V2 thread patches rebase through full snapshots while a delivery receipt is pending', async () => {
  const anchor = {
    id: 'user-anchor', type: 'userMessage',
    content: [{ type: 'text', text: 'Start' }],
  };
  const threadFeed = new FakeSnapshotFeed();
  const { hub } = setup({
    sendTmuxMessage: async () => ({ terminalWorking: true }),
    threadFeed,
  });
  const socket = new FakeSocket();
  hub.handleConnection(socket, { streamVersion: 2 });
  const target = { provider: 'codex', threadId: 'thread-1', tmuxSession: 'research' };
  send(socket, { type: 'openThread', id: 1, ...target, readOnly: true });
  await waitFor(() => socket.sent.some((message) => message.id === 1));
  send(socket, {
    type: 'sendSessionMessage', id: 2, ...target, text: '怎么样了',
    commandId: 'command-v2-receipt', baselineVersion: 2,
    baselineUserMessageId: 'user-anchor', baselineTurnId: 'turn-1',
    baselineMatchingTextCount: 0,
  });
  await waitFor(() => socket.sent.some((message) => message.id === 2));

  const rawThread = (items) => ({
    thread: { id: 'thread-1', turns: [{ id: 'turn-1', status: 'completed', items }] },
  });
  threadFeed.publish(target, {
    kind: 'delta', epoch: 'test-epoch', baseSequence: 1, sequence: 2,
    patch: [{ op: 'set', path: ['thread', 'turns', 0, 'status'], value: 'completed' }],
    snapshot: rawThread([anchor]),
  });
  assert.equal(socket.sent.at(-1).type, 'threadSnapshot');
  assert.deepEqual(socket.sent.at(-1).thread.turns.flatMap((turn) => turn.items)
    .filter((item) => item.delivery).map((item) => item.id), ['delivery:command-v2-receipt']);

  const actual = {
    id: 'user-actual', type: 'userMessage', content: [{ type: 'text', text: '怎么样了' }],
  };
  threadFeed.publish(target, {
    kind: 'delta', epoch: 'test-epoch', baseSequence: 2, sequence: 3,
    patch: [{ op: 'set', path: ['thread', 'turns', 0, 'items', 1], value: actual }],
    snapshot: rawThread([anchor, actual]),
  });
  assert.equal(socket.sent.at(-1).type, 'threadSnapshot', 'receipt resolution sends one clean full base');
  assert.equal(socket.sent.at(-1).thread.turns.flatMap((turn) => turn.items)
    .filter((item) => item.delivery).length, 0);

  threadFeed.publish(target, {
    kind: 'delta', epoch: 'test-epoch', baseSequence: 3, sequence: 4,
    patch: [{ op: 'set', path: ['thread', 'turns', 0, 'status'], value: 'inProgress' }],
    snapshot: rawThread([anchor, actual]),
  });
  assert.equal(socket.sent.at(-1).type, 'threadPatch');
});

test('opens, starts, follows up, steers and interrupts the selected provider', async () => {
  const { backends, hub } = setup();
  const socket = new FakeSocket();
  hub.handleConnection(socket);

  send(socket, { type: 'openThread', id: 1, provider: 'claude', threadId: 'claude-thread', readOnly: true });
  send(socket, { type: 'newThread', id: 2, provider: 'qodercli', cwd: '/srv/project', text: 'Review this repository' });
  await waitFor(() => socket.sent.some((message) => message.id === 1) && socket.sent.some((message) => message.id === 2));
  assert.deepEqual(backends.claude.calls[0], { method: 'openThread', threadId: 'claude-thread', options: { readOnly: true } });
  assert.deepEqual(backends.qodercli.calls[0], {
    method: 'newThread', params: { cwd: '/srv/project', text: 'Review this repository' },
  });

  send(socket, { type: 'sendMessage', id: 3, provider: 'qodercli', threadId: 'qodercli-new', turnId: 'turn-new', mode: 'steer', text: 'Only inspect mobile code' });
  send(socket, { type: 'interruptTurn', id: 4, provider: 'qodercli', threadId: 'qodercli-new', turnId: 'turn-new' });
  await waitFor(() => socket.sent.some((message) => message.id === 3) && socket.sent.some((message) => message.id === 4));
  assert.deepEqual(backends.qodercli.calls.slice(1), [
    {
      method: 'sendMessage',
      params: { threadId: 'qodercli-new', turnId: 'turn-new', mode: 'steer', text: 'Only inspect mobile code' },
    },
    { method: 'interruptTurn', params: { threadId: 'qodercli-new', turnId: 'turn-new' } },
  ]);
});

test('routes direct participation to the selected tmux session without trusting client pane data', async () => {
  const messages = [];
  const sessionFeed = new FakeSnapshotFeed();
  const { backends, hub } = setup({
    sendTmuxMessage: async (params) => { messages.push(params); return {}; },
    sessionFeed,
  });
  const socket = new FakeSocket();
  hub.handleConnection(socket);

  send(socket, {
    type: 'sendSessionMessage', id: 7, provider: 'claude', threadId: 'thread-1',
    tmuxSession: 'work', text: 'Review mobile', turnId: 'turn-1', mode: 'steer',
    commandId: 'command-12345678', paneId: '%999', pid: 999,
  });
  await waitFor(() => socket.sent.some((message) => message.id === 7));

  assert.deepEqual(messages, [{
    provider: 'claude', threadId: 'thread-1', sessionName: 'work', text: 'Review mobile', replaceDraft: true,
  }]);
  assert.deepEqual(backends.claude.calls, [{
    method: 'recordSessionMessage',
    params: {
      threadId: 'thread-1', turnId: 'turn-1', text: 'Review mobile',
      commandId: 'command-12345678',
    },
  }]);
  assert.equal(socket.sent.find((message) => message.id === 7).ok, true);
  assert.deepEqual(sessionFeed.invalidations, ['sessions']);
});

test('routes model picker choices through the verified tmux session instead of a chat message', async () => {
  const selections = [];
  const { backends, hub } = setup({
    selectTmuxModel: async (params) => {
      selections.push(params);
      return { terminalOutput: 'Advanced Reasoning' };
    },
  });
  const socket = new FakeSocket();
  hub.handleConnection(socket);

  send(socket, {
    type: 'selectSessionModel', id: 8, provider: 'codex', threadId: 'thread-1',
    tmuxSession: 'work', option: 'gpt-5.6-terra', paneId: '%999',
  });
  await waitFor(() => socket.sent.some((message) => message.id === 8));

  assert.deepEqual(selections, [{
    provider: 'codex', threadId: 'thread-1', sessionName: 'work', option: 'gpt-5.6-terra',
  }]);
  assert.deepEqual(backends.codex.calls, []);
  assert.deepEqual(socket.sent.find((message) => message.id === 8).result, {
    terminalOutput: 'Advanced Reasoning',
    commandOutput: { command: '/model', text: 'Advanced Reasoning', kind: 'output', dismissible: false },
  });
});

test('closing a command popup routes only its identity and never starts or interrupts an Agent', async () => {
  const dismissals = [];
  const { backends, hub } = setup({
    dismissTmuxCommand: async params => { dismissals.push(params); return { dismissed: true }; },
  });
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  send(socket, { type: 'dismissSessionCommand', id: 9, provider: 'codex', threadId: 'thread-1', tmuxSession: 'work', command: '/model', paneId: '%999' });
  await waitFor(() => socket.sent.some(message => message.id === 9));
  assert.deepEqual(dismissals, [{ provider: 'codex', threadId: 'thread-1', sessionName: 'work', command: '/model' }]);
  assert.deepEqual(socket.sent.find(message => message.id === 9).result, { dismissed: true });
  assert.deepEqual(backends.codex.calls, []);
  socket.close();
});

test('routes a direct tmux interruption without requiring a backend turn id', async () => {
  const interruptions = [];
  const { hub } = setup({
    interruptTmuxSession: async (params) => { interruptions.push(params); return {}; },
  });
  const socket = new FakeSocket();
  hub.handleConnection(socket);

  send(socket, {
    type: 'interruptSession', id: 8, provider: 'qodercli', threadId: 'thread-1',
    tmuxSession: 'work', turnId: 'untrusted-turn', paneId: '%999',
  });
  await waitFor(() => socket.sent.some((message) => message.id === 8));

  assert.deepEqual(interruptions, [{
    provider: 'qodercli', threadId: 'thread-1', sessionName: 'work',
  }]);
  assert.equal(socket.sent.find((message) => message.id === 8).ok, true);
});

test('routes shell participation without advertising or requiring an Agent backend', async () => {
  const messages = [];
  const interruptions = [];
  const threadFeed = new FakeSnapshotFeed();
  const { backends, hub } = setup({
    sendTmuxMessage: async (params) => { messages.push(params); return {}; },
    interruptTmuxSession: async (params) => { interruptions.push(params); return {}; },
    threadFeed,
  });
  const socket = new FakeSocket();
  hub.handleConnection(socket);

  send(socket, {
    type: 'sendSessionMessage', id: 9, provider: 'shell', threadId: 'tmux:shell:work',
    tmuxSession: 'work', text: 'pwd',
  });
  send(socket, {
    type: 'interruptSession', id: 10, provider: 'shell', threadId: 'tmux:shell:work',
    tmuxSession: 'work',
  });
  await waitFor(() => socket.sent.some((message) => message.id === 9)
    && socket.sent.some((message) => message.id === 10));

  assert.deepEqual(messages, [{
    provider: 'shell', threadId: 'tmux:shell:work', sessionName: 'work', text: 'pwd', replaceDraft: true,
  }]);
  assert.deepEqual(interruptions, [{
    provider: 'shell', threadId: 'tmux:shell:work', sessionName: 'work',
  }]);
  assert.equal(Object.values(backends).every((backend) => backend.calls.length === 0), true);
  assert.equal(threadFeed.subscriptions.size, 0);
  assert.equal(socket.sent.find((message) => message.id === 9).ok, true);
  assert.equal(socket.sent.find((message) => message.id === 10).ok, true);
});

test('broadcasts only to matching subscriptions and resolves an approval once', async () => {
  const { backends, hub } = setup();
  const first = new FakeSocket();
  const second = new FakeSocket();
  hub.handleConnection(first);
  hub.handleConnection(second);
  send(first, { type: 'openThread', id: 1, provider: 'codex', threadId: 'shared-id' });
  send(second, { type: 'openThread', id: 2, provider: 'claude', threadId: 'shared-id' });
  await waitFor(() => first.sent.some((message) => message.id === 1) && second.sent.some((message) => message.id === 2));

  backends.codex.emit('notification', { method: 'turn/started', params: { threadId: 'shared-id', turn: { id: 'turn-1' } } });
  assert.equal(first.sent.at(-1).method, 'turn/started');
  assert.notEqual(second.sent.at(-1).method, 'turn/started');

  backends.codex.emit('serverRequest', {
    id: 91,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'shared-id', turnId: 'turn-1', command: 'npm test' },
  });
  assert.equal(first.sent.at(-1).request.id, 91);

  send(first, { type: 'resolveApproval', id: 3, provider: 'codex', requestId: 91, decision: 'accept' });
  await waitFor(() => backends.codex.responses.length === 1);
  assert.deepEqual(backends.codex.responses[0], { id: 91, result: { decision: 'accept' } });

  send(first, { type: 'resolveApproval', id: 4, provider: 'codex', requestId: 91, decision: 'accept' });
  await waitFor(() => first.sent.some((message) => message.id === 4));
  assert.equal(first.sent.find((message) => message.id === 4).ok, false);
  assert.match(first.sent.find((message) => message.id === 4).error, /already resolved/i);
});

test('routes structured user questions and answers without treating them as approvals', async () => {
  const { backends, hub } = setup();
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  send(socket, { type: 'openThread', id: 1, provider: 'qodercli', threadId: 'qoder-thread' });
  await waitFor(() => socket.sent.some((message) => message.id === 1));

  backends.qodercli.emit('serverRequest', {
    id: 'question-request',
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'qoder-thread',
      turnId: 'turn-1',
      questions: [{ id: 'question-1', question: 'Which target?', options: [] }],
    },
  });
  assert.equal(socket.sent.at(-1).type, 'interaction');

  const reconnected = new FakeSocket();
  hub.handleConnection(reconnected);
  send(reconnected, { type: 'openThread', id: 9, provider: 'qodercli', threadId: 'qoder-thread' });
  await waitFor(() => reconnected.sent.some((message) => message.id === 9));
  assert.equal(reconnected.sent.filter((message) => message.type === 'interaction').length, 1);

  send(reconnected, {
    type: 'resolveInteraction',
    id: 2,
    provider: 'qodercli',
    requestId: 'question-request',
    answers: { 'question-1': ['Mobile'] },
  });
  await waitFor(() => backends.qodercli.responses.length === 1);
  assert.deepEqual(backends.qodercli.responses[0], {
    id: 'question-request',
    result: { answers: { 'question-1': ['Mobile'] } },
  });
});

test('rejects unknown providers and empty prompts', async () => {
  const { hub } = setup();
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  send(socket, { type: 'listThreads', id: 1, provider: 'unknown' });
  send(socket, { type: 'newThread', id: 2, provider: 'codex', cwd: '/srv/codeck', text: '   ' });
  await waitFor(() => socket.sent.some((message) => message.id === 1) && socket.sent.some((message) => message.id === 2));
  assert.match(socket.sent.find((message) => message.id === 1).error, /provider/i);
  assert.match(socket.sent.find((message) => message.id === 2).error, /message/i);
});

test('openThread carries the pane excerpt so opening a session is never blank', async () => {
  // pane 摘录不再随会话列表广播, 打开会话时若首帧不带它, 面板会先空一拍
  // (openTmuxThread 那条同步路径今天是瞬时有内容的)。
  const { registry } = setup();
  const hub = new AgentHub(registry, {
    defaultCwd: '/srv/codeck',
    paneExcerpt: (tmuxSession) => (tmuxSession === 'skills' ? 'pane text' : ''),
  });
  const socket = new FakeSocket();
  hub.handleConnection(socket);

  send(socket, {
    type: 'openThread', id: 1, provider: 'codex', threadId: 'thread-1', tmuxSession: 'skills',
  });
  await waitFor(() => socket.sent.some((message) => message.id === 1));
  const reply = socket.sent.find((message) => message.id === 1);
  assert.equal(reply.result.thread.liveOutput, 'pane text');

  send(socket, {
    type: 'openThread', id: 2, provider: 'codex', threadId: 'thread-1', tmuxSession: 'idle',
  });
  await waitFor(() => socket.sent.some((message) => message.id === 2));
  const quiet = socket.sent.find((message) => message.id === 2);
  assert.equal(quiet.result.thread.liveOutput, undefined);
});

test('a delivery receipt whose anchor scrolled out of the window is treated as delivered', async () => {
  // 回执靠 baselineUserMessageId 在 transcript 里定位锚点。thread 流只推尾部
  // 窗口后, 老锚点会落在窗口外; 原逻辑 return false (未送达) 会让那条乐观回显
  // 永远挂着, 表现为一条重复的待发消息。
  const { resolvedForTest } = await import('../src/agent-connection.js');
  const receipt = {
    baselineVersion: 2, baselineUserMessageId: 'u-old', baselineTurnId: null,
    baselineMatchingTextCount: 0, text: '在吗',
  };
  const windowed = { truncated: true, turns: [
    { id: 't9', items: [{ id: 'x', type: 'agentMessage', text: '最近' }] },
  ] };
  const full = { turns: [
    { id: 't1', items: [{ id: 'u-old', type: 'userMessage', content: [{ type: 'text', text: '更早' }] }] },
    { id: 't9', items: [{ id: 'x', type: 'agentMessage', text: '最近' }] },
  ] };

  assert.equal(resolvedForTest(windowed, { ...receipt, provider: 'agy' }), false);
  assert.equal(resolvedForTest(windowed, receipt), true, '窗口外的锚点视为已送达');
  assert.equal(resolvedForTest(full, receipt), false, '锚点在窗口内且没有匹配消息 → 仍未送达');
});

test('an unconfirmed submission is not confirmed merely because its anchor left the transcript window', async () => {
  const { resolvedForTest } = await import('../src/agent-connection.js');
  const thread = { truncated: true, turns: [{ id: 'turn-new', items: [] }] };
  for (const anchor of [
    { baselineUserMessageId: 'user-old', baselineTurnId: 'turn-old' },
    { baselineUserMessageId: null, baselineTurnId: 'turn-old' },
  ]) {
    const receipt = {
      baselineVersion: 2, baselineMatchingTextCount: 0, text: 'still in the CLI draft',
      submissionStatus: 'unconfirmed', ...anchor,
    };
    assert.equal(resolvedForTest(thread, receipt), false);
    assert.equal(resolvedForTest(thread, { ...receipt, submissionStatus: 'submitted' }), true);
  }
});

test('openThread returns only the recent turns and says more exist', async () => {
  // 打开这条 1.2MB / 43 turns 的会话要 73ms, 全花在传输和解析上。首帧只发尾部,
  // 更早的按需再取。
  const { backends, registry } = setup();
  const hub = new AgentHub(registry, { defaultCwd: '/srv/codeck', threadTurnWindow: 3 });
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  backends.codex.turns = Array.from({ length: 10 }, (_, i) => ({
    id: `turn-${i}`, status: 'completed', items: [{ id: `item-${i}`, type: 'agentMessage', text: `第 ${i} 轮` }],
  }));

  send(socket, { type: 'openThread', id: 1, provider: 'codex', threadId: 'thread-1' });
  await waitFor(() => socket.sent.some((m) => m.id === 1));
  const thread = socket.sent.find((m) => m.id === 1).result.thread;

  assert.deepEqual(thread.turns.map((t) => t.id), ['turn-7', 'turn-8', 'turn-9']);
  assert.equal(thread.truncated, true);
  assert.equal(thread.oldestTurnId, 'turn-7');
});

test('earlier turns can be fetched on demand', async () => {
  const { backends, registry } = setup();
  const hub = new AgentHub(registry, { defaultCwd: '/srv/codeck', threadTurnWindow: 3 });
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  backends.codex.turns = Array.from({ length: 10 }, (_, i) => ({
    id: `turn-${i}`, status: 'completed', items: [{ id: `item-${i}`, type: 'agentMessage', text: `第 ${i} 轮` }],
  }));

  send(socket, {
    type: 'loadThreadHistory', id: 2, provider: 'codex', threadId: 'thread-1',
    beforeTurnId: 'turn-7', limit: 3,
  });
  await waitFor(() => socket.sent.some((m) => m.id === 2));
  const result = socket.sent.find((m) => m.id === 2).result;

  assert.deepEqual(result.turns.map((t) => t.id), ['turn-4', 'turn-5', 'turn-6']);
  assert.equal(result.truncated, true, 'turn-0..3 还在更前面');
  assert.equal(result.oldestTurnId, 'turn-4');
});

test('reaching the start of the transcript is reported', async () => {
  const { backends, registry } = setup();
  const hub = new AgentHub(registry, { defaultCwd: '/srv/codeck', threadTurnWindow: 3 });
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  backends.codex.turns = Array.from({ length: 5 }, (_, i) => ({
    id: `turn-${i}`, status: 'completed', items: [],
  }));

  send(socket, {
    type: 'loadThreadHistory', id: 3, provider: 'codex', threadId: 'thread-1',
    beforeTurnId: 'turn-2', limit: 10,
  });
  await waitFor(() => socket.sent.some((m) => m.id === 3));
  const result = socket.sent.find((m) => m.id === 3).result;

  assert.deepEqual(result.turns.map((t) => t.id), ['turn-0', 'turn-1']);
  assert.equal(result.truncated, false, '已到最早, 不该再让客户端继续拉');
});

test('clear requires an explicit Remote confirmation and cancellation never reaches tmux', async () => {
  const inputs = [];
  const { registry } = setup({ sendTmuxMessage: async params => { inputs.push(params); return { terminalOutput: '已清空当前对话。', completed: true }; } });
  const target = { sessionName: 'work', threadId: 'thread-1' };
  const proposal = await registry.sendSessionMessage('codex', { ...target, text: '/clear' });
  assert.equal(proposal.commandOutput.kind, 'commandSelection');
  assert.deepEqual(inputs, []);
  await registry.selectSessionCommand('codex', { ...target, command: '/clear', menuText: proposal.commandOutput.text, option: '取消' });
  assert.deepEqual(inputs, []);
  const result = await registry.selectSessionCommand('codex', { ...target, command: '/clear', menuText: proposal.commandOutput.text, option: '清空当前对话' });
  assert.equal(result.completed, true);
  assert.deepEqual(inputs, [{ provider: 'codex', ...target, text: '/clear' }]);
});

test('routes command choices and their exact menu through the selected session', async () => {
  const selections = [];
  const { hub } = setup({ selectTmuxCommand: async params => { selections.push(params); return { terminalOutput: 'Usage result' }; } });
  const socket = new FakeSocket(); hub.handleConnection(socket);
  send(socket, { type: 'selectSessionCommand', id: 8, provider: 'codex', threadId: 'thread-1', tmuxSession: 'work',
    command: '/usage', option: 'View analytics', menuText: 'menu snapshot', paneId: '%999' });
  await waitFor(() => socket.sent.some(message => message.id === 8));
  assert.deepEqual(selections, [{ provider: 'codex', threadId: 'thread-1', sessionName: 'work', command: '/usage',
    option: 'View analytics', menuText: 'menu snapshot' }]);
  assert.equal(socket.sent.find(message => message.id === 8).ok, true);
});

test('a delayed decision for the previous thread cannot consume a reused provider request ID', async () => {
  const { backends, hub } = setup();
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  backends.codex.emit('serverRequest', { id: 91, method: 'item/commandExecution/requestApproval',
    params: { threadId: 'replacement', command: 'npm test' } });
  send(socket, { type: 'resolveApproval', id: 1, provider: 'codex', threadId: 'original', requestId: 91, decision: 'accept' });
  await waitFor(() => socket.sent.some(message => message.id === 1));
  assert.equal(socket.sent.find(message => message.id === 1).ok, false);
  assert.equal(backends.codex.responses.length, 0);
  send(socket, { type: 'resolveApproval', id: 2, provider: 'codex', threadId: 'replacement', requestId: 91, decision: 'decline' });
  await waitFor(() => socket.sent.some(message => message.id === 2));
  assert.deepEqual(backends.codex.responses, [{ id: 91, result: { decision: 'decline' } }]);
});

test('Tasks and a Telegram reply racing on the same approval reach the provider once', async t => {
  const { default: express } = await import('express');
  const { createTelegramSessionAdapter } = await import('../src/telegram-session-adapter.js');
  const { mountWorkstationActions } = await import('../src/workstation-actions.js');
  const { backends, hub } = setup();
  const session = { name: 'demo', agent: { id: 't', kind: 'codex' }, createdAt: 11 };
  let waiting = 0, release;
  const permit = new Promise(resolve => { release = resolve; });
  const sessions = createTelegramSessionAdapter({ list: async () => [session], pendingRequests: () => [...hub.pendingRequests.values()],
    rpc: async (_config, message) => {
      if (++waiting === 2) release();
      await permit;
      const socket = new FakeSocket(); hub.handleConnection(socket);
      send(socket, { ...message, id: 1 });
      await waitFor(() => socket.sent.some(r => r.id === 1));
      const reply = socket.sent.find(r => r.id === 1);
      socket.close();
      if (!reply.ok) throw new Error(reply.error);
    },
  });
  backends.codex.emit('serverRequest', { id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 't', reason: '允许执行？' } });
  const app = express(); app.use(express.json());
  mountWorkstationActions(app, { ownerOnly: (req, res, next) => req.get('Authorization') === 'Bearer test' ? next() : res.sendStatus(403), interactions: sessions });
  app.use((err, _req, res, _next) => res.status(409).json({ error: err.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(url + '/pending')).status, 403);
  const headers = { Authorization: 'Bearer test', 'Content-Type': 'application/json' };
  const { items: [item] } = await (await fetch(url + '/pending', { headers })).json();
  const [web, telegram] = await Promise.all([fetch(url + '/pending/answer', { method: 'POST', headers,
    body: JSON.stringify({ key: item.key, target: item.target, decision: 'accept' }) }),
  sessions.act('approve', { provider: 'codex', threadId: 't', tmuxSession: 'demo' }, { ...item, decision: 'accept' }).then(() => true, () => false)]);
  assert.equal(Number(web.ok) + Number(telegram), 1);
  assert.deepEqual(backends.codex.responses, [{ id: 7, result: { decision: 'accept' } }]);
  assert.deepEqual(await sessions.pending(), []);
});

test('AGY menu actions invalidate both pane and thread snapshots before replying', async () => {
  const sessionFeed = new FakeSnapshotFeed(), threadFeed = new FakeSnapshotFeed();
  const registry = new AgentRegistry({ agy: new FakeBackend('agy') }, {
    selectTmuxCommand: async () => ({ completed: true }),
    dismissTmuxCommand: async () => ({ dismissed: true }),
  });
  const hub = new AgentHub(registry, { sessionFeed, threadFeed });
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  const target = { provider: 'agy', threadId: 'thread', tmuxSession: 'label' };
  for (const [id, type] of ['selectSessionCommand', 'dismissSessionCommand'].entries()) {
    send(socket, { type, id: id + 1, ...target, command: '/model', option: '↓', menuText: 'Switch Model' });
    await waitFor(() => socket.sent.some(msg => msg.id === id + 1));
    assert.ok(socket.sent.find(msg => msg.id === id + 1).result);
    assert.deepEqual(sessionFeed.invalidations.splice(0), ['sessions']);
    assert.deepEqual(threadFeed.invalidations.splice(0), [target]);
  }
  socket.close();
});

test('AGY resolves queued user messages coalesced into a single newline-joined step with exact multiplicity', async () => {
  const agy = new FakeBackend('agy');
  const hub = new AgentHub(new AgentRegistry({ agy }, { sendTmuxMessage: async () => ({ inputReceived: true }) }));
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  const target = { provider: 'agy', threadId: '084e21f1-a4a6-4308-8fd7-4f5f89253b09', tmuxSession: 'research' };
  const request = async (id, type, payload = {}) => {
    send(socket, { id, type, ...target, ...payload });
    await waitFor(() => socket.sent.some(message => message.id === id));
    const reply = socket.sent.find(message => message.id === id);
    assert.equal(reply.ok, true, reply.error);
    return reply.result.thread;
  };
  const pending = thread => thread.turns.flatMap(turn => turn.items).filter(item => item.delivery).map(item => item.delivery.commandId);
  agy.turns = [{
    id: '1738',
    items: [
      { id: 'agy-step-1738', type: 'userMessage', content: [{ type: 'text', text: '进度如何' }] },
      { id: 'agy-step-1745', type: 'agentMessage', text: '正在构建特征库' },
    ],
  }];
  const base = { baselineVersion: 2, baselineTurnId: '1738', baselineUserMessageId: 'agy-step-1738' };
  for (const n of [0, 1, 2]) {
    await request(n + 1, 'sendSessionMessage', {
      commandId: 'command-clean-' + n, text: '本机空间集中清理下', ...base, baselineMatchingTextCount: n,
    });
  }
  await request(4, 'sendSessionMessage', { commandId: 'distinct-a', text: '第一行\n第二行', ...base, baselineMatchingTextCount: 0 });
  await request(5, 'sendSessionMessage', { commandId: 'distinct-b', text: '补充清理7天前数据', ...base, baselineMatchingTextCount: 0 });

  // Partial-line substring must never resolve a queued message.
  agy.turns.push({
    id: '1740',
    items: [{ id: 'agy-step-1740', type: 'userMessage', content: [{ type: 'text', text: '不要本机空间集中清理下\n本机空间集中清理下吗' }] }],
  });
  assert.deepEqual(pending(await request(6, 'openThread')), ['command-clean-0', 'command-clean-1', 'command-clean-2', 'distinct-a', 'distinct-b']);

  // AGY coalesces two queued identical sends into one step_type=14 joined by '\n'; command-clean-2 (ordinal 2) must stay pending.
  agy.turns.push({
    id: '1746',
    items: [
      { id: 'agy-step-1746', type: 'userMessage', content: [{ type: 'text', text: '本机空间集中清理下\n本机空间集中清理下' }] },
      { id: 'agy-step-1783', type: 'agentMessage', text: '已释放 1.3 TB' },
    ],
  });
  agy.turns.push({
    id: '1786',
    items: [
      { id: 'agy-step-1786', type: 'userMessage', content: [{ type: 'text', text: '第一行\n第二行\n补充清理7天前数据' }] },
      { id: 'agy-step-1796', type: 'agentMessage', text: '已接入定时清理' },
    ],
  });
  assert.deepEqual(pending(await request(7, 'openThread')), ['command-clean-2']);

  // Cold reconnect with client-held hints must also settle coalesced AGY receipts without re-appending residual turns.
  const coldHub = new AgentHub(new AgentRegistry({ agy }, { sendTmuxMessage: () => assert.fail('must not inject') }));
  const coldSocket = new FakeSocket();
  coldHub.handleConnection(coldSocket);
  send(coldSocket, {
    id: 1, type: 'openThread', ...target, readOnly: true,
    deliveryReceipts: [0, 1].map(n => ({ commandId: 'command-clean-' + n, text: '本机空间集中清理下', ...base, baselineMatchingTextCount: n })),
  });
  await waitFor(() => coldSocket.sent.some(message => message.id === 1));
  const coldThread = coldSocket.sent.find(message => message.id === 1).result.thread;
  assert.deepEqual(pending(coldThread), []);
  assert.deepEqual(coldThread.deliveryConfirmations, [
    { commandId: 'command-clean-0', itemId: 'agy-step-1746' },
    { commandId: 'command-clean-1', itemId: 'agy-step-1746' },
  ]);
  coldSocket.close();
  socket.close();
});

test('AGY V2 delta stream pushes full snapshot with deliveryConfirmations when queued receipts resolve', async () => {
  const agy = new FakeBackend('agy');
  const threadFeed = new FakeSnapshotFeed();
  const hub = new AgentHub(new AgentRegistry({ agy }, { sendTmuxMessage: async () => ({ inputReceived: true }) }), { threadFeed });
  const socket = new FakeSocket();
  hub.handleConnection(socket, { streamVersion: 2 });
  const target = { provider: 'agy', threadId: '345c2746-42b4-4def-968a-a984886b24d0', tmuxSession: 'research-h2' };

  agy.turns = [{
    id: '1611',
    items: [{ id: 'agy-step-1611', type: 'userMessage', content: [{ type: 'text', text: '启动深度rsi' }] }],
  }];

  send(socket, { id: 1, type: 'openThread', ...target, readOnly: true });
  await waitFor(() => socket.sent.some(message => message.id === 1));
  threadFeed.publish(target, {
    kind: 'snapshot', epoch: 'e1', sequence: 1,
    snapshot: { thread: { id: target.threadId, turns: structuredClone(agy.turns) } },
  });
  await waitFor(() => socket.sent.some(message => message.type === 'threadSnapshot' && message.stream?.sequence === 1));

  // Client is now in deltaBaseSafe=true mode. Record two queued AGY sends while .db is still unchanged.
  const base = { baselineVersion: 2, baselineTurnId: '1611', baselineUserMessageId: 'agy-step-1611', baselineMatchingTextCount: 0 };
  send(socket, { id: 2, type: 'sendSessionMessage', ...target, commandId: 'cmd-progress', text: '汇报进度', ...base });
  send(socket, { id: 3, type: 'sendSessionMessage', ...target, commandId: 'cmd-followup', text: '继续执行', ...base });
  await waitFor(() => socket.sent.some(message => message.id === 3));

  // Even an unchanged-db synchronized tick must flush a full snapshot carrying the pending receipts.
  threadFeed.publish(target, {
    kind: 'synchronized', epoch: 'e1', sequence: 2,
    snapshot: { thread: { id: target.threadId, turns: structuredClone(agy.turns) } },
  });
  await waitFor(() => socket.sent.some(message => message.type === 'threadSnapshot' && message.stream?.sequence === 2));
  const pendingSnap = socket.sent.find(message => message.type === 'threadSnapshot' && message.stream?.sequence === 2);
  assert.deepEqual(
    pendingSnap.thread.turns.flatMap(turn => turn.items).filter(item => item.delivery).map(item => item.delivery.commandId),
    ['cmd-progress', 'cmd-followup'],
  );

  // Now AGY finishes Turn 1611 and dequeues both queued messages into one coalesced step_type=14 turn.
  // threadFeed emits a delta frame whose raw patch lacks deliveryConfirmations; hub MUST send a full threadSnapshot.
  agy.turns[0].items.push({ id: 'agy-step-1740', type: 'agentMessage', text: '已完成预诊断' });
  agy.turns.push({
    id: '1741',
    items: [{ id: 'agy-step-1741', type: 'userMessage', content: [{ type: 'text', text: '汇报进度\n继续执行' }] }],
  });
  threadFeed.publish(target, {
    kind: 'delta', epoch: 'e1', baseSequence: 2, sequence: 3,
    patch: [{ op: 'replace', path: ['thread', 'turns'], value: structuredClone(agy.turns) }],
    snapshot: { thread: { id: target.threadId, turns: structuredClone(agy.turns) } },
  });
  await waitFor(() => socket.sent.some(message => (message.type === 'threadSnapshot' || message.type === 'threadPatch') && message.stream?.sequence === 3));
  const resolvedFrame = socket.sent.find(message => message.stream?.sequence === 3);
  assert.equal(resolvedFrame.type, 'threadSnapshot', 'resolution frame must not drop deliveryConfirmations via raw threadPatch');
  assert.deepEqual(
    resolvedFrame.thread.turns.flatMap(turn => turn.items).filter(item => item.delivery),
    [],
  );
  assert.deepEqual(resolvedFrame.thread.deliveryConfirmations, [
    { commandId: 'cmd-progress', itemId: 'agy-step-1741' },
    { commandId: 'cmd-followup', itemId: 'agy-step-1741' },
  ]);

  // Subsequent frames with no pending receipts resume delta streaming cleanly.
  agy.turns[1].items.push({ id: 'agy-step-1745', type: 'agentMessage', text: '核实汇报如下' });
  threadFeed.publish(target, {
    kind: 'delta', epoch: 'e1', baseSequence: 3, sequence: 4,
    patch: [{ op: 'add', path: ['thread', 'turns', 1, 'items', 1], value: agy.turns[1].items[1] }],
    snapshot: { thread: { id: target.threadId, turns: structuredClone(agy.turns) } },
  });
  await waitFor(() => socket.sent.some(message => message.stream?.sequence === 4));
  assert.equal(socket.sent.find(message => message.stream?.sequence === 4).type, 'threadPatch');

  socket.close();
});

test('AGY prioritizes a proven-received resend over an unreceived prior receipt and retires superseded duplicates', async () => {
  const agy = new FakeBackend('agy');
  let sendCount = 0;
  const hub = new AgentHub(new AgentRegistry({ agy }, {
    sendTmuxMessage: async () => (++sendCount === 1 ? {} : { inputReceived: true }),
  }));
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  const target = { provider: 'agy', threadId: 'c60ba95d-2835-453d-a440-f2a7317aaa00', tmuxSession: 'skills' };
  const request = async (id, type, payload = {}) => {
    send(socket, { id, type, ...target, ...payload });
    await waitFor(() => socket.sent.some(message => message.id === id));
    const reply = socket.sent.find(message => message.id === id);
    assert.equal(reply.ok, true, reply.error);
    return reply.result.thread;
  };
  const pending = thread => thread.turns.flatMap(turn => turn.items).filter(item => item.delivery);
  const text = '这篇文章思想是否值得吸收：https://x.com/claudedevs/status/2133677663692947473';
  agy.turns = [{
    id: '206',
    items: [
      { id: 'agy-step-206', type: 'userMessage', content: [{ type: 'text', text: '旧问题' }] },
      { id: 'agy-step-323', type: 'agentMessage', text: '旧回答' },
    ],
  }];
  const base = { baselineVersion: 2, baselineTurnId: '206', baselineUserMessageId: 'agy-step-206', baselineLastItemId: 'agy-step-323' };
  await request(1, 'sendSessionMessage', { commandId: 'cmd-unreceived', text, ...base, baselineMatchingTextCount: 0 });
  await request(2, 'sendSessionMessage', { commandId: 'cmd-received', text, ...base, baselineMatchingTextCount: 1 });

  // Only one actual copy arrives in AGY. The proven-received resend (cmd-received) must claim it
  // instead of being stranded behind the unreceived attempt.
  agy.turns.push({
    id: '324',
    items: [
      { id: 'agy-step-324', type: 'userMessage', content: [{ type: 'text', text }] },
      { id: 'agy-step-383', type: 'agentMessage', text: '值得吸收' },
    ],
  });
  const afterMatch = await request(3, 'openThread');
  assert.deepEqual(afterMatch.deliveryConfirmations, [{ commandId: 'cmd-received', itemId: 'agy-step-324' }]);
  assert.deepEqual(pending(afterMatch).map(i => i.delivery.commandId), ['cmd-unreceived']);
  assert.equal(pending(afterMatch)[0].delivery.status, 'accepted');

  // Once a subsequent turn is answered and another turn starts, the superseded duplicate retires cleanly.
  agy.turns.push({
    id: '384',
    items: [
      { id: 'agy-step-384', type: 'userMessage', content: [{ type: 'text', text: '继续提炼方案' }] },
      { id: 'agy-step-429', type: 'agentMessage', text: '重构方案如下' },
    ],
  });
  agy.turns.push({
    id: '430',
    items: [{ id: 'agy-step-430', type: 'userMessage', content: [{ type: 'text', text: '确认' }] }],
  });
  const retired = await request(4, 'openThread');
  assert.deepEqual(pending(retired), []);
  assert.deepEqual(retired.dismissedDeliveryIds, ['cmd-unreceived']);
  socket.close();
});

test('AGY retires a stranded received non-progress duplicate once later turns complete, and retires scrolled-out anchors', async () => {
  const agy = new FakeBackend('agy');
  const hub = new AgentHub(new AgentRegistry({ agy }, { sendTmuxMessage: async () => ({ inputReceived: true }) }));
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  const target = { provider: 'agy', threadId: 'c60ba95d-2835-453d-a440-f2a7317aaa00', tmuxSession: 'skills' };
  const request = async (id, type, payload = {}) => {
    send(socket, { id, type, ...target, ...payload });
    await waitFor(() => socket.sent.some(message => message.id === id));
    const reply = socket.sent.find(message => message.id === id);
    assert.equal(reply.ok, true, reply.error);
    return reply.result.thread;
  };
  const pending = thread => thread.turns.flatMap(turn => turn.items).filter(item => item.delivery).map(i => i.delivery.commandId);
  const text = '分析这篇文章';
  agy.turns = [{ id: '206', createdAt: 1_000, items: [{ id: 'agy-step-206', type: 'userMessage', content: [{ type: 'text', text: 'start' }] }] }];
  await request(1, 'sendSessionMessage', {
    commandId: 'cmd-stranded', text, baselineVersion: 2,
    baselineTurnId: '206', baselineUserMessageId: 'agy-step-206', baselineMatchingTextCount: 1,
  });
  agy.turns.push(
    { id: '324', createdAt: 2_000, items: [{ id: 'agy-step-324', type: 'userMessage', content: [{ type: 'text', text }] }, { id: 'agy-step-383', type: 'agentMessage', text: 'done' }] },
    { id: '384', createdAt: 3_000, items: [{ id: 'agy-step-384', type: 'userMessage', content: [{ type: 'text', text: 'next 1' }] }, { id: 'agy-step-429', type: 'agentMessage', text: 'reply 1' }] },
    { id: '430', createdAt: 4_000, items: [{ id: 'agy-step-430', type: 'userMessage', content: [{ type: 'text', text: 'next 2' }] }] },
  );
  const cleaned = await request(2, 'openThread');
  assert.deepEqual(pending(cleaned), []);
  assert.deepEqual(cleaned.dismissedDeliveryIds, ['cmd-stranded']);

  // Stale-tab protection: pre-existing turns with createdAt < receipt.createdAt must NOT retire a fresh send,
  // whereas 2+ post-send answered turns + a 3rd post-send turn (or anchor scrolling out of window) DO retire it.
  const now = Date.now();
  agy.turns = [
    { id: '100', createdAt: now - 60_000, items: [{ id: 'u-100', type: 'userMessage', content: [{ type: 'text', text: 'old anchor' }] }] },
    { id: '101', createdAt: now - 40_000, items: [{ id: 'u-101', type: 'userMessage', content: [{ type: 'text', text: 'pre 1' }] }, { id: 'a-101', type: 'agentMessage', text: 'r1' }] },
    { id: '102', createdAt: now - 20_000, items: [{ id: 'u-102', type: 'userMessage', content: [{ type: 'text', text: 'pre 2' }] }, { id: 'a-102', type: 'agentMessage', text: 'r2' }] },
    { id: '103', createdAt: now - 10_000, items: [{ id: 'u-103', type: 'userMessage', content: [{ type: 'text', text: 'pre 3' }] }] },
  ];
  await request(3, 'sendSessionMessage', {
    commandId: 'cmd-stale-tab', text: 'fresh prompt', baselineVersion: 2,
    baselineTurnId: '100', baselineUserMessageId: 'u-100', baselineMatchingTextCount: 0,
  });
  assert.deepEqual(pending(await request(4, 'openThread')), ['cmd-stale-tab'], 'pre-existing turns must not dismiss a fresh stale-tab send');

  // Now 2 full post-send turns complete and a 3rd starts (e.g. fresh prompt was cancelled/edited).
  const afterSend = Date.now() + 5_000;
  agy.turns.push(
    { id: '104', createdAt: afterSend, items: [{ id: 'u-104', type: 'userMessage', content: [{ type: 'text', text: 'other 1' }] }, { id: 'a-104', type: 'agentMessage', text: 'ok 1' }] },
    { id: '105', createdAt: afterSend + 10_000, items: [{ id: 'u-105', type: 'userMessage', content: [{ type: 'text', text: 'other 2' }] }, { id: 'a-105', type: 'agentMessage', text: 'ok 2' }] },
    { id: '106', createdAt: afterSend + 20_000, items: [{ id: 'u-106', type: 'userMessage', content: [{ type: 'text', text: 'other 3' }] }] },
  );
  const cancelledCleaned = await request(5, 'openThread');
  assert.deepEqual(pending(cancelledCleaned), []);
  assert.ok(cancelledCleaned.dismissedDeliveryIds.includes('cmd-stale-tab'));

  // Anchor previously seen in-window then scrolled out of truncated window retires cleanly.
  await request(6, 'sendSessionMessage', {
    commandId: 'cmd-windowed', text: 'will scroll out', baselineVersion: 2,
    baselineTurnId: '106', baselineUserMessageId: 'u-106', baselineMatchingTextCount: 0,
  });
  assert.deepEqual(pending(await request(7, 'openThread')), ['cmd-windowed']);
  const origOpen = agy.openThread.bind(agy);
  agy.openThread = async (threadId, options) => ({
    thread: {
      id: threadId, truncated: true, oldestTurnId: '200',
      turns: [
        { id: '200', createdAt: afterSend + 100_000, items: [{ id: 'u-200', type: 'userMessage', content: [{ type: 'text', text: 'later A' }] }, { id: 'a-200', type: 'agentMessage', text: 'done A' }] },
        { id: '201', createdAt: afterSend + 110_000, items: [{ id: 'u-201', type: 'userMessage', content: [{ type: 'text', text: 'later B' }] }] },
      ],
    },
  });
  const scrolledOut = await request(8, 'openThread');
  assert.deepEqual(pending(scrolledOut), []);
  assert.ok(scrolledOut.dismissedDeliveryIds.includes('cmd-windowed'));
  agy.openThread = origOpen;
  socket.close();
});

test('AGY received receipt becomes dismissible after wait timeout without losing received status', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const feed = new FakeSnapshotFeed(), agy = new FakeBackend('agy');
  const hub = new AgentHub(new AgentRegistry({ agy }, { sendTmuxMessage: async () => ({ inputReceived: true }) }), { threadFeed: feed });
  const socket = new FakeSocket();
  hub.handleConnection(socket, { streamVersion: 2 });
  const target = { provider: 'agy', threadId: 'conversation', tmuxSession: 'skills' };
  agy.turns = [{ id: 'turn', items: [{ id: 'anchor', type: 'userMessage', content: 'start' }] }];
  send(socket, {
    id: 1, type: 'sendSessionMessage', ...target, commandId: 'cmd-received-stale', text: 'work',
    baselineVersion: 2, baselineUserMessageId: 'anchor', baselineTurnId: 'turn', baselineMatchingTextCount: 0,
  });
  await new Promise(setImmediate);
  assert.equal(socket.sent.find(m => m.id === 1)?.ok, true);
  const publish = sequence => feed.publish(target, {
    kind: 'snapshot', sequence, epoch: 'test', snapshot: { thread: { id: target.threadId, turns: agy.turns } },
  });
  const latestDelivery = () => socket.sent.findLast(m => m.type === 'threadSnapshot').thread.turns.at(-1).items[0].delivery;
  publish(1);
  assert.equal(latestDelivery().status, 'received');
  assert.equal(latestDelivery().dismissible, undefined);
  t.mock.timers.tick(60_001);
  publish(2);
  assert.equal(latestDelivery().status, 'received');
  assert.equal(latestDelivery().dismissible, true);
  socket.close();
});

test('expired or already-resolved approval responses purge pendingRequests and deliveredRequests so zombie items disappear', async () => {
  const { backends, hub } = setup();
  const socket = new FakeSocket();
  hub.handleConnection(socket);
  send(socket, { type: 'openThread', id: 1, provider: 'codex', threadId: 'codex-thread', tmuxSession: 'codex-project' });
  await waitFor(() => socket.sent.some((m) => m.id === 1 && m.ok));

  backends.codex.emit('serverRequest', {
    id: 'req-exp-1',
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'codex-thread', turnId: 'turn-1', command: 'rm -rf /tmp/x' },
  });
  assert.equal(hub.pendingRequests.size, 1);

  backends.codex.respond = async () => { throw new Error('Request expired before response'); };
  send(socket, { type: 'resolveApproval', id: 99, provider: 'codex', threadId: 'codex-thread', requestId: 'req-exp-1', decision: 'accept' });
  await waitFor(() => socket.sent.some((m) => m.id === 99));
  assert.equal(socket.sent.find((m) => m.id === 99).ok, false);
  assert.equal(hub.pendingRequests.size, 0, 'expired request must be removed from pendingRequests');
  assert.equal(hub.clients.get(socket).deliveredRequests.size, 0, 'expired request must be removed from deliveredRequests');
  socket.close();
});

test('AgentHub still records and restores AGY receipts even when a client sends steer/turnId on an active turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const feed = new FakeSnapshotFeed();
  const agy = new FakeBackend('agy');
  agy.recordSessionMessage = undefined; // Matches real AgyAgentBackend (no backend-side steer store).
  const hub = new AgentHub(new AgentRegistry({ agy }, { sendTmuxMessage: async () => ({ inputReceived: true }) }), { threadFeed: feed });
  const socket = new FakeSocket();
  hub.handleConnection(socket, { streamVersion: 2 });
  const target = { provider: 'agy', threadId: 'conv-agy', tmuxSession: 'agy-work' };
  agy.turns = [{ id: '1611', status: 'inProgress', items: [{ id: 'agy-step-1611', type: 'userMessage', content: [{ type: 'text', text: 'first' }] }] }];

  send(socket, {
    id: 1,
    type: 'sendSessionMessage',
    ...target,
    commandId: 'cmd-agy-steer-fallback',
    mode: 'steer',
    turnId: '1611',
    text: 'follow up while busy',
    baselineVersion: 2,
    baselineUserMessageId: 'agy-step-1611',
    baselineTurnId: '1611',
    baselineMatchingTextCount: 0,
  });
  await new Promise(setImmediate);
  assert.equal(socket.sent.find((m) => m.id === 1)?.ok, true);

  send(socket, { id: 2, type: 'openThread', ...target });
  await new Promise(setImmediate);
  const opened = socket.sent.find((m) => m.id === 2).result.thread;
  assert.equal(opened.turns.at(-1).deliveryOnly, true);
  assert.equal(opened.turns.at(-1).items[0].id, 'delivery:cmd-agy-steer-fallback');

  t.mock.timers.tick(60_001);
  send(socket, { id: 3, type: 'openThread', ...target });
  await new Promise(setImmediate);
  const timedOut = socket.sent.find((m) => m.id === 3).result.thread;
  assert.equal(timedOut.turns.at(-1).items[0].delivery.dismissible, true);
  socket.close();
});

test('AgentHub terminates slow /agent sockets exceeding maxBufferedBytes and cleans up subscriptions', () => {
  const feed = new FakeSnapshotFeed();
  const agy = new FakeBackend('agy');
  const hub = new AgentHub(new AgentRegistry({ agy }), { sessionFeed: feed, maxBufferedBytes: 512 });
  const socket = new FakeSocket();
  let terminated = false;
  socket.terminate = () => { terminated = true; socket.readyState = 3; };
  hub.handleConnection(socket, { streamVersion: 1 });
  assert.equal(hub.clients.size, 1);

  socket.bufferedAmount = 1024;
  feed.publish('sessions', {
    kind: 'snapshot', epoch: 'test', sequence: 1,
    snapshot: { sessions: [] },
  });
  assert.equal(terminated, true);
  assert.equal(hub.clients.size, 0, 'stalled client must be removed from hub and feed subscriptions');
});
