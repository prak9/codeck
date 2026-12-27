import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileChildOrder } from '../public/keyed-children.js';
import { agentOutputText, visibleOutput } from '../public/remote-copy.js';
import { effectiveTurnStatus, turnErrorText, userMessageText } from '../public/agent-model.js';
import { turnStatusLabel } from '../public/execution-status.js';

const source = fs.readFileSync(new URL('../public/remote.js', import.meta.url), 'utf8');

function extractFn(name) {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, `missing function ${name} in public/remote.js`);
  const end = source.slice(start).search(/^}$/m);
  assert.ok(end >= 0, `unterminated function ${name}`);
  return source.slice(start, start + end + 1);
}

class FakeNode {
  constructor(tag, className = '', text = '') {
    this.tagName = tag.toUpperCase();
    this.className = className;
    this._text = String(text ?? '');
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.attributes = {};
    this.listeners = new Map();
    this.open = false;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.scrollHeight = 400;
    this.clientHeight = 200;
    this.isConnected = true;
    this.classList = {
      contains: (cls) => this.className.split(/\s+/).filter(Boolean).includes(cls),
      add: (cls) => {
        if (!this.classList.contains(cls)) this.className = `${this.className} ${cls}`.trim();
      },
      remove: (cls) => {
        this.className = this.className.split(/\s+/).filter((c) => c && c !== cls).join(' ');
      },
      toggle: (cls, force) => {
        const has = this.classList.contains(cls);
        const next = force === undefined ? !has : Boolean(force);
        if (next) this.classList.add(cls);
        else this.classList.remove(cls);
        return next;
      },
    };
  }
  get textContent() { return this._text; }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
  }
  append(...nodes) {
    for (const child of nodes) this.insertBefore(child, null);
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  insertBefore(node, ref) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, node);
    else this.children.push(node);
    return node;
  }
  removeChild(node) {
    const idx = this.children.indexOf(node);
    if (idx >= 0) this.children.splice(idx, 1);
    node.parentNode = null;
    return node;
  }
  remove() { this.parentNode?.removeChild(this); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  querySelector(selector) {
    const parts = selector.replace(/^:scope\s*>\s*/, '').split(/\s*>\s*/);
    const matchOne = (el, part) => {
      const [tagPart, ...classes] = part.split('.');
      if (tagPart && el.tagName !== tagPart.toUpperCase()) return false;
      return classes.every((c) => el.classList.contains(c));
    };
    if (parts.length > 1) {
      let cur = this;
      for (const part of parts) {
        cur = cur.children.find((child) => matchOne(child, part));
        if (!cur) return null;
      }
      return cur;
    }
    const walk = (el) => {
      for (const child of el.children) {
        if (matchOne(child, parts[0])) return child;
        const nested = walk(child);
        if (nested) return nested;
      }
      return null;
    };
    return walk(this);
  }
}

function createFixture() {
  let displayCalls = 0;
  let observeCalls = 0;
  let lastCopied = '';
  const state = {
    provider: 'codex',
    replyFormat: 'formatted',
    thread: { id: 'thread-1', tmux: { name: 'work', status: 'working' } },
    providerCapabilities: new Map([['codex', { turnImages: true }]]),
  };
  const context = vm.createContext({
    state,
    reconcileChildOrder,
    agentOutputText,
    visibleOutput,
    effectiveTurnStatus,
    turnErrorText,
    userMessageText,
    turnStatusLabel,
    autonomyDisplayText: (t) => t,
    setLiveMessage() {},
    setTimeout,
    writeAgentOutputToClipboard: async (text) => { lastCopied = text; },
    imageRenderer: () => ({
      figure: (ref) => new FakeNode('figure', 'remote-image', ref.alt || ''),
      observeTurn: () => { observeCalls += 1; },
    }),
    element: (tag, className = '', text = '') => new FakeNode(tag, className, text),
    displayReply: (node, item) => {
      if (node._replyText === item.text) return;
      displayCalls += 1;
      node._replyText = item.text;
      node.textContent = item.text || '';
    },
  });
  for (const fn of [
    'statusText', 'safeJson', 'clippedText', 'updateToolCard', 'toolCard',
    'toolCardSpec', 'itemNode', 'reconcileItemNode', 'agentOutputActions',
    'syncAgentOutputActions', 'syncTurnFoot', 'turnImagesObserveKey',
    'reconcileTurnNode', 'renderTurn',
  ]) {
    vm.runInContext(extractFn(fn), context);
  }
  return {
    context,
    getDisplayCalls: () => displayCalls,
    getObserveCalls: () => observeCalls,
    getLastCopied: () => lastCopied,
  };
}

