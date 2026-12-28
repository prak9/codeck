import { EventEmitter } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareTerminalAttach, submitTerminalInput, writeTerminalInput } from '../src/tmux.js';

test('normal composer submission replaces an old CLI draft inside the pane transaction', async () => {
  let draft = 'old draft', buffer = ''; const events = [];
  await submitTerminalInput('work', 'new message\r', {
    replaceDraft: true, isCurrent: () => true,
    listTmuxSessions: async () => [{ name: 'work', agent: { kind: 'qodercli', paneId: '%7' } }],
    capturePane: async () => `────────\n > ${draft}\n────────\n Ultimate Model`,
    loadBuffer: async (_name, text) => { buffer = text; }, waitForInputSettle: async () => {},
    execTmux: async args => {
      if (args[0] === 'display-message') return { stdout: 'work\t%7\n' };
      if (args.includes('C-u')) { events.push('clear'); draft = ''; }
      if (args.includes('paste-buffer')) { events.push('paste'); assert.equal(draft, ''); assert.equal(buffer, 'new message\r'); }
      return { stdout: '' };
    },
  });
  assert.deepEqual(events, ['clear', 'paste']);
});
import {
  BINARY_OUTPUT_FRAME_TAG,
  createOuterTerminalModeTracker,
  createTerminalOutputBatcher,
  encodeBinaryOutputFrame,
  handleTerminalConnection,
  terminalAttachArgs,
} from '../src/terminal-connection.js';
import { createTerminalStream, decodeTerminalSocketMessage } from '../public/terminal-stream.js';

class FakeSocket extends EventEmitter {
  OPEN = 1;
  readyState = this.OPEN;
  closes = [];
  sent = [];

  close(code, reason) {
    this.closes.push({ code, reason });
    this.readyState = 3;
    this.emit('close');
  }

  send(data) { this.sent.push(data); }
}

function fakeTerminal() {
  return {
    killed: false,
    writes: [],
    sizes: [],
    onData(callback) { this.dataCallback = callback; },
    onExit(callback) { this.exitCallback = callback; },
    write(data) { this.writes.push(data); },
    resize(cols, rows) { this.sizes.push([cols, rows]); },
    kill() { this.killed = true; },
  };
}

function dependencies(overrides = {}) {
  let attached;
  return {
    getSessionSize: async () => ({ width: 80, height: 24 }),
    getLinkedWindowSessions: async () => [],
    preferLatestClientSize: async () => true,
    clampViewport: (cols, rows) => [Math.max(20, cols), Math.max(6, rows)],
    scrollSession: async () => {},
    submitTerminalInput: async (_session, data) => attached.write(data),
    writeTerminalInput: async (_session, data, { write }) => write(data),
    ...overrides,
    createTerminal: (...args) => (attached = (overrides.createTerminal || fakeTerminal)(...args)),
  };
}

const waitForTerminalOutput = () => new Promise((resolve) => setTimeout(resolve, 12));
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const inputResults = (ws) => ws.sent.filter(Buffer.isBuffer).map((data) => JSON.parse(data.toString()));
const sendFrame = (ws, message) => ws.emit('message', Buffer.from(JSON.stringify(message)), false);

test('mode query replies go directly to tmux without taking input ownership', async () => {
  const ws = new FakeSocket(), terminal = fakeTerminal(), submitted = [], human = [];
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
    submitTerminalInput: async (_session, data) => submitted.push(data),
    onHumanInput: name => human.push(name),
  }));
  const replies = ['\x1b[?2026;0$y', '\x1b[?2026;1$y', '\x1b[4;2$y', '\x1b[?2026;0$y\x1b[1;1R'];
  for (const data of replies) sendFrame(ws, { type: 'input', data });
  await nextTurn();
  assert.deepEqual(terminal.writes, replies);
  assert.deepEqual(submitted, []);
  assert.deepEqual(human, []);
  sendFrame(ws, { type: 'input', data: 'hello' }); await nextTurn();
  assert.deepEqual(submitted, ['hello'], 'first human input still restores ownership');
  ws.close();
});

test('mode replies after repeated session switches never enter the new session composer', async () => {
  const ws = new FakeSocket(), terminals = [], submitted = [], human = [];
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true,
    createTerminal: () => { const terminal = fakeTerminal(); terminals.push(terminal); return terminal; },
    submitTerminalInput: async (session, data) => submitted.push({ session, data }),
    onHumanInput: name => human.push(name),
  }));
  for (const session of ['other', 'work', 'other']) {
    const previous = terminals.at(-1);
    sendFrame(ws, { type: 'switch', session, cols: 80, rows: 24 }); await nextTurn();
    assert.equal(previous.killed, true);
    sendFrame(ws, { type: 'input', data: '\x1b[?2026;0$y' }); await nextTurn();
    assert.deepEqual(terminals.at(-1).writes, ['\x1b[?2026;0$y']);
    assert.deepEqual(submitted, []);
    assert.deepEqual(human, []);
  }
  sendFrame(ws, { type: 'input', data: 'hello' }); await nextTurn();
  assert.deepEqual(submitted, [{ session: 'other', data: 'hello' }]);
  assert.deepEqual(human, ['other']);
  ws.close();
});

test('mode replies bypass pending scroll but pasted reply text remains user input', async () => {
  const ws = new FakeSocket(), terminal = fakeTerminal(), submitted = [], human = [];
  let finish;
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
    scrollSession: () => new Promise(resolve => { finish = resolve; }),
    submitTerminalInput: async (_session, data) => submitted.push(data),
    onHumanInput: name => human.push(name),
  }));
  sendFrame(ws, { type: 'scroll', lines: 3 }); await nextTurn();
  sendFrame(ws, { type: 'input', data: '\x1b[?2026;0$y' });
  assert.deepEqual(terminal.writes, ['\x1b[?2026;0$y']);
  assert.deepEqual(human, []);
  finish(); await nextTurn();
  const paste = '\x1b[200~\x1b[?2026;0$y\x1b[201~';
  sendFrame(ws, { type: 'input', data: paste }); await nextTurn();
  assert.deepEqual(submitted, [paste]);
  assert.deepEqual(human, ['work']);
  ws.close();
});

test('cursor keys pass through the tmux client after attach, scroll and explicit handoff', async () => {
  const ws = new FakeSocket(), keys = [], submissions = [];
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    writeTerminalInput: async (_session, data) => keys.push(data),
    submitTerminalInput: async (_session, data) => submissions.push(data),
  }));
  sendFrame(ws, { type: 'input', data: '\x1bOA' }); await nextTurn();
  sendFrame(ws, { type: 'scroll', lines: 3 }); await nextTurn();
  sendFrame(ws, { type: 'input', data: '\x1b[A', resume: true }); await nextTurn();
  sendFrame(ws, { type: 'input', data: '\x1b[1;5D' }); await nextTurn();
  sendFrame(ws, { type: 'input', data: '\x1bOR' }); await nextTurn();
  sendFrame(ws, { type: 'input', data: '\x1b[5~' }); await nextTurn();
  assert.deepEqual(keys, ['\x1bOA', '\x1b[A', '\x1b[1;5D', '\x1bOR', '\x1b[5~']);
  assert.deepEqual(submissions, []);
  sendFrame(ws, { type: 'input', data: '\x1bOA', submit: true }); await nextTurn();
  assert.deepEqual(submissions, ['\x1bOA'], 'explicit text submissions remain literal');
  ws.close();
});

test('native bracketed paste uses pane negotiation both before and after raw input ownership', async () => {
  const ws = new FakeSocket(), submitted = [], raw = [];
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    submitTerminalInput: async (_session, data, options) => submitted.push({ data, paste: options.bracketedPaste }),
    writeTerminalInput: async (_session, data) => raw.push(data),
  }));
  const data = '\x1b[200~hello\rworld\x1b[201~';
  sendFrame(ws, { type: 'input', data }); await nextTurn();
  sendFrame(ws, { type: 'input', data: 'x' }); await nextTurn();
  sendFrame(ws, { type: 'input', data }); await nextTurn();
  assert.deepEqual(submitted, [{ data, paste: true }, { data, paste: true }]);
  assert.deepEqual(raw, ['x']);
  ws.close();
});

test('native pointer reports after attach and scroll are never pasted or treated as task instructions', async () => {
  const ws = new FakeSocket(), raw = [], submitted = [], human = [];
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    writeTerminalInput: async (_session, data) => raw.push(data),
    submitTerminalInput: async (_session, data) => submitted.push(data),
    onHumanInput: name => human.push(name),
  }));
  const pointer = '\x1b[<64;5;5M';
  sendFrame(ws, { type: 'input', data: pointer }); await nextTurn();
  sendFrame(ws, { type: 'scroll', lines: 3 }); await nextTurn();
  sendFrame(ws, { type: 'input', data: pointer }); await nextTurn();
  assert.deepEqual(raw, [pointer, pointer]);
  assert.deepEqual(submitted, []);
  assert.deepEqual(human, []);
  ws.close();
});

test('heartbeat responds outside terminal operations without input or output flow accounting', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal, readOnly: true,
  }));
  sendFrame(ws, { type: 'ping', id: 7 });
  assert.deepEqual(inputResults(ws), [{ type: 'pong', id: 7 }]);
  assert.deepEqual(terminal.writes, []);
  ws.close();
});

