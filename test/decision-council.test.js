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
  assert.match(cliOut.page.url, /^https:\/\/127\.0\.0\.1:4310\/pages\//);
  assert.match(formatClientResult(cliOut), /2\/3 完成/);
  assert.match(renderCouncilMarkdown(record), /盲区提示/);
});
