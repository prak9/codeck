import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
  createDriveStore,
  mountDriveRoutes,
  MAX_DRIVE_TEXT_PREVIEW_BYTES,
} from '../src/drive.js';

function createDriveApp(store) {
  const app = express();
  app.use((req, res, next) => {
    const normalizedPath = req.path.length > 1 ? req.path.replace(/\/+$/u, '') : req.path;
    if (req.method === 'POST' && normalizedPath === '/api/drive/upload') return next();
    return express.json({ limit: '512kb' })(req, res, next);
  });
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner'
    ? next()
    : res.status(403).json({ error: 'forbidden' }));
  mountDriveRoutes(app, { store, ownerOnly });
  return app;
}

test('Drive store and HTTP routes support folders, streaming uploads, dedupe/overwrite, preview, image raw, download, rename/move, delete, and security boundaries', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-drive-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const driveDir = path.join(root, 'drive');

  const store = createDriveStore(driveDir, { maxFileBytes: 512 * 1024 });
  const app = createDriveApp(store);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const req = (url, { method = 'GET', body, headers = {}, owner = true } = {}) => fetch(base + url, {
    method,
    headers: {
      ...(owner ? { Authorization: 'Bearer owner' } : { Authorization: 'Bearer share' }),
      ...headers,
    },
    ...(body !== undefined ? { body } : {}),
  });

  // 1. ownerOnly isolation across all 8 Drive routes
  for (const [method, url] of [
    ['GET', '/api/drive/list'],
    ['POST', '/api/drive/mkdir'],
    ['POST', '/api/drive/upload?name=a.txt'],
    ['GET', '/api/drive/preview?path=a.txt'],
    ['GET', '/api/drive/raw?path=a.png'],
    ['GET', '/api/drive/download?path=a.txt'],
    ['POST', '/api/drive/rename'],
    ['DELETE', '/api/drive/item?path=a.txt'],
  ]) {
    const res = await req(url, { method, owner: false });
    assert.equal(res.status, 403, `${method} ${url} must reject non-owner`);
  }

  // 2. Empty root list + Cache-Control
  const emptyRes = await req('/api/drive/list');
  assert.equal(emptyRes.status, 200);
  assert.equal(emptyRes.headers.get('cache-control'), 'private, no-store');
  const emptyBody = await emptyRes.json();
  assert.deepEqual(emptyBody.entries, []);
  assert.equal(emptyBody.dir, '');
  assert.deepEqual(emptyBody.breadcrumbs, [{ name: 'Drive', path: '' }]);
  assert.deepEqual(emptyBody.stats, { totalFiles: 0, totalDirs: 0, totalBytes: 0 });

  // 3. mkdir + duplicate conflict (409) + invalid name (400)
  const mkRes = await req('/api/drive/mkdir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir: '', name: '资料库' }),
  });
  assert.equal(mkRes.status, 201);
  const mkDir = await mkRes.json();
  assert.equal(mkDir.kind, 'dir');
  assert.equal(mkDir.path, '资料库');
  assert.ok(mkDir.absPath.endsWith('/资料库'));

  const dupMk = await req('/api/drive/mkdir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir: '', name: '资料库' }),
  });
  assert.equal(dupMk.status, 409);

  const badMk = await req('/api/drive/mkdir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir: '', name: '..' }),
  });
  assert.equal(badMk.status, 400);

  // Nested dir
  const subMk = await req('/api/drive/mkdir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir: '资料库', name: '2027' }),
  });
  assert.equal(subMk.status, 201);
  assert.equal((await subMk.json()).path, '资料库/2027');

  // 4. Streaming upload (text, auto-dedupe, overwrite, trailing slash bypass)
  const up1 = await req('/api/drive/upload?dir=' + encodeURIComponent('资料库/2027') + '&name=notes.md', {
    method: 'POST',
    headers: { 'Content-Type': 'text/markdown' },
    body: '# Q1 Summary\nLine 2\n',
  });
  assert.equal(up1.status, 201);
  const file1 = await up1.json();
  assert.equal(file1.name, 'notes.md');
  assert.equal(file1.path, '资料库/2027/notes.md');
  assert.equal(file1.previewKind, 'text');

  // Auto-dedupe on second upload with same name (also verifies trailing slash route bypass)
  const up2 = await req('/api/drive/upload/?dir=' + encodeURIComponent('资料库/2027') + '&name=notes.md', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"second":true}',
  });
  assert.equal(up2.status, 201);
  const file2 = await up2.json();
  assert.equal(file2.name, 'notes (2).md');

  // Concurrent uploads of same name never overwrite each other
  const [c1, c2] = await Promise.all([
    req('/api/drive/upload?name=race.txt', { method: 'POST', body: 'first-race' }),
    req('/api/drive/upload?name=race.txt', { method: 'POST', body: 'second-race' }),
  ]);
  assert.equal(c1.status, 201);
  assert.equal(c2.status, 201);
  const [r1, r2] = [await c1.json(), await c2.json()];
  assert.notEqual(r1.name, r2.name);

  // Overwrite=1 replaces existing file in place
  const upOverwrite = await req('/api/drive/upload?dir=' + encodeURIComponent('资料库/2027') + '&name=notes.md&overwrite=1', {
    method: 'POST',
    body: '# Updated Summary\n',
  });
  assert.equal(upOverwrite.status, 201);
  assert.equal((await upOverwrite.json()).name, 'notes.md');

  // Reject compressed body (415) and oversized body (413) with Connection: close
  const gzipRes = await req('/api/drive/upload?name=bad.txt', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip' },
    body: 'abc',
  });
  assert.equal(gzipRes.status, 415);
  assert.equal(gzipRes.headers.get('connection'), 'close');

  const bigRes = await req('/api/drive/upload?name=big.bin', {
    method: 'POST',
    body: Buffer.alloc(600 * 1024, 0x41),
  });
  assert.equal(bigRes.status, 413);
  assert.equal(bigRes.headers.get('connection'), 'close');

  // Reject UTF-8 >200 bytes filename and internal .drive-*.part reserved filename
  const longUtf8 = await req('/api/drive/mkdir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir: '', name: '中'.repeat(90) }),
  });
  assert.equal(longUtf8.status, 400);
  const reservedPart = await req('/api/drive/upload?name=.drive-spoof.part', {
    method: 'POST',
    body: 'hidden',
  });
  assert.equal(reservedPart.status, 400);

  // 5. Text preview + dotfiles + truncation + binary NUL rejection
  await req('/api/drive/upload?name=.gitignore', { method: 'POST', body: 'node_modules/\n' });
  const gitignorePrev = await req('/api/drive/preview?path=.gitignore');
  assert.equal(gitignorePrev.status, 200);
  assert.equal((await gitignorePrev.json()).text, 'node_modules/\n');
  const prevRes = await req('/api/drive/preview?path=' + encodeURIComponent('资料库/2027/notes.md'));
  assert.equal(prevRes.status, 200);
  const prevBody = await prevRes.json();
  assert.equal(prevBody.text, '# Updated Summary\n');
  assert.equal(prevBody.truncated, false);

  const bigTextRes = await req('/api/drive/upload?name=huge.log', {
    method: 'POST',
    body: 'a'.repeat(MAX_DRIVE_TEXT_PREVIEW_BYTES + 2048),
  });
  assert.equal(bigTextRes.status, 201);
  const bigPrev = await (await req('/api/drive/preview?path=huge.log')).json();
  assert.equal(bigPrev.truncated, true);
  assert.equal(bigPrev.text.length, MAX_DRIVE_TEXT_PREVIEW_BYTES);

  await req('/api/drive/upload?name=fake.txt', {
    method: 'POST',
    body: Buffer.from([0x68, 0x69, 0x00, 0x01]),
  });
  assert.equal((await req('/api/drive/preview?path=fake.txt')).status, 415);

  // 6. Image raw endpoint verifies magic bytes and sets strict headers; SVG/fake PNG rejected
  const pngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const imgUp = await req('/api/drive/upload?name=shot.png', {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: pngBuf,
  });
  assert.equal(imgUp.status, 201);
  const imgRaw = await req('/api/drive/raw?path=shot.png');
  assert.equal(imgRaw.status, 200);
  assert.equal(imgRaw.headers.get('content-type'), 'image/png');
  assert.equal(imgRaw.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(imgRaw.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.deepEqual(Buffer.from(await imgRaw.arrayBuffer()), pngBuf);

  await req('/api/drive/upload?name=xss.svg', {
    method: 'POST',
    body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  });
  assert.equal((await req('/api/drive/raw?path=xss.svg')).status, 415);

  // 7. Download streams attachment with RFC 5987 UTF-8 filename and nosniff
  const dlRes = await req('/api/drive/download?path=' + encodeURIComponent('资料库/2027/notes.md'));
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get('content-type'), 'application/octet-stream');
  assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
  assert.match(dlRes.headers.get('content-disposition') || '', /^attachment;/);
  assert.equal(await dlRes.text(), '# Updated Summary\n');

  // 8. Rename + move + no-op directory rename (200) + conflict (409) + self-move dir refusal (400)
  const renRes = await req('/api/drive/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: '资料库/2027/notes.md', newName: 'summary.md', targetDir: '资料库' }),
  });
  assert.equal(renRes.status, 200);
  const renamed = await renRes.json();
  assert.equal(renamed.path, '资料库/summary.md');

  const dirNoop = await req('/api/drive/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: '资料库', newName: '资料库' }),
  });
  assert.equal(dirNoop.status, 200);
  assert.equal((await dirNoop.json()).path, '资料库');

  const conflictRes = await req('/api/drive/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: '资料库/2027/notes (2).md', newName: 'summary.md', targetDir: '资料库' }),
  });
  assert.equal(conflictRes.status, 409);

  const selfMove = await req('/api/drive/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: '资料库', newName: '资料库', targetDir: '资料库/2027' }),
  });
  assert.equal(selfMove.status, 400);

  // 9. Path traversal, regular-file-as-directory ENOTDIR (404, never 500), and symlink escape protection
  assert.equal((await req('/api/drive/list?dir=..')).status, 400);
  assert.equal((await req('/api/drive/download?path=../../etc/passwd')).status, 400);
  assert.equal((await req('/api/drive/list?dir=' + encodeURIComponent('资料库/summary.md/sub'))).status, 404);
  assert.equal((await req('/api/drive/preview?path=' + encodeURIComponent('资料库/summary.md/sub'))).status, 404);
  const outsideFile = path.join(root, 'secret.txt');
  await fs.writeFile(outsideFile, 'top-secret');
  await fs.symlink(outsideFile, path.join(driveDir, 'escape.txt'));
  assert.equal((await req('/api/drive/download?path=escape.txt')).status, 403);
  assert.equal((await req('/api/drive/preview?path=escape.txt')).status, 403);
  // Symlinks are also omitted from directory listing
  const listRoot = await (await req('/api/drive/list')).json();
  assert.ok(!listRoot.entries.some(e => e.name === 'escape.txt'));
  assert.ok(listRoot.stats.totalFiles >= 5);
  assert.ok(listRoot.stats.totalDirs >= 2);

  // 10. Delete file & dir, refuse root deletion
  assert.equal((await req('/api/drive/item?path=', { method: 'DELETE' })).status, 400);
  const delFile = await req('/api/drive/item?path=shot.png', { method: 'DELETE' });
  assert.equal(delFile.status, 200);
  assert.equal((await req('/api/drive/raw?path=shot.png')).status, 404);

  const delDir = await req('/api/drive/item?path=' + encodeURIComponent('资料库'), { method: 'DELETE' });
  assert.equal(delDir.status, 200);
  assert.equal((await req('/api/drive/list?dir=' + encodeURIComponent('资料库'))).status, 404);
});
