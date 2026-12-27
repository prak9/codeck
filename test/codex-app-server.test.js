import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';
import { CodexAppServer, codexAppServerEnvironment } from '../src/codex-app-server.js';

class FakeProcess extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.messages = [];
    this.stdin = {
      destroyed: false,
      write: (chunk) => {
        for (const line of String(chunk).trim().split('\n')) {
          if (line) this.messages.push(JSON.parse(line));
        }
        return true;
      },
      end: () => { this.stdin.destroyed = true; },
    };
    this.killed = false;
  }

  answer(id, result) {
    this.stdout.write(`${JSON.stringify({ id, result })}\n`);
  }

  kill() {
    this.killed = true;
    this.emit('close', 0, null);
  }
}

async function waitFor(check) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('condition was not reached');
}

async function initialize(appServer, process) {
  const request = appServer.request('thread/list', { limit: 1 });
  await waitFor(() => process.messages.length === 1);
  assert.equal(process.messages[0].method, 'initialize');
  assert.equal(process.messages[0].params.clientInfo.name, 'codeck');
  assert.equal(process.messages[0].params.capabilities.experimentalApi, true);
  process.answer(process.messages[0].id, { serverInfo: { name: 'codex' } });
  await waitFor(() => process.messages.length === 3);
  assert.deepEqual(process.messages[1], { method: 'initialized', params: {} });
  return { request };
}

test('scopes the configured memory temp directory to the Codex app-server', () => {
  const environment = { TMPDIR: '/data/tmp', CODECK_CODEX_TMPDIR: '/run/codex-tmp' };

  assert.deepEqual(codexAppServerEnvironment(environment), {
    TMPDIR: '/run/codex-tmp',
    TMP: '/run/codex-tmp',
    TEMP: '/run/codex-tmp',
    CODECK_CODEX_TMPDIR: '/run/codex-tmp',
  });
  assert.equal(codexAppServerEnvironment(environment).CODEX_HOME, undefined);
});

test('initializes once and exchanges JSON-RPC requests over stdio', async () => {
  const process = new FakeProcess();
  const appServer = new CodexAppServer({ spawnProcess: () => process });
  const { request } = await initialize(appServer, process);

  assert.equal(process.messages[2].method, 'thread/list');
  assert.deepEqual(process.messages[2].params, { limit: 1 });
  process.answer(process.messages[2].id, { data: [{ id: 'thread-1' }] });
  assert.deepEqual(await request, { data: [{ id: 'thread-1' }] });

  const second = appServer.request('thread/read', { threadId: 'thread-1' });
  await waitFor(() => process.messages.length === 4);
  assert.equal(process.messages.filter((message) => message.method === 'initialize').length, 1);
  process.answer(process.messages[3].id, { thread: { id: 'thread-1' } });
  assert.deepEqual(await second, { thread: { id: 'thread-1' } });
  appServer.close();
});

test('emits notifications and lets the host answer server requests', async () => {
  const process = new FakeProcess();
  const appServer = new CodexAppServer({ spawnProcess: () => process });
  const { request: list } = await initialize(appServer, process);
  process.answer(process.messages[2].id, { data: [] });
  await list;

  const notifications = [];
  const requests = [];
  appServer.on('notification', (message) => notifications.push(message));
  appServer.on('serverRequest', (message) => requests.push(message));
  process.stdout.write('{"method":"turn/started","params":{"threadId":"thread-1"}}\n');
  process.stdout.write('{"id":91,"method":"item/commandExecution/requestApproval","params":{"threadId":"thread-1"}}\n');
  await waitFor(() => notifications.length === 1 && requests.length === 1);

  assert.equal(notifications[0].method, 'turn/started');
  assert.equal(requests[0].id, 91);
  await appServer.respond(91, { decision: 'accept' });
  assert.deepEqual(process.messages.at(-1), { id: 91, result: { decision: 'accept' } });
  await appServer.respondError(92, -32601, 'Unsupported server request');
  assert.deepEqual(process.messages.at(-1), {
    id: 92,
    error: { code: -32601, message: 'Unsupported server request' },
  });
  appServer.close();
});

test('rejects pending requests when the app-server exits', async () => {
  const process = new FakeProcess();
  const appServer = new CodexAppServer({ spawnProcess: () => process });
  const { request } = await initialize(appServer, process);
  process.emit('close', 17, null);
  await assert.rejects(request, /exited.*17/i);
});

test('aborted background reads release pending RPCs and ignore late responses without stopping other requests', async () => {
  const process = new FakeProcess();
  const app = new CodexAppServer({ spawnProcess: () => process });
  const { request } = await initialize(app, process);
  process.answer(process.messages[2].id, { data: [] });
  await request;
  const controller = new AbortController();
  const reading = app.request('thread/items/list', { threadId: 'thread' }, { signal: controller.signal });
  await waitFor(() => process.messages.length === 4);
  const readId = process.messages.at(-1).id;
  controller.abort(new Error('deadline'));
  await assert.rejects(reading, /deadline/);
  assert.equal(app.pending.size, 0);
  process.answer(readId, { data: [{ stale: true }] });
  const next = app.request('thread/read', { threadId: 'thread' });
  await waitFor(() => process.messages.length === 5);
  process.answer(process.messages.at(-1).id, { thread: { id: 'thread' } });
  assert.deepEqual(await next, { thread: { id: 'thread' } });
  app.close();
});

