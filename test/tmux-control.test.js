import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createTmuxControlChannel, splitControlSubcommands } from '../src/tmux-control.js';

const exec = promisify(execFile);

test('splitControlSubcommands allows deterministic single-block commands and rejects unsafe ones', () => {
  assert.deepEqual(
    splitControlSubcommands(['copy-mode', '-e', '-t', 'work', ';', 'send-keys', '-X', '-t', 'work', '-N', '3', 'scroll-up']),
    ['copy-mode -e -t work', 'send-keys -X -t work -N 3 scroll-up'],
  );
  assert.deepEqual(
    splitControlSubcommands(['display-message', '-p', '-t', '=work:', '#{pane_id}\t#{alternate_on}']),
    ["display-message -p -t =work: '#{pane_id}\t#{alternate_on}'"],
  );
  assert.equal(splitControlSubcommands(['if-shell', '-F', '-t', '%1', '#{alternate_on}', 'copy-mode -q']), null);
  assert.equal(splitControlSubcommands(['capture-pane', '-p', '-t', '%1']), null);
  assert.equal(splitControlSubcommands(['display-message', '-p', "bad'quote"]), null);
  assert.equal(splitControlSubcommands(['display-message', '-p', 'line1\nline2']), null);
  assert.equal(splitControlSubcommands([]), null);
});

test('TmuxControlChannel accelerates scroll and metadata commands on isolated real tmux and falls back safely', { timeout: 10000 }, async (t) => {
  try { await exec('tmux', ['-V']); } catch { t.skip('tmux not installed'); return; }
  const socket = `codeck-ctrl-test-${process.pid}`;
  const tmux = (args) => exec('tmux', ['-L', socket, ...args]);
  t.after(async () => { await tmux(['kill-server']).catch(() => {}); });

  await tmux(['-f', '/dev/null', 'new-session', '-d', '-s', 'one', 'bash', '--norc']);
  await tmux(['new-session', '-d', '-s', 'two', 'bash', '--norc']);

  let active = 'one';
  const fallbacks = [];
  const channel = createTmuxControlChannel({
    getSession: () => active,
    extraTmuxArgs: ['-L', socket],
    execFallback: async (args) => { fallbacks.push(args); return tmux(args); },
  });
  t.after(() => channel.close());

  const first = await channel.exec(['display-message', '-p', '-t', '=one:', '#{session_name}']);
  assert.equal(first.stdout.trim(), 'one');
  assert.equal(channel.isAlive(), true);
  assert.equal(fallbacks.length, 0);

  // Chained copy-mode + scroll-up runs via control pipe without spawning a new tmux process
  await channel.exec(['copy-mode', '-e', '-t', 'one', ';', 'send-keys', '-X', '-t', 'one', '-N', '2', 'scroll-up']);
  assert.equal(fallbacks.length, 0);
  const inMode = await channel.exec(['display-message', '-p', '-t', '=one:', '#{pane_in_mode}']);
  assert.equal(inMode.stdout.trim(), '1');
  await channel.exec(['copy-mode', '-q', '-t', '=one:']);

  // Unsupported command (capture-pane) transparently uses execFallback
  await channel.exec(['capture-pane', '-p', '-t', '=one:']);
  assert.equal(fallbacks.length, 1);

  // Switching the control client leaves session `one` unattached
  active = 'two';
  await channel.switchSession('two');
  const oneAttached = await channel.exec(['display-message', '-p', '-t', '=one:', '#{session_attached}']);
  assert.equal(oneAttached.stdout.trim(), '0');

  channel.close();
  assert.equal(channel.isAlive(), false);
});

test('TmuxControlChannel ignores child stderr so long sessions cannot stall on an unread pipe', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const spawns = [];
  const channel = createTmuxControlChannel({
    getSession: () => 'work',
    spawnProcess: (cmd, args, options) => {
      spawns.push({ cmd, args, options });
      const proc = new EventEmitter();
      proc.exitCode = null;
      proc.killed = false;
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = null;
      proc.kill = () => { proc.killed = true; proc.exitCode = 0; };
      proc.stdin.on('data', () => {
        proc.stdout.write('%begin 1 1 1\nok\n%end 1 1 1\n');
      });
      return proc;
    },
    execFallback: async () => { throw new Error('unexpected fallback'); },
  });
  try {
    const res = await channel.exec(['display-message', '-p', '-t', '=work:', '#{session_name}']);
    assert.equal(res.stdout.trim(), 'ok');
    assert.equal(spawns.length, 1);
    assert.deepEqual(spawns[0].options.stdio, ['pipe', 'pipe', 'ignore']);
  } finally {
    channel.close();
  }
});

test('TmuxControlChannel absorbs late child and stream error events after teardown without crashing', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  let spawnedProc = null;
  const channel = createTmuxControlChannel({
    getSession: () => 'work',
    spawnProcess: () => {
      const proc = new EventEmitter();
      proc.exitCode = null;
      proc.killed = false;
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => { proc.killed = true; };
      spawnedProc = proc;
      return proc;
    },
    execFallback: async () => ({ stdout: 'fallback\n' }),
  });

  const pending = channel.exec(['display-message', '-p', '-t', '=work:', '#{session_name}']);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(spawnedProc);
  channel.close();
  // Late spawn/pipe errors emitted after teardown must be absorbed safely
  assert.doesNotThrow(() => {
    spawnedProc.emit('error', Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' }));
    spawnedProc.stdout.emit('error', new Error('late stdout error'));
    spawnedProc.stderr.emit('error', new Error('late stderr error'));
    spawnedProc.stdin.emit('error', new Error('late stdin EPIPE'));
  });
  const res = await pending;
  assert.equal(res.stdout.trim(), 'fallback');
});