test('large native pastes survive the real submission adapter without disconnecting or pressing Enter', async () => {
  for (const length of [99_990, 100_000, 300_000]) {
    const ws = new FakeSocket(), loaded = [], commands = [];
    await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
      submitTerminalInput: (session, data, options) => submitTerminalInput(session, data, {
        ...options, loadBuffer: async (_name, text) => loaded.push(text),
        execTmux: async args => { commands.push(args); return { stdout: 'work\t%17\n' }; },
      }),
    }));
    const text = '长文\n🙂'.repeat(Math.ceil(length / 5)).slice(0, length);
    sendFrame(ws, { type: 'input', data: `\x1b[200~${text}\x1b[201~` });
    await nextTurn();
    assert.deepEqual(ws.closes, []);
    assert.deepEqual(loaded, [text]);
    assert.equal(commands.filter(args => args.includes('paste-buffer')).length, 1);
    assert.equal(commands.some(args => args.includes('Enter')), false);
    ws.close();
  }
});

test('heartbeat still replies while terminal output is backpressured', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal, outputFlowControl: true, outputFlowId: '1', outputHighWaterMark: 1,
  }));
  terminal.dataCallback('busy output');
  await waitForTerminalOutput();
  assert.equal(terminal.killed, true);
  sendFrame(ws, { type: 'ping', id: 9 });
  assert.deepEqual(inputResults(ws), [{ type: 'pong', id: 9 }]);
  assert.deepEqual(terminal.writes, []);
  ws.close();
});

test('human terminal input pauses autonomy before writing; resize and scroll do not', async () => {
  const ws = new FakeSocket(); const events = []; const terminal = fakeTerminal();
  terminal.write = data => events.push(['write', data]);
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal, onHumanInput: session => events.push(['pause', session]),
  }));
  sendFrame(ws, { type: 'resize', cols: 90, rows: 24 });
  sendFrame(ws, { type: 'scroll', lines: 1 });
  assert.deepEqual(events, []);
  sendFrame(ws, { type: 'input', data: '\x1b[>0;276;0c' });
  assert.deepEqual(events, [['write', '\x1b[>0;276;0c']]); events.length = 0;
  sendFrame(ws, { type: 'input', data: 'x' });
  await nextTurn();
  assert.deepEqual(events, [['pause', 'work'], ['write', 'x']]); ws.close();
});

test('whole terminal submissions leave copy mode without changing raw key semantics', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  const submissions = [];
  let finish;
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
    submitTerminalInput: async (session, data, { isCurrent, separateFinalEnter }) => {
      assert.equal(isCurrent(), true);
      submissions.push({ session, data, separateFinalEnter });
      await new Promise((resolve) => { finish = resolve; });
    },
  }));
  sendFrame(ws, {
    type: 'input', data: 'echo 完整\r', submit: true, inputId: '1:1', separateFinalEnter: true,
  });
  await nextTurn();
  sendFrame(ws, { type: 'input', data: '\r' });
  assert.deepEqual(submissions, [{ session: 'work', data: 'echo 完整\r', separateFinalEnter: true }]);
  assert.deepEqual(terminal.writes, [], 'later raw Enter cannot overtake the complete submission');
  assert.deepEqual(inputResults(ws), [], 'a draft is not acknowledged before tmux accepts it');
  finish();
  await nextTurn();
  assert.deepEqual(terminal.writes, ['\r'], 'raw keys retain their exact bytes');
  assert.deepEqual(inputResults(ws), [{ type: 'inputResult', inputId: '1:1', ok: true }]);
});

test('explicit CLI handoff waits for scroll, exits copy mode via exact-byte submission, then drains raw keys', async () => {
  const ws = new FakeSocket(), terminal = fakeTerminal(), events = [];
  let finishScroll;
  terminal.write = data => events.push(['raw', data]);
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
    scrollSession: async () => { events.push(['scroll']); await new Promise(resolve => { finishScroll = resolve; }); },
    submitTerminalInput: async (_session, data) => events.push(['exit-copy-and-input', data]),
  }));
  sendFrame(ws, { type: 'scroll', lines: 3 }); await nextTurn();
  sendFrame(ws, { type: 'input', data: '@', resume: true });
  sendFrame(ws, { type: 'input', data: 'path' });
  await nextTurn(); assert.deepEqual(events, [['scroll']]);
  finishScroll(); await nextTurn();
  assert.deepEqual(events, [['scroll'], ['exit-copy-and-input', '@'], ['raw', 'path']]);
  ws.close();
});

test('first human key restores CLI input but terminal replies and scrolling do not', async () => {
  const ws = new FakeSocket(), terminal = fakeTerminal(), human = [];
  const resumed = [];
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal, onHumanInput: name => human.push(name),
    submitTerminalInput: async (_session, data) => resumed.push(data),
  }));
  sendFrame(ws, { type: 'input', data: '\x1b[>0;276;0c', resume: true });
  assert.deepEqual(human, []);
  sendFrame(ws, { type: 'input', data: '\x1b[A' });
  await nextTurn();
  assert.deepEqual(resumed, [], 'cursor keys must not be pasted as literal text');
  sendFrame(ws, { type: 'input', data: 'x' });
  await nextTurn();
  assert.deepEqual(terminal.writes, ['\x1b[>0;276;0c', '\x1b[A', 'x']);
  sendFrame(ws, { type: 'scroll', lines: 3 }); await nextTurn();
  assert.deepEqual(resumed, []);
  sendFrame(ws, { type: 'input', data: 'y' }); await nextTurn();
  assert.deepEqual(resumed, ['y']);
  assert.deepEqual(human, ['work', 'work', 'work']); ws.close();
});

test('raw first byte reaches the CLI through the real submission adapter, without adding Enter', async () => {
  const ws = new FakeSocket(), terminal = fakeTerminal(), received = [];
  let copyMode = true, buffer = '';
  terminal.write = data => { if (!copyMode) received.push(data); };
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
    submitTerminalInput: (session, data, options) => submitTerminalInput(session, data, {
      ...options, loadBuffer: async (_name, text) => { buffer = text; },
      execTmux: async args => {
        if (args[0] === 'display-message') return { stdout: 'work\t%17\n' };
        if (args[0] === 'copy-mode' && args[1] === '-q') copyMode = false;
        if (args.includes('paste-buffer')) { assert.equal(copyMode, false); received.push(buffer); }
        return { stdout: '' };
      },
    }),
  }));
  sendFrame(ws, { type: 'input', data: '@' });
  sendFrame(ws, { type: 'input', data: 'file' });
  await nextTurn(); assert.deepEqual(received, ['@', 'file']); ws.close();
});

test('reconnect requires a fresh CLI handoff and never replays disconnected input', async () => {
  const delivered = [];
  const options = dependencies({
    submitTerminalInput: async (_session, data) => delivered.push(data),
  });
  const old = new FakeSocket();
  await handleTerminalConnection(old, 'work', { width: 80, height: 24 }, options);
  sendFrame(old, { type: 'input', data: 'first' }); await nextTurn();
  old.close();
  sendFrame(old, { type: 'input', data: 'lost' });
  const fresh = new FakeSocket();
  await handleTerminalConnection(fresh, 'work', { width: 80, height: 24 }, options);
  sendFrame(fresh, { type: 'input', data: '\x1b[1;1R' }); await nextTurn();
  assert.deepEqual(delivered, ['first']);
  sendFrame(fresh, { type: 'input', data: 'fresh' }); await nextTurn();
  assert.deepEqual(delivered, ['first', 'fresh']);
  fresh.close();
});

test('failed first-key restoration closes the connection without releasing queued keys', async () => {
  const ws = new FakeSocket(), terminal = fakeTerminal(), attempts = [];
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
    submitTerminalInput: async (_session, data) => { attempts.push(data); throw new Error('pane changed'); },
  }));
  sendFrame(ws, { type: 'input', data: 'x' });
  sendFrame(ws, { type: 'input', data: 'y' }); await nextTurn();
  assert.deepEqual(attempts, ['x']);
  assert.deepEqual(terminal.writes, []);
  assert.equal(ws.closes[0]?.code, 1011);
});

test('later scroll and raw keys stay ordered after a handoff; protocol responses remain live', async () => {
  const ws = new FakeSocket(), terminal = fakeTerminal(), events = [];
  let finish;
  terminal.write = data => events.push(data);
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
    submitTerminalInput: async (_session, data) => { events.push(data === '@' ? 'handoff' : data); },
    scrollSession: async () => { events.push('scroll'); await new Promise(resolve => { finish = resolve; }); },
  }));
  sendFrame(ws, { type: 'input', data: '@', resume: true });
  sendFrame(ws, { type: 'scroll', lines: 3 });
  sendFrame(ws, { type: 'input', data: 'x' });
  await nextTurn(); assert.deepEqual(events, ['handoff', 'scroll']);
  sendFrame(ws, { type: 'input', data: '\x1b[1;1R' });
  assert.equal(events.at(-1), '\x1b[1;1R');
  finish(); await nextTurn(); assert.equal(events.at(-1), 'x'); ws.close();
});

test('a cancelled handoff cannot write to or close the newly switched session', async () => {
  const ws = new FakeSocket(), terminals = [];
  let finish;
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true,
    createTerminal: () => { const terminal = fakeTerminal(); terminals.push(terminal); return terminal; },
    submitTerminalInput: async (_session, _data, { isCurrent }) => {
      if (_session === 'other') { terminals[1].write(_data); return; }
      await new Promise(resolve => { finish = resolve; });
      assert.equal(isCurrent(), false); throw new Error('stale handoff');
    },
  }));
  sendFrame(ws, { type: 'input', data: '@', resume: true }); await nextTurn();
  sendFrame(ws, { type: 'switch', session: 'other', cols: 80, rows: 24 }); await nextTurn();
  finish(); await nextTurn();
  assert.deepEqual(ws.closes, []);
  sendFrame(ws, { type: 'input', data: 'new' });
  await nextTurn();
  assert.deepEqual(terminals[0].writes, []); assert.deepEqual(terminals[1].writes, ['new']); ws.close();
});

