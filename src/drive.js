import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { detectClipboardImageMime, MAX_CLIPBOARD_IMAGE_BYTES } from './clipboards.js';

export const MAX_DRIVE_FILE_BYTES = 500 * 1024 * 1024; // 500 MiB per file
export const MAX_DRIVE_TEXT_PREVIEW_BYTES = 256 * 1024; // 256 KiB preview cap
const MAX_ENTRIES_PER_DIR = 2000;
const MAX_PATH_DEPTH = 16;
const MAX_STATS_NODES = 10_000;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg',
  '.csv', '.tsv', '.log', '.xml', '.sql', '.sh', '.bash', '.zsh', '.fish',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.scss', '.less', '.html', '.htm',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.php', '.swift',
]);
const TEXT_BASENAMES = new Set([
  'dockerfile', 'makefile', 'readme', 'license', 'changelog', 'procfile', 'gemfile', 'rakefile',
  '.env.example', '.gitignore', '.dockerignore', '.editorconfig',
]);

function driveError(status, message) {
  return Object.assign(new Error(message), { status });
}

function isContainedOrSame(rootPath, candidatePath) {
  const rel = path.relative(rootPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isStrictlyContained(rootPath, candidatePath) {
  const rel = path.relative(rootPath, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function sanitizeDriveSegment(raw) {
  const cleaned = String(raw || '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/[<>:"|?*\\/]/gu, '_')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw driveError(400, '文件名或目录名无效');
  }
  if (/^\.drive-.*\.part$/iu.test(cleaned)) {
    throw driveError(400, '文件名使用了内部保留格式');
  }
  if (cleaned.length > 180 || Buffer.byteLength(cleaned, 'utf8') > 200) {
    throw driveError(400, '文件名或目录名过长（UTF-8 编码最多 200 字节）');
  }
  return cleaned;
}

export function normalizeDriveRelPath(raw = '', { allowEmpty = true } = {}) {
  const str = String(raw || '').trim();
  if (!str || str === '/' || str === '.') {
    if (allowEmpty) return '';
    throw driveError(400, '路径不能为空');
  }
  if (str.includes('\0') || str.includes('\\')) {
    throw driveError(400, '路径包含非法字符');
  }
  const parts = str.split('/').filter(Boolean);
  if (!parts.length) {
    if (allowEmpty) return '';
    throw driveError(400, '路径不能为空');
  }
  if (parts.length > MAX_PATH_DEPTH) {
    throw driveError(400, `目录层级过深（最多 ${MAX_PATH_DEPTH} 层）`);
  }
  for (const part of parts) {
    if (part === '.' || part === '..' || /[\u0000-\u001f\u007f]/u.test(part)) {
      throw driveError(400, '路径包含非法目录段');
    }
  }
  return parts.join('/');
}

function previewKindForName(name) {
  const lower = String(name || '').toLowerCase();
  const ext = path.extname(lower);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (TEXT_EXTS.has(ext) || TEXT_BASENAMES.has(lower)) return 'text';
  return 'none';
}

function safeDownloadFilename(name) {
  const base = path.basename(String(name || 'download')).replace(/[\r\n"\\]/gu, '_');
  const ascii = base.replace(/[^\x20-\x7e]/gu, '_') || 'download';
  return { ascii, utf8: encodeURIComponent(base) };
}

function splitNameAndExt(name) {
  const ext = path.extname(name);
  if (!ext || ext === name) return [name, ''];
  return [name.slice(0, -ext.length), ext];
}

export function createDriveStore(rootDir, { maxFileBytes = MAX_DRIVE_FILE_BYTES } = {}) {
  const resolvedRoot = path.resolve(rootDir);

  async function ensureRoot() {
    await fsp.mkdir(resolvedRoot, { recursive: true, mode: 0o700 });
    return fsp.realpath(resolvedRoot);
  }

  async function resolveExistingPath(relPath, { allowRoot = false } = {}) {
    const cleanRel = normalizeDriveRelPath(relPath, { allowEmpty: allowRoot });
    const realRoot = await ensureRoot();
    if (!cleanRel) return { realRoot, relPath: '', fullPath: realRoot, stat: await fsp.lstat(realRoot) };

    const segments = cleanRel.split('/');
    let current = realRoot;
    let lastStat = null;
    for (const seg of segments) {
      const next = path.join(current, seg);
      let stat;
      try {
        stat = await fsp.lstat(next);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw driveError(404, '文件或目录不存在');
        throw error;
      }
      if (stat.isSymbolicLink()) throw driveError(403, '安全策略禁止访问符号链接');
      let realNext;
      try {
        realNext = await fsp.realpath(next);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw driveError(404, '文件或目录不存在');
        throw error;
      }
      if (!isStrictlyContained(realRoot, realNext)) {
        throw driveError(403, '非法的路径访问');
      }
      current = realNext;
      lastStat = stat;
    }
    return { realRoot, relPath: cleanRel, fullPath: current, stat: lastStat };
  }

  async function resolveExistingDir(relDir = '') {
    const resolved = await resolveExistingPath(relDir, { allowRoot: true });
    if (!resolved.stat.isDirectory()) throw driveError(400, '目标不是目录');
    return resolved;
  }

  async function computeStats(realRoot) {
    let totalFiles = 0;
    let totalDirs = 0;
    let totalBytes = 0;
    let visited = 0;
    let truncated = false;
    const walk = async (dir, depth) => {
      if (depth > MAX_PATH_DEPTH || truncated) return;
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.drive-') && entry.name.endsWith('.part')) continue;
        visited += 1;
        if (visited > MAX_STATS_NODES) {
          truncated = true;
          return;
        }
        const full = path.join(dir, entry.name);
        let stat;
        try { stat = await fsp.lstat(full); } catch { continue; }
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          totalDirs += 1;
          await walk(full, depth + 1);
        } else if (stat.isFile()) {
          totalFiles += 1;
          totalBytes += stat.size;
        }
      }
    };
    await walk(realRoot, 0);
    return { totalFiles, totalDirs, totalBytes, ...(truncated ? { truncated: true } : {}) };
  }

  async function list(relDir = '') {
    const { realRoot, relPath, fullPath } = await resolveExistingDir(relDir);
    const rawEntries = await fsp.readdir(fullPath, { withFileTypes: true });
    const entries = [];
    for (const dirent of rawEntries) {
      if (dirent.name.startsWith('.drive-') && dirent.name.endsWith('.part')) continue;
      if (entries.length >= MAX_ENTRIES_PER_DIR) break;
      const childFull = path.join(fullPath, dirent.name);
      let stat;
      try { stat = await fsp.lstat(childFull); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      const kind = stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : null;
      if (!kind) continue;
      const childRel = relPath ? `${relPath}/${dirent.name}` : dirent.name;
      entries.push({
        name: dirent.name,
        path: childRel,
        absPath: childFull,
        kind,
        size: kind === 'file' ? stat.size : 0,
        previewKind: kind === 'file' ? previewKindForName(dirent.name) : 'none',
        updatedAt: stat.mtime.toISOString(),
      });
    }
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    const parts = relPath ? relPath.split('/') : [];
    const breadcrumbs = [{ name: 'Drive', path: '' }];
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      breadcrumbs.push({ name: part, path: acc });
    }
    const stats = await computeStats(realRoot);
    return { rootPath: realRoot, dir: relPath, breadcrumbs, entries, stats };
  }

  async function mkdir(relDir = '', name = '') {
    const { realRoot, relPath, fullPath } = await resolveExistingDir(relDir);
    const safeName = sanitizeDriveSegment(name);
    const depth = (relPath ? relPath.split('/').length : 0) + 1;
    if (depth > MAX_PATH_DEPTH) throw driveError(400, `目录层级过深（最多 ${MAX_PATH_DEPTH} 层）`);
    const target = path.join(fullPath, safeName);
    if (!isStrictlyContained(realRoot, target)) throw driveError(403, '非法的目录路径');
    try {
      await fsp.mkdir(target, { mode: 0o700 });
    } catch (error) {
      if (error?.code === 'EEXIST') throw driveError(409, `目录「${safeName}」已存在`);
      throw error;
    }
    const stat = await fsp.lstat(target);
    const childRel = relPath ? `${relPath}/${safeName}` : safeName;
    return {
      name: safeName,
      path: childRel,
      absPath: target,
      kind: 'dir',
      size: 0,
      previewKind: 'none',
      updatedAt: stat.mtime.toISOString(),
    };
  }

  async function commitUploadedTemp(temp, parentFull, realRoot, baseName, overwrite) {
    if (overwrite) {
      const target = path.join(parentFull, baseName);
      if (!isStrictlyContained(realRoot, target)) throw driveError(403, '非法的上传路径');
      try {
        const st = await fsp.lstat(target);
        if (st.isSymbolicLink() || st.isDirectory()) throw driveError(409, '同名目录或非法目标已存在');
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      await fsp.rename(temp, target);
      return { finalName: baseName, target };
    }

    const [stem, ext] = splitNameAndExt(baseName);
    const tryExclusiveLink = async (candidateName) => {
      const target = path.join(parentFull, candidateName);
      if (!isStrictlyContained(realRoot, target)) throw driveError(403, '非法的上传路径');
      try {
        await fsp.link(temp, target);
        return { finalName: candidateName, target };
      } catch (error) {
        if (error?.code === 'EEXIST') return null;
        if (error?.code === 'EXDEV' || error?.code === 'EPERM' || error?.code === 'ENOTSUP') {
          try {
            await fsp.lstat(target);
            return null;
          } catch (statErr) {
            if (statErr?.code !== 'ENOENT') throw statErr;
          }
          await fsp.rename(temp, target);
          return { finalName: candidateName, target };
        }
        throw error;
      }
    };

    for (let i = 1; i <= 500; i += 1) {
      const candidate = i === 1 ? baseName : `${stem} (${i})${ext}`;
      const placed = await tryExclusiveLink(candidate);
      if (placed) return placed;
    }
    for (let retry = 0; retry < 8; retry += 1) {
      const candidate = `${stem}-${crypto.randomUUID().slice(0, 6)}${ext}`;
      const placed = await tryExclusiveLink(candidate);
      if (placed) return placed;
    }
    throw driveError(409, '同名文件过多，请更换文件名重试');
  }

  async function uploadStream(req, { dir = '', fileName = 'upload', overwrite = false } = {}) {
    if (req.headers?.['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
      if (!req.destroyed) req.pause();
      throw Object.assign(driveError(415, '上传不支持压缩请求体'), { closeConnection: true });
    }
    const tooLarge = () => Object.assign(
      driveError(413, `单个文件不能超过 ${Math.round(maxFileBytes / (1024 * 1024))} MiB`),
      { closeConnection: true },
    );
    const declaredLen = Number(req.headers?.['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > maxFileBytes) {
      if (!req.destroyed) req.pause();
      throw tooLarge();
    }

    if (req.aborted || req.destroyed) {
      throw driveError(400, '上传连接已中断');
    }
    const { realRoot, relPath, fullPath } = await resolveExistingDir(dir);
    const depth = (relPath ? relPath.split('/').length : 0) + 1;
    if (depth > MAX_PATH_DEPTH) throw driveError(400, `目录层级过深（最多 ${MAX_PATH_DEPTH} 层）`);
    const safeName = sanitizeDriveSegment(fileName);

    const temp = path.join(fullPath, `.drive-${crypto.randomUUID()}.part`);
    let size = 0;
    let shouldClose = false;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        size += chunk.length;
        if (size > maxFileBytes) {
          shouldClose = true;
          return callback(tooLarge());
        }
        callback(null, chunk);
      },
    });
    const abort = () => limiter.destroy(driveError(400, '上传连接已中断'));
    const fail = (err) => limiter.destroy(err);
    req.once('aborted', abort);
    req.once('error', fail);
    try {
      if (req.readableEnded) {
        await fsp.writeFile(temp, Buffer.alloc(0), { flag: 'wx', mode: 0o600 });
      } else {
        const saved = pipeline(limiter, fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
        if (req.destroyed || req.aborted) abort();
        else req.pipe(limiter);
        await saved;
      }
      const { finalName, target } = await commitUploadedTemp(temp, fullPath, realRoot, safeName, overwrite);
      const stat = await fsp.lstat(target);
      const childRel = relPath ? `${relPath}/${finalName}` : finalName;
      return {
        name: finalName,
        path: childRel,
        absPath: target,
        kind: 'file',
        size: stat.size,
        previewKind: previewKindForName(finalName),
        updatedAt: stat.mtime.toISOString(),
      };
    } finally {
      req.unpipe(limiter);
      req.removeListener('aborted', abort);
      req.removeListener('error', fail);
      if (shouldClose) {
        if (!req.destroyed) req.pause();
      } else if (!req.destroyed) {
        req.resume();
      }
      await fsp.rm(temp, { force: true }).catch(() => {});
    }
  }

  async function readPreview(relPath) {
    const { relPath: cleanRel, fullPath, stat } = await resolveExistingPath(relPath);
    if (!stat.isFile()) throw driveError(400, '只能预览文件内容');
    const name = path.basename(fullPath);
    if (previewKindForName(name) !== 'text') {
      throw driveError(415, '该文件类型不支持文本预览，请直接下载');
    }
    let handle;
    try {
      handle = await fsp.open(fullPath, 'r');
    } catch (error) {
      if (error?.code === 'ENOENT') throw driveError(404, '文件或目录不存在');
      throw error;
    }
    try {
      const readLen = Math.min(stat.size, MAX_DRIVE_TEXT_PREVIEW_BYTES);
      const buf = Buffer.alloc(readLen);
      const { bytesRead } = await handle.read(buf, 0, readLen, 0);
      const slice = buf.subarray(0, bytesRead);
      if (slice.includes(0)) throw driveError(415, '检测到二进制内容，不支持文本预览，请直接下载');
      return {
        name,
        path: cleanRel,
        absPath: fullPath,
        size: stat.size,
        text: slice.toString('utf8'),
        truncated: stat.size > MAX_DRIVE_TEXT_PREVIEW_BYTES,
      };
    } finally {
      await handle.close();
    }
  }

  async function readImage(relPath) {
    const { fullPath, stat } = await resolveExistingPath(relPath);
    if (!stat.isFile()) throw driveError(400, '只能读取图片文件');
    if (stat.size === 0) throw driveError(400, '图片内容为空');
    if (stat.size > MAX_CLIPBOARD_IMAGE_BYTES) {
      throw driveError(413, '图片预览仅支持 20 MiB 以内的文件，请直接下载');
    }
    let buffer;
    try {
      buffer = await fsp.readFile(fullPath);
    } catch (error) {
      if (error?.code === 'ENOENT') throw driveError(404, '文件或目录不存在');
      throw error;
    }
    const mimeType = detectClipboardImageMime(buffer, 'application/octet-stream');
    return { buffer, mimeType, name: path.basename(fullPath) };
  }

  async function resolveDownload(relPath) {
    const { fullPath, stat } = await resolveExistingPath(relPath);
    if (!stat.isFile()) throw driveError(400, '只能下载文件');
    let handle;
    try {
      handle = await fsp.open(fullPath, 'r');
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw driveError(404, '文件或目录不存在');
      throw error;
    }
    try {
      const fstat = await handle.stat();
      if (!fstat.isFile()) throw driveError(400, '只能下载文件');
      return { handle, size: fstat.size, name: path.basename(fullPath) };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  async function measureSubtreeDepth(dirPath, limit = MAX_PATH_DEPTH) {
    let maxChild = 0;
    const walk = async (cur, depth) => {
      if (depth > maxChild) maxChild = depth;
      if (depth >= limit) return;
      let entries;
      try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const next = path.join(cur, entry.name);
        let st;
        try { st = await fsp.lstat(next); } catch { continue; }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) await walk(next, depth + 1);
        else if (depth + 1 > maxChild) maxChild = depth + 1;
      }
    };
    await walk(dirPath, 0);
    return maxChild;
  }

  async function rename(relPath, { newName = '', targetDir = undefined } = {}) {
    const source = await resolveExistingPath(relPath);
    const parentRel = path.posix.dirname(source.relPath);
    const destDirRel = targetDir === undefined
      ? (parentRel === '.' ? '' : parentRel)
      : normalizeDriveRelPath(targetDir, { allowEmpty: true });
    const destDir = await resolveExistingDir(destDirRel);
    const finalName = newName ? sanitizeDriveSegment(newName) : path.basename(source.fullPath);
    const baseDepth = (destDir.relPath ? destDir.relPath.split('/').length : 0) + 1;
    const extraDepth = source.stat.isDirectory() ? await measureSubtreeDepth(source.fullPath) : 0;
    if (baseDepth + extraDepth > MAX_PATH_DEPTH) {
      throw driveError(400, `目标目录层级过深（最多 ${MAX_PATH_DEPTH} 层）`);
    }
    const destFull = path.join(destDir.fullPath, finalName);
    if (!isStrictlyContained(source.realRoot, destFull)) {
      throw driveError(403, '非法的目标路径');
    }
    if (destFull === source.fullPath) {
      return {
        name: finalName,
        path: source.relPath,
        absPath: source.fullPath,
        kind: source.stat.isDirectory() ? 'dir' : 'file',
        size: source.stat.isFile() ? source.stat.size : 0,
        previewKind: source.stat.isFile() ? previewKindForName(finalName) : 'none',
        updatedAt: source.stat.mtime.toISOString(),
      };
    }
    if (source.stat.isDirectory() && isContainedOrSame(source.fullPath, destFull)) {
      throw driveError(400, '不能把目录移动到自身或其子目录下');
    }
    try {
      await fsp.lstat(destFull);
      throw driveError(409, `目标「${finalName}」已存在`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await fsp.rename(source.fullPath, destFull);
    const stat = await fsp.lstat(destFull);
    const nextRel = destDir.relPath ? `${destDir.relPath}/${finalName}` : finalName;
    return {
      name: finalName,
      path: nextRel,
      absPath: destFull,
      kind: stat.isDirectory() ? 'dir' : 'file',
      size: stat.isFile() ? stat.size : 0,
      previewKind: stat.isFile() ? previewKindForName(finalName) : 'none',
      updatedAt: stat.mtime.toISOString(),
    };
  }

  async function remove(relPath) {
    const target = await resolveExistingPath(relPath, { allowRoot: false });
    if (!isStrictlyContained(target.realRoot, target.fullPath)) {
      throw driveError(403, '禁止删除硬盘根目录');
    }
    await fsp.rm(target.fullPath, { recursive: true, force: true });
    return { deleted: true, path: target.relPath };
  }

  return { list, mkdir, uploadStream, readPreview, readImage, resolveDownload, rename, remove };
}

export function mountDriveRoutes(app, { store, ownerOnly }) {
  const run = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch((error) => {
    if (res.headersSent) return next(error);
    if (error.status >= 400 && error.status < 500) {
      if (error.closeConnection || error.status === 413 || error.status === 415) {
        res.set('Connection', 'close');
      }
      return res.status(error.status).json({ error: error.message });
    }
    next(error);
  });

  const noCache = (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  };

  app.get('/api/drive/list', ownerOnly, noCache, run(async (req, res) => {
    const dir = typeof req.query.dir === 'string' ? req.query.dir : '';
    res.json(await store.list(dir));
  }));

  app.post('/api/drive/mkdir', ownerOnly, noCache, run(async (req, res) => {
    const body = req.body || {};
    const created = await store.mkdir(
      typeof body.dir === 'string' ? body.dir : '',
      typeof body.name === 'string' ? body.name : '',
    );
    res.status(201).json(created);
  }));

  app.post('/api/drive/upload', ownerOnly, noCache, run(async (req, res) => {
    req.setTimeout(180_000);
    const dir = typeof req.query.dir === 'string' ? req.query.dir : '';
    const fileName = typeof req.query.name === 'string' && req.query.name.trim()
      ? req.query.name
      : (req.get('x-file-name') || 'upload');
    const overwrite = req.query.overwrite === '1' || req.query.overwrite === 'true';
    const created = await store.uploadStream(req, { dir, fileName, overwrite });
    res.status(201).json(created);
  }));

  app.get('/api/drive/preview', ownerOnly, noCache, run(async (req, res) => {
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    res.json(await store.readPreview(relPath));
  }));

  app.get('/api/drive/raw', ownerOnly, noCache, run(async (req, res) => {
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    const { buffer, mimeType, name } = await store.readImage(relPath);
    const { ascii, utf8 } = safeDownloadFilename(name);
    res.set({
      'Content-Type': mimeType,
      'Content-Length': String(buffer.length),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': `inline; filename="${ascii}"; filename*=UTF-8''${utf8}`,
    });
    res.send(buffer);
  }));

  app.get('/api/drive/download', ownerOnly, noCache, run(async (req, res) => {
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    const { handle, size, name } = await store.resolveDownload(relPath);
    let stream;
    try {
      const { ascii, utf8 } = safeDownloadFilename(name);
      res.set({
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(size),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`,
      });
      stream = handle.createReadStream();
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).json({ error: '文件读取失败' });
      else res.destroy();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }));

  app.post('/api/drive/rename', ownerOnly, noCache, run(async (req, res) => {
    const body = req.body || {};
    const updated = await store.rename(
      typeof body.path === 'string' ? body.path : '',
      {
        newName: typeof body.newName === 'string' ? body.newName : '',
        targetDir: typeof body.targetDir === 'string' ? body.targetDir : undefined,
      },
    );
    res.json(updated);
  }));

  app.delete('/api/drive/item', ownerOnly, noCache, run(async (req, res) => {
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    res.json(await store.remove(relPath));
  }));
}
