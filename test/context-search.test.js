import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { HistoryIndex } from '../src/history-index.js';
import { createHistorySearch } from '../src/history-search.js';
import { mountHistoryRoutes } from '../src/history-routes.js';
import { createBlackboardStore, mountBlackboardRoutes } from '../src/blackboards.js';
import { createPageStore } from '../src/published-pages.js';
import { createClipboardStore } from '../src/clipboards.js';
import { AlwaysOnStore } from '../src/always-on-store.js';
import { WorkstationStore } from '../src/workstation-store.js';
import { createBotSoulStore } from '../src/bot-soul.js';
import { createMemoryStore } from '../src/always-on-memory.js';
import { createContextHub, mountContextRoutes } from '../src/context-search.js';
import { formatClientResult, runCodeck } from '../src/codeck-client.js';

const exec = promisify(execFile);

test('HistoryIndex indexes AGY transcript.jsonl cleanly, ignores thinking/tools/transcript_full/scratch, and supports AGY commit links', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-agy-history-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const convId = '5feb0e33-4a74-4921-8821-01dbc54a3419';
  const logsDir = path.join(dir, 'brain', convId, '.system_generated', 'logs');
  const scratchDir = path.join(dir, 'brain', convId, 'scratch');
  await fs.mkdir(logsDir, { recursive: true });
  await fs.mkdir(scratchDir, { recursive: true });

  const agyLines = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-25T07:00:00Z',
      content: '<USER_REQUEST>\n如何优化 Codeck 上下文库检索？\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-25T07:00:05Z',
      thinking: 'PRIVATE_AGY_THINKING_SHOULD_NOT_BE_INDEXED',
      tool_calls: [{ name: 'read_file' }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-12-25T07:00:06Z',
      content: 'PRIVATE_TOOL_OUTPUT_SHOULD_NOT_BE_INDEXED',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-25T07:00:10Z',
      thinking: 'ANOTHER_HIDDEN_THOUGHT',
      content: '建议统一收敛为白盒上下文检索，并补齐 AGY 历史索引。',
    },
  ].map(JSON.stringify).join('\n') + '\n';

  await fs.writeFile(path.join(logsDir, 'transcript.jsonl'), agyLines);
  // Duplicate full transcript and scratch jsonl must both be ignored!
  await fs.writeFile(path.join(logsDir, 'transcript_full.jsonl'), agyLines);
  await fs.writeFile(path.join(scratchDir, 'transcript.jsonl'), JSON.stringify({
    type: 'PLANNER_RESPONSE',
    content: 'SCRATCH_NOISE_SHOULD_NOT_BE_INDEXED',
  }) + '\n');

  const index = new HistoryIndex(path.join(dir, 'index.sqlite'));
  t.after(() => index.close());
  await index.refresh([{ provider: 'agy', directory: path.join(dir, 'brain') }]);

  const userHit = index.search('上下文库检索', { provider: 'agy' });
  assert.equal(userHit.results.length, 1);
  assert.equal(userHit.results[0].provider, 'agy');
  assert.equal(userHit.results[0].threadId, convId);
  assert.equal(userHit.results[0].role, 'user');
  assert.doesNotMatch(userHit.results[0].excerpt, /USER_REQUEST|ADDITIONAL_METADATA/);

  const modelHit = index.search('白盒上下文检索', { provider: 'agy' });
  assert.equal(modelHit.results.length, 1);
  assert.equal(modelHit.results[0].role, 'assistant');
  assert.equal(index.search('PRIVATE_AGY_THINKING').results.length, 0);
  assert.equal(index.search('PRIVATE_TOOL_OUTPUT').results.length, 0);
  assert.equal(index.search('SCRATCH_NOISE').results.length, 0);

  const stats = index.stats();
  assert.equal(stats.filesByProvider.agy, 1);
  assert.equal(stats.totalChunks, 2);

  // Verify real git commit linking works for provider='agy' via worker
  const repoDir = path.join(dir, 'repo');
  await fs.mkdir(repoDir);
  await exec('git', ['init', repoDir]);
  await fs.writeFile(path.join(repoDir, 'README.md'), 'hello\n');
  await exec('git', ['-C', repoDir, 'add', '.']);
  await exec('git', ['-C', repoDir, '-c', 'user.name=t', '-c', 'user.email=t@e.invalid', 'commit', '-m', 'agy commit link']);
  const sha = (await exec('git', ['-C', repoDir, 'rev-parse', 'HEAD'])).stdout.trim();

  const hs = createHistorySearch({
    directory: path.join(dir, 'worker-index'),
    roots: [{ provider: 'agy', directory: path.join(dir, 'brain') }],
  });
  t.after(() => hs.close());
  let waited;
  for (let i = 0; i < 100; i += 1) {
    waited = await hs.search('白盒上下文检索', { provider: 'agy' });
    if (!waited.status.indexing) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(waited.results.length, 1);
  const linked = await hs.link({ provider: 'agy', threadId: convId, repo: repoDir, commit: sha.slice(0, 8) });
  assert.equal(linked.sha, sha);
  const ctx = await hs.context(waited.results[0].id);
  assert.equal(ctx.commits[0].subject, 'agy commit link');
});