test('submission failure is acknowledged and does not block later raw input', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
    submitTerminalInput: async (_session, data) => {
      if (data === '\x1b') { terminal.write(data); return; }
      throw new Error('pane changed');
    },
  }));
  sendFrame(ws, { type: 'input', data: 'keep draft\r', submit: true, inputId: '1:2' });
  sendFrame(ws, { type: 'input', data: '\x1b' });
  await nextTurn();
  assert.deepEqual(terminal.writes, ['\x1b']);
  assert.deepEqual(inputResults(ws), [{ type: 'inputResult', inputId: '1:2', ok: false, error: 'pane changed' }]);
});

test('read-only and oversized submissions fail without touching tmux', async () => {
  for (const [readOnly, data, inputId] of [[true, 'id\r', 'readonly'], [false, 'x'.repeat(100_002), 'large']]) {
    const ws = new FakeSocket();
    const terminal = fakeTerminal();
    let submitted = 0;
    await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
      readOnly,
      createTerminal: () => terminal,
      submitTerminalInput: async () => { submitted += 1; },
    }));
    sendFrame(ws, { type: 'input', data, submit: true, inputId });
    await nextTurn();
    assert.equal(submitted, 0);
    assert.deepEqual(terminal.writes, []);
    assert.equal(inputResults(ws)[0]?.ok, false);
    assert.equal(inputResults(ws)[0]?.inputId, inputId);
  }
});

test('legacy submissions without input ids receive no binary control frames', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  const submissions = [];
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
    submitTerminalInput: async (_session, data) => { submissions.push(data); },
  }));
  sendFrame(ws, { type: 'input', data: 'legacy\r', submit: true });
  await nextTurn();
  assert.deepEqual(submissions, ['legacy\r']);
  assert.deepEqual(ws.sent, []);
});

test('submission permits a maximum-sized draft plus Enter but rejects oversized receipt ids', async () => {
  const ws = new FakeSocket();
  const submissions = [];
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    submitTerminalInput: async (_session, data) => { submissions.push(data); },
  }));
  const data = `${'x'.repeat(100_000)}\r`;
  sendFrame(ws, { type: 'input', data, submit: true, inputId: 'maximum' });
  await nextTurn();
  assert.deepEqual(submissions, [data]);
  assert.equal(inputResults(ws)[0]?.ok, true);
  sendFrame(ws, { type: 'input', data: 'never sent\r', submit: true, inputId: 'x'.repeat(129) });
  await nextTurn();
  assert.equal(ws.closes[0]?.code, 1008);
  assert.equal(submissions.length, 1);
});

test('closing a socket cancels an in-flight submission and never drains its later input', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  let finish;
  let delivered = false;
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
    submitTerminalInput: async (_session, _data, { isCurrent }) => {
      await new Promise((resolve) => { finish = resolve; });
      if (!isCurrent()) throw new Error('closed');
      delivered = true;
    },
  }));
  sendFrame(ws, { type: 'input', data: 'old connection\r', submit: true, inputId: 'close' });
  await nextTurn();
  sendFrame(ws, { type: 'input', data: 'queued raw' });
  ws.close(1000, 'browser left');
  finish();
  await nextTurn();
  assert.equal(delivered, false);
  assert.deepEqual(terminal.writes, []);
  assert.deepEqual(ws.sent, []);
});

test('a submission waits for earlier scroll commands before leaving copy mode', async () => {
  const ws = new FakeSocket();
  const events = [];
  let finishScroll;
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    scrollSession: async () => {
      events.push('scroll');
      await new Promise((resolve) => { finishScroll = resolve; });
    },
    submitTerminalInput: async () => { events.push('submit'); },
  }));
  sendFrame(ws, { type: 'scroll', lines: 3 });
  sendFrame(ws, { type: 'input', data: 'pwd\r', submit: true, inputId: '2:1' });
  await nextTurn();
  assert.deepEqual(events, ['scroll']);
  finishScroll();
  await nextTurn();
  assert.deepEqual(events, ['scroll', 'submit']);
  assert.equal(inputResults(ws)[0]?.ok, true);
});

test('switch cancels pending submissions instead of sending them into another session', async () => {
  const ws = new FakeSocket();
  const created = [];
  const delivered = [];
  let finish;
  await handleTerminalConnection(ws, 'first', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true,
    createTerminal: (session) => { const terminal = fakeTerminal(); created.push({ session, terminal }); return terminal; },
    submitTerminalInput: async (session, data, { isCurrent }) => {
      if (session === 'first') await new Promise((resolve) => { finish = resolve; });
      if (!isCurrent()) throw new Error('session changed');
      delivered.push({ session, data });
    },
  }));
  sendFrame(ws, { type: 'input', data: 'first\r', submit: true, inputId: '3:1' });
  await nextTurn();
  sendFrame(ws, { type: 'input', data: 'queued\r', submit: true, inputId: '3:2' });
  sendFrame(ws, { type: 'switch', session: 'second', cols: 80, rows: 24 });
  sendFrame(ws, { type: 'input', data: 'second raw' });
  await nextTurn();
  finish();
  await nextTurn();
  assert.deepEqual(delivered, [{ session: 'second', data: 'second raw' }]);
  assert.deepEqual(created[1].terminal.writes, []);
  assert.deepEqual(inputResults(ws).map(({ inputId, ok }) => ({ inputId, ok })).sort((a, b) => a.inputId.localeCompare(b.inputId)), [
    { inputId: '3:1', ok: false }, { inputId: '3:2', ok: false },
  ]);
});

test('submissions queued during setup or flow recovery are delivered exactly once', async () => {
  const ws = new FakeSocket();
  const created = [];
  const submitted = [];
  let releaseLinks;
  const setup = handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    outputFlowControl: true, outputFlowId: '1', outputHighWaterMark: 5,
    getLinkedWindowSessions: () => created.length ? Promise.resolve([]) : new Promise((resolve) => { releaseLinks = resolve; }),
    createTerminal: () => { const terminal = fakeTerminal(); created.push(terminal); return terminal; },
    submitTerminalInput: async (_session, data) => { submitted.push(data); },
  }));
  sendFrame(ws, { type: 'input', data: 'setup\r', submit: true, inputId: '4:1' });
  releaseLinks([]);
  await setup;
  await nextTurn();
  created[0].dataCallback('123456');
  await waitForTerminalOutput();
  sendFrame(ws, { type: 'input', data: 'recovery\r', submit: true, inputId: '4:2' });
  sendFrame(ws, { type: 'outputAck', flowId: '1', chars: 6 });
  await nextTurn();
  assert.deepEqual(submitted, ['setup\r', 'recovery\r']);
  assert.deepEqual(inputResults(ws).map(({ inputId, ok }) => ({ inputId, ok })), [
    { inputId: '4:1', ok: true }, { inputId: '4:2', ok: true },
  ]);
});

test('read-only clients attach without detaching the session owner', () => {
  assert.deepEqual(terminalAttachArgs('shared', { readOnly: true }), ['attach-session', '-r', '-t', '=shared']);
  assert.deepEqual(terminalAttachArgs('owner'), ['attach-session', '-d', '-t', '=owner']);
  assert.deepEqual(terminalAttachArgs('collaborator', { detachOtherClients: false }), ['attach-session', '-t', '=collaborator']);
});

test('terminal output batches adjacent pty fragments into one repaint', () => {
  const scheduled = [];
  const sent = [];
  const batcher = createTerminalOutputBatcher((data) => sent.push(data), {
    schedule: (callback, delay) => {
      const task = { callback, delay, cancelled: false };
      scheduled.push(task);
      return task;
    },
    cancel: (task) => { task.cancelled = true; },
  });

  batcher.write('frame-a');
  batcher.write('frame-b');
  assert.deepEqual(sent, [], 'a split terminal frame is not exposed half-drawn');
  assert.equal(scheduled.length, 3);
  assert.equal(scheduled[0].delay, 2);
  assert.equal(scheduled[0].cancelled, true, 'the second fragment extends the quiet deadline');
  assert.equal(scheduled[1].delay, 8, 'continuous output cannot hold an interactive repaint for a full display frame');
  assert.equal(scheduled[2].delay, 2);
  scheduled[2].callback();
  assert.deepEqual(sent, ['frame-aframe-b']);
  assert.equal(scheduled[1].cancelled, true);
});

test('terminal output discards an old pending batch when the session changes', () => {
  const scheduled = [];
  const sent = [];
  const batcher = createTerminalOutputBatcher((data) => sent.push(data), {
    schedule: (callback) => {
      const task = { callback, cancelled: false };
      scheduled.push(task);
      return task;
    },
    cancel: (task) => { task.cancelled = true; },
  });

  batcher.write('stale half-frame');
  batcher.cancel();
  scheduled.forEach((task) => task.callback());
  assert.deepEqual(sent, []);
});

test('a socket closed during setup never creates a terminal', async () => {
  const ws = new FakeSocket();
  let releaseLinks;
  let creates = 0;
  const setup = handleTerminalConnection(ws, 'phone', { width: 48, height: 20 }, dependencies({
    getLinkedWindowSessions: () => new Promise((resolve) => { releaseLinks = resolve; }),
    createTerminal: () => { creates += 1; return fakeTerminal(); },
  }));
  await Promise.resolve();

  ws.readyState = 3;
  ws.emit('close');
  releaseLinks([]);
  await setup;
  assert.equal(creates, 0);
});

test('a linked active window is rejected before tmux attach', async () => {
  const ws = new FakeSocket();
  let configures = 0;
  let creates = 0;
  await handleTerminalConnection(ws, 'phone', { width: 48, height: 20 }, dependencies({
    getLinkedWindowSessions: async () => ['desktop-peer'],
    preferLatestClientSize: async () => { configures += 1; },
    createTerminal: () => { creates += 1; return fakeTerminal(); },
  }));

  assert.equal(configures, 0);
  assert.equal(creates, 0);
  assert.equal(ws.closes[0].code, 1008);
  assert.match(ws.closes[0].reason, /共享/);
});

