import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import express from 'express';
import { WebSocketServer } from 'ws';
import { loadTlsOptions } from '../src/tls.js';
import { AgentHub, AgentRegistry } from '../src/agent-connection.js';
import { createPageStore, mountPublishedPages } from '../src/published-pages.js';
import { createHistorySearch } from '../src/history-search.js';
import { mountHistoryRoutes } from '../src/history-routes.js';
import { createConditionalTasks } from '../src/conditional-tasks.js';
import { createCheckpoints } from '../src/session-checkpoints.js';
import { formatCliHelp, normalizeCliArgv, runCodeck, loadClientConnection } from '../src/codeck-client.js';
import { AlwaysOnStore } from '../src/always-on-store.js';
import { WorkstationStore } from '../src/workstation-store.js';
import { mountWorkstationRoutes } from '../src/workstation-routes.js';
const exec = promisify(execFile);

test('documented CLI journey uses authenticated HTTPS/AgentHub and publishes a stable source through subprocesses', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-cli-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const tls = loadTlsOptions({ CODECK_DATA_DIR: directory });
  const sessions = [{ name: 'fixture', createdAt: 101, status: 'done', agent: { id: 'thread', kind: 'qodercli' } }];
  const sends = [], creates = [];
  const backend = new EventEmitter();
  backend.openThread = async id => ({ thread: { id, turns: [{ id: 't1', status: 'completed', items: [{ type: 'agentMessage', text: '已验证结果' }] }] } });
  const hub = new AgentHub(new AgentRegistry({ qodercli: backend, agy: backend }, {
    sendTmuxMessage: async payload => { sends.push(payload); return { submissionStatus: 'submitted' }; },
  }));
  const app = express(); app.use(express.json({ limit: '20mb' }));
  const auth = (req, res, next) => { if (req.get('Authorization') !== 'Bearer fixture-secret') return res.sendStatus(401); req.auth = { owner: true }; next(); };
  app.get('/api/sessions', auth, (_req, res) => res.json({ sessions }));
  const db = new AlwaysOnStore(':memory:');
  t.after(() => db.close());
  mountWorkstationRoutes(app, { store: new WorkstationStore(db.db), ownerOnly: auth, sessions: async () => sessions,
    telegramChannels: () => [{ id: '17', username: 'fixture_bot', status: 'connected' }] });
  app.post('/api/sessions', auth, (req, res) => { creates.push(req.body); res.status(201).json({ ok: true }); });
  const checkpoints = await createCheckpoints(path.join(directory, 'checkpoints.json'));
  app.put('/api/sessions/:name/checkpoint', auth, async (req, res) => {
    const session = sessions.find(s => s.name === req.params.name);
    if (!session || session.agent.id !== req.body.threadId) return res.sendStatus(409);
    await checkpoints.set(session, req.body); res.json(checkpoints.get(session));
  });
  const tasks = await createConditionalTasks({ directory: path.join(directory, 'tasks'), idle: async () => true, send: async () => {} });
  app.put('/api/tasks/:id', auth, async (req, res) => res.json(await tasks.put(req.params.id, { ...req.body, provider: 'qodercli', threadId: 'thread' })));
  app.get('/api/tasks', auth, async (_req, res) => res.json({ tasks: await tasks.list() }));
  app.delete('/api/tasks/:id', auth, async (req, res) => { await tasks.remove(req.params.id); res.sendStatus(204); });
  const history = createHistorySearch({ directory: path.join(directory, 'history-index'), roots: [{ provider: 'qodercli', directory: path.join(directory, 'history-source') }] });
  t.after(() => history.close());
  mountHistoryRoutes(app, { history, ownerOnly: auth });
  const pages = createPageStore(path.join(directory, 'pages'));
  mountPublishedPages(app, { store: pages, apiAuth: auth, pageAuth: auth });
  const server = https.createServer(tls, app), wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (req.headers['sec-websocket-protocol'] !== `codeck.${Buffer.from('fixture-secret').toString('base64url')}`) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => hub.handleConnection(ws));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const socket of wss.clients) socket.terminate(); wss.close(); await new Promise(resolve => server.close(resolve)); });
  const tokenFile = path.join(directory, 'token'); await fs.writeFile(tokenFile, 'fixture-secret', { mode: 0o600 });
  const configFile = path.join(directory, 'client.json');
  await fs.writeFile(configFile, JSON.stringify({ url: `https://127.0.0.1:${server.address().port}`, tokenFile, caFile: path.join(directory, 'cert.pem') }));
  const env = { ...process.env, CODECK_CLIENT_CONFIG: configFile, CODECK_TOKEN: '', CODECK_URL: '', CODECK_CA_FILE: '' };
  const cli = async (...args) => JSON.parse((await exec(process.execPath, ['scripts/codeck.mjs', ...args, '--json'], { env })).stdout);
  assert.equal((await cli('session', 'list')).sessions[0].name, 'fixture');
  assert.equal((await cli('telegram', 'list')).channels[0].username, 'fixture_bot');
  assert.deepEqual((await cli('bot', 'list')).bots, []);
  const { bot } = await cli('bot', 'create', 'fixture_bot', '--session', 'fixture');
  assert.equal(bot.target.createdAt, 101);
  assert.equal((await cli('bot', 'create', 'fixture_bot', '--session', 'fixture')).bot.id, bot.id);
  await cli('bot', 'bind-telegram', bot.id, '--telegram', '@Fixture_Bot');
  assert.equal((await cli('bot', 'bind-telegram', bot.name, '--telegram', '17')).telegram.username, 'fixture_bot');
  assert.equal((await cli('bot', 'show', bot.name)).telegram.id, '17');
  await assert.rejects(cli('bot', 'unbind-telegram', bot.name, '--telegram', '@other'), /不匹配/);
  assert.equal((await cli('telegram', 'list')).channels[0].botId, bot.id);
  assert.equal((await cli('bot', 'unbind-telegram', bot.name, '--telegram', '17')).telegram, null);
  assert.equal((await cli('bot', 'show', bot.name)).telegram, null);
  assert.equal(sends.length, 0); assert.equal(creates.length, 0);
  assert.equal((await cli('session', 'read', 'fixture')).thread.turns[0].items[0].text, '已验证结果');
  const prompt = path.join(directory, 'prompt.txt'); await fs.writeFile(prompt, 'only this task\n$() is text');
  await cli('session', 'send', 'fixture', '--file', prompt);
  assert.equal(sends.length, 1); assert.equal(sends[0].text, 'only this task\n$() is text');
  for (const provider of ['codex', 'agy']) {
    await cli('session', 'create', `new-${provider}`, '--provider', provider, '--cwd', directory);
    assert.equal(creates.at(-1).client, provider);
    assert.equal(creates.at(-1).cwd, directory);
  }
  assert.equal(creates.length, 2);
  await fs.mkdir(path.join(directory, 'history-source'));
  await fs.writeFile(path.join(directory, 'history-source/thread.jsonl'), JSON.stringify({ type: 'assistant', sessionId: 'thread', message: { role: 'assistant', content: '可检索的历史结论' } }) + '\n');
  let search;
  for (let i = 0; i < 20; i++) { search = await cli('history', 'search', '历史结论'); if (!search.status.indexing) break; }
  assert.equal(search.results.length, 1);
  assert.equal((await cli('history', 'context', search.results[0].id)).threadId, 'thread');
  const note = path.join(directory, 'note.txt'); await fs.writeFile(note, '验证进行中');
  assert.equal((await cli('session', 'checkpoint', 'fixture', '--file', note)).text, '验证进行中');
  const record = path.join(directory, 'progress.json'); await fs.writeFile(record, JSON.stringify({ text: '回归中', progress: { goal: '修复', next: '部署' } }));
  assert.equal((await cli('session', 'checkpoint', 'fixture', '--record', record)).progress.next, '部署');
  sessions.push({ name: 'research', createdAt: 202, agent: { kind: 'agy', id: 'agy-thread' } });
  const agyThread = (await cli('session', 'read', 'research')).thread;
  assert.equal(agyThread.id, 'agy-thread');
  await fs.writeFile(record, JSON.stringify({ text: '需要选择', progress: { needsUser: '保留改动吗？', sourceTurnId: agyThread.turns[0].id } }));
  assert.equal((await cli('session', 'checkpoint', 'research', '--record', record)).progress.sourceTurnId, 't1');
  await assert.rejects(cli('session', 'send', 'research', '--file', prompt));
  assert.equal(sends.length, 1);
  await cli('session', 'send', 'research', '--file', prompt, '--allow-agy');
  assert.equal(sends.length, 2);
  assert.equal(sends[1].provider, 'agy');
  assert.equal(sends[1].text, 'only this task\n$() is text');
  sessions.push({ name: 'invest-new', createdAt: 303, agent: { kind: 'agy', id: null } });
  await assert.rejects(cli('session', 'send', 'invest-new', '--file', prompt));
  await cli('session', 'send', 'invest-new', '--file', prompt, '--allow-agy');
  assert.equal(sends.length, 3);
  assert.equal(sends[2].provider, 'agy');
  assert.equal(sends[2].threadId, 'tmux:agy:invest-new');
  assert.equal(sends[2].text, 'only this task\n$() is text');
  const taskFile = path.join(directory, 'task.json');
  await fs.writeFile(taskFile, JSON.stringify({ session: 'fixture', everyMinutes: 30, cwd: directory, check: ['/bin/true'], prompt: 'analyze' }));
  await cli('task', 'put', 'watch', '--file', taskFile);
  assert.equal((await cli('task', 'list')).tasks[0].session, 'fixture');
  await cli('task', 'remove', 'watch'); assert.equal((await cli('task', 'list')).tasks.length, 0);
  const file = path.join(directory, 'report.html'); await fs.writeFile(file, '<h1>report</h1>');
  const evidenceFile = path.join(directory, 'evidence.json'); await fs.writeFile(evidenceFile, JSON.stringify({ version: 'v1', summary: 'verified fixture', checks: [{ method: 'browser', result: 'passed' }], limitations: ['not real device'] }));
  const a = await cli('page', 'publish', file, '--title', '报告', '--source-key', '/project:report', '--session', 'fixture', '--revision', 'v1', '--evidence', evidenceFile);
  assert.equal(a.url, `/pages/${a.id}`);
  assert.equal((await pages.get(a.id)).evidence.version, 'v1');
  await fs.writeFile(file, '<h1>updated</h1>');
  const b = await cli('page', 'publish', file, '--title', '报告', '--source-key', '/project:report', '--revision', 'v2', '--layout', 'report');
  assert.equal(b.url, `/pages/${b.id}`);
  assert.match((await pages.get(b.id)).html, /<title>报告<\/title>/);
  assert.equal(a.id, b.id); assert.notEqual(a.contentHash, b.contentHash);
  assert.equal((await cli('page', 'list')).pages.length, 1);
  const shared = await cli('page', 'share', a.id); assert.match(shared.url, /^\/pages\/[^?]+\?share=/);
  assert.equal((await cli('page', 'revoke', a.id)).revoked, true);
});

