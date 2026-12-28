import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTerminalStream, decodeTerminalSocketMessage } from '../public/terminal-stream.js';
import * as terminalUtils from '../public/terminal-utils.js';
import { latestAgentOutputText } from '../public/remote-copy.js';
import { clipboardFiles, readClipboardPayload } from '../public/clipboard-files.js';
import { uploadWorkContext } from '../public/workfiles.js';

const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

function functionSource(name) {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  return start < 0 ? '' : source.slice(start, source.indexOf('\n}', start) + 2);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const messages = [];
  const sent = [];
  const replacedLocations = [];
  const nodes = new Map();
  const $ = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, {
      hidden: true, textContent: '', style: {}, value: 'unsent draft',
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {}, closest() { return this; }, addEventListener() {},
    });
    return nodes.get(selector);
  };
  const socket = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)), close() { this.readyState = 3; } };
  const state = {
    active: 'a', connectionId: 1, socket, canManage: true, canWrite: true,
    terminalInputReady: true, sessions: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], canSwitchSession: true,
    terminal: { focus() {}, cols: 80, rows: 24, write(_data, done) { done(); } },
  };
  const listeners = new Map();
  $('.mobile-keybar').addEventListener = (type, handler) => listeners.set(type, handler);
  const context = vm.createContext({
    state, $, clipboardFiles, uploadWorkContext, readClipboardPayload: () => readClipboardPayload(context.navigator.clipboard), WebSocket: { OPEN: 1 }, URLSearchParams, TextDecoder, setTimeout, clearTimeout,
    location: { protocol: 'http:', host: 'localhost', pathname: '/', search: '', hash: '' },
    history: {
      replaceState(_state, _title, next) {
        replacedLocations.push(next);
        const url = new URL(next, 'http://localhost');
        context.location.pathname = url.pathname;
        context.location.search = url.search;
        context.location.hash = url.hash;
      },
    },
    ...terminalUtils, createTerminalStream, decodeTerminalSocketMessage,
    bindTerminalHeartbeat: () => () => {},
    bindTerminalRecovery: () => ({ recover() {}, stop() {} }),
    ensureTerminal: () => state.terminal,
    resetTerminalInput: async () => {},
    closeTerminalVoiceComposer() {}, markActiveSession() {}, syncAgentOutputCopyButtons() {},
    terminalTurnImages: { sync() {}, observeOutput() {} },
    stopKeyRepeat() {}, fitTerminalView() {}, focusTerminalInput() {}, syncTerminalAccess() {}, syncTerminalVoiceControls() {},
    connectedStateLabel: () => '已连接', terminalOutputForSession: (output) => output,
    setConnectionMessage: (message) => messages.push(message),
    shellQuotePath: (path) => `'${path}'`, hasFileDrag: () => true,
    navigator: { clipboard: {} },
  });
  for (const name of ['captureTerminalTarget', 'isCurrentTerminalTarget', 'rejectTerminalSubmit', 'requestTerminalSubmit', 'showTerminalDisconnect', 'syncTerminalSessionLocation', 'terminalSessionForReconnect', 'pasteImages', 'handleTerminalDrop', 'connect']) {
    vm.runInContext(functionSource(name), context);
  }
  const clickStart = source.indexOf("$('.mobile-keybar').addEventListener('click', async");
  vm.runInContext(source.slice(clickStart, source.indexOf("\n$('#shareButton')", clickStart)), context);
  return { context, state, socket, sent, messages, replacedLocations, $, listeners };
}

const imageEvent = () => ({
  clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => ({ type: 'image/png' }) }] },
  preventDefault() {}, stopImmediatePropagation() {},
});

test('heartbeat failure disables silent input and exposes reconnect without replay or takeover', async () => {
  const f = fixture();
  let timeout;
  f.context.bindTerminalHeartbeat = (_socket, onTimeout) => { timeout = onTimeout; return () => {}; };
  await f.context.connect('b');
  f.state.terminalInputReady = true;
  const sent = f.sent.length;
  timeout();
  assert.equal(f.state.terminalInputReady, false);
  assert.equal(f.$('#terminalDisconnect').hidden, false);
  assert.match(f.$('#terminalDisconnectMessage').textContent, /重新连接/);
  assert.equal(f.$('#terminalVoiceDraft').value, 'unsent draft');
  assert.equal(f.sent.length, sent);
  assert.equal(f.socket.readyState, 3);
});

