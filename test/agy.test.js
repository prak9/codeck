import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validateClient, resolveSessionClientCommand, createSession } from '../src/tmux.js';
import { agentKindFromCommand } from '../src/agents.js';
const exec = promisify(execFile);

test('AGY starts with proxy variables and explicit permission bypass in both launch modes', async () => {
  assert.equal(validateClient('agy'), true);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-agy-launch-'));
  try {
    await fs.writeFile(path.join(directory, 'agy'), '#!/usr/bin/env node\nconsole.log(JSON.stringify({args: process.argv.slice(2), proxy: Object.fromEntries(["HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","http_proxy","https_proxy","all_proxy"].map(k=>[k,process.env[k]])), noProxy: process.env.NO_PROXY}));\n', { mode: 0o700 });
    for (const mode of ['new', 'resume']) {
      const command = resolveSessionClientCommand('agy', mode);
      const { stdout } = await exec('/bin/bash', ['--noprofile', '--norc', '-c', command], {
        env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, BASH_ENV: '/dev/null', HTTP_PROXY: 'http://old.invalid', NO_PROXY: 'localhost,internal.test' },
      });
      const actual = JSON.parse(stdout);
      assert.deepEqual(actual.args, ['--dangerously-skip-permissions', ...(mode === 'resume' ? ['--continue'] : [])]);
      assert.equal(actual.noProxy, 'localhost,internal.test');
      assert.ok(Object.values(actual.proxy).every(value => value === 'http://127.0.0.1:7890'));
      const calls = [];
      await createSession({ name: 'agy-work', client: 'agy', cwd: directory, mode }, async (...args) => { calls.push(args); return { stdout: '%27\n' }; });
      assert.equal(calls[0][1].at(-1), directory);
      assert.deepEqual(calls[1], ['tmux', ['send-keys', '-l', '-t', '%27', command]]);
    }
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('a missing directory or regular file cannot silently start AGY in the home directory', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-agy-cwd-'));
  try {
    const file = path.join(directory, 'file');
    await fs.writeFile(file, '');
    for (const cwd of [file, path.join(directory, 'missing')]) {
      const calls = [];
      await assert.rejects(createSession({ name: 'agy-work', client: 'agy', cwd }, async (...args) => {
        calls.push(args); return { stdout: '%27\n' };
      }), /工作目录无效/);
      assert.deepEqual(calls, []);
    }
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('AGY CLI is identified without treating its management commands as active agents', () => {
  for (const command of ['/home/x/.local/bin/agy --dangerously-skip-permissions', 'agy --continue']) {
    assert.equal(agentKindFromCommand(command), 'agy');
  }
  for (const command of ['agy remote-control start', 'agy acp', 'agy update', '/home/x/.local/bin/agy mic-serve', '/usr/bin/bash']) {
    assert.equal(agentKindFromCommand(command), null);
  }
});

test('AGY history pages preserve public errors in order and keep internal retries private', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { AgyAgentBackend } = await import('../src/agy-agent-backend.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-agy-history-'));
  const id = '11111111-2222-3333-4444-555555555555';
  try {
    const db = new DatabaseSync(path.join(root, id + '.db'));
    try {
      db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_format INTEGER,step_payload BLOB)');
      const insert = db.prepare('INSERT INTO steps VALUES(?,?,0,?)');
      // AGY ErrorMessage (24) contains ErrorDetails (3) and should_show_user (5).
      for (const [idx, type, hex] of [
        [0,14,'9a0103120141'], [1,15,'a201031a0158'],
        [2,17,'c2010a1a060a01451201582801'], // public "E", internal "X"
        [3,15,'a201030a0142'], [4,14,'9a0103120143'],
        [5,17,'c201081a060a0148120158'], // hidden retry, even with a user text
        [6,17,'c2010a28011a060a0151120158'], // public "Q", flag before details
      ]) {
        insert.run(idx, type, Buffer.from(hex, 'hex'));
      }
    } finally { db.close(); }
    const backend = new AgyAgentBackend(root);
    const latest = backend.openThread(id, { turnLimit: 1 }).thread;
    assert.deepEqual(backend.loadThreadHistory(id, { beforeTurnId: '', limit: 1 }).turns, latest.turns);
    assert.equal(latest.truncated, true);
    assert.equal(latest.turns[0].items[0].content[0].text, 'C');
    assert.deepEqual(latest.turns[0].items.slice(1), [{ id: 'agy-step-6', type: 'agentError', text: 'Q' }]);
    assert.equal(latest.turns[0].status, 'failed');
    const older = backend.loadThreadHistory(id, { beforeTurnId: latest.oldestTurnId, limit: 2 });
    assert.equal(older.truncated, false);
    assert.deepEqual(older.turns[0].items.map(i => i.text || i.content[0].text), ['A','E','B']);
    assert.notEqual(older.turns[0].status, 'failed', 'a subsequent public reply supersedes the failure');
    assert.equal(latest.turns[0].createdAt, undefined);
    assert.throws(() => backend.openThread('../other'), /无效/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('AGY history extracts step_type=14 creation timestamps from protobuf metadata', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { AgyAgentBackend } = await import('../src/agy-agent-backend.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-agy-ts-'));
  const id = '22222222-3333-4444-5555-666666666666';
  try {
    const db = new DatabaseSync(path.join(root, id + '.db'));
    try {
      db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_format INTEGER,step_payload BLOB)');
      // field 5 (metadata) -> field 1 (Timestamp: seconds=1797666042, nanos=88466520) + field 19 -> field 2 "A"
      const payload = Buffer.from('2a0d0a0b08fae998d90610d8c8972a9a0103120141', 'hex');
      db.prepare('INSERT INTO steps VALUES(0,14,0,?)').run(payload);
    } finally { db.close(); }
    const backend = new AgyAgentBackend(root);
    const { thread } = backend.openThread(id, { turnLimit: 5 });
    assert.equal(thread.turns.length, 1);
    assert.equal(thread.turns[0].createdAt, 1797666042088);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('Remote sends AGY multiline input to its bound conversation and checks identity before Enter', async () => {
  const { sendSessionMessage } = await import('../src/tmux.js');
  for (const switched of [true, false]) {
    const keys = [];
    let id = 'first';
    const result = await sendSessionMessage({ provider: 'agy', sessionName: 'work', threadId: id, text: 'one\ntwo', replaceDraft: true }, {
      listTmuxSessions: async () => [{ name: 'work', agent: { id, kind: 'agy', paneId: '%7' } }],
      loadBuffer: async (_, text) => assert.equal(text, 'one\ntwo'),
      waitForPaste: async () => { if (switched) id = 'replacement'; },
      execTmux: async args => keys.push(args),
    });
    assert.equal(keys.filter(args => args.includes('paste-buffer') && args.includes('-p')).length, 1);
    assert.equal(keys.some(args => args.includes('Enter')), !switched);
    assert.equal(result.submissionStatus, switched ? 'unconfirmed' : undefined);
  }
});

test('AGY acknowledges a queued submission from its new conversation-specific input record before a reply exists', async t => {
  const { sendSessionMessage } = await import('../src/tmux.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-input-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.jsonl');
  const threadId = 'research-thread', text = '同一条消息';
  const row = (id, display = text) => JSON.stringify({ conversationId: id, display, timestamp: Date.now() }) + '\n';
  await fs.writeFile(file, row(threadId));
  let enter = 0;
  const send = () => sendSessionMessage({ provider: 'agy', sessionName: 'research', threadId, text }, {
    agyHistoryFile: file, listTmuxSessions: async () => [{ name: 'research', agent: { id: threadId, kind: 'agy', paneId: '%7' } }],
    loadBuffer: async () => {}, waitForPaste: async () => {},
    execTmux: async args => {
      if (!args.includes('Enter')) return;
      await fs.appendFile(file, row('other') + row(threadId, '另一条消息'));
      if (++enter === 1) await fs.appendFile(file, row(threadId));
    },
  });
  const firstSend = await send();
  assert.equal(firstSend.inputReceived, true);
  assert.equal(firstSend.submissionStatus, 'submitted');
  assert.ok(!(await send()).inputReceived, 'a second identical send needs its own AGY record');
  assert.equal(enter, 2);
});

const agyMenu = (focus = 0, effort = 0) => [
  'Switch Model', '', '  Search:', '          ────────────────────', '',
  ...['Gemini 4 Argon', 'GPT-OSS 120B (Medium)'].map((label, i) =>
    (i === focus ? '> ' : '  ') + label + (i === 0 ? '  (current)' : '')),
  '', '  Effort  ◂ ' + (effort ? '●━━━━◉' : '◉────○') + ' ▸', '            low  high',
  'Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back',
].join('\n');

test('AGY /model returns the live picker without pasting into its search, and waits for a newly opened picker', async () => {
  const { sendSessionMessage } = await import('../src/tmux.js');
  const target = { provider: 'agy', sessionName: 'label', threadId: 'thread-1', text: '/model' };
  for (const alreadyOpen of [true, false]) {
    const keys = [];
    let reads = 0;
    const result = await sendSessionMessage(target, {
      listTmuxSessions: async () => [{ name: 'label', agent: { kind: 'agy', id: 'thread-1', paneId: '%7' } }],
      capturePane: async () => alreadyOpen || (keys.includes('Enter') && ++reads >= 2)
        ? 'private transcript\n───────\n>\n───────\n' + agyMenu() + '\n\n   Gemini 4 Argon · low' : '>\n───\n? for shortcuts',
      loadBuffer: async () => {}, execTmux: async args => keys.push(args.at(-1)), waitForPaste: async () => {},
      waitForSlashOutput: async () => {},
    });
    assert.deepEqual(result.commandOutput?.parsed.models, ['Gemini 4 Argon', 'GPT-OSS 120B (Medium)']);
    assert.equal(result.commandOutput.parsed.highlighted, 'Gemini 4 Argon');
    assert.doesNotMatch(result.terminalOutput, /private transcript/);
    assert.equal(keys.filter(k => k === 'Enter').length, alreadyOpen ? 0 : 1);
  }
});

test('AGY model preview, effort, confirm and cancel only send keys to a verified live picker', async () => {
  const { selectSessionCommand, dismissSessionCommand } = await import('../src/tmux.js');
  const target = { provider: 'agy', sessionName: 'label', threadId: 'thread-1', command: '/model' };
  let focus = 0, effort = 0, closed = false;
  const keys = [];
  const io = {
    listTmuxSessions: async () => [{ name: 'label', agent: { kind: 'agy', id: 'thread-1', paneId: '%7' } }],
    capturePane: async () => '───────\n>\n───────\n' + (closed ? agyMenu() + '\n>\n─────────────────\n? for shortcuts' : agyMenu(focus, effort)),
    execTmux: async args => { const key = args.at(-1); keys.push(key);
      if (key === 'Down') focus = 1;
      if (key === 'Right') effort = 1;
      if (['Enter', 'Escape'].includes(key)) closed = true;
    }, waitForSlashOutput: async () => {},
  };
  const option = 'GPT-OSS 120B (Medium)';
  const preview = await selectSessionCommand({ ...target, option, menuText: agyMenu() }, io);
  assert.equal(preview.commandOutput.parsed.highlighted, option);
  const adjusted = await selectSessionCommand({ ...target, option: '→', menuText: preview.terminalOutput }, io);
  assert.match(adjusted.terminalOutput, /●━━━━◉/);
  await assert.rejects(selectSessionCommand({ ...target, option: 'Enter', menuText: preview.terminalOutput }, io));
  assert.equal((await selectSessionCommand({ ...target, option: 'Enter', menuText: adjusted.terminalOutput }, io)).completed, true);
  assert.deepEqual(keys, ['Down','Right','Enter']);
  assert.equal((await dismissSessionCommand({ ...target, command: '/model' }, io)).dismissed, false);
  closed = false;
  assert.equal((await dismissSessionCommand({ ...target, command: '/model' }, io)).dismissed, true);
  assert.deepEqual(keys, ['Down','Right','Enter','Escape']);
});

test('AGY nested menus, information views and wrapped keyboard hints expose only actions on the active overlay', async () => {
  const { agyCommandMenu } = await import('../src/agy-command-menu.js');
  const frame = 'private transcript\n────────────\n>\n────────────\n';
  for (const [body, command, keys] of [
    ['Antigravity CLI   general    commands    shortcuts   (←/→ or tab to cycle)\nVersion 1.5\nKeyboard: ↑/↓ Navigate  ←/→ Switch View\n  esc Close', '/help', ['↑','↓','←','→']],
    ['Permissions — Project\nNo allowlist rules.\nKeyboard: ↑/↓ Navigate  ←/→ Switch View  a Add rule  esc Close', '/permissions', ['↑','↓','←','→','a']],
    ['PreToolUse — Matchers\n > + Add new matcher...\n  ↑/↓ Navigate · enter Select · e Toggle · backspace Delete · esc Back', '/hooks', ['↑','↓','Enter','e','Backspace']],
    ['└ Context Usage\nRelated: /artifact\n  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close', '/context', ['↑','↓','PgUp','PgDn','Ctrl+End','Ctrl+Home']],
  ]) {
    const dialog = agyCommandMenu(frame + body + '\n\n        Gemini 4 Argon · medium');
    assert.equal(dialog?.command, command);
    assert.deepEqual(dialog.parsed.items.map(item => item.label), keys);
    assert.doesNotMatch(dialog.text, /private transcript/);
    assert.equal(agyCommandMenu(frame + body + '\n' + frame + '? for shortcuts'), null);
  }
  const full = ' Diff  All Changes  Per Turn  Commit Tree\n\n  No changes.\n  ←/→ switch view · esc dismiss\n        Gemini 4 Argon · medium';
  assert.equal(agyCommandMenu(full)?.command, '/diff');
  assert.equal(agyCommandMenu(full + '\n' + frame + '? for shortcuts'), null);
  assert.equal(agyCommandMenu(frame + '> /model   Set a model\n  ↑/↓ Navigate · enter Select · tab Complete\nesc to cancel   Gemini'), null);
});

test('a fresh AGY session can show and retire its native menu before its first conversation has an ID', async () => {
  const { tmuxSessionsToThreads, applyTmuxSnapshot } = await import('../public/agent-model.js');
  const { currentCommandOutput } = await import('../public/remote-command-output.js');
  const commandMenu = { command: '/model', text: agyMenu() };
  const session = { name: 'new', agent: { kind: 'agy', commandMenu } };
  const [thread] = tmuxSessionsToThreads([session]);
  assert.equal(currentCommandOutput(thread), commandMenu);
  delete session.agent.commandMenu;
  applyTmuxSnapshot(thread, tmuxSessionsToThreads([session])[0].tmux);
  assert.equal(currentCommandOutput(thread), undefined);
});

test('AGY menu text is pasted literally without submitting and a stale input field rejects further text', async () => {
  const { selectSessionCommand } = await import('../src/tmux.js');
  const { agyCommandMenu } = await import('../src/agy-command-menu.js');
  const target = { provider: 'agy', sessionName: 'label', threadId: 'thread-1', command: '/permissions' };
  const frame = '─────────\n>\n─────────\n';
  let body = 'Add Rule — Project — allowlist\nEnter a permission rule:\n\nFormat: action(target)\nKeyboard: ↑/↓ Navigate\tenter Select  esc Close';
  const before = agyCommandMenu(frame + body);
  assert.deepEqual(before.parsed.items.map(item => item.label), ['↑','↓','Enter']);
  const input = 'example with spaces';
  const calls = [];
  const io = {
    listTmuxSessions: async () => [{name: 'label', agent: {kind: 'agy', id: 'thread-1', paneId: '%7'}}],
    capturePane: async () => frame + body,
    loadBuffer: async (_, text) => assert.equal(text, input),
    execTmux: async args => { calls.push(args); body = body.replace('Format:', input + '\nFormat:'); },
    waitForSlashOutput: async () => {},
  };
  const choose = text => selectSessionCommand({...target, menuText: before.text, option: '输入', input: text}, io);
  await assert.rejects(choose('one\ntwo'));
  const after = await choose(input);
  assert.ok(after.commandOutput.text.includes(input));
  await assert.rejects(choose(input));
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('paste-buffer'));
  assert.ok(!calls[0].includes('Enter'));
});

test('AGY /model during a running turn or background task opens cleanly, blocks chat paste, and closes without timeout', async () => {
  const { agyCommandMenu } = await import('../src/agy-command-menu.js');
  const { sendSessionMessage, selectSessionCommand, dismissSessionCommand } = await import('../src/tmux.js');
  const rule = '────────────────────────────';
  const task = '  ● [13:51:41] ssh worker run-job running';
  const busyFooter = 'esc to cancel                                        Gemini 4 Carbon · medium';
  const taskFooter = 'esc to cancel    Gemini 4 Carbon · medium · 1 task(s) · /tasks';

  for (const screen of [
    ['⠋ Thinking… (4s · esc to cancel)', rule, '>', rule, agyMenu(), busyFooter].join('\n'),
    ['⠋ Thinking… (4s · esc to cancel)', rule, '>', rule, task, rule, agyMenu(), taskFooter].join('\n'),
    [rule, '>', rule, agyMenu(), rule, task, rule, '        Gemini 4 Carbon · medium · 1 task(s) · /tasks'].join('\n'),
    [rule, '>', rule, agyMenu(), 'Gemini 4 Neon · medium · 2 subagent(s)'].join('\n'),
  ]) {
    const parsed = agyCommandMenu(screen);
    assert.equal(parsed?.command, '/model');
    assert.deepEqual(parsed?.parsed.models, ['Gemini 4 Argon', 'GPT-OSS 120B (Medium)']);
  }
  assert.equal(agyCommandMenu([agyMenu(), rule, '>', rule, busyFooter].join('\n')), null);

  let open = false;
  const keys = [];
  const paneScreen = () => open
    ? ['⠋ Thinking… (4s · esc to cancel)', rule, '>', rule, task, rule, agyMenu(), taskFooter].join('\n')
    : ['⠋ Thinking… (4s · esc to cancel)', rule, '>', rule, task, rule, taskFooter].join('\n');
  const io = {
    listTmuxSessions: async () => [{ name: 'agy', agent: { kind: 'agy', id: 'thread-busy', paneId: '%177' } }],
    capturePane: async () => paneScreen(),
    loadBuffer: async () => {},
    execTmux: async args => {
      keys.push(args);
      const last = args.at(-1);
      if (last === 'Enter' && !open) open = true;
      else if (open && ['Enter', 'Escape'].includes(last)) open = false;
    },
    waitForPaste: async () => {},
    waitForSlashOutput: async () => {},
  };

  const opened = await sendSessionMessage({ provider: 'agy', sessionName: 'agy', threadId: 'thread-busy', text: '/model' }, io);
  assert.equal(opened.commandOutput?.command, '/model');

  const countBeforeChat = keys.length;
  await assert.rejects(
    sendSessionMessage({ provider: 'agy', sessionName: 'agy', threadId: 'thread-busy', text: '深度分析下背后的根因' }, io),
    /请先完成或关闭当前 AGY 菜单/,
  );
  assert.equal(keys.length, countBeforeChat, 'chat input must never paste or press Enter into an open AGY menu');

  const selected = await selectSessionCommand({
    provider: 'agy', sessionName: 'agy', threadId: 'thread-busy',
    command: '/model', option: 'Enter', menuText: opened.terminalOutput,
  }, io);
  assert.equal(selected.completed, true);

  open = true;
  const dismissed = await dismissSessionCommand({
    provider: 'agy', sessionName: 'agy', threadId: 'thread-busy', command: '/model',
  }, io);
  assert.equal(dismissed.dismissed, true);

  const queuedFooter = '  Press up to edit queued messages    Gemini 4 Neon · xhigh · 1 task(s) · /tasks';
  assert.equal(agyCommandMenu(['⣟  2/6 steps · Reading file...', '▸ 进度如何 (alt+m to send immediately)', rule, '>', rule, task, rule, queuedFooter].join('\n')), null);
  assert.equal(agyCommandMenu(['⣟  2/6 steps · Reading file...', '▸ 进度如何 (alt+m to send immediately)', rule, '>', rule, task, rule, agyMenu(), queuedFooter].join('\n'))?.command, '/model');
});

test('AGY history extracts field-3 user prompt items and computes accurate turn status for completed, running, interrupted, and failed turns', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { AgyAgentBackend } = await import('../src/agy-agent-backend.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-agy-status-'));
  const varint = (n) => {
    const out = [];
    let v = n;
    while (v >= 128) { out.push((v & 127) | 128); v = Math.floor(v / 128); }
    out.push(v);
    return Buffer.from(out);
  };
  const fieldLen = (num, buf) => Buffer.concat([varint((num << 3) | 2), varint(buf.length), buf]);
  const fieldVar = (num, val) => Buffer.concat([varint((num << 3) | 0), varint(val)]);
  const userField3Step = (...texts) => {
    const items = texts.map((t) => fieldLen(3, fieldLen(1, Buffer.from(t, 'utf8'))));
    // Prepend a non-text item (e.g. slash command in sub-field 2) to verify mixed items work cleanly.
    const nonText = fieldLen(3, fieldLen(2, Buffer.from('compact', 'utf8')));
    return fieldLen(19, Buffer.concat([nonText, ...items]));
  };
  const plannerStep = ({ text = '', status = 3, withToolCall = false } = {}) => {
    const parts = [];
    if (text) parts.push(fieldLen(1, Buffer.from(text, 'utf8')));
    if (withToolCall) parts.push(fieldLen(7, Buffer.from('tool-call-bytes', 'utf8')));
    return Buffer.concat([fieldVar(4, status), fieldLen(20, Buffer.concat(parts))]);
  };
  const writeDb = (id, rows) => {
    const db = new DatabaseSync(path.join(root, id + '.db'));
    try {
      db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_format INTEGER,step_payload BLOB)');
      const ins = db.prepare('INSERT INTO steps VALUES(?,?,0,?)');
      for (const [idx, type, payload] of rows) ins.run(idx, type, payload);
    } finally { db.close(); }
  };

  try {
    const backend = new AgyAgentBackend(root);

    // 1. Multi-turn completed conversation using field-3 user messages
    const idDone = '33333333-4444-5555-6666-777777777777';
    writeDb(idDone, [
      [0, 14, userField3Step('第一轮', '提问')],
      [1, 15, plannerStep({ text: '正在查文件', withToolCall: true })],
      [2, 132, fieldVar(4, 3)],
      [3, 15, plannerStep({ text: '第一轮答复' })],
      [4, 14, userField3Step('第二轮提问')],
      [5, 15, plannerStep({ text: '第二轮答复', status: 3 })],
    ]);
    const doneThread = backend.openThread(idDone).thread;
    assert.equal(doneThread.turns.length, 2);
    assert.equal(doneThread.turns[0].items[0].content[0].text, '第一轮提问');
    assert.equal(doneThread.turns[0].status, 'completed');
    assert.equal(doneThread.turns[1].items[0].content[0].text, '第二轮提问');
    assert.equal(doneThread.turns[1].status, 'completed');

    // 2. Running turn (tool step 132 or planner step with tool calls) stays inProgress
    const idRunTool = '44444444-5555-6666-7777-888888888888';
    writeDb(idRunTool, [
      [0, 14, userField3Step('跑测试')],
      [1, 15, plannerStep({ text: '我先跑一下测试', withToolCall: true })],
      [2, 132, fieldVar(4, 2)],
    ]);
    assert.equal(backend.openThread(idRunTool).thread.turns[0].status, 'inProgress');

    const idPlanTool = '55555555-6666-7777-8888-999999999999';
    writeDb(idPlanTool, [
      [0, 14, userField3Step('读文件')],
      [1, 15, plannerStep({ text: '马上读', withToolCall: true })],
    ]);
    assert.equal(backend.openThread(idPlanTool).thread.turns[0].status, 'inProgress');

    // 3. Planner interrupted turn (15:6) reports interrupted, while mid-turn tool/hidden-retry steps (132:6/7, hidden 17) stay inProgress
    const idInterrupted = '66666666-7777-8888-9999-aaaaaaaaaaaa';
    writeDb(idInterrupted, [
      [0, 14, userField3Step('长任务')],
      [1, 15, plannerStep({ text: '', status: 6 })],
    ]);
    assert.equal(backend.openThread(idInterrupted).thread.turns[0].status, 'interrupted');

    const idToolInterrupted = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
    writeDb(idToolInterrupted, [
      [0, 14, userField3Step('重试工具')],
      [1, 132, fieldVar(4, 6)],
    ]);
    assert.equal(backend.openThread(idToolInterrupted).thread.turns[0].status, 'inProgress');

    const idHiddenErr = '88888888-9999-aaaa-bbbb-cccccccccccc';
    writeDb(idHiddenErr, [
      [0, 14, userField3Step('静默重试')],
      [1, 17, Buffer.from('c201081a060a0148120158', 'hex')],
    ]);
    assert.equal(backend.openThread(idHiddenErr).thread.turns[0].status, 'inProgress');

    // 4. Active AGY inProgress turn MUST still show live tmux activity card, prefer tmux.activity,
    //    and attach checkpointTerminalActivity onto the active AGY turn itself (never an earlier turn or detached localOnly turn)
    const {
      latestRunningTurn,
      threadExecutionState,
      shouldShowTerminalActivity,
      agentActivityText,
      checkpointTerminalActivity,
    } = await import('../public/agent-model.js');
    const activeTurn = backend.openThread(idRunTool).thread.turns[0];
    const activeThread = {
      id: idRunTool,
      provider: 'agy',
      liveOutput: '⠋ Running pytest...',
      tmux: { name: 'agy-work', status: 'working', available: true, activity: '正在运行测试' },
      turns: [
        { id: 'prev-0', status: 'completed', items: [{ id: 'u-prev', type: 'userMessage', content: [{ type: 'text', text: '旧轮次' }] }] },
        activeTurn,
      ],
    };
    assert.equal(latestRunningTurn(activeThread), null, 'AGY has no structured streaming/steerable turn');
    assert.equal(threadExecutionState(activeThread), 'working');
    assert.equal(shouldShowTerminalActivity(activeThread), true);
    assert.equal(agentActivityText(activeThread), '正在运行测试');
    const checkpointed = checkpointTerminalActivity(activeThread, { commandId: 'stop-1' });
    assert.equal(checkpointed.turns.length, 2, 'must not create a detached localOnly checkpoint turn');
    assert.equal(checkpointed.turns[0].items.some((i) => i.type === 'terminalOutput'), false);
    assert.equal(
      checkpointed.turns[1].items.some((i) => i.type === 'terminalOutput' && i.text.includes('Running pytest')),
      true,
      'must attach terminalOutput to the active AGY inProgress turn',
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('AgyAgentBackend reuses SQLite handle & PRAGMA data_version cache, invalidates on WAL write/inode replace, and evicts LRU/on close', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { AgyAgentBackend } = await import('../src/agy-agent-backend.js');
  const { AgentRegistry } = await import('../src/agent-connection.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-agy-cache-'));
  const idA = 'aaaaaaaa-1111-4111-8111-111111111111';
  const idB = 'bbbbbbbb-2222-4222-8222-222222222222';
  const idC = 'cccccccc-3333-4333-8333-333333333333';
  const varint = (n) => {
    const out = [];
    let v = n;
    do { let b = v & 0x7f; v = Math.floor(v / 128); if (v > 0) b |= 0x80; out.push(b); } while (v > 0);
    return Buffer.from(out);
  };
  const lenDelim = (field, buf) => Buffer.concat([varint((field << 3) | 2), varint(buf.length), buf]);
  const userStep = (text) => lenDelim(19, lenDelim(2, Buffer.from(text, 'utf8')));
  const replyStep = (text) => lenDelim(20, lenDelim(1, Buffer.from(text, 'utf8')));
  const createDb = (file, rows) => {
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,step_format INTEGER,step_payload BLOB)');
      const stmt = db.prepare('INSERT INTO steps VALUES(?,?,0,?)');
      for (const [idx, type, payload] of rows) stmt.run(idx, type, payload);
    } finally { db.close(); }
  };

  const backend = new AgyAgentBackend(root, { maxHandles: 2, idleTtlMs: 60_000 });
  let decorateCalls = 0;
  const registry = new AgentRegistry({ agy: backend }, {
    decorateTranscript: (value) => { decorateCalls += 1; return { ...value, decorated: true }; },
  });
  try {
    const fileA = path.join(root, `${idA}.db`);
    createDb(fileA, [[0, 14, userStep('hello')], [1, 15, replyStep('world')]]);

    // 1. Repeated unchanged openThread hits both backend cache and AgentRegistry WeakMap memoization
    const first = await registry.openThread('agy', idA, { turnLimit: 10 });
    const second = await registry.openThread('agy', idA, { turnLimit: 10 });
    assert.equal(first, second, 'unchanged AGY thread must hit cached response & skip re-decorating');
    assert.equal(decorateCalls, 1);
    assert.equal(backend.handles.size, 1);

    // 2. External live (uncheckpointed) WAL write invalidates PRAGMA data_version cache immediately
    const writer = new DatabaseSync(fileA);
    try {
      writer.prepare('INSERT INTO steps VALUES(?,?,0,?)').run(2, 14, userStep('second turn'));
      writer.prepare('INSERT INTO steps VALUES(?,?,0,?)').run(3, 15, replyStep('second reply'));
      const liveWal = await registry.openThread('agy', idA, { turnLimit: 10 });
      assert.equal(liveWal.thread.turns.length, 2);
      assert.equal(liveWal.thread.turns[1].items[1].text, 'second reply');
      assert.equal(decorateCalls, 2);
      // Subsequent read without new WAL writes hits cache again
      const liveWalCached = await registry.openThread('agy', idA, { turnLimit: 10 });
      assert.equal(liveWalCached, liveWal);
      assert.equal(decorateCalls, 2);
    } finally { writer.close(); }

    // 3. Replacing DB file atomically (new inode, removing stale WAL/SHM sidecars) reopens handle and serves fresh content
    const replacement = path.join(root, `${idA}.new.db`);
    createDb(replacement, [[0, 14, userStep('replaced')], [1, 15, replyStep('fresh')]]);
    await fs.rm(`${fileA}-wal`, { force: true });
    await fs.rm(`${fileA}-shm`, { force: true });
    await fs.rename(replacement, fileA);
    const fourth = await registry.openThread('agy', idA, { turnLimit: 10 });
    assert.equal(fourth.thread.turns.length, 1);
    assert.equal(fourth.thread.turns[0].items[0].content[0].text, 'replaced');

    // 4. LRU handle cap (maxHandles=2) evicts oldest DB handle cleanly
    createDb(path.join(root, `${idB}.db`), [[0, 14, userStep('b')]]);
    createDb(path.join(root, `${idC}.db`), [[0, 14, userStep('c')]]);
    backend.openThread(idB);
    backend.openThread(idC);
    assert.equal(backend.handles.size, 2);
    assert.equal(backend.handles.has(idA), false);

    // 5. close() releases all cached SQLite handles
    backend.close();
    assert.equal(backend.handles.size, 0);
  } finally {
    backend.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