test('CLI refuses ignored options, unavailable agents, and never resends after a lost acknowledgement', async t => {
  await assert.rejects(runCodeck(['bot', 'bind-telegram', 'review', '--telegram', '@review_bot'], {}, {
    request: async (_c, endpoint) => {
      assert.equal(endpoint, '/api/workstation/bots');
      return { bots: [{ id: '1', name: 'review' }, { id: '2', name: 'review' }] };
    },
  }), /同名 Bot/);
  await assert.rejects(loadClientConnection({ CODECK_URL: 'http://example.com', CODECK_TOKEN: 'secret' }), /HTTPS/);
  await assert.rejects(runCodeck(['session', 'create', 'x', '--file', 'ignored'], {}), /不支持/);
  await assert.rejects(runCodeck(['session', 'send', 'shell', '--file', 'anything'], {}, { request: async () => ({ sessions: [{ name: 'shell' }] }) }), /Shell/);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-cli-loss-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'prompt'); await fs.writeFile(file, 'task');
  let effects = 0;
  await assert.rejects(runCodeck(['session', 'send', 'work', '--file', file], {}, {
    request: async () => ({ sessions: [{ name: 'work', agent: { kind: 'codex', id: 'thread' } }] }),
    rpc: async () => { effects++; throw new Error('连接断开，操作结果待核实'); },
  }), /commandId: cli-.*未自动重发/);
  assert.equal(effects, 1);
});

