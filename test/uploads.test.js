import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  UPLOAD_RETENTION_MS,
  cleanupExpiredUploads,
  resolveDownloadPath,
  resolveUploadPath,
  sanitizePathSegment,
  saveFileUpload,
  saveImageUpload,
  saveUploadStream,
  startUploadCleanup,
} from '../src/uploads.js';

test('streaming upload accepts the limit and removes oversized/aborted partial files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-stream-upload-'));
  try {
    const target = await saveUploadStream(Readable.from([Buffer.alloc(8), Buffer.alloc(8)]), { root, fileName: 'data.bin', maxBytes: 16 });
    assert.equal(fs.statSync(target).size, 16);
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    await assert.rejects(saveUploadStream(Readable.from([Buffer.alloc(8), Buffer.alloc(9)]), { root, fileName: 'data.bin', maxBytes: 16 }), { status: 413 });
    const broken = Readable.from((async function* () { yield Buffer.alloc(4); throw new Error('connection lost'); })());
    await assert.rejects(saveUploadStream(broken, { root, fileName: 'data.bin' }), /connection lost/);
    assert.equal(fs.statSync(target).size, 16, 'failed upload preserves the previous complete file');
    assert.deepEqual(fs.readdirSync(root), ['data.bin']);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('streaming image signatures work across chunks and reject invalid images without residue', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-stream-image-'));
  try {
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const target = await saveUploadStream(Readable.from([...png].map(byte => Buffer.from([byte]))), { root, contentType: 'image/png' });
    assert.deepEqual(fs.readFileSync(target), png);
    for (const content of [Buffer.alloc(0), Buffer.from('not an image')]) {
      await assert.rejects(saveUploadStream(Readable.from([content]), { root, contentType: 'image/png' }), /图片内容/);
    }
    assert.equal(fs.readdirSync(root).length, 1);
    const request = Readable.from([]); request.headers = { 'content-length': String(10 * 1024 ** 3 + 1) };
    await assert.rejects(saveUploadStream(request, { root, fileName: 'large' }), { status: 413 });
    assert.equal(fs.readdirSync(root).length, 1);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('stores an authenticated image payload with a safe extension', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-upload-'));
  try {
    const content = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const target = saveImageUpload(content, 'image/png', root);
    assert.equal(path.extname(target), '.png');
    assert.deepEqual(fs.readFileSync(target), content);
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('stores arbitrary files with optional relative path', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-upload-'));
  try {
    const content = Buffer.from('hello file');
    const target = saveFileUpload(content, 'notes.txt', 'dir/sub', root);
    assert.equal(path.basename(target), 'notes.txt');
    assert.equal(fs.readFileSync(target).toString(), 'hello file');
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('sanitizes file path segments and blocks traversal', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-upload-'));
  try {
    const target = saveFileUpload(Buffer.from('safe'), 'a..\\..\\evil?.txt', '..\\windows\\..\\tmp', root);
    assert.equal(path.dirname(path.relative(root, target)).split(path.sep).includes('..'), false);
    assert.ok(target.includes('evil_.txt') || target.includes('a.._.._evil_.txt'));
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('path helpers sanitize and normalize segments', () => {
  assert.equal(sanitizePathSegment('a/b\\c:*?'), 'a_b_c___');
  assert.equal(resolveUploadPath('../outside/../', 'a.txt', '/tmp/root').includes('root'), true);
});

test('download path resolver keeps access inside upload root', () => {
  const root = `${os.homedir()}/.codeck/uploads`;
  assert.equal(resolveDownloadPath(`${root}/a.txt`, root), `${root}/a.txt`);
  assert.throws(() => resolveDownloadPath('/tmp/other/a.txt', root), /非法下载路径/);
  assert.equal(resolveDownloadPath('a.txt', root), `${root}/a.txt`);
  assert.equal(resolveDownloadPath('~/.codeck/uploads/b.txt', root), `${os.homedir()}/.codeck/uploads/b.txt`);
  assert.throws(() => resolveDownloadPath('../outside.txt', root), /非法下载路径/);
});

test('rejects empty and unsupported image payloads', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-upload-'));
  try {
    assert.throws(() => saveImageUpload(Buffer.alloc(0), 'image/png', root), /图片内容为空/);
    assert.throws(() => saveImageUpload(Buffer.from('svg'), 'image/svg+xml', root), /图片格式/);
    assert.throws(() => saveImageUpload(Buffer.from('not-png'), 'image/png', root), /内容与格式不匹配/);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('cleanupExpiredUploads removes files older than 7 days and prunes emptied subdirectories safely', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-upload-cleanup-'));
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-upload-external-'));
  try {
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);
    const expiredAt = new Date(now - UPLOAD_RETENTION_MS - 1_000);
    const boundaryAt = new Date(now - UPLOAD_RETENTION_MS);
    const freshAt = new Date(now - 60_000);

    const expiredTop = path.join(root, 'old.png');
    const expiredPart = path.join(root, '.upload-abandoned.part');
    const boundaryFile = path.join(root, 'boundary.png');
    const freshTop = path.join(root, 'fresh.png');
    const mixedDir = path.join(root, 'remote');
    const mixedOld = path.join(mixedDir, 'old-remote.png');
    const mixedFresh = path.join(mixedDir, 'fresh-remote.png');
    const expiredSubdir = path.join(root, 'workstation-old');
    const expiredNested = path.join(expiredSubdir, 'nested.png');
    const oldEmptyDir = path.join(root, 'empty-old');
    const freshEmptyDir = path.join(root, 'empty-fresh');
    const outsideFile = path.join(external, 'keep.txt');
    const symlinkPath = path.join(root, 'link-outside.txt');

    fs.mkdirSync(mixedDir);
    fs.mkdirSync(expiredSubdir);
    fs.mkdirSync(oldEmptyDir);
    fs.mkdirSync(freshEmptyDir);
    for (const file of [expiredTop, expiredPart, boundaryFile, freshTop, mixedOld, mixedFresh, expiredNested, outsideFile]) {
      fs.writeFileSync(file, 'x');
    }
    fs.symlinkSync(outsideFile, symlinkPath);

    for (const target of [expiredTop, expiredPart, mixedOld, expiredNested, oldEmptyDir, outsideFile]) {
      fs.utimesSync(target, expiredAt, expiredAt);
    }
    fs.utimesSync(boundaryFile, boundaryAt, boundaryAt);
    for (const target of [freshTop, mixedFresh, freshEmptyDir]) {
      fs.utimesSync(target, freshAt, freshAt);
    }

    const result = await cleanupExpiredUploads({ root, now });
    assert.deepEqual(result, { removedFiles: 4, removedDirs: 2 });
    assert.equal(fs.existsSync(expiredTop), false);
    assert.equal(fs.existsSync(expiredPart), false);
    assert.equal(fs.existsSync(mixedOld), false);
    assert.equal(fs.existsSync(expiredSubdir), false);
    assert.equal(fs.existsSync(oldEmptyDir), false);

    assert.equal(fs.existsSync(root), true);
    assert.equal(fs.existsSync(boundaryFile), true);
    assert.equal(fs.existsSync(freshTop), true);
    assert.equal(fs.existsSync(mixedFresh), true);
    assert.equal(fs.existsSync(freshEmptyDir), true);
    assert.equal(fs.existsSync(outsideFile), true);
    assert.equal(fs.lstatSync(symlinkPath).isSymbolicLink(), true);

    assert.deepEqual(await cleanupExpiredUploads({ root: path.join(root, 'missing'), now }), { removedFiles: 0, removedDirs: 0 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(external, { recursive: true, force: true });
  }
});

test('startUploadCleanup runs immediately on startup and stops cleanly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-upload-schedule-'));
  try {
    const expired = path.join(root, 'stale.png');
    fs.writeFileSync(expired, 'old');
    const oldTime = new Date(Date.now() - UPLOAD_RETENTION_MS - 60_000);
    fs.utimesSync(expired, oldTime, oldTime);

    const task = startUploadCleanup({ root, intervalMs: 60_000 });
    try {
      await task.run();
      assert.equal(fs.existsSync(expired), false);
    } finally {
      task.stop();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveDownloadPath and saveUploadStream block symlink escapes outside upload root', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-upload-symlink-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-upload-symlink-out-'));
  try {
    const secretFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(secretFile, 'top-secret');
    const linkFile = path.join(root, 'escape.txt');
    const linkDir = path.join(root, 'escape-dir');
    fs.symlinkSync(secretFile, linkFile);
    fs.symlinkSync(outside, linkDir);

    assert.throws(() => resolveDownloadPath(linkFile, root), /非法下载路径/);
    assert.throws(() => resolveDownloadPath(path.join(linkDir, 'secret.txt'), root), /非法下载路径/);
    await assert.rejects(
      saveUploadStream(Readable.from([Buffer.from('overwrite')]), { root, relativePath: 'escape-dir', fileName: 'pwn.txt' }),
      /非法的上传路径/,
    );
    await assert.rejects(
      saveUploadStream(Readable.from([Buffer.from('overwrite')]), { root, relativePath: 'escape-dir/nested/deep', fileName: 'pwn.txt' }),
      /非法的上传路径/,
    );
    assert.equal(fs.existsSync(path.join(outside, 'nested')), false, 'must not mkdir outside root through symlink');
    await assert.rejects(
      saveUploadStream(Readable.from([Buffer.from('overwrite')]), { root, fileName: 'escape.txt' }),
      /非法的上传路径/,
    );
    assert.throws(
      () => saveFileUpload(Buffer.from('overwrite'), 'pwn.txt', 'escape-dir/nested2', root),
      /非法的上传路径/,
    );
    assert.equal(fs.existsSync(path.join(outside, 'nested2')), false);
    assert.throws(
      () => saveFileUpload(Buffer.from('overwrite'), 'escape.txt', '', root),
      /非法的上传路径/,
    );
    // Dangling/broken symlink ancestor must also be rejected cleanly (not bypassed or 500 EEXIST)
    const danglingDir = path.join(root, 'dangling-dir');
    fs.symlinkSync(path.join(outside, 'does-not-exist'), danglingDir);
    assert.throws(() => resolveDownloadPath(path.join(danglingDir, 'sub', 'file.txt'), root), /非法下载路径/);
    await assert.rejects(
      saveUploadStream(Readable.from([Buffer.from('x')]), { root, relativePath: 'dangling-dir/sub', fileName: 'a.txt' }),
      /非法的上传路径/,
    );
    assert.throws(
      () => saveFileUpload(Buffer.from('x'), 'a.txt', 'dangling-dir/sub', root),
      /非法的上传路径/,
    );
    // File-target symlink ancestor (ENOTDIR) and cyclic symlink ancestor (ELOOP) must also reject cleanly (400, never 500)
    assert.throws(() => resolveDownloadPath(path.join(linkFile, 'sub', 'a.txt'), root), /非法下载路径/);
    await assert.rejects(
      saveUploadStream(Readable.from([Buffer.from('x')]), { root, relativePath: 'escape.txt/sub', fileName: 'a.txt' }),
      /非法的上传路径/,
    );
    assert.throws(
      () => saveFileUpload(Buffer.from('x'), 'a.txt', 'escape.txt/sub', root),
      /非法的上传路径/,
    );
    const loopA = path.join(root, 'loop-a');
    const loopB = path.join(root, 'loop-b');
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);
    assert.throws(() => resolveDownloadPath(path.join(loopA, 'sub', 'a.txt'), root), /非法下载路径/);
    await assert.rejects(
      saveUploadStream(Readable.from([Buffer.from('x')]), { root, relativePath: 'loop-a/sub', fileName: 'a.txt' }),
      /非法的上传路径/,
    );
    assert.throws(
      () => saveFileUpload(Buffer.from('x'), 'a.txt', 'loop-a/sub', root),
      /非法的上传路径/,
    );
    assert.equal(fs.readFileSync(secretFile, 'utf8'), 'top-secret');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('resolveDownloadPath accepts canonical paths returned by saveUploadStream when uploadRoot traverses a symlink', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-upload-symroot-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-upload-symout-'));
  try {
    const realState = path.join(base, 'real-state');
    const realUploads = path.join(realState, 'uploads');
    fs.mkdirSync(realUploads, { recursive: true });
    const symlinkState = path.join(base, 'dot-codeck');
    fs.symlinkSync(realState, symlinkState);
    const linkedUploadRoot = path.join(symlinkState, 'uploads');

    const savedPath = await saveUploadStream(Readable.from([Buffer.from('hello-symlink-root')]), {
      root: linkedUploadRoot,
      fileName: 'report.txt',
    });
    assert.ok(savedPath.startsWith(fs.realpathSync(realUploads)));
    const resolvedFromCanonical = resolveDownloadPath(savedPath, linkedUploadRoot);
    assert.equal(resolvedFromCanonical, savedPath);
    const resolvedFromAlias = resolveDownloadPath(path.join(linkedUploadRoot, 'report.txt'), linkedUploadRoot);
    assert.equal(resolvedFromAlias, savedPath);

    const secret = path.join(outside, 'secret.txt');
    fs.writeFileSync(secret, 'no-escape');
    fs.symlinkSync(secret, path.join(realUploads, 'escape.txt'));
    assert.throws(() => resolveDownloadPath(path.join(realUploads, 'escape.txt'), linkedUploadRoot), /非法下载路径/);
    assert.throws(() => resolveDownloadPath(secret, linkedUploadRoot), /非法下载路径/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