test('a background read aborted during initialization is never sent later', async () => {
  const process = new FakeProcess();
  const app = new CodexAppServer({ spawnProcess: () => process });
  const controller = new AbortController();
  const reading = app.request('thread/items/list', {}, { signal: controller.signal });
  controller.abort(new Error('deadline'));
  await assert.rejects(reading, /deadline/);
  process.answer(process.messages[0].id, {});
  await new Promise(setImmediate);
  assert.equal(process.messages.some(message => message.method === 'thread/items/list'), false);
  app.close();
});

test('CodexAppServer handles stdin EPIPE errors cleanly and decodes split multi-byte UTF-8 chunks without corruption', async () => {
  const proc = new FakeProcess();
  const stdinEvents = new EventEmitter();
  proc.stdin.on = stdinEvents.on.bind(stdinEvents);
  proc.stdin.emit = stdinEvents.emit.bind(stdinEvents);
  const app = new CodexAppServer({ spawnProcess: () => proc });
  const notifications = [];
  app.on('notification', (msg) => notifications.push(msg));
  const { request } = await initialize(app, proc);

  // Split 3-byte UTF-8 sequence for '好' (0xe5 0xa5 0xbd) across two Buffer stdout chunks
  const fullLine = Buffer.from(`${JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: '你好世界' } })}\n`, 'utf8');
  const splitIdx = fullLine.indexOf(0xa5);
  assert.ok(splitIdx > 0);
  proc.stdout.emit('data', fullLine.subarray(0, splitIdx));
  proc.stdout.emit('data', fullLine.subarray(splitIdx));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].params.delta, '你好世界');
  assert.equal(notifications[0].params.delta.includes('\uFFFD'), false);

  // Emit EPIPE on stdin -> must reject pending RPC cleanly without crashing process
  const exits = [];
  app.on('exit', (err) => exits.push(err));
  assert.doesNotThrow(() => {
    proc.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  });
  await assert.rejects(request, /EPIPE/);
  assert.equal(exits.length, 1);
  assert.equal(proc.killed, true);

  // Stale close/data from dead P1 after P2 respawns must NOT corrupt or tear down P2
  const makeProc = () => {
    const p = new FakeProcess();
    const events = new EventEmitter();
    p.stdin.on = events.on.bind(events);
    p.stdin.emit = events.emit.bind(events);
    // Keep kill() from synchronously emitting close so we can simulate delayed close from P1
    p.kill = () => { p.killed = true; };
    return p;
  };
  const procs = [makeProc(), makeProc()];
  let spawnIdx = 0;
  const respawnApp = new CodexAppServer({ spawnProcess: () => procs[spawnIdx++] });
  const r1 = await initialize(respawnApp, procs[0]);
  procs[0].stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await assert.rejects(r1.request, /EPIPE/);
  assert.equal(procs[0].killed, true);

  // Respawn P2 via a new request, then emit stale stdout & delayed close from P1
  const r2Promise = respawnApp.request('thread/list', { limit: 2 });
  await waitFor(() => spawnIdx === 2 && procs[1].messages.length === 1);
  procs[0].stdout.emit('data', Buffer.from('{"garbage_from_p1"\n'));
  procs[0].emit('close', 1, null);
  procs[1].answer(procs[1].messages[0].id, {});
  await waitFor(() => procs[1].messages.length === 3);
  procs[1].answer(procs[1].messages[2].id, { data: ['p2-ok'] });
  assert.deepEqual(await r2Promise, { data: ['p2-ok'] });
  assert.equal(procs[1].killed, false);
  respawnApp.close();
  app.close();
});

test('CodexAppServer times out hung initialize and hung RPC requests, killing and respawning cleanly', async () => {
  const procs = [];
  const makeHungProc = () => {
    const p = new FakeProcess();
    const events = new EventEmitter();
    p.stdin.on = events.on.bind(events);
    p.stdin.emit = events.emit.bind(events);
    procs.push(p);
    return p;
  };
  const app = new CodexAppServer({
    spawnProcess: makeHungProc,
    initTimeoutMs: 40,
    requestTimeoutMs: 40,
  });

  // 1. Hung initialize times out, kills child, and clears ready so next call respawns
  await assert.rejects(app.request('thread/list', {}), (err) => err.code === 'ETIMEDOUT' && /initialize timed out/.test(err.message));
  assert.equal(procs[0].killed, true);
  assert.equal(app.ready, null);

  // 2. Second spawn initializes OK, then hangs on thread/read -> times out, kills child, and third spawn succeeds
  const p2Req = app.request('thread/read', { threadId: 't1' });
  await waitFor(() => procs.length === 2 && procs[1].messages.length === 1);
  procs[1].answer(procs[1].messages[0].id, {});
  await assert.rejects(p2Req, (err) => err.code === 'ETIMEDOUT' && /thread\/read timed out/.test(err.message));
  assert.equal(procs[1].killed, true);

  const p3Req = app.request('thread/read', { threadId: 't2' });
  await waitFor(() => procs.length === 3 && procs[2].messages.length === 1);
  procs[2].answer(procs[2].messages[0].id, {});
  await waitFor(() => procs[2].messages.length === 3);
  procs[2].answer(procs[2].messages[2].id, { thread: { id: 't2' } });
  assert.deepEqual(await p3Req, { thread: { id: 't2' } });
  app.close();
});
