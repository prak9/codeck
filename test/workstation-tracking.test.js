import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { AlwaysOnStore } from '../src/always-on-store.js';
import { createMemoryStore } from '../src/always-on-memory.js';
import { createWorkfiles, mountWorkfiles, workfileIdentity } from '../src/workfiles.js';
import { WorkstationStore } from '../src/workstation-store.js';
import { mountWorkstationRoutes } from '../src/workstation-routes.js';

const original = { name: 'research', createdAt: 1000, agent: { kind: 'codex', id: 'thread-1' } };
const target = { session: 'research', createdAt: 1000, provider: 'codex', threadId: 'thread-1' };

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-workstation-'));
  const existing = new AlwaysOnStore(path.join(root, 'state.db'));
  const session = { ...original, cwd: root };
  const sessions = [session];
  const files = createWorkfiles(path.join(root, 'files'));
  const store = new WorkstationStore(existing.db);
  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => req.headers.authorization === 'Bearer owner' ? next() : res.sendStatus(403);
  mountWorkstationRoutes(app, { store, workfiles: files, sessions: async () => sessions, ownerOnly,
    telegramChannels: () => ['7', '8'].map(id => ({ id, username: 'bot' + id, status: 'connected' })) });
  mountWorkfiles(app, { store: files, pages: { list: async () => [] }, sessions: async () => sessions, ownerOnly });
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    existing.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  function request(route = '', method = 'GET', body, owner = true) {
    return fetch(base + '/api/workstation' + route, { method, headers: { Authorization: owner ? 'Bearer owner' : 'Bearer share', 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
  }
  return { root, base, session, sessions, store, files, request };
}

test('two tasks in one conversation keep their own anchors and immutable evidence through restart and session replacement', async t => {
  const f = await fixture(t);
  const first = { title: 'Compare filings', anchor: 'turn:17', target };
  const pair = await Promise.all([f.request('/tasks', 'POST', first), f.request('/tasks', 'POST', first)]);
  const [a, duplicate] = await Promise.all(pair.map(response => response.json()));
  assert.equal(a.id, duplicate.id);
  assert.ok(a.id);
  const b = await (await f.request('/tasks', 'POST', { title: 'Compare guidance', anchor: 'turn:18', target })).json();
  assert.notEqual(a.id, b.id);
  const file = path.join(f.root, 'report.md');
  const result = { key: 'report', kind: 'result', path: file, title: 'Report' };
  await fs.writeFile(file, 'version one');
  const record = await f.files.put(f.session, { ...result, revision: 'v1' });
  const output = { itemId: record.id, versionId: record.versions[0].id };
  for (let i = 0; i < 2; i++) {
    assert.equal((await f.request('/tasks/' + a.id, 'PATCH', { output })).status, 200);
  }
  const invalid = await f.request('/tasks/' + a.id, 'PATCH', { output: { ...output, versionId: 'missing' }, status: 'delivered' });
  assert.equal(invalid.status, 404);
  assert.notEqual(f.store.task(a.id).status, 'delivered');
  await fs.writeFile(file, 'version two');
  const v2 = (await f.files.put(f.session, { ...result, revision: 'v2' })).versions[1];
  await f.request('/tasks/' + b.id, 'PATCH', { output: { ...output, versionId: v2.id }, status: 'delivered', progress: 'Guidance verified.' });
  f.sessions[0] = { ...original, createdAt: 2000 }; // Same provider, thread and display name.
  assert.equal((await f.request('/tasks', 'POST', { ...first, anchor: 'turn:19' })).status, 409);
  const restartedDB = new AlwaysOnStore(path.join(f.root, 'state.db'));
  try {
    const saved = new WorkstationStore(restartedDB.db);
    assert.equal(saved.task(a.id).outputs.length, 1);
    assert.equal(saved.task(b.id).status, 'delivered');
    assert.equal(saved.task(b.id).progress, 'Guidance verified.');
    assert.equal(saved.task(a.id).anchor, 'turn:17');
    const pin = saved.task(a.id).outputs[0];
    assert.equal(pin.revision, 'v1');
    assert.equal(pin.identity, workfileIdentity(f.session));
    const response = await fetch(f.base + '/api/sessions/research/workfiles/' + pin.itemId + '/' + pin.versionId + '?identity=' + pin.identity, { headers: { Authorization: 'Bearer owner' } });
    assert.equal(await response.text(), 'version one');
  } finally { restartedDB.close(); }
});

test('bot binding is unique; detaching keeps task and run history while repeat deliveries preserve run identity', async t => {
  const f = await fixture(t);
  const memory = createMemoryStore({ directory: path.join(f.root, 'memory') });
  await memory.writeFile('instructions.md', 'Follow project permissions.');
  const live = structuredClone(f.sessions);
  const bot = await (await f.request('/bots', 'POST', { name: 'Scout', purpose: 'Check filings', target })).json();
  assert.ok(bot.id);
  assert.equal(bot.instructions, '');
  assert.equal((await f.request('/bots', 'POST', { name: 'Other', target })).status, 409);
  const edits = await Promise.all([f.request('/bots/' + bot.id, 'PATCH', { instructions: 'Include the filing date.' }),
    f.request('/bots/' + bot.id, 'PATCH', { purpose: 'Company research' })]);
  assert.deepEqual(edits.map(res => res.status), [200, 200]);
  assert.deepEqual(f.store.bot(bot.id), { ...bot, instructions: 'Include the filing date.', purpose: 'Company research' });
  assert.equal((await f.request('/bots/' + bot.id, 'PATCH', { instructions: [] })).status, 400);
  const task = f.store.trackTask({ title: 'Filings', target, anchor: 'rule:2026-01', botId: bot.id, status: 'active' });
  const another = f.store.trackTask({ title: 'Forecast', target, anchor: 'turn:23' });
  const run = { id: 'event:1', status: 'unknown', target: { ...target, session: 'worker', threadId: 'other-id' }, summary: 'Awaiting receipt' };
  f.store.recordRun(task.id, run);
  f.store.recordRun(task.id, { ...run, status: 'done' });
  assert.throws(() => f.store.recordRun(another.id, run));
  assert.throws(() => f.store.recordRun(task.id, { ...run, target }));
  assert.equal((await f.request('/bots/' + bot.id, 'DELETE')).status, 204);
  const overview = await (await f.request()).json();
  assert.deepEqual(overview.bots, []);
  const saved = overview.tasks.find(item => item.id === task.id);
  assert.equal(saved.botId, null);
  assert.equal(saved.runs.length, 1);
  assert.deepEqual(saved.runs[0].target, run.target);
  assert.equal(saved.runs[0].status, 'done');
  assert.equal(saved.status, 'active');
  assert.deepEqual(saved.target, target);
  assert.deepEqual(f.sessions, live);
  assert.equal((await memory.readFile('instructions.md')).content, 'Follow project permissions.');
});

test('share and stale targets cannot access owner operations, including names reused on a different provider or thread', async t => {
  const f = await fixture(t);
  for (const [route, method] of [['', 'GET'], ['/tasks', 'POST'], ['/tasks/test', 'PATCH'], ['/bots', 'POST'], ['/bots/test', 'PATCH'], ['/bots/test', 'DELETE']]) {
    assert.equal((await f.request(route, method, undefined, false)).status, 403);
  }
  for (const bad of [{ ...target, provider: 'qodercli' }, { ...target, threadId: 'thread-2' }, { ...target, createdAt: null }]) {
    const response = await f.request('/bots', 'POST', { name: 'Scout', target: bad });
    assert.ok([400, 409].includes(response.status));
  }
  assert.deepEqual((await (await f.request()).json()).tasks, []);
});

test('one-to-one Telegram bindings are owner-only and survive restart, retries and stale detach', async t => {
  const f = await fixture(t);
  for (const path of ['/bots', '/telegram']) assert.equal((await f.request(path, 'GET', undefined, false)).status, 403);
  const a = f.store.createBot({ name: '投研', target });
  const b = f.store.createBot({ name: '日报', target: { ...target, session: 'report' } });
  f.sessions.push({ ...original, name: 'report' });
  const route = id => '/bots/' + id + '/telegram';
  const assign = (id, channelId, owner = true) => f.request(route(id), 'PUT', { channelId }, owner);
  assert.equal((await assign(a.id, '7', false)).status, 403);
  assert.equal((await assign(a.id, '17')).status, 409);
  const attempts = await Promise.all([assign(a.id, '7'), assign(a.id, '7')]);
  assert.ok(attempts.every(r => r.status === 204));
  assert.equal((await assign(b.id, '7')).status, 409);
  assert.equal((await assign(a.id, '8')).status, 409);
  assert.equal((await assign(b.id, '8')).status, 204);
  const { bound, available } = await (await f.request(route(a.id))).json();
  assert.equal(bound.username, 'bot7'); assert.deepEqual(available, []);
  const reopened = new WorkstationStore(f.store.db);
  assert.equal(reopened.telegramBinding(7).name, '投研');
  const detach = () => f.request(route(a.id), 'DELETE', { channelId: bound.id, key: bound.key });
  assert.equal((await detach()).status, 204);
  assert.equal((await assign(a.id, '7')).status, 204);
  assert.equal((await detach()).status, 409);
  f.store.removeBot(a.id);
  assert.equal(reopened.telegramBinding(7).target, null);
  assert.equal(reopened.telegramBinding(8).target.session, 'report');

  // AGY bots can bind Telegram and updating a bot target bumps the binding revision
  const agySession = { name: 'joe', createdAt: 3000, agent: { kind: 'agy', id: 'agy-uuid-1' } };
  f.sessions.push(agySession);
  const joe = f.store.createBot({ name: 'joe', target: { session: 'joe', createdAt: 3000, provider: 'agy', threadId: 'agy-uuid-1' } });
  assert.equal((await assign(joe.id, '7')).status, 204);
  const before = reopened.telegramBinding(7);
  assert.equal(before.target.provider, 'agy');
  const nextAgy = { name: 'joe', createdAt: 4000, agent: { kind: 'agy', id: 'agy-uuid-2' } };
  f.sessions.push(nextAgy);
  const patchRes = await f.request('/bots/' + joe.id, 'PATCH', {
    target: { session: 'joe', createdAt: 4000, provider: 'agy', threadId: 'agy-uuid-2' },
  });
  assert.equal(patchRes.status, 200);
  const after = reopened.telegramBinding(7);
  assert.equal(after.target.threadId, 'agy-uuid-2');
  assert.notEqual(after.key, before.key, 'retargetting a bound bot bumps Telegram revision');

  // Session rename cascades atomically to bots, tasks, runs, active timers, and Telegram revision
  const joeTask = f.store.trackTask({
    title: 'Daily digest', anchor: 'turn:1', botId: joe.id,
    target: { session: 'joe', createdAt: 4000, provider: 'agy', threadId: 'agy-uuid-2' },
  });
  f.store.db.prepare(`INSERT INTO timers(id, kind, scope_key, due_at, recurrence_ms, reason, session_name, provider, thread_id, cwd, check_cmd_json, payload_json, status, created_at, updated_at)
    VALUES(?, 'schedule', ?, 999999, 300000, 'Daily', 'joe', 'agy', 'agy-uuid-2', '/tmp', NULL, ?, 'active', 1, 1)`)
    .run('ws-rename-test', 'workstation:ws-rename-test', JSON.stringify({
      workstation: { target: { session: 'joe', createdAt: 4000, provider: 'agy', threadId: 'agy-uuid-2' }, botId: joe.id, script: 'daily' },
    }));
  const renamedSummary = f.store.recordSessionRename('joe', 'joelead', { createdAt: 4000 });
  assert.equal(renamedSummary.bots, 1);
  assert.equal(renamedSummary.tasks, 1);
  assert.equal(renamedSummary.timers, 1);
  assert.equal(f.store.bot(joe.id).target.session, 'joelead');
  assert.equal(f.store.task(joeTask.id).target.session, 'joelead');
  const timerAfter = f.store.db.prepare('SELECT session_name, payload_json FROM timers WHERE id = ?').get('ws-rename-test');
  assert.equal(timerAfter.session_name, 'joelead');
  assert.equal(JSON.parse(timerAfter.payload_json).workstation.target.session, 'joelead');
  assert.notEqual(reopened.telegramBinding(7).key, after.key);

  // Also verify legacy session:<name> scope_key, proposals, timer_checks, and recordHandoff Telegram revision bump
  const { proposal: prop } = f.store.createProposal({
    title: '跟进 joelead',
    prompt: '核查',
    dispatchMode: 'session',
    dispatchConfig: { target: { session: 'joelead', createdAt: 4000, provider: 'agy', threadId: 'agy-uuid-2' } },
  });
  f.store.db.prepare(`INSERT INTO timers(id, kind, scope_key, due_at, recurrence_ms, reason, session_name, provider, thread_id, cwd, check_cmd_json, payload_json, status, created_at, updated_at)
    VALUES('legacy-scope-tmr', 'reminder', 'session:joelead', 999999, NULL, 'Ping', 'joelead', 'agy', 'agy-uuid-2', '/tmp', NULL, '{}', 'active', 1, 1)`).run();
  const secondRename = f.store.recordSessionRename('joelead', 'joe-final', { createdAt: 4000 });
  assert.equal(secondRename.proposals, 1);
  assert.equal(f.store.db.prepare("SELECT scope_key FROM timers WHERE id = 'legacy-scope-tmr'").get().scope_key, 'session:joe-final');
  assert.equal(f.store.proposal(prop.id).dispatchConfig.target.session, 'joe-final');

  const beforeHandoffKey = reopened.telegramBinding(7).key;
  const handoff = f.store.recordHandoff(
    { name: 'joe-final', createdAt: 4000, agent: { kind: 'agy', id: 'agy-uuid-2' } },
    { name: 'joe-final', createdAt: 5000, agent: { kind: 'agy', id: 'agy-uuid-3' } },
    { fromProvider: 'agy', toProvider: 'agy', reset: true },
  );
  assert.equal(handoff.reboundBots, 1);
  assert.notEqual(reopened.telegramBinding(7).key, beforeHandoffKey, 'recordHandoff bumps Telegram revision on Bot rebind');

  // Session rename also updates pinned workfile outputs (session + identity), skips malformed proposals,
  // and survives UNIQUE(target, anchor) task collisions without rolling back the transaction
  const outTask = f.store.trackTask({
    title: '带产物任务',
    anchor: 'turn:9',
    target: { session: 'alpha', createdAt: 7000, provider: 'agy', threadId: 't-alpha' },
  });
  f.store.updateTask(outTask.id, {
    output: { kind: 'workfile', session: 'alpha', identity: 'old-id-1', itemId: 'item-1', versionId: 'v1', title: '报告' },
  });
  const collisionTask = f.store.trackTask({
    title: '冲突目标任务',
    anchor: 'turn:9',
    target: { session: 'beta', createdAt: 7000, provider: 'agy', threadId: 't-alpha' },
  });
  f.store.createProposal({
    title: '畸形 target 的提案',
    prompt: '核查',
    dispatchMode: 'session',
    dispatchConfig: { target: { session: 'alpha', createdAt: 7000, provider: '', threadId: 't-alpha' } },
  });
  const outRename = f.store.recordSessionRename('alpha', 'beta', {
    createdAt: 7000,
    workfileIdentityMap: { 'old-id-1': 'new-id-1' },
  });
  assert.equal(outRename.outputs, 1);
  assert.equal(outRename.proposals, 0, 'malformed proposal target is skipped safely');
  const updatedOutTask = f.store.task(outTask.id);
  assert.equal(updatedOutTask.outputs[0].session, 'beta');
  assert.equal(updatedOutTask.outputs[0].identity, 'new-id-1');
  assert.ok(f.store.task(collisionTask.id));
});