test('a stale heartbeat cannot disconnect a newer terminal connection', async () => {
  const f = fixture();
  let timeout;
  f.context.bindTerminalHeartbeat = (_socket, onTimeout) => { timeout = onTimeout; return () => {}; };
  await f.context.connect('b');
  f.state.connectionId++;
  f.state.terminalInputReady = true;
  timeout();
  assert.equal(f.state.terminalInputReady, true);
  assert.equal(f.socket.readyState, 1);
});

test('mobile selection entry is available readonly and never writes terminal input', async () => {
  const f = fixture();
  let opened = 0;
  f.context.openTerminalTextSelection = () => { opened += 1; };
  f.state.canWrite = false;
  await f.listeners.get('click')({ target: { closest: () => ({ dataset: { terminalAction: 'select' } }) } });
  assert.equal(opened, 1);
  assert.deepEqual(f.sent, []);
});

test('Windows screenshot pasted into local composer appends a path without sending the draft', async () => {
  const f = fixture();
  const draft = f.$('#terminalVoiceDraft');
  draft.focus = () => {};
  f.context.resizeTerminalVoiceDraft = () => {};
  f.context.api = async () => ({ path: '/tmp/screenshot.png' });
  const event = imageEvent();
  event.currentTarget = draft;
  await f.context.pasteImages(event);
  assert.equal(draft.value, "unsent draft '/tmp/screenshot.png' ");
  assert.deepEqual(f.sent, []);
});

test('paste button reads a screenshot and inserts its path, never an Enter', async () => {
  const f = fixture();
  f.context.navigator.clipboard.read = async () => [{ types: ['image/png'], getType: async () => ({ type: 'image/png' }) }];
  f.context.api = async () => ({ path: '/tmp/screenshot.png' });
  await f.listeners.get('click')({ target: { closest: () => ({ dataset: { terminalAction: 'paste' } }) } });
  assert.deepEqual(f.sent, [{ type: 'input', data: "'/tmp/screenshot.png'" }]);
});

test('selection snapshot reads the visible history viewport, not the latest bottom screen', () => {
  const f = fixture();
  vm.runInContext(functionSource('visibleScreenText'), f.context);
  const rows = ['old', '历史第一行', '<script>普通文本', 'new output'];
  const terminal = { rows: 2, buffer: { active: { viewportY: 1,
    getLine: n => ({ translateToString: () => rows[n] }),
  } } };
  assert.equal(f.context.visibleScreenText(terminal), '历史第一行\n<script>普通文本');
});

test('the active terminal session survives refresh without dropping display parameters', () => {
  const f = fixture();
  f.context.location.search = '?view=readable&fontSize=15';
  f.context.syncTerminalSessionLocation('research');
  assert.equal(f.replacedLocations.at(-1), '/?view=readable&fontSize=15&session=research');
  f.context.syncTerminalSessionLocation(null);
  assert.equal(f.replacedLocations.at(-1), '/?view=readable&fontSize=15');
});

test('manual reconnect recovers a valid URL session when in-memory state was lost', () => {
  const f = fixture();
  f.state.active = null;
  f.state.sessions = [{ name: 'research' }];
  f.context.location.search = '?session=research';
  assert.equal(f.context.terminalSessionForReconnect(), 'research');
  f.context.location.search = '?session=missing';
  assert.equal(f.context.terminalSessionForReconnect(), '');
});

function mobileKeyFixture() {
  const f = fixture();
  const timers = [];
  Object.assign(f.context, {
    setTimeout: (callback) => { timers.push(callback); return timers.length; },
    setInterval: (callback) => { timers.push(callback); return timers.length; },
    clearInterval() {},
  });
  const start = source.indexOf('const TERMINAL_KEYS =');
  const end = source.indexOf("$('#terminalVoiceCaptureButton').addEventListener", start);
  vm.runInContext(source.slice(start, end), f.context);
  const press = (name = 'enter') => f.listeners.get('pointerdown')({
    target: { closest: () => ({ dataset: { terminalKey: name } }) },
  });
  return { ...f, timers, press };
}