test('messages received during setup are applied after an exact-size attach', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  let releaseLinks;
  const setup = handleTerminalConnection(ws, 'phone', { width: 48, height: 1 }, dependencies({
    getLinkedWindowSessions: () => new Promise((resolve) => { releaseLinks = resolve; }),
    createTerminal: () => terminal,
  }));
  await Promise.resolve();
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: 'x' })), false);
  releaseLinks([]);
  await setup;

  assert.deepEqual(terminal.sizes, [], 'modern tmux receives the exact pty size at spawn');
  assert.deepEqual(terminal.writes, ['x']);
  ws.emit('close');
  assert.equal(terminal.killed, true);
});

test('a read-only terminal never forwards client input to tmux', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  let releaseLinks;
  let terminalOptions;
  const setup = handleTerminalConnection(ws, 'shared', { width: 80, height: 24 }, dependencies({
    readOnly: true,
    getLinkedWindowSessions: () => new Promise((resolve) => { releaseLinks = resolve; }),
    createTerminal: (_session, _size, options) => { terminalOptions = options; return terminal; },
  }));
  await Promise.resolve();
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: 'sudo id\r' })), false);
  releaseLinks([]);
  await setup;
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: 'whoami\r' })), false);
  terminal.dataCallback('visible output');
  await waitForTerminalOutput();

  assert.deepEqual(terminal.writes, []);
  assert.deepEqual(terminalOptions, { readOnly: true });
  assert.deepEqual(ws.sent, ['visible output']);
});

test('a writable collaborator forwards input without detaching another tmux client', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  let terminalOptions;
  await handleTerminalConnection(ws, 'shared', { width: 80, height: 24 }, dependencies({
    readOnly: false,
    detachOtherClients: false,
    createTerminal: (_session, _size, options) => { terminalOptions = options; return terminal; },
  }));
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: '继续\r' })), false);
  await nextTurn();
  assert.deepEqual(terminal.writes, ['继续\r']);
  assert.deepEqual(terminalOptions, { readOnly: false, detachOtherClients: false });
});

test('a submitted terminal prompt wakes session detection once when output begins', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  const activity = [];
  await handleTerminalConnection(ws, 'shared', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
    onSessionActivity: (session) => activity.push(session),
  }));

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: '继续\r' })), false);
  await nextTurn();
  terminal.dataCallback('spinner');
  terminal.dataCallback('more output');
  assert.deepEqual(activity, ['shared']);

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: '再检查\r' })), false);
  await nextTurn();
  terminal.dataCallback('next spinner');
  assert.deepEqual(activity, ['shared', 'shared']);
});

test('a natural terminal exit flushes its final batch before closing the socket', async () => {
  for (const outputFlowControl of [false, true]) {
    const ws = new FakeSocket();
    const terminal = fakeTerminal();
    let sentAtClose;
    ws.on('close', () => { sentAtClose = [...ws.sent]; });
    await handleTerminalConnection(ws, 'shared', { width: 80, height: 24 }, dependencies({
      outputFlowControl,
      outputFlowId: '1',
      outputHighWaterMark: 5,
      createTerminal: () => terminal,
    }));

    terminal.dataCallback('final ');
    terminal.dataCallback('output');
    terminal.exitCallback({ exitCode: 0 });

    assert.deepEqual(sentAtClose, ['final output']);
    assert.deepEqual(ws.closes, [{ code: 1000, reason: 'terminal exited (0)' }]);
    await waitForTerminalOutput();
    assert.deepEqual(ws.sent, ['final output'], 'cancelled timers cannot duplicate the flushed batch');
  }
});

test('a closed socket discards pending terminal output instead of flushing it', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  await handleTerminalConnection(ws, 'shared', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
  }));

  terminal.dataCallback('stale final output');
  ws.close(1000, 'browser left');
  terminal.exitCallback({ exitCode: 0 });
  await waitForTerminalOutput();

  assert.deepEqual(ws.sent, []);
  assert.deepEqual(ws.closes, [{ code: 1000, reason: 'browser left' }]);
});

test('missing output acknowledgement closes the stalled connection without replaying queued input', async () => {
  const ws = new FakeSocket();
  const created = [];
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    outputFlowControl: true, outputFlowId: '1', outputHighWaterMark: 5, outputDrainTimeoutMs: 30,
    createTerminal: () => { const terminal = fakeTerminal(); created.push(terminal); return terminal; },
  }));
  created[0].dataCallback('123456');
  await waitForTerminalOutput();
  sendFrame(ws, { type: 'input', data: 'must not replay' });
  sendFrame(ws, { type: 'ping', id: 1 });
  assert.equal(inputResults(ws).at(-1).type, 'pong');
  sendFrame(ws, { type: 'outputAck', flowId: 'stale', chars: 6 });
  sendFrame(ws, { type: 'outputAck', flowId: '1', chars: 1 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(ws.closes.length, 1);
  assert.match(ws.closes[0].reason, /重新连接/);
  sendFrame(ws, { type: 'outputAck', flowId: '1', chars: 6 });
  await nextTurn();
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].writes, []);
});

test('output drain watchdog is cancelled by acknowledgement, session switch or close', async () => {
  for (const action of ['ack', 'switch', 'close']) {
    const ws = new FakeSocket();
    const created = [];
    await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
      canSwitchSession: true,
      outputFlowControl: true, outputFlowId: '1', outputHighWaterMark: 5, outputDrainTimeoutMs: 40,
      createTerminal: () => { const terminal = fakeTerminal(); created.push(terminal); return terminal; },
    }));
    created[0].dataCallback('123456');
    await waitForTerminalOutput();
    if (action === 'ack') sendFrame(ws, { type: 'outputAck', flowId: '1', chars: 6 });
    if (action === 'switch') sendFrame(ws, { type: 'switch', session: 'other', cols: 80, rows: 24, flowId: '2' });
    if (action === 'close') ws.close(1000, 'done');
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.equal(ws.closes.length, action === 'close' ? 1 : 0, action);
    if (action !== 'close') {
      sendFrame(ws, { type: 'input', data: 'new input' });
      await nextTurn();
      assert.deepEqual(created[1].writes, ['new input']);
      ws.close();
    }
  }
});

test('a slow browser bounds stale output and reattaches at the current tmux screen', async () => {
  const ws = new FakeSocket();
  const created = [];
  await handleTerminalConnection(ws, 'shared', { width: 80, height: 24 }, dependencies({
    outputFlowControl: true,
    outputFlowId: '1',
    outputHighWaterMark: 5,
    createTerminal: (session, size) => {
      const terminal = fakeTerminal();
      created.push({ session, size, terminal });
      return terminal;
    },
  }));

  created[0].terminal.dataCallback('123456');
  await waitForTerminalOutput();
  assert.equal(created[0].terminal.killed, true, 'the stale attach stops producing an unbounded backlog');
  assert.deepEqual(ws.sent, ['123456']);

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: 'kept input' })), false);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'outputAck', flowId: 'stale', chars: 6 })), false);
  await Promise.resolve();
  assert.equal(created.length, 1, 'an acknowledgement from another screen cannot release this stream');

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'outputAck', flowId: '1', chars: 6 })), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(created.map(({ session, size }) => ({ session, size })), [
    { session: 'shared', size: { width: 80, height: 24 } },
    { session: 'shared', size: { width: 80, height: 24 } },
  ]);
  assert.deepEqual(ws.sent, ['123456', '\x1bc'], 'the replacement attach starts at an explicit screen reset');
  assert.deepEqual(created[1].terminal.writes, ['kept input'], 'input received during recovery is delivered once');
});

test('flow recovery retains the latest resize including one queued during recovery', async () => {
  const ws = new FakeSocket();
  const created = [];
  await handleTerminalConnection(ws, 'shared', { width: 80, height: 24 }, dependencies({
    outputFlowControl: true,
    outputFlowId: '1',
    outputHighWaterMark: 5,
    createTerminal: (_session, size) => {
      const terminal = fakeTerminal();
      created.push({ size, terminal });
      return terminal;
    },
  }));

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', cols: 120, rows: 40 })), false);
  created[0].terminal.dataCallback('123456');
  await waitForTerminalOutput();
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: 'queued input' })), false);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', cols: 132, rows: 44 })), false);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'outputAck', flowId: '1', chars: 6 })), false);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(created[1].size, { width: 120, height: 40 });
  assert.deepEqual(created[1].terminal.sizes, [[132, 44]]);
  assert.deepEqual(created[1].terminal.writes, ['queued input']);

  created[1].terminal.dataCallback('123456');
  await waitForTerminalOutput();
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'outputAck', flowId: '1', chars: 8 })), false);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(created[2].size, { width: 132, height: 44 });
  assert.deepEqual(created[2].terminal.writes, [], 'recovery does not replay input from an earlier attach');
  ws.close(1000, 'done');
});

test('an owner can switch the attached tmux session without replacing the socket', async () => {
  const ws = new FakeSocket();
  const created = [];
  await handleTerminalConnection(ws, 'first', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true,
    createTerminal: (session, size) => {
      const terminal = fakeTerminal();
      created.push({ session, size, terminal });
      return terminal;
    },
  }));

  created[0].terminal.dataCallback('stale pending output');
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'switch', session: 'second', cols: 120, rows: 36 })), false);
  await waitForTerminalOutput();

  assert.equal(created[0].terminal.killed, true);
  assert.deepEqual(created.map(({ session, size }) => ({ session, size })), [
    { session: 'first', size: { width: 80, height: 24 } },
    { session: 'second', size: { width: 120, height: 36 } },
  ]);
  assert.deepEqual(ws.sent, ['\x1bc']);
  created[0].terminal.dataCallback('stale output');
  created[0].terminal.exitCallback({ exitCode: 0 });
  created[1].terminal.dataCallback('current output');
  await waitForTerminalOutput();
  assert.deepEqual(ws.sent, ['\x1bc', 'current output']);
  assert.deepEqual(ws.closes, []);
});

