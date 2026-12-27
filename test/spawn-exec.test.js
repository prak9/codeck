import test from 'node:test';
import assert from 'node:assert/strict';
import { execWithTimeout } from '../src/spawn-exec.js';

test('execWithTimeout closes stdin immediately so CLIs reading stdin on non-TTY do not deadlock', async () => {
  const start = Date.now();
  const { stdout } = await execWithTimeout(
    process.execPath,
    ['-e', 'let got = ""; process.stdin.on("data", c => got += c); process.stdin.on("end", () => { console.log("EOF:" + got.length); }); process.stdin.resume();'],
    { timeoutMs: 3_000 },
  );
  assert.equal(stdout.trim(), 'EOF:0');
  assert.ok(Date.now() - start < 2_500, 'stdin must receive immediate EOF');
});

test('execWithTimeout kills SIGTERM-ignoring process groups via SIGKILL escalation', { timeout: 10_000 }, async () => {
  const start = Date.now();
  await assert.rejects(
    execWithTimeout('bash', ['-c', 'trap "" TERM; sleep 30 & wait'], {
      timeoutMs: 150,
      killGraceMs: 150,
    }),
    (err) => err?.killed === true && err?.timedOut === true,
  );
  assert.ok(Date.now() - start < 4_000, 'SIGTERM-trapping process group must be terminated via SIGKILL');
});

test('execWithTimeout enforces maxBuffer, preserves stderr tail, and never misclassifies overflow/crash as timeout', async () => {
  const { classifyExecutionFailure, formatExecutionError } = await import('../src/mission-loop.js');

  let overflowErr = null;
  try {
    await execWithTimeout(process.execPath, ['-e', 'process.stdout.write("A".repeat(4096))'], {
      timeoutMs: 3_000,
      maxBuffer: 512,
      killGraceMs: 100,
    });
  } catch (err) {
    overflowErr = err;
  }
  assert.equal(overflowErr?.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
  assert.equal(overflowErr?.killed, false);
  assert.equal(classifyExecutionFailure(overflowErr), 'runtime_error', 'maxBuffer overflow must NOT classify as timeout');

  // Multi-line stderr (e.g. Codex banner + final error line) extracts the bottom error lines and keeps message bounded
  let bannerErr = null;
  try {
    await execWithTimeout(
      process.execPath,
      ['-e', 'console.error("OpenAI Codex v0.104.0\\n--------\\nworkdir: /tmp\\n" + "X".repeat(2000) + "\\nERROR: 429 Too Many Requests"); process.exit(1);'],
      { timeoutMs: 3_000 },
    );
  } catch (err) {
    bannerErr = err;
  }
  assert.ok(bannerErr.message.length <= 400, 'err.message must be bounded even for large stderr');
  assert.match(bannerErr.message, /429 Too Many Requests/);
  const formatted = formatExecutionError(bannerErr, { role: 'worker', provider: 'codex', timeoutMs: 300_000 });
  assert.match(formatted, /429 Too Many Requests/);
  assert.doesNotMatch(formatted, /执行超时/);

  // External/internal signal crash (SIGABRT) must NOT classify as timeout
  let abortCrashErr = null;
  try {
    await execWithTimeout(process.execPath, ['-e', 'process.kill(process.pid, "SIGABRT")'], { timeoutMs: 3_000 });
  } catch (err) {
    abortCrashErr = err;
  }
  assert.equal(abortCrashErr?.killed, false);
  assert.equal(abortCrashErr?.signal, 'SIGABRT');
  assert.equal(classifyExecutionFailure(abortCrashErr), 'runtime_error');

  const pre = new AbortController();
  pre.abort();
  await assert.rejects(
    execWithTimeout(process.execPath, ['-e', 'console.log("never")'], { signal: pre.signal }),
    (err) => err?.name === 'AbortError' && classifyExecutionFailure(err) === 'runtime_error',
  );

  const live = new AbortController();
  setTimeout(() => live.abort(), 80);
  await assert.rejects(
    execWithTimeout(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { signal: live.signal, killGraceMs: 100 }),
    (err) => err?.name === 'AbortError' && err?.killed === true && classifyExecutionFailure(err) === 'runtime_error',
  );
});