test('mobile Enter confirms in the terminal without sending or clearing a local draft or repeating', () => {
  assert.match(html, /<button[^>]*data-terminal-key="enter"[^>]*>Enter<\/button>/);
  const f = mobileKeyFixture();
  f.$('#terminalVoiceComposer').hidden = false;
  f.press();
  f.listeners.get('pointerup')();
  assert.deepEqual(f.sent, [{ type: 'input', data: '\r' }]);
  assert.equal(f.$('#terminalVoiceDraft').value, 'unsent draft');
  assert.deepEqual(f.timers, [], 'holding Enter must not confirm subsequent prompts');
});

test('mobile navigation follows Enter and exposes a non-repeating Ctrl+C shortcut', () => {
  const keys = [...html.matchAll(/data-terminal-key="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(keys.slice(0, 7), ['escape', 'enter', 'left', 'up', 'down', 'right', 'ctrl-c']);
  assert.match(html, /data-terminal-key="ctrl-c"[^>]*>Ctrl\+C<\/button><button[^>]*data-terminal-action="paste"/);
  assert.equal(new Set(keys).size, keys.length);
  assert.match(html, /data-terminal-key="ctrl-c"[^>]*>Ctrl\+C<\/button>/);
  const f = mobileKeyFixture();
  f.press('ctrl-c');
  assert.deepEqual(f.sent, [{ type: 'input', data: '\x03' }]);
  assert.deepEqual(f.timers, []);
  f.state.canWrite = false;
  f.press('ctrl-c');
  assert.equal(f.sent.length, 1);
});

for (const blocked of ['readonly', 'connecting', 'disconnected']) {
  test(`mobile Enter cannot send while ${blocked}`, () => {
    const f = mobileKeyFixture();
    if (blocked === 'readonly') f.state.canWrite = false;
    if (blocked === 'connecting') f.state.terminalInputReady = false;
    if (blocked === 'disconnected') f.socket.readyState = 3;
    f.press();
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.timers, []);
  });
}

for (const backToOriginal of [false, true]) {
  test(`image upload never inserts into a reused socket after switching${backToOriginal ? ' away and back' : ''}`, async () => {
    const f = fixture();
    const upload = deferred();
    f.context.api = () => upload.promise;
    const pending = f.context.pasteImages(imageEvent());
    f.state.active = backToOriginal ? 'a' : 'b';
    f.state.connectionId += backToOriginal ? 2 : 1;
    upload.resolve({ path: '/tmp/image.png' });
    await pending;
    assert.deepEqual(f.sent, []);
    assert.match(f.messages.at(-1), /会话已切换/);
  });
}

test('an unchanged live image upload inserts the path exactly once', async () => {
  const f = fixture();
  f.context.api = async () => ({ path: '/tmp/image.png' });
  await f.context.pasteImages(imageEvent());
  assert.deepEqual(f.sent, [{ type: 'input', data: "'/tmp/image.png'" }]);
});

test('a dropped directory switched during enumeration does not upload or insert', async () => {
  const f = fixture();
  const files = deferred();
  let uploads = 0;
  f.context.collectDroppedFilesFromDataTransfer = () => files.promise;
  f.context.uploadFileBlob = async () => { uploads += 1; return { path: '/tmp/file' }; };
  const pending = f.context.handleTerminalDrop({ preventDefault() {}, stopPropagation() {}, dataTransfer: {} });
  f.state.active = 'b';
  f.state.connectionId += 1;
  files.resolve([{ file: {}, relativePath: '' }]);
  await pending;
  assert.equal(uploads, 0);
  assert.deepEqual(f.sent, []);
});

test('file upload checks session generation after the upload finishes', async () => {
  const f = fixture();
  const upload = deferred();
  f.context.collectDroppedFilesFromDataTransfer = async () => [{ file: {}, relativePath: '' }];
  f.context.uploadFileBlob = () => upload.promise;
  const pending = f.context.handleTerminalDrop({ preventDefault() {}, stopPropagation() {}, dataTransfer: {} });
  await Promise.resolve();
  f.state.connectionId += 1;
  upload.resolve({ path: '/tmp/file' });
  await pending;
  assert.deepEqual(f.sent, []);
});

for (const change of ['switch', 'disconnect', 'readonly']) {
  test(`clipboard confirmation cannot send after ${change}`, async () => {
    const f = fixture();
    const clipboard = deferred();
    f.context.navigator.clipboard.readText = () => clipboard.promise;
    const pending = f.listeners.get('click')({ target: { closest: () => ({ dataset: { terminalAction: 'paste' } }) } });
    if (change === 'switch') f.state.connectionId += 1;
    if (change === 'disconnect') f.socket.readyState = 3;
    if (change === 'readonly') f.state.canWrite = false;
    clipboard.resolve('do not send');
    await pending;
    assert.deepEqual(f.sent, []);
  });
}

test('clipboard paste and file upload still send once to an unchanged writable session', async () => {
  const f = fixture();
  f.context.navigator.clipboard.readText = async () => 'paste text';
  await f.listeners.get('click')({ target: { closest: () => ({ dataset: { terminalAction: 'paste' } }) } });
  f.context.collectDroppedFilesFromDataTransfer = async () => [{ file: {}, relativePath: 'directory' }];
  f.context.uploadFileBlob = async () => ({ path: '/tmp/directory/file' });
  await f.context.handleTerminalDrop({ preventDefault() {}, stopPropagation() {}, dataTransfer: {} });
  assert.deepEqual(f.sent, [
    { type: 'input', data: 'paste text', submit: true },
    { type: 'input', data: "'/tmp/directory/file'" },
  ]);
});

test('clipboard paste exits history mode through the submission path without appending Enter', async () => {
  const f = fixture();
  f.state.terminalSubmitSupported = true;
  f.state.nextTerminalSubmitId = 0;
  f.context.syncTerminalVoiceControls = () => {};
  f.context.navigator.clipboard.readText = async () => 'paste without Enter';
  const pending = f.listeners.get('click')({ target: { closest: () => ({ dataset: { terminalAction: 'paste' } }) } });
  await new Promise(setImmediate);
  assert.equal(f.sent[0].submit, true);
  assert.equal(f.sent[0].data, 'paste without Enter');
  f.state.terminalSubmitPending.resolve();
  await pending;
  assert.equal(f.$('#terminalVoiceDraft').value, 'unsent draft');
  assert.equal(f.state.terminalSubmitPending, null);
});

test('automatic terminal recovery reconnects the same target without replaying drafts', async () => {
  const f = fixture();
  let recover;
  f.context.bindTerminalRecovery = (_socket, callback) => {
    recover = callback;
    return { recover() {}, stop() {} };
  };
  await f.context.connect('b');
  const calls = [];
  f.context.connect = (session, options) => calls.push({ session, ...options });
  recover();
  assert.deepEqual(calls, [{ session: 'b', recovery: true }]);
  assert.equal(f.state.socket, null);
  assert.equal(f.socket.readyState, 3);
  assert.equal(f.$('#terminalVoiceDraft').value, 'unsent draft');
  assert.equal(f.sent.some(frame => frame.type === 'input'), false);
  recover();
  assert.equal(calls.length, 1, 'old callback cannot reconnect again');
  f.state.cancelTerminalReveal?.();
});

test('recovery marks the new transport non-exclusive and keeps the composer open', async () => {
  const f = fixture();
  const urls = [];
  let composerCloses = 0;
  f.state.socket = null;
  f.context.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor(url) { urls.push(url); }
    send() {}
    close() { this.readyState = 3; }
  };
  f.context.websocketProtocolToken = value => value;
  f.context.closeTerminalVoiceComposer = () => composerCloses++;
  await f.context.connect('a', { recovery: true });
  assert.equal(new URL(urls[0]).searchParams.get('recovery'), '1');
  assert.equal(composerCloses, 0);
  assert.equal(f.state.terminalInputReady, true);
  f.state.cancelTerminalReveal?.();
});