test('a session switch forwards terminal protocol queries within the bounded output batch', async () => {
  const ws = new FakeSocket();
  const created = [];
  await handleTerminalConnection(ws, 'first', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true,
    createTerminal: (session) => {
      const terminal = fakeTerminal();
      created.push({ session, terminal });
      return terminal;
    },
  }));

  ws.emit('message', Buffer.from(JSON.stringify({
    type: 'switch', session: 'second', cols: 120, rows: 36,
  })), false);
  await waitForTerminalOutput();
  created[1].terminal.dataCallback('\x1b[>c');
  await waitForTerminalOutput();

  assert.deepEqual(ws.sent, ['\x1bc', '\x1b[>c']);
});

test('a rapid owner switch discards pending input and setup from the superseded session', async () => {
  const ws = new FakeSocket();
  const created = [];
  const links = new Map();
  await handleTerminalConnection(ws, 'first', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true,
    getLinkedWindowSessions: (session) => {
      if (session === 'first') return Promise.resolve([]);
      return new Promise((resolve) => links.set(session, resolve));
    },
    createTerminal: (session) => {
      const terminal = fakeTerminal();
      created.push({ session, terminal });
      return terminal;
    },
  }));

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'switch', session: 'second', cols: 100, rows: 30 })), false);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: 'wrong target' })), false);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'switch', session: 'third', cols: 120, rows: 36 })), false);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', data: 'right target' })), false);
  links.get('second')([]);
  links.get('third')([]);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(created.map(({ session }) => session), ['first', 'third']);
  assert.deepEqual(created[1].terminal.writes, ['right target']);
});

test('a session-scoped share socket cannot switch to another tmux session', async () => {
  const ws = new FakeSocket();
  await handleTerminalConnection(ws, 'shared', { width: 80, height: 24 }, dependencies());

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'switch', session: 'private', cols: 120, rows: 36 })), false);

  assert.equal(ws.closes[0]?.code, 1008);
});

test('a supplied browser viewport skips the redundant tmux size lookup', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  let sizeLookups = 0;
  await handleTerminalConnection(ws, 'desktop', { width: 120, height: 36 }, dependencies({
    getSessionSize: async () => { sizeLookups += 1; return { width: 80, height: 24 }; },
    createTerminal: () => terminal,
  }));

  assert.equal(sizeLookups, 0);
  assert.deepEqual(terminal.sizes, []);
});

test('a legacy tmux server still receives one explicit initial resize', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  await handleTerminalConnection(ws, 'legacy', { width: 92, height: 28 }, dependencies({
    preferLatestClientSize: async () => false,
    createTerminal: () => terminal,
  }));

  assert.deepEqual(terminal.sizes, [[92, 28]]);
});

test('terminal resize messages are ignored until the browser grid changes', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  await handleTerminalConnection(ws, 'desktop', { width: 120, height: 36 }, dependencies({
    createTerminal: () => terminal,
  }));

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', cols: 120, rows: 36 })), false);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', cols: 121, rows: 36 })), false);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', cols: 121, rows: 36 })), false);
  assert.deepEqual(terminal.sizes, [[121, 36]]);
});

test('a client without a viewport still attaches at the current tmux size', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  await handleTerminalConnection(ws, 'legacy', null, dependencies({
    getSessionSize: async () => ({ width: 92, height: 28 }),
    createTerminal: () => terminal,
  }));

  assert.deepEqual(terminal.sizes, []);
});

test('negotiated terminal output carries flow/attach identity and cumulative ACK rejects duplicates and stale epochs', async () => {
  const ws = new FakeSocket(), terminals = [];
  await handleTerminalConnection(ws, 'first', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true, outputFlowControl: true, outputFlowId: '1', outputProtocol: 1,
    outputHighWaterMark: 4,
    createTerminal: () => { const t = fakeTerminal(); terminals.push(t); return t; },
  }));
  let frames = inputResults(ws).filter(m => m.type === 'terminalOutput');
  assert.deepEqual(frames.map(f => [f.flowId, f.epoch, f.seq, f.reset]), [['1', 1, 2, true]]);
  const first = terminals[0]; first.dataCallback('abc'); await waitForTerminalOutput();
  assert.equal(first.killed, true);
  sendFrame(ws, { type: 'outputAck', flowId: '1', epoch: 1, seq: 2 });
  sendFrame(ws, { type: 'outputAck', flowId: '1', epoch: 1, seq: 2 });
  await nextTurn(); assert.equal(terminals.length, 1);
  sendFrame(ws, { type: 'outputAck', flowId: '1', epoch: 1, seq: 5 });
  await nextTurn(); assert.equal(terminals.length, 2);
  sendFrame(ws, { type: 'switch', session: 'second', cols: 60, rows: 20, flowId: '2' });
  await nextTurn();
  first.dataCallback('stale'); await waitForTerminalOutput();
  frames = inputResults(ws).filter(m => m.type === 'terminalOutput');
  assert.equal(frames.at(-1).flowId, '2'); assert.equal(frames.at(-1).reset, true);
  assert.equal(frames.some(f => f.data === 'stale'), false);
  ws.close();
});

test('live-mode keystrokes bypass tmux copy-mode subprocesses and use direct PTY writes', async () => {
  const tmuxCalls = [];
  const written = [];
  await writeTerminalInput('fast-live', 'a', {
    isCurrent: () => true,
    skipCopyModeExit: true,
    write: (data) => written.push(data),
    execTmux: async (args) => { tmuxCalls.push(args); return { stdout: '' }; },
  });
  assert.deepEqual(written, ['a']);
  assert.deepEqual(tmuxCalls, [], 'skipCopyModeExit writes directly without spawning tmux');

  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  const submitted = [];
  await handleTerminalConnection(ws, 'fast-live', { width: 80, height: 24 }, {
    getSessionSize: async () => ({ width: 80, height: 24 }),
    getLinkedWindowSessions: async () => [],
    preferLatestClientSize: async () => true,
    clampViewport: (cols, rows) => [Math.max(20, cols), Math.max(6, rows)],
    scrollSession: async () => {},
    submitTerminalInput: async (_session, data) => { submitted.push(data); terminal.write(data); },
    createTerminal: () => terminal,
  });
  // First key establishes live mode; subsequent keys take synchronous direct PTY path
  sendFrame(ws, { type: 'input', data: 'l' });
  await nextTurn();
  sendFrame(ws, { type: 'input', data: 's' });
  sendFrame(ws, { type: 'input', data: '\r' });
  assert.deepEqual(submitted, ['l']);
  assert.deepEqual(terminal.writes, ['l', 's', '\r'], 'subsequent live keys write synchronously');
  ws.close();
});

test('adaptive output batcher flushes tiny interactive echoes immediately and aligns bursts to 60fps', () => {
  let clock = 1000;
  const scheduled = [];
  const sent = [];
  const batcher = createTerminalOutputBatcher((data) => sent.push(data), {
    now: () => clock,
    schedule: (callback, delay) => {
      const task = { callback, delay, cancelled: false };
      scheduled.push(task);
      return task;
    },
    cancel: (task) => { task.cancelled = true; },
  });

  batcher.markInput();
  batcher.write('x');
  assert.deepEqual(sent, ['x'], 'complete interactive echo flushes immediately with zero timer delay');
  assert.equal(scheduled.length, 0);

  // Incomplete ANSI escape sequence is NOT flushed mid-sequence even right after input.
  batcher.write('\x1b[3');
  assert.equal(sent.length, 1);
  assert.equal(scheduled.length, 2);
  batcher.write('2m');
  scheduled.at(-1).callback();
  assert.deepEqual(sent, ['x', '\x1b[32m']);

  // Heavy burst (>4KB) shifts coalescing window to burstSettleMs=4 / burstMaxWaitMs=16.
  clock += 5;
  batcher.write('A'.repeat(5000));
  scheduled.at(-1).callback();
  clock += 5;
  scheduled.length = 0;
  batcher.write('B'.repeat(500));
  assert.equal(scheduled[0].delay, 4);
  assert.equal(scheduled[1].delay, 16);
});

test('pause-capable PTY applies smooth kernel backpressure without killing tmux or flashing clear', async () => {
  const ws = new FakeSocket();
  const created = [];
  await handleTerminalConnection(ws, 'logs', { width: 80, height: 24 }, dependencies({
    outputFlowControl: true, outputFlowId: '1', outputProtocol: 2, outputHighWaterMark: 10,
    createTerminal: () => {
      const t = { ...fakeTerminal(), paused: 0, resumed: 0, pause() { this.paused++; }, resume() { this.resumed++; } };
      created.push(t);
      return t;
    },
  }));
  const ptyTerm = created[0];
  ptyTerm.dataCallback('01234567890');
  await waitForTerminalOutput();
  assert.equal(ptyTerm.paused, 1, 'high watermark pauses PTY instead of killing tmux');
  assert.equal(ptyTerm.killed, false);
  assert.equal(created.length, 1);

  const decoded = ws.sent.filter(Buffer.isBuffer).map((b) => decodeTerminalSocketMessage(b));
  assert.equal(ws.sent[0][0], BINARY_OUTPUT_FRAME_TAG, 'protocol v2 sends compact binary frames');
  assert.equal(decoded[0].reset, true);
  assert.equal(decoded[1].data, '01234567890');

  // Partial ACK still above lowWaterMark (2) keeps paused
  sendFrame(ws, { type: 'outputAck', flowId: '1', epoch: 1, seq: 6 });
  assert.equal(ptyTerm.resumed, 0);

  // Full ACK drops below lowWaterMark and resumes smoothly without reattaching
  sendFrame(ws, { type: 'outputAck', flowId: '1', epoch: 1, seq: 13 });
  assert.equal(ptyTerm.resumed, 1);
  assert.equal(created.length, 1);
  assert.equal(ptyTerm.killed, false);
  ws.close();
});

