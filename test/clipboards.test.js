import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createClipboardStore, mountClipboardRoutes } from '../src/clipboards.js';
import { formatClientResult, runCodeck } from '../src/codeck-client.js';

test('multi-item system clipboard supports create, pin ordering, edit, delete, clear keepPinned, ownerOnly 403, and CLI', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-clipboards-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  let tick = 0;
  const store = createClipboardStore(path.join(root, 'clipboards.json'), {
    now: () => Date.UTC(2026, 11, 24, 12, 0, tick++),
  });

  const app = express();
  app.use(express.json({ limit: '512kb' }));
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountClipboardRoutes(app, { store, ownerOnly });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const req = (url, method = 'GET', body, owner = true) => fetch(base + url, {
    method,
    headers: {
      Authorization: owner ? 'Bearer owner' : 'Bearer share',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  // Share token blocked with 403 across all clipboard routes
  assert.equal((await req('/api/clipboards', 'GET', undefined, false)).status, 403);
  assert.equal((await req('/api/clipboards', 'POST', { content: 'secret' }, false)).status, 403);
  assert.equal((await req('/api/clipboards/clear', 'POST', {}, false)).status, 403);

  // Validation
  assert.equal((await req('/api/clipboards', 'POST', { content: '' })).status, 400);
  assert.equal((await req('/api/clipboards/not-valid', 'GET')).status, 400);

  // Create multiple clipboards (explicit title + auto-derived title)
  const c1 = await (await req('/api/clipboards', 'POST', { title: '常用命令', content: 'sudo systemctl restart codeck', pinned: true })).json();
  const c2 = await (await req('/api/clipboards', 'POST', { content: '第一行自动做标题\n第二行正文' })).json();
  const c3 = await (await req('/api/clipboards', 'POST', { title: '临时链接', content: 'https://example.com/report' })).json();

  assert.equal(c1.pinned, true);
  assert.equal(c2.title, '第一行自动做标题');

  // Ordering: pinned first, then newest updatedAt
  const listed = await (await req('/api/clipboards')).json();
  assert.deepEqual(listed.clipboards.map((c) => c.id), [c1.id, c3.id, c2.id]);

  // Edit content & title
  const updated = await (await req(`/api/clipboards/${c2.id}`, 'PATCH', { title: '更新后标题', content: '更新后的内容' })).json();
  assert.equal(updated.title, '更新后标题');
  assert.equal(updated.content, '更新后的内容');

  // Persist across store reload
  const reloaded = createClipboardStore(path.join(root, 'clipboards.json'));
  assert.equal((await reloaded.get(c2.id)).content, '更新后的内容');

  // Non-array ids must be rejected with 400 instead of silently clearing all clipboards
  assert.equal((await req('/api/clipboards/clear', 'POST', { ids: c1.id })).status, 400);
  assert.equal((await req('/api/clipboards/clear', 'POST', { ids: 123 })).status, 400);
  await assert.rejects(() => store.clear({ ids: c1.id }), /格式无效/);
  assert.equal((await (await req('/api/clipboards')).json()).clipboards.length, 3);

  // Clear unpinned preserves pinned c1
  const cleared = await (await req('/api/clipboards/clear', 'POST', { keepPinned: true })).json();
  assert.equal(cleared.deletedCount, 2);
  assert.equal(cleared.remainingCount, 1);
  assert.deepEqual((await (await req('/api/clipboards')).json()).clipboards.map((c) => c.id), [c1.id]);

  // CLI add / list / get / update / delete
  const cliAdd = await runCodeck(['clipboard', 'add', '--title', 'CLI 剪贴板', '--text', 'hello cli'], {}, {
    request: async (_c, endpoint, method, body) => (await req(endpoint, method || 'GET', body)).json(),
  });
  assert.match(formatClientResult(cliAdd), /CLI 剪贴板/);

  const cliList = await runCodeck(['clipboard', 'list'], {}, {
    request: async (_c, endpoint) => (await req(endpoint)).json(),
  });
  assert.match(formatClientResult(cliList), /常用命令/);
  assert.match(formatClientResult(cliList), /CLI 剪贴板/);

  const cliDel = await runCodeck(['clipboard', 'delete', cliAdd.id], {}, {
    request: async (_c, endpoint, method) => {
      const r = await req(endpoint, method);
      assert.equal(r.status, 204);
      return {};
    },
  });
  assert.match(formatClientResult(cliDel), /已删除剪贴板/);
});
