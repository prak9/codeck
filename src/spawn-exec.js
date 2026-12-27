import { spawn } from 'node:child_process';

const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 2_000;

export function summarizeStderrTail(stderr, maxTotal = 400) {
  const lines = String(stderr || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^Command failed:/u.test(line));
  if (!lines.length) return '';
  const tail = lines.slice(-2);
  if (tail.length === 1) {
    return tail[0].length > maxTotal ? `${tail[0].slice(0, maxTotal - 1)}…` : tail[0];
  }
  const lastBudget = Math.min(tail[1].length, Math.max(120, Math.floor(maxTotal * 0.65)));
  const last = tail[1].length > lastBudget ? `${tail[1].slice(0, lastBudget - 1)}…` : tail[1];
  const prevBudget = Math.max(0, maxTotal - last.length - 1);
  if (prevBudget < 12) return last;
  const prev = tail[0].length > prevBudget ? `${tail[0].slice(0, prevBudget - 1)}…` : tail[0];
  return `${prev}；${last}`;
}

/**
 * Spawn a non-interactive child command with stdin closed (`stdio: ['ignore', 'pipe', 'pipe']`),
 * isolated process group (`detached: true`), bounded stdout/stderr buffers, and deterministic
 * `SIGTERM` -> `SIGKILL` process-group teardown on timeout or AbortSignal.
 *
 * Closing stdin prevents CLIs like `codex exec` from blocking on `!stdin.is_terminal()`
 * ("Reading additional input from stdin...") until timeout.
 */
export function execWithTimeout(command, args = [], {
  cwd,
  env,
  timeoutMs = 0,
  maxBuffer = DEFAULT_MAX_BUFFER,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  signal = null,
} = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error(`Command aborted: ${command}`);
      err.name = 'AbortError';
      err.code = null;
      err.killed = true;
      err.signal = null;
      err.stdout = '';
      err.stderr = '';
      reject(err);
      return;
    }
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let overflowed = false;
    let timer = null;
    let killTimer = null;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }

    const terminateGroup = (sig) => {
      if (!child?.pid) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        try { child.kill(sig); } catch {}
      }
    };

    const forceStop = (reason) => {
      if (reason === 'timeout') timedOut = true;
      else if (reason === 'abort') aborted = true;
      else if (reason === 'overflow') overflowed = true;
      terminateGroup('SIGTERM');
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null;
          terminateGroup('SIGKILL');
        }, Math.max(100, Number(killGraceMs) || DEFAULT_KILL_GRACE_MS));
      }
    };

    const onAbort = () => forceStop('abort');
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const boundedTimeout = Number(timeoutMs);
    if (Number.isFinite(boundedTimeout) && boundedTimeout > 0) {
      timer = setTimeout(() => {
        timer = null;
        forceStop('timeout');
      }, boundedTimeout);
    }

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const collect = (chunk, list, isStdout) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const current = isStdout ? stdoutBytes : stderrBytes;
      if (current + buf.length > maxBuffer) {
        const remaining = Math.max(0, maxBuffer - current);
        if (remaining > 0) {
          list.push(buf.subarray(0, remaining));
          if (isStdout) stdoutBytes += remaining;
          else stderrBytes += remaining;
        }
        if (!overflowed) forceStop('overflow');
        return;
      }
      list.push(buf);
      if (isStdout) stdoutBytes += buf.length;
      else stderrBytes += buf.length;
    };

    child.stdout?.on('data', (chunk) => collect(chunk, stdoutChunks, true));
    child.stderr?.on('data', (chunk) => collect(chunk, stderrChunks, false));

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });

    child.once('close', (code, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (overflowed) {
        const err = new Error(`${command} maxBuffer length exceeded`);
        err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        err.killed = false;
        err.overflowed = true;
        err.signal = exitSignal || null;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      if (timedOut) {
        const err = new Error(`Command timed out after ${boundedTimeout}ms: ${command}`);
        err.code = code ?? null;
        err.killed = true;
        err.timedOut = true;
        err.signal = exitSignal || 'SIGTERM';
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      if (aborted) {
        const err = new Error(`Command aborted: ${command}`);
        err.name = 'AbortError';
        err.code = code ?? null;
        err.killed = true;
        err.signal = exitSignal || 'SIGTERM';
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      if (code !== 0) {
        const concise = summarizeStderrTail(stderr, 400)
          || `${command} exited with code ${code ?? exitSignal ?? 'unknown'}`;
        const err = new Error(concise);
        err.code = code ?? null;
        err.signal = exitSignal || null;
        err.killed = false;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}