test('prepareTerminalAttach collapses linked-window and window-size checks into one tmux call when already latest', async () => {
  const commands = [];
  const result = await prepareTerminalAttach('work', {
    needSize: false,
    execTmux: async (args) => {
      commands.push(args);
      return { stdout: 'W\twork\t@1\t1\nlatest\n' };
    },
  });
  assert.equal(commands.length, 1, 'already-latest session needs only 1 tmux subprocess');
  assert.deepEqual(result, { linkedSessions: [], detectedSize: null, usesLatestClientSize: true });
});

test('fast switch-client reuses the live PTY, drops stale bytes mid-switch, and falls back cleanly on error', async () => {
  const ws = new FakeSocket();
  const created = [];
  const switched = [];
  const refreshed = [];
  let failSwitch = false;
  await handleTerminalConnection(ws, 'first', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true,
    outputFlowControl: true,
    outputFlowId: '1',
    outputProtocol: 2,
    createTerminal: (session) => {
      const t = { ...fakeTerminal(), _pty: `/dev/pts/${10 + created.length}` };
      created.push({ session, terminal: t });
      return t;
    },
    switchTerminalClient: async (opts) => {
      // Simulate stale bytes emitted by the old session while switch-client is in flight
      created[0].terminal.dataCallback('STALE_FROM_FIRST');
      if (failSwitch) throw new Error('switch failed');
      switched.push(opts);
      return true;
    },
    refreshTerminalClient: async (tty) => { refreshed.push(tty); return true; },
  }));

  sendFrame(ws, { type: 'switch', session: 'second', cols: 100, rows: 30, flowId: '2' });
  await nextTurn();
  assert.equal(created.length, 1, 'live PTY is reused without spawning a new tmux attach process');
  assert.equal(created[0].terminal.killed, false);
  assert.deepEqual(created[0].terminal.sizes, [[100, 30]]);
  assert.equal(switched.length, 1);
  assert.equal(switched[0].clientTty, '/dev/pts/10');
  assert.equal(switched[0].targetSession, 'second');
  assert.deepEqual(refreshed, ['/dev/pts/10']);

  created[0].terminal.dataCallback('FRESH_SECOND');
  await waitForTerminalOutput();
  const decoded = ws.sent.filter(Buffer.isBuffer).map((b) => decodeTerminalSocketMessage(b));
  assert.equal(decoded.some((m) => m.data.includes('STALE_FROM_FIRST')), false, 'stale bytes mid-switch are dropped');
  assert.equal(decoded.some((m) => m.flowId === '2' && m.reset === true), true);
  assert.equal(decoded.some((m) => m.flowId === '2' && m.data === 'FRESH_SECOND'), true);

  // If switchTerminalClient throws, connection cleanly falls back to respawning a new PTY
  failSwitch = true;
  sendFrame(ws, { type: 'switch', session: 'third', cols: 80, rows: 24, flowId: '3' });
  await nextTurn();
  assert.equal(created.length, 2, 'failed fast-switch falls back to fresh attach');
  assert.equal(created[0].terminal.killed, true);
  assert.equal(created[1].session, 'third');
  ws.close();
});

test('switching away from a backpressure-paused PTY replaces it instead of reusing a paused client', async () => {
  const ws = new FakeSocket();
  const created = [];
  let fastSwitches = 0;
  await handleTerminalConnection(ws, 'busy', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true,
    outputFlowControl: true,
    outputFlowId: '1',
    outputProtocol: 2,
    outputHighWaterMark: 5,
    switchTerminalClient: async () => { fastSwitches += 1; return true; },
    refreshTerminalClient: async () => true,
    createTerminal: (session) => {
      const t = {
        ...fakeTerminal(),
        _pty: `/dev/pts/${50 + created.length}`,
        paused: false,
        pause() { this.paused = true; },
        resume() { this.paused = false; },
      };
      created.push({ session, terminal: t });
      return t;
    },
  }));
  created[0].terminal.dataCallback('1234567890');
  await waitForTerminalOutput();
  assert.equal(created[0].terminal.paused, true);

  sendFrame(ws, { type: 'switch', session: 'clean', cols: 80, rows: 24, flowId: '2' });
  await nextTurn();
  assert.equal(fastSwitches, 0, 'paused PTY must not be reused via switch-client');
  assert.equal(created[0].terminal.killed, true);
  assert.equal(created.length, 2);
  assert.equal(created[1].session, 'clean');
  assert.equal(created[1].terminal.paused, false);
  ws.close();
});

test('terminal WebSocket error event cleans up PTY and control channel idempotently without throwing', async () => {
  const ws = new FakeSocket();
  let terminated = 0;
  ws.terminate = () => { terminated += 1; ws.readyState = 3; };
  const terminal = fakeTerminal();
  let controlClosed = 0;
  await handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    createTerminal: () => terminal,
    createControlChannel: () => ({
      exec: async () => ({ stdout: '' }),
      switchSession: () => {},
      close: () => { controlClosed += 1; },
    }),
  }));

  assert.doesNotThrow(() => ws.emit('error', new Error('Invalid WebSocket frame: invalid UTF-8')));
  assert.equal(terminal.killed, true);
  assert.equal(controlClosed, 1);
  assert.equal(terminated, 1);
  // Subsequent close must not double-close control channel.
  ws.emit('close');
  assert.equal(controlClosed, 1);
});

test('fast session switch queues input/resize while switching, survives mid-switch PTY exit, and guards stale refresh', async () => {
  const ws = new FakeSocket();
  const created = [];
  const controlSwitched = [];
  const submitted = [];
  let resolveSwitch;
  let resolveRefresh;
  let switchCount = 0;
  await handleTerminalConnection(ws, 'first', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true,
    outputFlowControl: true,
    outputFlowId: '1',
    outputProtocol: 2,
    createControlChannel: () => ({
      exec: async () => ({ stdout: '' }),
      switchSession: (name) => controlSwitched.push(name),
      close: () => {},
    }),
    submitTerminalInput: async (session, data) => {
      submitted.push({ session, data });
    },
    createTerminal: (session) => {
      const t = { ...fakeTerminal(), _pty: `/dev/pts/${70 + created.length}` };
      created.push({ session, terminal: t });
      return t;
    },
    switchTerminalClient: async () => {
      switchCount += 1;
      await new Promise((resolve) => { resolveSwitch = resolve; });
      return true;
    },
    refreshTerminalClient: async () => {
      await new Promise((resolve) => { resolveRefresh = resolve; });
      return true;
    },
  }));

  // Trigger fast switch first -> second, send input & resize while switchingTerminal === true
  sendFrame(ws, { type: 'switch', session: 'second', cols: 100, rows: 30, flowId: '2' });
  await nextTurn();
  sendFrame(ws, { type: 'input', data: 'hello' });
  sendFrame(ws, { type: 'resize', cols: 110, rows: 35 });
  await nextTurn();
  assert.deepEqual(created[0].terminal.writes, [], 'input during switch must not leak to old PTY');
  assert.deepEqual(submitted, [], 'queued input waits until switch completes');
  assert.deepEqual(created[0].terminal.sizes, [[100, 30]], 'resize during switch waits until switch completes');

  // Complete switchTerminalClient, then supersede with a 3rd switch while refreshTerminalClient is in flight
  resolveSwitch();
  await nextTurn();
  sendFrame(ws, { type: 'switch', session: 'third', cols: 90, rows: 25, flowId: '3' });
  await nextTurn();
  const staleRefresh = resolveRefresh;
  staleRefresh();
  await nextTurn();
  assert.deepEqual(controlSwitched, [], 'stale refresh must not switch controlChannel after superseded switch');

  // Simulate old PTY exiting mid-switch during third switch: must NOT close WS, must fall back to fresh PTY
  created[0].terminal.exitCallback({ exitCode: 1 });
  resolveSwitch();
  await nextTurn();
  await nextTurn();
  assert.equal(ws.closes.length, 0, 'mid-switch PTY exit must fall back instead of closing WebSocket');
  assert.equal(created.length, 2, 'fresh PTY spawned after old PTY exited mid-switch');
  assert.equal(created[1].session, 'third');
  assert.equal(switchCount, 2);
  ws.close();
});

test('fast session switch preserves strict FIFO order for input and resize across refreshTerminalClient', async () => {
  const ws = new FakeSocket();
  const submitted = [];
  let ptyTerm;
  let resolveSwitch;
  let resolveRefresh;
  await handleTerminalConnection(ws, 'first', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true,
    outputFlowControl: true,
    outputFlowId: '1',
    outputProtocol: 2,
    submitTerminalInput: async (session, data) => { submitted.push({ session, data }); },
    writeTerminalInput: async (session, data, { write }) => { submitted.push({ session, data }); write(data); },
    createTerminal: () => {
      ptyTerm = { ...fakeTerminal(), _pty: '/dev/pts/88' };
      return ptyTerm;
    },
    switchTerminalClient: async () => new Promise((resolve) => { resolveSwitch = () => resolve(true); }),
    refreshTerminalClient: async () => new Promise((resolve) => { resolveRefresh = () => resolve(true); }),
  }));

  sendFrame(ws, { type: 'switch', session: 'second', cols: 100, rows: 30, flowId: '2' });
  await nextTurn();
  sendFrame(ws, { type: 'input', data: 'A' });
  sendFrame(ws, { type: 'resize', cols: 110, rows: 35 });

  // switchTerminalClient finishes, refreshTerminalClient is still pending
  resolveSwitch();
  await nextTurn();
  sendFrame(ws, { type: 'input', data: 'B' });
  sendFrame(ws, { type: 'resize', cols: 120, rows: 40 });
  await nextTurn();
  assert.deepEqual(submitted, [], 'inputs arriving during refreshTerminalClient stay queued behind earlier inputs');

  resolveRefresh();
  await nextTurn();
  await nextTurn();
  await nextTurn();
  assert.deepEqual(submitted.map((s) => `${s.session}:${s.data}`), ['second:A', 'second:B']);
  assert.deepEqual(ptyTerm.sizes.at(-1), [120, 40], 'newer resize must not be overwritten by older queued resize');
  ws.close();
});