test('a stale recovery callback cannot switch back to an earlier session', async () => {
  const f = fixture();
  const callbacks = [];
  f.context.bindTerminalRecovery = (_socket, callback) => {
    callbacks.push(callback);
    return { recover() {}, stop() {} };
  };
  await f.context.connect('b');
  await f.context.connect('c');
  callbacks[0]();
  assert.equal(f.state.active, 'c');
  assert.equal(f.state.socket, f.socket);
  f.state.cancelTerminalReveal?.();
});

test('disconnection exposes a manual recovery control even on narrow screens', async () => {
  const f = fixture();
  f.state.active = 'a';
  await f.context.connect('b');
  f.socket.readyState = 3;
  f.socket.onclose({ reason: 'detached by another client' });
  assert.equal(f.$('#terminalDisconnect').hidden, false);
  assert.match(f.$('#terminalDisconnectMessage').textContent, /detached by another client/);
  assert.equal(f.$('#reconnectTerminalButton').disabled, false);
  assert.match(html, /id="terminalDisconnect"[^>]*hidden/);
  assert.match(html, /id="reconnectTerminalButton"[^>]*type="button"/);
  assert.equal(f.$('#terminalVoiceDraft').value, 'unsent draft');
  f.state.cancelTerminalReveal?.();
});

