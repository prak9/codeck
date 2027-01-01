import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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

test('system clipboard supports image paste/upload, strict validation, ownerOnly isolation, replace/remove, and orphan asset cleanup', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-clipboards-img-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const assetsDir = path.join(root, 'clipboard-assets');

  let tick = 0;
  const store = createClipboardStore(path.join(root, 'clipboards.json'), {
    now: () => Date.UTC(2027, 0, 1, 9, 0, tick++),
  });

  const app = express();
  app.use((req, res, next) => {
    if (
      (req.method === 'POST' && req.path === '/api/clipboards/image')
      || (req.method === 'PUT' && /^\/api\/clipboards\/[^/]+\/image$/u.test(req.path))
    ) return next();
    return express.json({ limit: '512kb' })(req, res, next);
  });
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountClipboardRoutes(app, { store, ownerOnly });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Valid minimal PNG, JPEG, WebP, GIF buffers
  const pngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const webpBuf = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 ')]);
  const gifBuf = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');

  const jsonReq = (url, method = 'GET', body, owner = true) => fetch(base + url, {
    method,
    headers: {
      Authorization: owner ? 'Bearer owner' : 'Bearer share',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const binReq = (url, method, buf, contentType, owner = true, extraHeaders = {}) => fetch(base + url, {
    method,
    headers: {
      Authorization: owner ? 'Bearer owner' : 'Bearer share',
      ...(contentType ? { 'Content-Type': contentType } : {}),
      ...extraHeaders,
    },
    body: buf,
  });

  // 1. ownerOnly 403 enforced on image endpoints
  assert.equal((await binReq('/api/clipboards/image', 'POST', pngBuf, 'image/png', false)).status, 403);

  // 2. Reject SVG (stored XSS vector), spoofed MIME mismatch, empty body, compressed body
  assert.equal((await binReq('/api/clipboards/image', 'POST', Buffer.from('<svg></svg>'), 'image/svg+xml')).status, 415);
  assert.equal((await binReq('/api/clipboards/image', 'POST', Buffer.from('not-a-png'), 'image/png')).status, 400);
  assert.equal((await binReq('/api/clipboards/image', 'POST', jpegBuf, 'image/png')).status, 400);
  assert.equal((await binReq('/api/clipboards/image', 'POST', Buffer.alloc(0), 'image/png')).status, 400);
  assert.equal((await binReq('/api/clipboards/image', 'POST', pngBuf, 'image/png', true, { 'Content-Encoding': 'gzip' })).status, 415);

  // 3. Create pinned PNG image clipboard (auto title from filename) + unpinned JPEG (via image/jpg alias) + WebP (via octet-stream sniff) + GIF
  const img1 = await (await binReq('/api/clipboards/image?name=shot-1.png&pinned=1', 'POST', pngBuf, 'image/png')).json();
  assert.equal(img1.title, 'shot-1.png');
  assert.equal(img1.pinned, true);
  assert.equal(img1.content, '');
  assert.equal(img1.image.mimeType, 'image/png');
  assert.equal(img1.image.size, pngBuf.length);
  assert.match(img1.image.url, new RegExp(`^/api/clipboards/${img1.id}/image\\?v=`));

  const img2 = await (await binReq('/api/clipboards/image?title=%E5%BE%85%E6%9B%BF%E6%8D%A2', 'POST', jpegBuf, 'image/jpg')).json();
  assert.equal(img2.title, '待替换');
  assert.equal(img2.image.mimeType, 'image/jpeg');

  const img3 = await (await binReq('/api/clipboards/image', 'POST', webpBuf, 'application/octet-stream')).json();
  assert.equal(img3.title, '图片剪贴板');
  assert.equal(img3.image.mimeType, 'image/webp');

  const img4 = await (await binReq('/api/clipboards/image', 'POST', gifBuf, 'image/gif')).json();
  assert.equal(img4.image.mimeType, 'image/gif');

  // 4. GET image enforces ownerOnly, strict security headers, and serves exact bytes
  assert.equal((await jsonReq(`/api/clipboards/${img1.id}/image`, 'GET', undefined, false)).status, 403);
  const imgRes = await jsonReq(img1.image.url, 'GET');
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(imgRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(imgRes.headers.get('cache-control'), 'private, no-store');
  assert.match(imgRes.headers.get('content-disposition'), /^inline; filename="clip-[a-z0-9-]+\.png"$/i);
  assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), pngBuf);

  const dlRes = await jsonReq(`/api/clipboards/${img1.id}/image?download=1`, 'GET');
  assert.match(dlRes.headers.get('content-disposition'), /^attachment; filename="clip-[a-z0-9-]+\.png"$/i);

  // 5. Add text caption to image clipboard, allow clearing caption while image exists, reject removeImage when caption empty
  const withNote = await (await jsonReq(`/api/clipboards/${img1.id}`, 'PATCH', { content: '报错截图备注' })).json();
  assert.equal(withNote.content, '报错截图备注');
  assert.equal(withNote.image.fileName, img1.image.fileName);

  const clearedNote = await (await jsonReq(`/api/clipboards/${img1.id}`, 'PATCH', { content: '' })).json();
  assert.equal(clearedNote.content, '');
  assert.equal(clearedNote.image.fileName, img1.image.fileName);

  assert.equal((await jsonReq(`/api/clipboards/${img1.id}`, 'PATCH', { removeImage: true })).status, 400);
  // Asset file still exists after rejected removeImage
  await fs.access(path.join(assetsDir, img1.image.fileName));

  // 6. Replace image via PUT (unlinks old asset file & replaceContent=1 clears prior text)
  await jsonReq(`/api/clipboards/${img2.id}`, 'PATCH', { content: '旧说明' });
  const oldImg2File = img2.image.fileName;
  const replaced = await (await binReq(`/api/clipboards/${img2.id}/image?replaceContent=1`, 'PUT', pngBuf, 'image/png')).json();
  assert.equal(replaced.content, '');
  assert.notEqual(replaced.image.fileName, oldImg2File);
  assert.equal(replaced.image.mimeType, 'image/png');
  await assert.rejects(() => fs.access(path.join(assetsDir, oldImg2File)), /ENOENT/);
  await fs.access(path.join(assetsDir, replaced.image.fileName));

  // 7. Convert image clipboard to text-only via removeImage + content unlinks asset file
  const img3File = img3.image.fileName;
  const toText = await (await jsonReq(`/api/clipboards/${img3.id}`, 'PATCH', { content: '改为纯文本', removeImage: true })).json();
  assert.equal(toText.image, undefined);
  assert.equal(toText.content, '改为纯文本');
  await assert.rejects(() => fs.access(path.join(assetsDir, img3File)), /ENOENT/);

  // 8. CLI formatting includes image indicator cleanly
  const listed = await (await jsonReq('/api/clipboards')).json();
  assert.match(formatClientResult(listed), /图片\(\d+KB\)/);

  // 9. Symlink escape protection on stored asset file
  const img4Path = path.join(assetsDir, img4.image.fileName);
  const outsideFile = path.join(root, 'outside.gif');
  await fs.writeFile(outsideFile, gifBuf);
  await fs.rm(img4Path);
  await fs.symlink(outsideFile, img4Path);
  assert.equal((await jsonReq(`/api/clipboards/${img4.id}/image`)).status, 404);
  await fs.rm(img4Path);
  await fs.writeFile(img4Path, gifBuf);

  // 10. Clear unpinned removes unpinned image assets while preserving pinned img1 asset
  const cleared = await (await jsonReq('/api/clipboards/clear', 'POST', { keepPinned: true })).json();
  assert.equal(cleared.deletedCount, 3);
  assert.equal(cleared.remainingCount, 1);
  await fs.access(path.join(assetsDir, img1.image.fileName));
  await assert.rejects(() => fs.access(path.join(assetsDir, replaced.image.fileName)), /ENOENT/);
  await assert.rejects(() => fs.access(path.join(assetsDir, img4.image.fileName)), /ENOENT/);

  // 11. Deleting pinned img1 removes its asset file too
  assert.equal((await jsonReq(`/api/clipboards/${img1.id}`, 'DELETE')).status, 204);
  await assert.rejects(() => fs.access(path.join(assetsDir, img1.image.fileName)), /ENOENT/);

  // 12. Oversized image (413) and compressed body (415) deterministically return Connection: close
  const bigDeclared = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: '/api/clipboards/image',
      method: 'POST',
      headers: {
        Authorization: 'Bearer owner',
        'Content-Type': 'image/png',
        'Content-Length': String(21 * 1024 * 1024),
      },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, body: raw }));
    });
    req.on('error', (err) => {
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE') return;
      reject(err);
    });
    req.write(pngBuf);
  });
  assert.equal(bigDeclared.status, 413);
  assert.equal(bigDeclared.connection, 'close');

  const gzipRes = await fetch(`${base}/api/clipboards/image`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer owner',
      'Content-Type': 'image/png',
      'Content-Encoding': 'gzip',
    },
    body: pngBuf,
  });
  assert.equal(gzipRes.status, 415);
  assert.equal(gzipRes.headers.get('connection'), 'close');

  // 13. Single-item CLI formatting includes image metadata for image-only items
  const imgOnly = await (await fetch(`${base}/api/clipboards/image`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'image/png' },
    body: pngBuf,
  })).json();
  assert.match(formatClientResult(imgOnly), /\[图片 · \d+KB · \/api\/clipboards\//);
  assert.equal((await jsonReq(`/api/clipboards/${imgOnly.id}`, 'DELETE')).status, 204);
});
