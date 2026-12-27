import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

for (const remote of [true, false]) {
  test(`${remote ? 'remote' : 'normal feed'} replaces a silent socket without replaying requests`, () => {
    const source = fs.readFileSync(new URL(`../public/${remote ? 'remote' : 'app'}.js`, import.meta.url), 'utf8');
    const name = remote ? 'connectSocket' : 'connectSessionFeed';
    const start = source.indexOf(`function ${name}()`);
    const end = source.indexOf('\n}\n', start) + 2;
    const sockets = [], probes = [], received = [];
    class Socket extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      sent = [];
      constructor() { super(); sockets.push(this); }
      send(data) { this.sent.push(data); }
      close() { this.readyState = 3; }
    }
    const state = { token: 'test', canManage: true, socketGeneration: 0, sessionFeedGeneration: 0 };
    const context = vm.createContext({
      state, WebSocket: Socket, location: { protocol: 'https:', host: 'example.test' },
      websocketProtocolToken: value => value, clearTimeout() {},
      rejectPendingRequests() {}, rejectSessionFeedRequests() {}, setConnectionStatus() {},
      syncTerminalProgressButton() {}, terminalAutonomy: { disconnect() {} },
      handleSocketMessage: message => received.push(message),
      bindTerminalHeartbeat(socket, timeout, options) {
        assert.equal(options.textFrames, true);
        const probe = { socket, timeout, cancelled: false };
        probes.push(probe);
        return () => { probe.cancelled = true; };
      },
    });
    vm.runInContext(source.slice(start, end), context);
    vm.runInContext(`${name}()`, context);
    const pong = new Event('message');
    pong.data = JSON.stringify({ type: 'pong', id: 1 });
    sockets[0].dispatchEvent(pong);
    assert.deepEqual(received, []);
    probes[0].timeout();
    assert.equal(sockets.length, 2);
    assert.equal(sockets[0].readyState, 3);
    assert.equal(probes[0].cancelled, true);
    assert.deepEqual(sockets[1].sent, []);
    probes[0].timeout();
    assert.equal(sockets.length, 2, 'stale timeout cannot replace the new connection');
  });
}

for (const remote of [true, false]) {
  test(`${remote ? 'remote' : 'normal feed'} probes /api/health on pre-open close, invalidates on 401, and pauses on 429`, async () => {
    const source = fs.readFileSync(new URL(`../public/${remote ? 'remote' : 'app'}.js`, import.meta.url), 'utf8');
    const name = remote ? 'connectSocket' : 'connectSessionFeed';
    const start = source.indexOf(`function ${name}()`);
    const end = source.indexOf('\n}\n', start) + 2;
    const sockets = [];
    const probes = [];
    const invalidated = [];
    const scheduled = [];
    const statuses = [];
    let probeStatus = 401;

    class Socket extends EventTarget {
      static OPEN = 1;
      readyState = 0;
      constructor() { super(); sockets.push(this); }
      send() {}
      close() { this.readyState = 3; }
    }
    const state = {
      token: 'stale-token',
      canManage: true,
      socketGeneration: 0,
      sessionFeedGeneration: 0,
      sessionFeedReconnectDelay: 2_000,
      sessionFeedRateLimitedUntil: 0,
      reconnectDelay: 1_000,
      authRateLimitedUntil: 0,
    };
    const context = vm.createContext({
      state,
      WebSocket: Socket,
      location: { protocol: 'https:', host: 'example.test' },
      websocketProtocolToken: value => value,
      clearTimeout() {},
      rejectPendingRequests() {},
      rejectSessionFeedRequests() {},
      setConnectionStatus(_tone, text) { statuses.push(text); },
      showTerminalDisconnect(text) { statuses.push(text); },
      syncAgentOutputCopyButtons() {},
      syncTerminalProgressButton() {},
      handleSocketMessage() {},
      bindTerminalHeartbeat() { return () => {}; },
      rateLimitRetryDelayMs(response) {
        const seconds = Number(response?.headers?.get?.('retry-after')) || 60;
        return seconds * 1_000;
      },
      invalidateAuthToken(message) {
        invalidated.push(message);
        state.token = '';
      },
      scheduleReconnect(delay) { scheduled.push({ mode: 'remote', delay }); },
      scheduleSessionFeedReconnect(delay) { scheduled.push({ mode: 'app', delay }); },
      async fetch(url, opts) {
        probes.push({ url, opts });
        return { status: probeStatus, headers: new Headers(probeStatus === 429 ? { 'Retry-After': '45' } : {}) };
      },
    });
    vm.runInContext(source.slice(start, end), context);

    // 1. Pre-open close with 401 -> invalidates auth token and schedules NO reconnect
    vm.runInContext(`${name}()`, context);
    sockets[0].dispatchEvent(new Event('close'));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(probes.length, 1);
    assert.equal(probes[0].url, '/api/health');
    assert.equal(invalidated.length, 1);
    assert.equal(state.token, '');
    assert.deepEqual(scheduled, []);

    // 2. Pre-open close with 429 -> sets Retry-After deadline and schedules ONE delayed cooldown retry (not permanent wedge)
    state.token = 'rate-limited-token';
    probeStatus = 429;
    vm.runInContext(`${name}()`, context);
    sockets[1].dispatchEvent(new Event('close'));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(probes.length, 2);
    const deadline = remote ? state.authRateLimitedUntil : state.sessionFeedRateLimitedUntil;
    assert.ok(deadline >= Date.now() + 40_000 && deadline <= Date.now() + 50_000);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 45_000);
    // Subsequent call before deadline does not open a new WebSocket; defers until cooldown expires
    vm.runInContext(`${name}()`, context);
    assert.equal(sockets.length, 2);
    // After deadline passes, reconnect resumes normally
    if (remote) state.authRateLimitedUntil = Date.now() - 1;
    else state.sessionFeedRateLimitedUntil = Date.now() - 1;
    vm.runInContext(`${name}()`, context);
    assert.equal(sockets.length, 3);
  });
}

test('remote workstation and workfiles bindings require non-empty token and auth teardown preserves owner token on share expiry', () => {
  const appSrc = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const remoteSrc = fs.readFileSync(new URL('../public/remote.js', import.meta.url), 'utf8');
  assert.match(remoteSrc, /enabled:\s*\(\)\s*=>\s*Boolean\(state\.token\)\s*&&\s*workstationOwnerToken\s*===\s*state\.token/);
  assert.match(appSrc, /workfilesPanel\s*=\s*bindWorkfiles\(\{[\s\S]*?enabled:\s*\(\)\s*=>\s*Boolean\(state\.token\)\s*&&\s*state\.canManage/);
  assert.match(remoteSrc, /workfilesPanel\s*=\s*bindWorkfiles\(\{[\s\S]*?enabled:\s*\(\)\s*=>\s*Boolean\(state\.token\)\s*&&\s*workstationOwnerToken\s*===\s*state\.token/);
  assert.match(appSrc, /if \(!state\.openedShareLink \|\| localStorage\.getItem\('codeck-token'\) === failedToken\)/);
  assert.match(appSrc, /function invalidateAuthToken\(/);
  assert.match(remoteSrc, /function invalidateAuthToken\(/);
  assert.match(appSrc, /if \(probe\.status === 401 \|\| probe\.status === 403\)\s*\{\s*invalidateAuthToken\(/);
  assert.match(remoteSrc, /workstation\?\.sync\(\);\s*alwaysOnPanel\?\.sync\(\);\s*workfilesPanel\?\.sync\(\);/);
});