test('queued final output remains visible after exit without re-enabling input', async () => {
  const f = fixture();
  const callbacks = [];
  f.state.terminal.write = (_data, done) => callbacks.push(done);
  await f.context.connect('b');
  f.socket.onmessage({ data: new TextEncoder().encode(JSON.stringify({ type: 'terminalOutput', flowId: '2', epoch: 1, seq: 2, reset: true, data: '\x1bc' })).buffer });
  f.socket.onmessage({ data: new TextEncoder().encode(JSON.stringify({ type: 'terminalOutput', flowId: '2', epoch: 1, seq: 14, data: 'FINAL-OUTPUT' })).buffer });
  f.socket.readyState = 3;
  f.socket.onclose({ reason: '会话已结束' });
  while (callbacks.length) callbacks.shift()();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.state.terminalInputReady, false, 'a late reset callback cannot revive a closed connection');
  assert.equal(f.$('#terminal').style.visibility, '', 'the final screen must not stay hidden after exit');
  assert.equal(f.$('#connectionState').textContent, '会话已结束');
  assert.equal(f.$('#terminalDisconnect').hidden, false);
});

test('stale close and parse callbacks cannot modify a replacement session', async () => {
  const f = fixture();
  const callbacks = [];
  f.state.terminal.write = (_data, done) => callbacks.push(done);
  await f.context.connect('b');
  const staleClose = f.socket.onclose;
  f.socket.onmessage({ data: new TextEncoder().encode(JSON.stringify({ type: 'terminalOutput', flowId: '2', epoch: 1, seq: 2, reset: true, data: '\x1bc' })).buffer });
  f.socket.onmessage({ data: new TextEncoder().encode(JSON.stringify({ type: 'terminalOutput', flowId: '2', epoch: 1, seq: 11, data: 'old frame' })).buffer });
  await f.context.connect('c');
  staleClose({ reason: 'old close' });
  while (callbacks.length) callbacks.shift()();
  assert.equal(f.$('#terminalDisconnect').hidden, true);
  assert.equal(f.state.terminalInputReady, false);
  assert.equal(f.$('#terminal').style.visibility, 'hidden');
});

test('mode-only replay frame after fast-switch reset acknowledges flow control without prematurely revealing a blank screen', async () => {
  const f = fixture();
  const callbacks = [];
  f.state.terminal.write = (_data, done) => callbacks.push(done);
  await f.context.connect('b');
  const sentBefore = f.sent.length;
  const reset = '\x1bc';
  const modes = '\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b=';
  const screen = 'VISIBLE-SCREEN';
  f.socket.onmessage({ data: new TextEncoder().encode(JSON.stringify({ type: 'terminalOutput', flowId: '2', epoch: 1, seq: 2, reset: true, data: reset })).buffer });
  f.socket.onmessage({ data: new TextEncoder().encode(JSON.stringify({ type: 'terminalOutput', flowId: '2', epoch: 1, seq: 2 + modes.length, data: modes })).buffer });
  while (callbacks.length) callbacks.shift()();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(f.$('#terminal').style.visibility, 'hidden', 'mode-only replay must not reveal blank terminal before screen repaint');

  f.socket.onmessage({ data: new TextEncoder().encode(JSON.stringify({ type: 'terminalOutput', flowId: '2', epoch: 1, seq: 2 + modes.length + screen.length, data: screen })).buffer });
  while (callbacks.length) callbacks.shift()();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(f.$('#terminal').style.visibility, '', 'visible screen frame reveals terminal');
  const acks = f.sent.slice(sentBefore).filter((m) => m.type === 'outputAck');
  assert.equal(acks.at(-1)?.seq, 2 + modes.length + screen.length, 'cumulative outputAck advances across reset, mode replay, and screen frames');
  f.state.cancelTerminalReveal?.();
});