test('Unified ContextHub searches across AGY history, Blackboard body+notes, Pages, Clipboards, and Bot SOUL + exposes whitebox overview', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-context-hub-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const repoDir = path.join(root, 'repo');
  await fs.mkdir(path.join(repoDir, 'docs'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'AGENTS.md'), '# 项目宪法\n\n核心原则：所有模块遵循量子护栏。\n');
  await fs.writeFile(path.join(repoDir, 'docs', 'design.md'), '# 架构说明\n\n第一行\n第二行提到量子护栏设计细节。\n');

  const agyLogs = path.join(root, 'agy-brain', 'conv-1234', '.system_generated', 'logs');
  await fs.mkdir(agyLogs, { recursive: true });
  await fs.writeFile(path.join(agyLogs, 'transcript.jsonl'), JSON.stringify({
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-25T07:10:00Z',
    content: '在 AGY 会话里也核实了量子护栏的边界条件。',
  }) + '\n');

  const historySearch = createHistorySearch({
    directory: path.join(root, 'hist-idx'),
    roots: [{ provider: 'agy', directory: path.join(root, 'agy-brain') }],
  });
  t.after(() => historySearch.close());
  for (let i = 0; i < 100; i += 1) {
    const res = await historySearch.search('量子护栏');
    if (!res.status.indexing) break;
    await new Promise((r) => setTimeout(r, 15));
  }

  const blackboardStore = createBlackboardStore(path.join(root, 'blackboards.json'));
  const bb = await blackboardStore.create({ name: 'CoreRepo', rootPath: repoDir });
  await blackboardStore.addNote(bb.id, { docPath: 'docs/design.md', text: '批注：量子护栏需要补充超时单测' });

  const pageStore = createPageStore(path.join(root, 'pages'));
  await pageStore.publish({
    title: '量子护栏评审报告',
    layout: 'markdown',
    markdown: '# 量子护栏评审报告\n\n通过全部门禁。',
    folder: 'reviews',
    source: { key: 'review:quantum-guard' },
  });

  const clipboardStore = createClipboardStore(path.join(root, 'clipboards.json'));
  await clipboardStore.create({ title: '量子护栏命令', content: 'node --test test/guard.test.js', pinned: true });

  const alwaysOn = new AlwaysOnStore(path.join(root, 'super-agent.db'));
  t.after(() => alwaysOn.close());
  const workstation = new WorkstationStore(alwaysOn.db);
  const botSoulStore = createBotSoulStore({ directory: path.join(root, 'bots'), workstation });
  const bot = workstation.createBot({
    name: 'guard-lead',
    purpose: '维护量子护栏规范',
    role: 'lead',
    target: { session: 'codeck', createdAt: 1000, provider: 'agy', threadId: 'conv-1234' },
  });
  await botSoulStore.syncFromBot(bot);

  const legacyMemoryStore = createMemoryStore({ directory: path.join(root, 'memory') });
  await legacyMemoryStore.ensureInitialized();

  const contextHub = createContextHub({
    historySearch,
    blackboardStore,
    pageStore,
    clipboardStore,
    botSoulStore,
    workstation,
    legacyMemoryStore,
  });

  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountHistoryRoutes(app, { history: historySearch, ownerOnly });
  mountBlackboardRoutes(app, { store: blackboardStore, ownerOnly });
  mountContextRoutes(app, { contextHub, ownerOnly });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const reqShim = async (_c, endpoint, method = 'GET', body) => {
    const res = await fetch(base + endpoint, {
      method,
      headers: {
        Authorization: 'Bearer owner',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = res.status === 204 ? {} : await res.json();
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  };

  // Owner auth guard
  assert.equal((await fetch(`${base}/api/context/search?q=量子护栏`)).status, 403);
  assert.equal((await fetch(`${base}/api/context/overview`)).status, 403);

  // Unified search hits ALL 5 whitebox stores in one call!
  const all = await runCodeck(['context', 'search', '量子护栏'], { url: base }, { request: reqShim });
  assert.ok(all.counts.blackboard >= 2, 'blackboard search hits both file body and sidecar note');
  assert.equal(all.counts.history, 1, 'history search hits AGY transcript');
  assert.equal(all.counts.page, 1, 'page search hits published page');
  assert.equal(all.counts.clipboard, 1, 'clipboard search hits pinned item');
  assert.equal(all.counts.soul, 1, 'soul search hits Bot SOUL.md');
  assert.match(formatClientResult(all), /全局上下文检索「量子护栏」/);

  // Scoped blackboard full-text search returns exact line numbers & snippets
  const bbSearch = await runCodeck(['blackboard', 'search', bb.id, '--text', '设计细节'], { url: base }, { request: reqShim });
  assert.equal(bbSearch.results.length, 1);
  assert.equal(bbSearch.results[0].docPath, 'docs/design.md');
  assert.equal(bbSearch.results[0].line, 4);
  assert.match(formatClientResult(bbSearch), /docs\/design\.md:L4/);

  // Overview summarizes all layers including frozen legacy memory status
  const ov = await runCodeck(['context', 'overview'], { url: base }, { request: reqShim });
  assert.equal(ov.architecture, 'whitebox-layered');
  assert.equal(ov.layers.blackboards.count, 1);
  assert.equal(ov.layers.history.filesByProvider.agy, 1);
  assert.equal(ov.layers.pages.count, 1);
  assert.equal(ov.layers.clipboards.pinnedCount, 1);
  assert.equal(ov.layers.botSouls.withSoul, 1);
  assert.equal(ov.layers.legacyMemory.status, 'frozen-compatibility');
  assert.equal(ov.layers.legacyMemory.customFiles, 0);
  assert.ok(ov.layers.legacyMemory.totalFiles >= 3, 'inspectLegacyMemory aggregates object file lists instead of silently failing');
  assert.equal(ov.layers.legacyMemory.directory, legacyMemoryStore.directory);
  assert.match(formatClientResult(ov), /Codeck 白盒上下文总览/);

  // UI wiring sanity
  const [histJs, histCss, wsJs] = await Promise.all([
    fs.readFile(path.resolve('public/history-search.js'), 'utf8'),
    fs.readFile(path.resolve('public/history-search.css'), 'utf8'),
    fs.readFile(path.resolve('public/workstation.js'), 'utf8'),
  ]);
  assert.match(histJs, /\/api\/context\/search/);
  assert.match(histJs, /data-scope="blackboard"/);
  assert.match(histJs, /value="agy"/);
  assert.match(histCss, /\.history-scope-tabs/);
  assert.match(wsJs, /\/search\?q=/);
});