test('unified CLI provides progressive domain help, routes consolidated subcommands, and proxies mission pack', async t => {
  // 1. Progressive help hides legacy sprawl behind `help legacy` while documenting all 8 canonical domains
  const mainHelp = formatCliHelp();
  for (const domain of ['session', 'blackboard', 'context', 'page', 'inbox', 'bot', 'mission', 'health']) {
    assert.match(mainHelp, new RegExp(`\\b${domain}\\b`));
  }
  assert.doesNotMatch(mainHelp, /codeck blueprint put/);
  assert.match(mainHelp, /codeck help legacy/);
  assert.match(formatCliHelp('legacy'), /codeck blueprint list/);
  assert.match(formatCliHelp('bb'), /codeck bb review/);
  assert.match(formatCliHelp('mission'), /codeck mission pack run/);

  // 2. Consolidated subcommands normalize cleanly onto canonical handlers without duplicating logic
  assert.deepEqual(normalizeCliArgv(['bb', 'list']), ['blackboard', 'list']);
  assert.deepEqual(normalizeCliArgv(['session', 'workfiles', 'list', 'dev']), ['workfiles', 'list', 'dev']);
  assert.deepEqual(normalizeCliArgv(['session', 'link', 'dev', '--repo', '/r', '--commit', 'abc']), ['history', 'link', 'dev', '--repo', '/r', '--commit', 'abc']);
  assert.deepEqual(normalizeCliArgv(['context', 'read', 'hit-1']), ['history', 'context', 'hit-1']);
  assert.deepEqual(normalizeCliArgv(['page', 'clipboard', 'list']), ['clipboard', 'list']);
  assert.deepEqual(normalizeCliArgv(['inbox', 'review', 'list']), ['review', 'list']);
  assert.deepEqual(normalizeCliArgv(['bot', 'telegram']), ['telegram', 'list']);
  assert.deepEqual(normalizeCliArgv(['mission', 'council', 'list']), ['council', 'list']);

  // Verify end-to-end runCodeck dispatch for consolidated routes
  const calls = [];
  const fakeReq = async (_c, endpoint, method = 'GET') => {
    calls.push(`${method} ${endpoint}`);
    return { ok: true };
  };
  await runCodeck(['bb', 'list'], {}, { request: fakeReq });
  await runCodeck(['page', 'clipboard', 'list'], {}, { request: fakeReq });
  await runCodeck(['bot', 'telegram'], {}, { request: fakeReq });
  await runCodeck(['inbox', 'review', 'list'], {}, { request: fakeReq });
  await runCodeck(['mission', 'council', 'list'], {}, { request: fakeReq });
  await runCodeck(['context', 'read', 'r1'], {}, { request: fakeReq });
  assert.deepEqual(calls, [
    'GET /api/blackboards',
    'GET /api/clipboards',
    'GET /api/workstation/telegram',
    'GET /api/nightly-reviews',
    'GET /api/council',
    'GET /api/history/context/r1',
  ]);

  // Verify page-producing CLI actions never hardcode connection.url LAN origin onto /pages/* paths.
  const conn = { url: 'https://192.168.1.16:3392' };
  const fakePageReq = async (_c, endpoint) => {
    if (endpoint === '/api/council') return { id: 'c1', page: { url: '/pages/source-c1' } };
    if (endpoint === '/api/missions') return { id: 'm1', page: { url: 'https://192.168.1.16:3392/pages/source-m1' } };
    if (endpoint.endsWith('/review')) return { blackboardId: 'bb1', page: { url: '/pages/source-r1' } };
    return { ok: true };
  };
  assert.equal((await runCodeck(['council', 'run', '--title', 't', '--prompt', 'p', '--publish'], conn, { request: fakePageReq })).page.url, '/pages/source-c1');
  assert.equal((await runCodeck(['mission', 'run', '--title', 't', '--prompt', 'p'], conn, { request: fakePageReq })).page.url, '/pages/source-m1');
  assert.equal((await runCodeck(['bb', 'review', 'bb1', '--publish'], conn, { request: fakePageReq })).page.url, '/pages/source-r1');

  // 3. Subprocess CLI progressive help & `codeck mission pack list` work cleanly without client.json
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-cli-packs-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODECK_DATA_DIR: dir, CODECK_CLIENT_CONFIG: path.join(dir, 'missing.json') };

  const helpOut = (await exec(process.execPath, ['scripts/codeck.mjs', 'session', '--help'], { env })).stdout;
  assert.match(helpOut, /codeck session workfiles/);
  const legacyOut = (await exec(process.execPath, ['scripts/codeck.mjs', 'help', 'legacy'], { env })).stdout;
  assert.match(legacyOut, /codeck timer list/);
  const packListOut = (await exec(process.execPath, ['scripts/codeck.mjs', 'mission', 'pack', 'list', '--json'], { env })).stdout;
  assert.deepEqual(JSON.parse(packListOut), { packs: [] });

  // 4. Verify CLI `page publish FILE.md --layout report` renders Markdown (not raw html) and mission/council pass extended timeoutMs
  const mdFile = path.join(dir, 'weekly.md');
  await fs.writeFile(mdFile, '# Weekly Report\n\nAll green.\n');
  const captured = [];
  const captureReq = async (_c, endpoint, method, body, opts) => {
    captured.push({ endpoint, method, body, opts });
    return { id: 'ok', url: '/pages/ok' };
  };
  await runCodeck(['page', 'publish', mdFile, '--title', '周报', '--layout', 'report', '--source-key', 'wk-1'], conn, { request: captureReq });
  assert.equal(captured[0].body.layout, 'markdown');
  assert.equal(captured[0].body.markdown, '# Weekly Report\n\nAll green.\n');
  assert.equal(captured[0].body.html, undefined);

  await runCodeck(['council', 'run', '--title', 't', '--prompt', 'p', '--timeout', '180'], conn, { request: captureReq });
  assert.ok(captured[1].opts?.timeoutMs >= 195_000);
  await runCodeck(['mission', 'run', '--title', 't', '--prompt', 'p', '--timeout', '240'], conn, { request: captureReq });
  assert.ok(captured[2].opts?.timeoutMs >= 240_000 * 2);

  // 5. Local Markdown image inlining blocks symlinks escaping baseDir, parent traversal, and absolute paths
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-cli-outside-'));
  t.after(() => fs.rm(outsideDir, { recursive: true, force: true }));
  const secretFile = path.join(outsideDir, 'secret.txt');
  await fs.writeFile(secretFile, 'TOP-SECRET-KEY-DO-NOT-LEAK');
  await fs.symlink(secretFile, path.join(dir, 'leak.svg'));

  const symlinkMd = path.join(dir, 'symlink.md');
  await fs.writeFile(symlinkMd, '![diagram](./leak.svg)\n');
  await assert.rejects(
    runCodeck(['page', 'publish', symlinkMd, '--title', 't', '--source-key', 'k1'], conn, { request: captureReq }),
    /符号链接越界|越界/,
  );

  const traversalMd = path.join(dir, 'traversal.md');
  await fs.writeFile(traversalMd, '![escape](../outside.png)\n');
  await assert.rejects(
    runCodeck(['page', 'publish', traversalMd, '--title', 't', '--source-key', 'k2'], conn, { request: captureReq }),
    /越界/,
  );

  const absMd = path.join(dir, 'abs.md');
  await fs.writeFile(absMd, `![abs](${path.join(outsideDir, 'img.png')})\n`);
  await assert.rejects(
    runCodeck(['page', 'publish', absMd, '--title', 't', '--source-key', 'k3'], conn, { request: captureReq }),
    /绝对路径/,
  );
});
