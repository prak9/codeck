import { spawn } from 'node:child_process';

export const CONTROL_SAFE_COMMANDS = new Set([
  'display-message',
  'copy-mode',
  'send-keys',
  'list-windows',
  'list-clients',
  'show-options',
  'set-option',
  'switch-client',
  'refresh-client',
  'detach-client',
]);

const UNSAFE_CONTROL_ARG = /[\x00-\x08\x0a-\x1f\x7f']/u;
const SIMPLE_CONTROL_ARG = /^[A-Za-z0-9_./:=,@%+-]+$/u;
const BEGIN_LINE = /^%begin (\d+) (\d+) (\d+)$/;
const END_LINE = /^%(end|error) (\d+) (\d+) (\d+)$/;
const EXIT_LINE = /^%exit(?:\s|$)/;

function quoteControlArg(arg) {
  if (!arg) return "''";
  return SIMPLE_CONTROL_ARG.test(arg) ? arg : `'${arg}'`;
}

// Split a tmux argv array on top-level `;` separators into control-mode command lines.
// Returns null if any subcommand is outside the deterministic 1-block command allowlist
// or contains characters that require raw execFile argv passing.
export function splitControlSubcommands(args) {
  if (!Array.isArray(args) || !args.length) return null;
  const groups = [[]];
  for (const raw of args) {
    if (typeof raw !== 'string') return null;
    if (raw === ';') {
      if (!groups.at(-1).length) return null;
      groups.push([]);
      continue;
    }
    if (UNSAFE_CONTROL_ARG.test(raw)) return null;
    groups.at(-1).push(raw);
  }
  if (!groups.at(-1).length) return null;
  const lines = [];
  for (const group of groups) {
    if (!CONTROL_SAFE_COMMANDS.has(group[0])) return null;
    lines.push(group.map(quoteControlArg).join(' '));
  }
  return lines;
}

// Persistent `tmux -C` control-mode channel attached with `no-output,ignore-size` so
// repeated scrolls and session switches run in ~0.2ms over a pipe instead of forking
// a fresh `tmux` subprocess (~6ms) on every event. Any transport error transparently
// falls back to `execFallback` so control-channel hiccups never drop user actions.
export function createTmuxControlChannel({
  getSession,
  execFallback,
  spawnProcess = spawn,
  env = process.env,
  commandTimeoutMs = 1500,
  idleTimeoutMs = 60_000,
  extraTmuxArgs = [],
} = {}) {
  let child = null;
  let closed = false;
  let lineBuffer = '';
  let activeBlock = null;
  let idleTimer = null;
  const inflight = [];
  let commandChain = Promise.resolve();

  const clearIdleTimer = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
  };
  const armIdleTimer = () => {
    clearIdleTimer();
    if (!child || closed || !idleTimeoutMs) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!inflight.length) teardown(new Error('idle close'));
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };
  const failInflight = (error) => {
    while (inflight.length) {
      const pending = inflight.shift();
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  };
  const teardown = (reason) => {
    clearIdleTimer();
    const proc = child;
    child = null;
    lineBuffer = '';
    activeBlock = null;
    const error = Object.assign(
      reason instanceof Error ? reason : new Error(String(reason || 'tmux control closed')),
      { transportError: true },
    );
    failInflight(error);
    if (proc) {
      proc.stdout?.removeAllListeners();
      proc.stderr?.removeAllListeners();
      proc.stdin?.removeAllListeners();
      proc.removeAllListeners();
      proc.on('error', () => {});
      proc.stdout?.on('error', () => {});
      proc.stderr?.on('error', () => {});
      proc.stdin?.on('error', () => {});
      try { proc.stdin?.end(); } catch {}
      try { proc.kill(); } catch {}
    }
  };

  const handleLine = (line) => {
    if (activeBlock) {
      const endMatch = END_LINE.exec(line);
      if (endMatch && endMatch[2] === activeBlock.ts && endMatch[3] === activeBlock.num && endMatch[4] === activeBlock.flags) {
        const block = activeBlock;
        activeBlock = null;
        if (block.flags === '1' && inflight.length) {
          const pending = inflight.shift();
          clearTimeout(pending.timer);
          const output = block.lines.length ? `${block.lines.join('\n')}\n` : '';
          if (endMatch[1] === 'end') pending.resolve({ stdout: output });
          else pending.reject(new Error(block.lines.join('\n') || 'tmux command failed'));
          if (!inflight.length) armIdleTimer();
        }
        return;
      }
      activeBlock.lines.push(line);
      return;
    }
    const beginMatch = BEGIN_LINE.exec(line);
    if (beginMatch) {
      activeBlock = { ts: beginMatch[1], num: beginMatch[2], flags: beginMatch[3], lines: [] };
      return;
    }
    if (EXIT_LINE.test(line)) teardown(new Error('tmux control client exited'));
  };

  const ensureChild = () => {
    if (closed) return null;
    if (child && child.exitCode === null && !child.killed) return child;
    const session = getSession?.();
    if (!session) return null;
    let proc;
    try {
      proc = spawnProcess('tmux', [
        ...extraTmuxArgs, '-C', 'attach-session', '-f', 'no-output,ignore-size', '-t', `=${session}`,
      ], { stdio: ['pipe', 'pipe', 'ignore'], env });
    } catch {
      return null;
    }
    proc.stderr?.resume?.();
    child = proc;
    lineBuffer = '';
    activeBlock = null;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      if (child !== proc) return;
      lineBuffer += chunk;
      let newline;
      while ((newline = lineBuffer.indexOf('\n')) >= 0) {
        const raw = lineBuffer.slice(0, newline);
        lineBuffer = lineBuffer.slice(newline + 1);
        handleLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
      }
    });
    proc.stdin.on('error', () => {
      if (child === proc) teardown(new Error('tmux control stdin error'));
    });
    proc.on('error', (error) => {
      if (child === proc) teardown(error);
    });
    proc.on('exit', () => {
      if (child === proc) teardown(new Error('tmux control exited'));
    });
    armIdleTimer();
    return proc;
  };

  const sendLine = (line) => new Promise((resolve, reject) => {
    const proc = ensureChild();
    if (!proc) {
      reject(Object.assign(new Error('tmux control unavailable'), { transportError: true }));
      return;
    }
    clearIdleTimer();
    const entry = {
      resolve,
      reject,
      timer: setTimeout(() => {
        if (child === proc) teardown(new Error('tmux control timeout'));
      }, commandTimeoutMs),
    };
    entry.timer.unref?.();
    inflight.push(entry);
    try {
      proc.stdin.write(`${line}\n`);
    } catch (error) {
      teardown(error);
    }
  });

  const runLines = (lines) => {
    const run = async () => {
      let stdout = '';
      for (const line of lines) {
        const result = await sendLine(line);
        stdout += result.stdout;
      }
      return { stdout };
    };
    const next = commandChain.catch(() => {}).then(run);
    commandChain = next;
    return next;
  };

  const exec = async (args) => {
    const lines = splitControlSubcommands(args);
    if (!lines || closed) return execFallback(args);
    try {
      return await runLines(lines);
    } catch (error) {
      if (error?.transportError) return execFallback(args);
      throw error;
    }
  };

  const switchSession = (targetSession) => {
    if (closed || !child || !targetSession) return Promise.resolve();
    const lines = splitControlSubcommands(['switch-client', '-t', `=${targetSession}`]);
    if (!lines) return Promise.resolve();
    return runLines(lines).catch(() => {});
  };

  const close = () => {
    closed = true;
    teardown(new Error('tmux control closed'));
  };

  return { exec, switchSession, close, isAlive: () => Boolean(child && !closed) };
}
