import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MAX_ATTACHMENT_BYTES } from '../public/remote-attachments.js';

const EXTENSIONS = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
]);
const SIGNATURES = {
  'image/png': (content) => content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': (content) => content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff,
  'image/webp': (content) => content.subarray(0, 4).toString() === 'RIFF' && content.subarray(8, 12).toString() === 'WEBP',
  'image/gif': (content) => ['GIF87a', 'GIF89a'].includes(content.subarray(0, 6).toString()),
};

export const uploadRoot = path.join(os.homedir(), '.codeck', 'uploads');
export const UPLOAD_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const UPLOAD_CLEANUP_INTERVAL_MS = 60 * 60_000;

export async function cleanupExpiredUploads({
  root = uploadRoot,
  maxAgeMs = UPLOAD_RETENTION_MS,
  now = Date.now(),
} = {}) {
  const rootDir = path.resolve(root);
  const cutoff = now - maxAgeMs;
  const result = { removedFiles: 0, removedDirs: 0 };

  async function walk(directory) {
    let entries;
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return 0;
      throw error;
    }
    let removedInSubtree = 0;
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      let stat;
      try {
        stat = await fs.promises.lstat(fullPath);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        const childRemoved = await walk(fullPath);
        removedInSubtree += childRemoved;
        if (childRemoved > 0 || stat.mtimeMs < cutoff) {
          try {
            const remaining = await fs.promises.readdir(fullPath);
            if (!remaining.length) {
              await fs.promises.rmdir(fullPath);
              result.removedDirs += 1;
              removedInSubtree += 1;
            }
          } catch (error) {
            if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
          }
        }
        continue;
      }
      if (stat.isFile() && stat.mtimeMs < cutoff) {
        try {
          await fs.promises.unlink(fullPath);
          result.removedFiles += 1;
          removedInSubtree += 1;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    }
    return removedInSubtree;
  }

  await walk(rootDir);
  return result;
}

