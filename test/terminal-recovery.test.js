import test from 'node:test';
import assert from 'node:assert/strict';
import { bindTerminalRecovery } from '../public/terminal-recovery.js';

function fixture() {
  const socket = new EventTarget(), page = new EventTarget(), window = new EventTarget();
  page.hidden = false;
  const timers = new Map(); let next = 0, calls = 0;
  const recovery = bindTerminalRecovery(socket, () => calls++, {
    page, window, schedule: fn => { timers.set(++next, fn); return next; },
    cancel: id => timers.delete(id),
  });
  return { page, window, timers, recovery, calls: () => calls,
    close(code, reason = '') { const event = new Event('close'); Object.assign(event, { code, reason }); socket.dispatchEvent(event); },
    tick() { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } },
  };
}

test('background output drain failure recovers once on return, without waiting for socket traffic', () => {
  const f = fixture();
  f.page.hidden = true;
  f.close(1011, '终端显示同步超时，排队输入已取消；请重新连接');
  assert.equal(f.timers.size, 0);
  f.page.hidden = false;
  f.page.dispatchEvent(new Event('visibilitychange'));
  f.window.dispatchEvent(new Event('pageshow'));
  assert.equal(f.timers.size, 1);
  f.tick();
  assert.equal(f.calls(), 1);
  f.recovery.stop();
});

test('normal detach, policy errors and unrelated backend failures never reconnect', () => {
  for (const code of [1000, 1008, 1011]) {
    const f = fixture(); f.close(code, 'terminal exited');
    f.page.dispatchEvent(new Event('visibilitychange')); f.tick();
    assert.equal(f.calls(), 0); f.recovery.stop();
  }
});

test('dead socket detection does not depend on the close handshake; stale retries are cancelled', () => {
  const f = fixture();
  f.recovery.recover(); f.close(4000); f.window.dispatchEvent(new Event('online'));
  assert.equal(f.timers.size, 1);
  const stale = [...f.timers.values()][0];
  f.recovery.stop(); stale();
  assert.equal(f.calls(), 0);
});

test('network loss reconnects while visible but waits if hidden before retry fires', () => {
  const f = fixture(); f.close(1006);
  f.page.hidden = true; f.tick(); assert.equal(f.calls(), 0);
  f.page.hidden = false; f.window.dispatchEvent(new Event('online')); f.tick();
  assert.equal(f.calls(), 1); f.recovery.stop();
});

test('offline drops wait for online event, pre-open 1006 backs off exponentially and stops at maxAttempts', () => {
  const socket = new EventTarget(), page = new EventTarget(), window = new EventTarget();
  page.hidden = false;
  let online = false;
  const scheduled = [];
  const calls = [];
  const recovery = bindTerminalRecovery(socket, (info) => calls.push(info), {
    page,
    window,
    isOnline: () => online,
    attempt: 2,
    maxAttempts: 4,
    baseDelayMs: 1_000,
    schedule: (fn, delay) => { scheduled.push({ fn, delay }); return scheduled.length; },
    cancel: () => {},
  });

  // Offline close must NOT schedule any timer until online fires
  const closeEvent = Object.assign(new Event('close'), { code: 1006, reason: '' });
  socket.dispatchEvent(closeEvent);
  assert.equal(scheduled.length, 0);

  // Coming online schedules with exponential backoff (attempt=2 -> 4_000ms)
  online = true;
  window.dispatchEvent(new Event('online'));
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 4_000);
  scheduled.shift().fn();
  assert.deepEqual(calls, [{ opened: false, attempt: 2 }]);
  recovery.stop();

  // At attempt >= maxAttempts without ever opening, 1006 stops auto-retrying until explicit online recovery
  const socketMax = new EventTarget();
  const maxScheduled = [];
  const maxCalls = [];
  const maxRecovery = bindTerminalRecovery(socketMax, (info) => maxCalls.push(info), {
    page,
    window,
    isOnline: () => true,
    attempt: 6,
    maxAttempts: 6,
    baseDelayMs: 1_000,
    schedule: (fn, delay) => { maxScheduled.push({ fn, delay }); return maxScheduled.length; },
    cancel: () => {},
  });
  socketMax.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: '' }));
  assert.equal(maxScheduled.length, 0, 'exhausted pre-open 1006 must not loop endlessly');

  // Online event revives exhausted recovery with reset backoff (baseDelayMs) and attempt: 0
  window.dispatchEvent(new Event('online'));
  assert.equal(maxScheduled.length, 1);
  assert.equal(maxScheduled[0].delay, 1_000);
  maxScheduled.shift().fn();
  assert.deepEqual(maxCalls, [{ opened: false, attempt: 0 }]);
  maxRecovery.stop();
});

test('graceful server shutdown close code 1001 auto-recovers cleanly and honors maxAttempts pre-open', () => {
  const f = fixture();
  f.close(1001, 'Server shutting down');
  assert.equal(f.timers.size, 1, 'close code 1001 must schedule reconnect');
  f.tick();
  assert.equal(f.calls(), 1);
  f.recovery.stop();

  const socketMax = new EventTarget(), page = new EventTarget(), window = new EventTarget();
  page.hidden = false;
  const scheduled = [];
  const rec = bindTerminalRecovery(socketMax, () => {}, {
    page,
    window,
    isOnline: () => true,
    attempt: 6,
    maxAttempts: 6,
    schedule: (fn, delay) => { scheduled.push({ fn, delay }); return scheduled.length; },
    cancel: () => {},
  });
  socketMax.dispatchEvent(Object.assign(new Event('close'), { code: 1001, reason: 'Server shutting down' }));
  assert.equal(scheduled.length, 0, 'exhausted pre-open 1001 must respect maxAttempts');
  rec.stop();
});
