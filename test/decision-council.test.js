import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createDecisionCouncil, mountDecisionCouncilRoutes, renderCouncilMarkdown } from '../src/decision-council.js';
import { createPageStore } from '../src/published-pages.js';
import { formatClientResult, runCodeck } from '../src/codeck-client.js';

test('decision council runs heterogeneous providers in parallel, reports failures transparently without silent fallback, and publishes a read-only Codeck Page', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-council-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const pageStore = createPageStore(path.join(root, 'pages'));
  const activeProviders = [];
  let maxConcurrency = 0;

  const council = createDecisionCouncil({
    directory: path.join(root, 'council'),
    pageStore,
    runner: async ({ provider, title }) => {
      activeProviders.push(provider);
      maxConcurrency = Math.max(maxConcurrency, activeProviders.length);
      await new Promise((resolve) => setTimeout(resolve, 15));
      activeProviders.splice(activeProviders.indexOf(provider), 1);
      if (provider === 'claude') {
        throw Object.assign(new Error('429 rate limited'), { code: 'RATE_LIMIT' });
      }
      return {
        output: `## ${provider} 独立建议\n\n针对「${title}」，建议采用显式契约 + 分阶段迁移。`,
        model: `${provider}-latest`,
      };
    },
  });

  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountDecisionCouncilRoutes(app, { ownerOnly, council });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Owner-only auth enforcement
  assert.equal((await fetch(`${base}/api/council`, { headers: { Authorization: 'Bearer share' } })).status, 403);
  assert.equal((await fetch(`${base}/api/council`, {
    method: 'POST',
    headers: { Authorization: 'Bearer share', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'x', prompt: 'y' }),
  })).status, 403);

  // Validation: fewer than 2 distinct providers rejected with 400
  const bad = await fetch(`${base}/api/council`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '单一引擎', prompt: '测试', providers: ['codex'] }),
  });
  assert.equal(bad.status, 400);

  // Run 3-provider parallel council with 1 simulated failure + publish to Pages
  const res = await fetch(`${base}/api/council`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '数据库迁移策略评审',
      prompt: '是否保持 node:sqlite 单机存储而不引入外部 Postgres？',
      providers: ['codex', 'claude', 'agy'],
      publish: true,
      folder: 'council',
    }),
  });
  assert.equal(res.status, 201);
  const record = await res.json();

  assert.ok(maxConcurrency >= 2, `expected parallel execution, observed maxConcurrency=${maxConcurrency}`);
  assert.deepEqual(record.requestedProviders, ['codex', 'claude', 'agy']);
  assert.deepEqual(record.realizedProviders, ['codex', 'agy']);
  assert.equal(record.completedCount, 2);
  assert.equal(record.failedCount, 1);

  const claudeSeat = record.seats.find((s) => s.requestedProvider === 'claude');
  assert.equal(claudeSeat.status, 'failed');
  assert.equal(claudeSeat.realizedProvider, null);
  assert.match(claudeSeat.error, /429/);

  assert.match(record.markdown, /未静默降级/);
  assert.match(record.markdown, /codex 独立建议/);
  assert.match(record.markdown, /agy 独立建议/);
  assert.ok(record.page?.id);
  const published = await pageStore.get(record.page.id);
  assert.match(published.title, /决策会诊：数据库迁移策略评审/);
  assert.equal(published.folder, 'council');

  // List & Show endpoints work and persist to disk
  const listRes = await (await fetch(`${base}/api/council`, { headers: { Authorization: 'Bearer owner' } })).json();
  assert.equal(listRes.councils.length, 1);
  assert.equal(listRes.councils[0].id, record.id);

  const showRes = await (await fetch(`${base}/api/council/${encodeURIComponent(record.id)}`, { headers: { Authorization: 'Bearer owner' } })).json();
  assert.equal(showRes.id, record.id);

  // CLI run / list / show formatting
  const cliOut = await runCodeck(['council', 'run', '--title', '测试会诊', '--prompt', '方案 A vs B', '--providers', 'codex,agy', '--publish'], { url: 'https://127.0.0.1:4310' }, {
    request: async (_c, endpoint, method, body) => {
      assert.equal(endpoint, '/api/council');
      assert.equal(method, 'POST');
      assert.deepEqual(body.providers, ['codex', 'agy']);
      assert.equal(body.publish, true);
      return record;
    },
  });
  assert.match(cliOut.page.url, /^\/pages\//);
  assert.match(formatClientResult(cliOut), /2\/3 完成/);
  assert.match(renderCouncilMarkdown(record), /盲区提示/);
});