test('streaming updates reconcile an active turn in place without recreating unchanged items or closing tool cards', async () => {
  const { context, getDisplayCalls, getObserveCalls, getLastCopied } = createFixture();
  const userItem = { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Check tests' }] };
  const firstMsg = { id: 'a1', type: 'agentMessage', text: 'First paragraph.' };
  const cmdRunning = {
    id: 'c1', type: 'commandExecution', command: 'npm test',
    aggregatedOutput: 'running line 1', status: 'inProgress',
  };
  const turnV1 = { id: 'turn-1', status: 'inProgress', items: [userItem, firstMsg, cmdRunning] };

  const section = context.renderTurn(turnV1, '', 'codex:thread-1:work');
  assert.equal(getDisplayCalls(), 1);
  const userNode = section.children[0];
  const msgNode = section.children[1];
  const cmdNode = section.children[2];
  const cmdBody = cmdNode.querySelector(':scope > pre.tool-body');
  const turnCopy = section.children[3];

  // Simulate user opening the tool card and scrolling partway up in its output
  cmdNode.open = true;
  cmdBody.scrollTop = 60;
  cmdBody.scrollLeft = 45;

  // Frame 2: command output delta streams in; userItem and firstMsg are unchanged references
  const cmdMore = { ...cmdRunning, aggregatedOutput: 'running line 1\nrunning line 2' };
  const turnV2 = { id: 'turn-1', status: 'inProgress', items: [userItem, firstMsg, cmdMore] };
  const reconciled2 = context.reconcileTurnNode(section, turnV2, '', 'codex:thread-1:work');

  assert.equal(reconciled2, section, 'reuses the same <section class="turn"> element');
  assert.equal(section.children[0], userNode, 'reuses unchanged userMessage DOM node');
  assert.equal(section.children[1], msgNode, 'reuses unchanged agentMessage DOM node');
  assert.equal(section.children[2], cmdNode, 'updates toolCard <details> in place');
  assert.equal(cmdNode.open, true, 'expanded <details> stays open');
  assert.equal(cmdBody.scrollTop, 60, 'preserves user scrollTop inside scrolled-up tool output');
  assert.equal(cmdBody.scrollLeft, 45, 'preserves horizontal scrollLeft inside tool output');
  assert.match(cmdBody.textContent, /running line 2/);
  assert.equal(getDisplayCalls(), 1, 'does not re-render unchanged agentMessage');
  assert.equal(getObserveCalls(), 0, 'does not observe incomplete turn for images');

  // Frame 3: command completes and a second streaming agentMessage arrives
  const cmdDone = { ...cmdMore, status: 'completed' };
  const secondMsg = { id: 'a2', type: 'agentMessage', text: 'All tests passed.' };
  const turnV3 = { id: 'turn-1', status: 'completed', durationMs: 1200, items: [userItem, firstMsg, cmdDone, secondMsg] };
  context.reconcileTurnNode(section, turnV3, '', 'codex:thread-1:work');

  assert.equal(section.children[0], userNode);
  assert.equal(section.children[1], msgNode);
  assert.equal(section.children[3], cmdNode);
  assert.equal(cmdNode.open, true);
  assert.equal(cmdNode.querySelector(':scope > summary > .tool-status').textContent, '已结束');
  assert.equal(getDisplayCalls(), 2, 'only renders the newly arrived agentMessage');
  assert.equal(getObserveCalls(), 1, 'observes turn images once on completion');

  // Reused turn copy button dynamically copies the latest full turn output
  const copyBtn = turnCopy.querySelector('.message-copy-button');
  assert.equal(copyBtn.textContent, '复制整轮');
  await copyBtn.listeners.get('click')();
  assert.match(getLastCopied(), /First paragraph\./);
  assert.match(getLastCopied(), /All tests passed\./);

  // Reconciling again with identical completion key does not double-observe images
  const supplement = new FakeNode('div', 'remote-image-supplement');
  section.insertBefore(supplement, section.querySelector('.turn-foot'));
  context.reconcileTurnNode(section, { ...turnV3 }, '', 'codex:thread-1:work');
  assert.equal(getObserveCalls(), 1, 'does not re-observe already observed completed turn');
  assert.ok(section.children.includes(supplement), 'preserves observed turn image supplement');

  // Idle AGY session whose DB tail turn is 'inProgress' must settle without an infinite spinner/streaming cursor
  context.state.provider = 'agy';
  context.state.thread = { id: 'agy-1', tmux: { name: 'agy-work', status: 'done' } };
  const agyTurn = {
    id: 'agy-t1',
    status: 'inProgress',
    items: [
      { id: 'u-a', type: 'userMessage', content: [{ type: 'text', text: 'Hi' }] },
      { id: 'a-a', type: 'agentMessage', text: 'Interim' },
    ],
  };
  const idleSection = context.renderTurn(agyTurn, '', 'agy:agy-1:agy-work');
  assert.equal(idleSection.querySelector('.assistant-message').classList.contains('streaming'), false);
  assert.equal(idleSection.querySelector('.turn-foot').querySelector('.spinner'), null);

  context.state.thread = { id: 'agy-1', tmux: { name: 'agy-work', status: 'working' } };
  context.reconcileTurnNode(idleSection, agyTurn, '', 'agy:agy-1:agy-work');
  assert.equal(idleSection.querySelector('.assistant-message').classList.contains('streaming'), true);
  assert.ok(idleSection.querySelector('.turn-foot').querySelector('.spinner'));

  // Verify loadThreads schedules thread render on AGY background -> done even without a mounted .terminal-activity card
  const { tmuxSessionsToThreads, findTmuxThreadTarget, applyTmuxSnapshot, findTmuxThreadReplacement } = await import('../public/agent-model.js');
  let scheduled = 0;
  const loadState = {
    provider: 'agy',
    providers: ['codex', 'claude', 'qodercli'],
    token: 'tok',
    threadListGeneration: 0,
    sessionSnapshot: {
      sessions: [{ name: 'agy-work', createdAt: 100, status: 'done', agent: { kind: 'agy', id: 'agy-1' } }],
    },
    threads: [],
    thread: { id: 'agy-1', provider: 'agy', tmux: { name: 'agy-work', createdAt: 100, status: 'background', available: true } },
    threadLoad: null,
  };
  const loadCtx = vm.createContext({
    state: loadState,
    requestedTmuxSession: '',
    threadListRenderSignature: null,
    THREAD_COMPLETION_REFRESH_MS: 5_000,
    Date,
    $: () => new FakeNode('div'),
    element: (tag, cls, text) => new FakeNode(tag, cls, text),
    validateOwnerToken: async () => ({ sessions: [] }),
    tmuxSessionsToThreads,
    findTmuxThreadTarget,
    applyTmuxSnapshot,
    findTmuxThreadReplacement,
    refreshActiveThread: async () => {},
    scheduleThreadRender: () => { scheduled += 1; },
    renderThreadList() {},
    updateTerminalActivity() {},
    renderComposerState() {},
    openShellThread() {},
    openPendingThread() {},
    handoffTmuxThread: async () => {},
    openListedThread: async () => {},
  });
  vm.runInContext(extractFn('loadThreads'), loadCtx);
  await loadCtx.loadThreads({ quiet: true });
  assert.equal(loadState.thread.tmux.status, 'done');
  assert.equal(scheduled, 1, 'AGY background -> done must schedule thread render to clear spinner');
});