export function startUploadCleanup({
  root = uploadRoot,
  maxAgeMs = UPLOAD_RETENTION_MS,
  intervalMs = UPLOAD_CLEANUP_INTERVAL_MS,
  onError = (error) => console.error('Upload cleanup:', error.message),
} = {}) {
  let running = null;
  let stopped = false;
  const run = () => {
    if (stopped) return Promise.resolve({ removedFiles: 0, removedDirs: 0 });
    if (running) return running;
    running = cleanupExpiredUploads({ root, maxAgeMs })
      .catch((error) => {
        onError?.(error);
        return { removedFiles: 0, removedDirs: 0 };
      })
      .finally(() => { running = null; });
    return running;
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  return {
    run,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

// Stream to a private sibling first: failed/aborted uploads never replace a file.
export async function saveUploadStream(request, { fileName, relativePath, contentType, root = uploadRoot, maxBytes = MAX_ATTACHMENT_BYTES } = {}) {
  const tooLarge = () => Object.assign(new Error('单个文件不能超过 10 GiB'), { status: 413 });
  if (Number(request.headers?.['content-length']) > maxBytes) throw tooLarge();
  if (request.headers?.['content-encoding'] && request.headers['content-encoding'] !== 'identity') {
    throw Object.assign(new Error('上传不支持压缩请求体'), { status: 415 });
  }
  if (contentType && !EXTENSIONS.has(contentType)) throw new Error('仅支持 PNG、JPEG、WebP 或 GIF 图片格式');
  const target = contentType
    ? resolveUploadPath('', `${Date.now()}-${crypto.randomUUID()}${EXTENSIONS.get(contentType)}`, root)
    : resolveUploadPath(relativePath, fileName, root);
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
  const realRoot = await fs.promises.realpath(root);
  const existingAncestor = nearestExistingRealpath(path.dirname(target), '非法的上传路径');
  if (existingAncestor && !isContainedInRoot(realRoot, existingAncestor)) {
    throw new Error('非法的上传路径');
  }
  await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const realParent = await fs.promises.realpath(path.dirname(target));
  if (!isContainedInRoot(realRoot, realParent)) {
    throw new Error('非法的上传路径');
  }
  const canonicalTarget = path.join(realParent, path.basename(target));
  try {
    const existing = await fs.promises.lstat(canonicalTarget);
    if (existing.isSymbolicLink()) throw new Error('非法的上传路径');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temporary = path.join(realParent, `.upload-${crypto.randomUUID()}.part`);
  let size = 0, header = Buffer.alloc(0);
  const limiter = new Transform({ transform(chunk, _encoding, callback) {
    size += chunk.length;
    if (size > maxBytes) return callback(tooLarge());
    if (header.length < 12) header = Buffer.concat([header, chunk.subarray(0, 12 - header.length)]);
    callback(null, chunk);
  } });
  const abort = () => limiter.destroy(new Error('上传连接已中断'));
  const fail = error => limiter.destroy(error);
  request.once('aborted', abort);
  request.once('error', fail);
  try {
    // Do not put the HTTP request in pipeline: destroying it on a size error
    // would reset the socket before Express can return a useful 413 response.
    const saved = pipeline(limiter, fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    if (request.destroyed || request.aborted) abort();
    else request.pipe(limiter);
    await saved;
    if (contentType && !size) throw new Error('图片内容为空');
    if (contentType && !SIGNATURES[contentType](header)) throw new Error('图片内容与格式不匹配');
    await fs.promises.rename(temporary, canonicalTarget);
    return canonicalTarget;
  } finally {
    request.unpipe(limiter);
    request.removeListener('aborted', abort);
    request.removeListener('error', fail);
    if (!request.destroyed) request.resume();
    await fs.promises.rm(temporary, { force: true });
  }
}

export function sanitizePathSegment(raw) {
  const normalized = (raw || '').normalize('NFKC').replace(/\r?\n/g, '_');
  const cleaned = normalized
    .replace(/[<>:"|?*\\\/]/g, '_')
    .replace(/[\u0000-\u001f]/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'item';
  return cleaned;
}

export function resolveUploadPath(relativePath, fileName, root = uploadRoot) {
  const rootDir = path.resolve(root);
  const directoryParts = String(relativePath || '').split(/[\\/]+/).filter(Boolean).map(sanitizePathSegment);
  const safeFileName = sanitizePathSegment(fileName || 'upload');
  const target = path.resolve(rootDir, ...directoryParts, safeFileName);
  const relation = path.relative(rootDir, target);
  if (relation.startsWith('..') || path.isAbsolute(relation)) {
    throw new Error('非法的上传路径');
  }
  return target;
}

function isContainedInRoot(rootDir, targetPath) {
  const relation = path.relative(rootDir, targetPath);
  return relation !== '..' && !relation.startsWith(`..${path.sep}`) && !path.isAbsolute(relation);
}

function nearestExistingRealpath(targetPath, brokenSymlinkMessage = '非法的上传路径') {
  let cursor = targetPath;
  while (true) {
    let stat = null;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if (error.code === 'ELOOP') throw new Error(brokenSymlinkMessage);
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
    if (stat) {
      try {
        return fs.realpathSync(cursor);
      } catch (error) {
        if (stat.isSymbolicLink()) throw new Error(brokenSymlinkMessage);
        if (error.code !== 'ENOENT') throw error;
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

export function resolveDownloadPath(rawPath, root = uploadRoot) {
  const rootDir = path.resolve(root);
  const normalized = String(rawPath || '').trim().replace(/^~\//, `${os.homedir()}/`);
  if (!normalized) throw new Error('下载路径不能为空');
  const target = path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(rootDir, normalized);
  const rootExists = fs.existsSync(rootDir);
  const realRoot = rootExists ? fs.realpathSync(rootDir) : rootDir;
  if (!isContainedInRoot(rootDir, target) && !isContainedInRoot(realRoot, target)) {
    throw new Error('非法下载路径');
  }
  if (rootExists) {
    let targetLstat = null;
    try { targetLstat = fs.lstatSync(target); }
    catch (error) {
      if (error.code === 'ELOOP') throw new Error('非法下载路径');
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
    if (targetLstat) {
      let realTarget;
      try { realTarget = fs.realpathSync(target); }
      catch { throw new Error('非法下载路径'); }
      if (!isContainedInRoot(realRoot, realTarget)) throw new Error('非法下载路径');
      return realTarget;
    }
    const existingAncestor = nearestExistingRealpath(path.dirname(target), '非法下载路径');
    if (existingAncestor && !isContainedInRoot(realRoot, existingAncestor)) {
      throw new Error('非法下载路径');
    }
  }
  return target;
}

export function saveFileUpload(content, fileName, relativePath, root = uploadRoot) {
  if (!Buffer.isBuffer(content)) throw new Error('上传内容必须是二进制数据');
  const target = resolveUploadPath(relativePath, fileName, root);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const realRoot = fs.realpathSync(root);
  const existingAncestor = nearestExistingRealpath(path.dirname(target), '非法的上传路径');
  if (existingAncestor && !isContainedInRoot(realRoot, existingAncestor)) {
    throw new Error('非法的上传路径');
  }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const realParent = fs.realpathSync(path.dirname(target));
  if (!isContainedInRoot(realRoot, realParent)) {
    throw new Error('非法的上传路径');
  }
  const canonicalTarget = path.join(realParent, path.basename(target));
  let existing = null;
  try { existing = fs.lstatSync(canonicalTarget); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing?.isSymbolicLink()) throw new Error('非法的上传路径');
  const temporary = path.join(realParent, `.upload-${crypto.randomUUID()}.part`);
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, canonicalTarget);
    return canonicalTarget;
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch {}
  }
}

export function saveImageUpload(content, contentType, root = uploadRoot) {
  const extension = EXTENSIONS.get(contentType);
  if (!extension) throw new Error('仅支持 PNG、JPEG、WebP 或 GIF 图片格式');
  if (!Buffer.isBuffer(content) || !content.length) throw new Error('图片内容为空');
  if (!SIGNATURES[contentType](content)) throw new Error('图片内容与格式不匹配');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const target = path.join(root, `${Date.now()}-${crypto.randomUUID()}${extension}`);
  fs.writeFileSync(target, content, { mode: 0o600 });
  return target;
}