test('decision council rejects invalid folder upfront, persists record when publish fails, and strips verbose CLI command dumps', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-council-guard-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  let runnerCalls = 0;
  const council = createDecisionCouncil({
    directory: path.join(root, 'council'),
    pageStore: {
      publish: async () => { throw new Error('disk quota exceeded'); },
    },
    runner: async ({ provider }) => {
      runnerCalls += 1;
      if (provider === 'claude') {
        throw Object.assign(
          new Error('Command failed: claude -p "SECRET_LONG_PROMPT_DO_NOT_LEAK"\nstderr details'),
          { stderr: '429 overloaded\nretry later', code: 1 },
        );
      }
      return { output: `## ${provider} 建议\n\n保持轻量。` };
    },
  });

  await assert.rejects(
    council.run({ title: '非法目录', prompt: '测试', providers: ['codex', 'claude'], publish: true, folder: '../escape' }),
    /文件夹名/,
  );
  assert.equal(runnerCalls, 0, 'invalid folder must fail before invoking any provider');

  const record = await council.run({
    title: '发布失败容错测试',
    prompt: '测试容错',
    providers: ['codex', 'claude'],
    publish: true,
    folder: 'council',
  });
  const saved = await council.get(record.id);
  assert.equal(saved.id, record.id);
  assert.match(saved.page.error, /disk quota exceeded/);
  const failedSeat = saved.seats.find((s) => s.requestedProvider === 'claude');
  assert.doesNotMatch(failedSeat.error, /SECRET_LONG_PROMPT_DO_NOT_LEAK/);
  assert.match(failedSeat.error, /429 overloaded/);

  // Codex council execution enforces --ephemeral -s read-only and uses execWithTimeout (stdin closed)
  const { getProviderAdapter } = await import('../src/provider-registry.js');
  const codexSpec = getProviderAdapter('codex').councilExecSpec('check', '/tmp');
  assert.ok(codexSpec.args.includes('--ephemeral'), 'codex councilExecSpec must pass --ephemeral');
  const sandboxIdx = codexSpec.args.indexOf('-s');
  assert.equal(codexSpec.args[sandboxIdx + 1], 'read-only', 'codex councilExecSpec must enforce -s read-only');
  const councilSrc = await fs.readFile(new URL('../src/decision-council.js', import.meta.url), 'utf8');
  assert.match(councilSrc, /execWithTimeout/);
  assert.match(councilSrc, /missionExecSpec\?\.\(prompt,\s*\{\s*cwd,\s*mode:\s*'readonly'\s*\}\)/);

  // Multi-line stderr tail extraction and maxBuffer non-timeout classification in Decision Council
  const errCouncil = createDecisionCouncil({
    directory: path.join(root, 'council-err'),
    runner: async ({ provider }) => {
      if (provider === 'codex') {
        const err = new Error('OpenAI Codex v0.104.0');
        err.stderr = 'OpenAI Codex v0.104.0\n--------\nworkdir: /tmp\nERROR: 429 Too Many Requests\n';
        err.code = 1;
        err.killed = false;
        throw err;
      }
      const ovf = new Error('claude maxBuffer length exceeded');
      ovf.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      ovf.killed = false;
      throw ovf;
    },
  });
  const errRecord = await errCouncil.run({
    title: '错误形态分类回归',
    prompt: '验证多行 stderr 与 maxBuffer',
    providers: ['codex', 'claude'],
    publish: false,
  });
  const codexSeat = errRecord.seats.find((s) => s.requestedProvider === 'codex');
  const claudeSeat = errRecord.seats.find((s) => s.requestedProvider === 'claude');
  assert.equal(codexSeat.status, 'failed');
  assert.match(codexSeat.error, /429 Too Many Requests/);
  assert.equal(claudeSeat.status, 'failed', 'maxBuffer overflow must NOT classify as timeout');
  assert.match(claudeSeat.error, /maxBuffer/);
});