test('TERMINAL_WEBSOCKET_OPTIONS bounds maxPayload and read-only /ws ignores queued inputs and enforces pending cap', async () => {
  const { TERMINAL_WEBSOCKET_OPTIONS } = await import('../src/websocket-options.js');
  assert.ok(Number.isInteger(TERMINAL_WEBSOCKET_OPTIONS.maxPayload));
  assert.ok(TERMINAL_WEBSOCKET_OPTIONS.maxPayload >= 1024 * 1024 && TERMINAL_WEBSOCKET_OPTIONS.maxPayload <= 8 * 1024 * 1024);

  // Read-only connection must not queue raw inputs or transcriptClick into pending
  const ws = new FakeSocket();
  let releaseCreate;
  const createdPromise = handleTerminalConnection(ws, 'work', { width: 80, height: 24 }, dependencies({
    readOnly: true,
    createTerminal: () => fakeTerminal(),
    prepareTerminalAttach: () => new Promise((resolve) => { releaseCreate = () => resolve({ session: 'work' }); }),
  }));
  for (let i = 0; i < 300; i += 1) {
    sendFrame(ws, { type: 'input', data: 'x' });
    sendFrame(ws, { type: 'transcriptClick', text: 'link' });
  }
  assert.equal(ws.closes.length, 0, 'read-only dropped inputs must not fill pending queue or close socket');
  releaseCreate?.();
  await createdPromise;
  ws.close();

  // Writable connection flooding >256 distinct pending frames closes with policy error 1008
  const wsFlood = new FakeSocket();
  let releaseFlood;
  const floodPromise = handleTerminalConnection(wsFlood, 'work', { width: 80, height: 24 }, dependencies({
    readOnly: false,
    createTerminal: () => fakeTerminal(),
    prepareTerminalAttach: () => new Promise((resolve) => { releaseFlood = () => resolve({ session: 'work' }); }),
  }));
  for (let i = 0; i < 260; i += 1) {
    sendFrame(wsFlood, { type: 'input', data: `k${i}` });
  }
  assert.equal(wsFlood.closes[0]?.code, 1008);
  releaseFlood?.();
  await floodPromise;
});

test('share-token connection (allowRawPtyWrite=false) attaches read-only tmux client and routes all input via pane-scoped submitTerminalInput, never terminal.write', async () => {
  const ws = new FakeSocket();
  const createdOpts = [];
  const terminal = fakeTerminal();
  const submitted = [];
  await handleTerminalConnection(ws, 'shared-sess', { width: 80, height: 24 }, {
    readOnly: false,
    detachOtherClients: false,
    canSwitchSession: false,
    allowRawPtyWrite: false,
    getSessionSize: async () => ({ width: 80, height: 24 }),
    getLinkedWindowSessions: async () => [],
    preferLatestClientSize: async () => true,
    clampViewport: (cols, rows) => [Math.max(20, cols), Math.max(6, rows)],
    scrollSession: async () => {},
    submitTerminalInput: async (session, data, opts) => { submitted.push({ session, data, keyName: opts?.keyName }); },
    createTerminal: (_session, _size, opts) => { createdOpts.push(opts); return terminal; },
  });

  assert.equal(createdOpts[0]?.readOnly, true, 'non-owner tmux attach MUST use read-only -r client');
  // Send raw key, tmux prefix Ctrl-b, switch-client attempt, SS3 cursor key, CSI modified cursor key, SGR mouse pointer, and protocol reply
  sendFrame(ws, { type: 'input', data: 'a' });
  await nextTurn();
  sendFrame(ws, { type: 'input', data: '\x02:run-shell id\r' });
  await nextTurn();
  sendFrame(ws, { type: 'input', data: '\x1bOA' }); // SS3 Up -> pane-scoped send-keys Up
  await nextTurn();
  sendFrame(ws, { type: 'input', data: '\x1b[1;5C' }); // Ctrl+Right -> C-Right
  await nextTurn();
  sendFrame(ws, { type: 'input', data: '\x1b[<0;12;5M' }); // SGR pointer report must be dropped, never pasted!
  await nextTurn();
  sendFrame(ws, { type: 'input', data: '\x1b[?1;2c' }); // protocol reply dropped for non-owner
  await nextTurn();

  assert.deepEqual(terminal.writes, [], 'non-owner input must NEVER write raw bytes to tmux client PTY');
  assert.deepEqual(submitted, [
    { session: 'shared-sess', data: 'a', keyName: undefined },
    { session: 'shared-sess', data: '\x02:run-shell id\r', keyName: undefined },
    { session: 'shared-sess', data: '\x1bOA', keyName: 'Up' },
    { session: 'shared-sess', data: '\x1b[1;5C', keyName: 'C-Right' },
  ]);
  ws.close();

  // Direct tmux submitTerminalInput({ keyName }) translates allowlisted keys via pane-scoped send-keys and rejects invalid names
  const { submitTerminalInput } = await import('../src/tmux.js');
  const tmuxCalls = [];
  let loadedBuffers = 0;
  await submitTerminalInput('shared-sess', '\x1bOA', {
    keyName: 'Up',
    loadBuffer: async () => { loadedBuffers += 1; },
    execTmux: async (args) => {
      tmuxCalls.push(args);
      if (args[0] === 'display-message') return { stdout: 'shared-sess\t%9\n' };
      return { stdout: '' };
    },
  });
  assert.equal(loadedBuffers, 0, 'keyName path must never load/paste a tmux buffer');
  assert.ok(tmuxCalls.some((args) => args.includes('send-keys') && args.includes('%9') && args.includes('Up')));
  await assert.rejects(
    submitTerminalInput('shared-sess', '', { keyName: 'Up; run-shell id' }),
    /无效的终端按键序列/,
  );
});

test('non-flow-controlled /ws enforces bufferedAmount backpressure cap and disconnects stalled sockets', async () => {
  const ws = new FakeSocket();
  const terminal = fakeTerminal();
  let terminated = false;
  ws.terminate = () => { terminated = true; ws.readyState = 3; ws.emit('close'); };
  await handleTerminalConnection(ws, 'logs', { width: 80, height: 24 }, dependencies({
    outputFlowControl: false,
    maxBufferedBytes: 1024,
    createTerminal: () => terminal,
  }));
  ws.bufferedAmount = 2048;
  terminal.dataCallback('overflow-burst');
  await waitForTerminalOutput();
  assert.equal(terminated, true);
  assert.equal(terminal.killed, true);
});