test('latest-copy reads at the click even when the same session status has not changed', async () => {
  const writes = [];
  const target = { key: 'codex:id', provider: 'codex', threadId: 'id' };
  const state = { connectionId: 1, sessionFeedReady: true, agentOutputCache: new Map([[target.key, { text: 'older reply' }]]) };
  const context = vm.createContext({
    state, latestAgentOutputText, activeAgentOutputTarget: () => target,
    sessionFeedRequest: async () => ({ text: 'current reply' }),
    writeAgentOutputToClipboard: async value => { writes.push(typeof value === 'function' ? await value() : value); },
    syncAgentOutputCopyButtons() {}, setAgentOutputCopyFeedback() {}, setConnectionMessage() {},
  });
  vm.runInContext(functionSource('readLatestAgentOutput') + '\n' + functionSource('copyLatestAgentOutput'), context);
  await context.copyLatestAgentOutput();
  assert.deepEqual(writes, ['current reply']);
});

for (const backend of ['current', 'legacy', 'error']) {
  test(`latest-output read uses the lightweight RPC with ${backend} backend`, async () => {
    const calls = [];
    const context = vm.createContext({
      latestAgentOutputText,
      sessionFeedRequest: async type => {
        calls.push(type);
        if (backend === 'error') throw new Error('read failed');
        if (type === 'readLatestAgentOutput') {
          if (backend === 'legacy') throw new Error('Unknown agent message type: readLatestAgentOutput');
          return { text: 'complete reply' };
        }
        return { turns: [{ status: 'completed', items: [{ type: 'agentMessage', text: 'complete reply' }] }] };
      },
    });
    vm.runInContext(functionSource('readLatestAgentOutput'), context);
    const read = context.readLatestAgentOutput({ provider: 'codex', threadId: 'id' });
    if (backend === 'error') await assert.rejects(read, /read failed/);
    else assert.equal(await read, 'complete reply');
    assert.deepEqual(calls, backend === 'legacy' ? ['readLatestAgentOutput', 'loadThreadHistory'] : ['readLatestAgentOutput']);
  });
}

test('wheel wiring captures before xterm, keeps readonly scroll, and cancels across switch', async () => {
  const f = fixture();
  const frames = new Map();
  let frameId = 0;
  let listener;
  let options;
  f.$('#terminal').addEventListener = (type, handler, config) => {
    if (type === 'wheel') { listener = handler; options = config; }
  };
  Object.assign(f.context, {
    Terminal: class {
      constructor() { this.rows = 24; this.cols = 80; }
      loadAddon() {} open() {} attachCustomKeyEventHandler() {}
      onData() {} onSelectionChange() {} onResize() {}
    },
    FitAddon: class {}, ResizeObserver: class { observe() {} },
    createTerminalImagePreview() {},
    activateTerminalWebgl() {}, bindTerminalRenderWatchdog() {}, bindMobileScroll() {}, bindTerminalPalette() {}, enableTerminalLinks() {}, bindTranscriptClick() {},
    handleTerminalDragEnter() {}, handleTerminalDragOver() {}, handleTerminalDragLeave() {}, handleTerminalDragStart() {},
    touchLog() {},
    createTerminalWheelScroller: (send) => terminalUtils.createTerminalWheelScroller(send, {
      schedule: (callback) => { frames.set(++frameId, callback); return frameId; },
      cancel: (id) => frames.delete(id),
    }),
  });
  f.state.terminal = null;
  vm.runInContext(functionSource('ensureTerminal'), f.context);
  f.context.ensureTerminal();
  assert.equal(options.capture, true);
  assert.equal(options.passive, false);
  const wheel = (extra = {}) => {
    let stopped = false, prevented = false;
    listener({ deltaY: -4, ...extra, stopPropagation() { stopped = true; }, preventDefault() { prevented = true; } });
    return { stopped, prevented };
  };
  assert.deepEqual(wheel({ ctrlKey: true }), { stopped: true, prevented: false });
  f.state.canWrite = false;
  for (let i = 0; i < 5; i++) assert.deepEqual(wheel(), { stopped: true, prevented: true });
  const flush = () => { for (const callback of [...frames.values()]) callback(); frames.clear(); };
  flush();
  assert.deepEqual(f.sent, [{ type: 'scroll', lines: 1 }]);
  wheel({ deltaY: -100 });
  f.state.cancelTerminalWheel();
  flush();
  assert.equal(f.sent.length, 1);
});