test('createOuterTerminalModeTracker tracks persistent outer tmux modes across chunks, strings, and dropped switch boundaries', () => {
  const tracker = createOuterTerminalModeTracker();

  // Typical tmux attach-session initialization sequence (split across chunks)
  assert.equal(
    tracker.observe('\x1b[?1049h\x1b[?1h\x1b=\x1b[?12l\x1b[?25h\x1b[?200'),
    '\x1b[?1049h\x1b[?1h\x1b=\x1b[?12l\x1b[?25h\x1b[?200',
  );
  assert.equal(
    tracker.observe('4h\x1b[?2031h\x1b[?7727h\x1b[?2026h'),
    '4h\x1b[?2031h\x1b[?7727h\x1b[?2026h',
  );
  // Transient synchronized output (?2026) and cursor visibility (?25/?12) must never be replayed
  assert.equal(
    tracker.restoreSequence(),
    '\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b[?2031h\x1b[?7727h\x1b=',
  );

  // ESC ( = selects Swiss charset and must NOT mutate application keypad; OSC/DCS payloads must not fake modes
  tracker.observe('\x1b>\x1b(=\x1b]0;title [?2004l \x07\x1bP>|payload\x1b\\');
  assert.equal(
    tracker.restoreSequence(),
    '\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b[?2031h\x1b[?7727h',
  );

  // Unified keypad (?66h / ESC >), multi-param DECSET, DECAWM (?7l), mouse, focus, modifyOtherKeys
  tracker.observe('\x1b[?66;1004h\x1b[?7l\x1b[?1006h\x1b[?1000h\x1b[?1002h\x1b[>4;2m');
  assert.equal(
    tracker.restoreSequence(),
    '\x1b[?1049h\x1b[?1h\x1b[?1004h\x1b[?2004h\x1b[?2031h\x1b[?7727h\x1b[?7l\x1b=\x1b[?1006h\x1b[?1002h\x1b[>4;2m',
  );
  tracker.observe('\x1b[?66l\x1b[?7h\x1b[>4;0m');
  assert.equal(
    tracker.restoreSequence(),
    '\x1b[?1049h\x1b[?1h\x1b[?1004h\x1b[?2004h\x1b[?2031h\x1b[?7727h\x1b[?1006h\x1b[?1002h',
  );

  // Dynamic mouse disable while dropped (during switch-client) updates state without emitting visual bytes
  assert.equal(tracker.observe('stale\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l', { dropped: true }), '');
  // Immediately following complete dropped escape sequences, forwarded chunks must pass through intact!
  assert.equal(tracker.observe('AFTER_DROP_PLAIN', { dropped: false }), 'AFTER_DROP_PLAIN');
  assert.equal(tracker.observe('\x1b[HAFTER_DROP_CSI', { dropped: false }), '\x1b[HAFTER_DROP_CSI');
  assert.equal(
    tracker.restoreSequence(),
    '\x1b[?1049h\x1b[?1h\x1b[?1004h\x1b[?2004h\x1b[?2031h\x1b[?7727h',
  );

  // Escape sequence split right across dropped -> forwarded boundary:
  // 1) Tracked mode change split across multiple chunks reconstructs canonical sequence without stray text
  assert.equal(tracker.observe('old\x1b[', { dropped: true }), '');
  assert.equal(tracker.observe('?1006', { dropped: false }), '');
  assert.equal(tracker.observe('hSCREEN', { dropped: false }), '\x1b[?1006hSCREEN');
  assert.ok(tracker.restoreSequence().includes('\x1b[?1006h'));

  // 2) Non-mode SGR split across dropped -> forwarded boundary strips dangling suffix cleanly
  assert.equal(tracker.observe('old\x1b[38;2;255;0;', { dropped: true }), '');
  assert.equal(tracker.observe('128mCLEAN', { dropped: false }), 'CLEAN');

  // 3) Aborted dropped CSI followed by new ESC preserves the new sequence intact
  assert.equal(tracker.observe('old\x1b[3', { dropped: true }), '');
  assert.equal(tracker.observe('2\x1b[1;1HNEW', { dropped: false }), '\x1b[1;1HNEW');

  // 4) Pre-switch incomplete escape sequence across dropped: false -> true -> false and markDroppedBoundary()
  const preSwitch = createOuterTerminalModeTracker();
  assert.equal(preSwitch.observe('BEFORE\x1b[?200', { dropped: false }), 'BEFORE\x1b[?200');
  assert.equal(preSwitch.observe('4', { dropped: true }), '');
  assert.equal(preSwitch.observe('hAFTER', { dropped: false }), '\x1b[?2004hAFTER');
  assert.equal(preSwitch.restoreSequence(), '\x1b[?2004h');

  const boundary = createOuterTerminalModeTracker();
  assert.equal(boundary.observe('\x1b[?1049h\x1b[?200', { dropped: false }), '\x1b[?1049h\x1b[?200');
  boundary.markDroppedBoundary();
  assert.equal(boundary.observe('4hNEW', { dropped: false }), '\x1b[?2004hNEW');
  assert.equal(boundary.restoreSequence(), '\x1b[?1049h\x1b[?2004h');

  // 5) MODE_STATE_STRING_ESC when aborting ESC lands at end of a dropped: false chunk preserves the new escape sequence
  const oscAbort = createOuterTerminalModeTracker();
  assert.equal(oscAbort.observe('\x1b]0;oldtitle', { dropped: true }), '');
  assert.equal(oscAbort.observe('more\x1b', { dropped: false }), '');
  assert.equal(oscAbort.observe('[2J\x1b[HNEW', { dropped: false }), '\x1b[2J\x1b[HNEW');

  // 6) VT500 parity: DEL (0x7f) & C0 in ESC/CSI stay in-state, non-ASCII (>0x7f) exits ESC_INTERMEDIATE cleanly
  const vt = createOuterTerminalModeTracker();
  vt.observe('\x1b\r[?200\x7f4h');
  assert.equal(vt.restoreSequence(), '\x1b[?2004h');
  vt.observe('\x1b\x7f[?1h');
  assert.equal(vt.restoreSequence(), '\x1b[?1h\x1b[?2004h');
  assert.equal(vt.observe('\x1b(', { dropped: true }), '');
  assert.equal(vt.observe('中文HELLO', { dropped: false }), '文HELLO');

  // DECSTR soft reset clears DEC private modes & keypad while keeping alt-screen; RIS clears everything
  tracker.observe('\x1b=\x1b[!p');
  assert.equal(tracker.restoreSequence(), '\x1b[?1049h\x1b[?1006h');
  tracker.observe('\x1bc');
  assert.equal(tracker.restoreSequence(), '');
});

test('fast switch-client handles an incomplete pre-switch ANSI tail held in the batcher without leaking stray bytes', async () => {
  const ws = new FakeSocket();
  let ptyTerm;
  await handleTerminalConnection(ws, 'first', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true,
    outputFlowControl: true,
    outputFlowId: '1',
    outputProtocol: 2,
    createTerminal: () => {
      ptyTerm = { ...fakeTerminal(), _pty: '/dev/pts/95' };
      return ptyTerm;
    },
    switchTerminalClient: async () => true,
    refreshTerminalClient: async () => true,
  }));

  // Emit a chunk ending mid-CSI right before switch (batcher holds it, then switch cancels batcher and sends RIS)
  ptyTerm.dataCallback('\x1b[?1049h\x1b[?200');
  ws.sent.length = 0;
  sendFrame(ws, { type: 'switch', session: 'second', cols: 80, rows: 24, flowId: '2' });
  await nextTurn();
  ptyTerm.dataCallback('4hNEW_SCREEN');
  await waitForTerminalOutput();

  const frames = ws.sent.filter(Buffer.isBuffer).map((b) => decodeTerminalSocketMessage(b));
  assert.equal(frames[0].reset, true);
  assert.equal(frames[0].data, '\x1bc');
  assert.equal(frames[1].data, '\x1b[?1049h');
  assert.equal(frames[2].data, '\x1b[?2004hNEW_SCREEN', 'completed split mode is reconstructed cleanly without leaking raw 4h');
  ws.close();
});

test('fast switch-client replays outer tmux modes after RIS and tracks mode deltas emitted mid-switch', async () => {
  const ws = new FakeSocket();
  const created = [];
  const submitted = [];
  let switchPhase = 0;
  await handleTerminalConnection(ws, 'first', { width: 80, height: 24 }, dependencies({
    canSwitchSession: true,
    outputFlowControl: true,
    outputFlowId: '1',
    outputProtocol: 2,
    submitTerminalInput: async (session, data, opts) => submitted.push({ session, data, paste: opts.bracketedPaste }),
    createTerminal: (session) => {
      const t = { ...fakeTerminal(), _pty: `/dev/pts/${90 + created.length}` };
      created.push({ session, terminal: t });
      return t;
    },
    switchTerminalClient: async () => {
      switchPhase += 1;
      if (switchPhase === 1) {
        // Switching to a mouse-enabled TUI emits mouse modes while visual bytes are dropped
        created[0].terminal.dataCallback('STALE\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006h\x1b[?1000h');
      } else if (switchPhase === 2) {
        // Switching back to a plain session turns mouse off while visual bytes are dropped
        created[0].terminal.dataCallback('STALE2\x1b[?1006l\x1b[?1000l\x1b[?1002l\x1b[?1003l');
      }
      return true;
    },
    refreshTerminalClient: async () => true,
  }));

  // Initial attach emits tmux outer client modes
  created[0].terminal.dataCallback('\x1b[?1049h\x1b[?1h\x1b=\x1b[?2004h\x1b[?1004hFIRST_SCREEN');
  await waitForTerminalOutput();

  // Switch 1: first -> second (mouse ON)
  ws.sent.length = 0;
  sendFrame(ws, { type: 'switch', session: 'second', cols: 100, rows: 30, flowId: '2' });
  await nextTurn();
  created[0].terminal.dataCallback('SECOND_SCREEN');
  await waitForTerminalOutput();

  const stream2 = createTerminalStream('2');
  const switch1Frames = ws.sent.filter(Buffer.isBuffer).map((b) => decodeTerminalSocketMessage(b));
  assert.equal(switch1Frames[0].reset, true, 'first frame of new epoch stays strict RIS reset');
  assert.equal(switch1Frames[0].data, '\x1bc');
  assert.equal(switch1Frames[0].seq, 2);
  assert.equal(
    switch1Frames[1].data,
    '\x1b[?1049h\x1b[?1h\x1b[?1004h\x1b[?2004h\x1b=\x1b[?1006h\x1b[?1000h',
    'replayed outer modes include initial attach modes plus mid-switch mouse enable',
  );
  // Every frame in the epoch passes strict createTerminalStream sequence validation
  for (const frame of switch1Frames) assert.ok(stream2.accept(frame));
  assert.equal(switch1Frames.some((f) => f.data.includes('STALE')), false);

  // Focus reports emitted after ?1004h replay stay protocol replies (never pause or paste)
  sendFrame(ws, { type: 'input', data: '\x1b[I' });
  sendFrame(ws, { type: 'input', data: '\x1b[O' });
  await nextTurn();
  assert.deepEqual(created[0].terminal.writes, ['\x1b[I', '\x1b[O']);
  assert.deepEqual(submitted, []);

  // Multi-line bracketed paste after fast switch is recognized intact
  sendFrame(ws, { type: 'input', data: '\x1b[200~line1\rline2\x1b[201~' });
  await nextTurn();
  assert.deepEqual(submitted, [{ session: 'second', data: '\x1b[200~line1\rline2\x1b[201~', paste: true }]);

  // Switch 2: second -> third (mouse OFF, ?2004h & ?1049h & ?1h still preserved!)
  ws.sent.length = 0;
  sendFrame(ws, { type: 'switch', session: 'third', cols: 100, rows: 30, flowId: '3' });
  await nextTurn();
  const stream3 = createTerminalStream('3');
  const switch2Frames = ws.sent.filter(Buffer.isBuffer).map((b) => decodeTerminalSocketMessage(b));
  assert.equal(switch2Frames[0].data, '\x1bc');
  assert.equal(
    switch2Frames[1].data,
    '\x1b[?1049h\x1b[?1h\x1b[?1004h\x1b[?2004h\x1b=',
    'mouse modes turned off during switch-client are not leaked, while attach modes stay intact',
  );
  for (const frame of switch2Frames) assert.ok(stream3.accept(frame));
  assert.equal(created.length, 1, 'PTY was reused across all fast switches');
  ws.close();
});
