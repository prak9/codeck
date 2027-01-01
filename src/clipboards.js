import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_ITEMS = 200;
const MAX_TITLE_CHARS = 120;
const MAX_CONTENT_CHARS = 200_000;
export const MAX_CLIPBOARD_IMAGE_BYTES = 20 * 1024 * 1024;
const VALID_ID = /^clip-[a-z0-9-]+$/i;
const VALID_ASSET_NAME = /^img-[a-z0-9-]+\.(?:png|jpg|webp|gif)$/i;

const IMAGE_EXTENSIONS = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
]);

const IMAGE_SIGNATURES = [
  ['image/png', (buf) => buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['image/jpeg', (buf) => buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff],
  ['image/webp', (buf) => buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'],
  ['image/gif', (buf) => buf.length >= 6 && ['GIF87a', 'GIF89a'].includes(buf.subarray(0, 6).toString('ascii'))],
];

function clipError(status, message) {
  return Object.assign(new Error(message), { status });
}

function normalizeDeclaredMime(raw) {
  const mime = String(raw || '').split(';')[0].trim().toLowerCase();
  if (mime === 'image/jpg') return 'image/jpeg';
  return mime;
}

export function detectClipboardImageMime(buffer, declaredContentType = '') {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw clipError(400, '图片内容为空');
  }
  if (buffer.length > MAX_CLIPBOARD_IMAGE_BYTES) {
    throw clipError(413, '单张剪贴板图片不能超过 20 MiB');
  }
  const declared = normalizeDeclaredMime(declaredContentType);
  if (declared && declared !== 'application/octet-stream' && !IMAGE_EXTENSIONS.has(declared)) {
    throw clipError(415, '仅支持 PNG、JPEG、WebP 或 GIF 图片格式');
  }
  const matched = IMAGE_SIGNATURES.find(([, check]) => check(buffer));
  if (!matched) {
    throw clipError(declared && declared !== 'application/octet-stream' ? 400 : 415, '图片内容与格式不匹配，仅支持 PNG、JPEG、WebP 或 GIF');
  }
  const [detectedMime] = matched;
  if (declared && declared !== 'application/octet-stream' && declared !== detectedMime) {
    throw clipError(400, '图片内容与格式不匹配');
  }
  return detectedMime;
}

function deriveTitle(title, content, { fileName = '', hasImage = false } = {}) {
  const clean = typeof title === 'string' ? title.replace(/\s+/gu, ' ').trim() : '';
  if (clean) return clean.slice(0, MAX_TITLE_CHARS);
  const firstLine = String(content || '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine) {
    return firstLine.length > 48 ? `${firstLine.slice(0, 47)}…` : firstLine;
  }
  const cleanName = typeof fileName === 'string'
    ? path.basename(fileName).replace(/[\u0000-\u001f]+/gu, '').trim()
    : '';
  if (cleanName) return cleanName.slice(0, MAX_TITLE_CHARS);
  return hasImage ? '图片剪贴板' : '未命名剪贴板';
}

function decorateItem(item) {
  if (!item?.image?.fileName) return item;
  const version = item.image.id || item.image.fileName;
  return {
    ...item,
    image: {
      ...item.image,
      url: `/api/clipboards/${encodeURIComponent(item.id)}/image?v=${encodeURIComponent(version)}`,
    },
  };
}

function sortItems(items) {
  return [...items].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
}

function isContainedInRoot(rootPath, candidatePath) {
  const rel = path.relative(rootPath, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function readRawImageBody(req, maxBytes = MAX_CLIPBOARD_IMAGE_BYTES) {
  return new Promise((resolve, reject) => {
    if (req.headers?.['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
      if (!req.destroyed) req.pause();
      reject(Object.assign(clipError(415, '上传不支持压缩请求体'), { closeConnection: true }));
      return;
    }
    const declaredLen = Number(req.headers?.['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      if (!req.destroyed) req.pause();
      reject(Object.assign(clipError(413, '单张剪贴板图片不能超过 20 MiB'), { closeConnection: true }));
      return;
    }
    if (req.aborted || req.destroyed) {
      reject(clipError(400, '图片上传连接已中断'));
      return;
    }
    if (req.readableEnded) {
      resolve(Buffer.alloc(0));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('aborted', onAborted);
      req.removeListener('error', onError);
    };
    const fail = (err, { closeConnection = false } = {}) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (closeConnection) {
        err.closeConnection = true;
        if (!req.destroyed) req.pause();
      } else if (!req.destroyed) {
        req.resume();
      }
      reject(err);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        fail(clipError(413, '单张剪贴板图片不能超过 20 MiB'), { closeConnection: true });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, size));
    };
    const onAborted = () => fail(clipError(400, '图片上传连接已中断'));
    const onError = (err) => fail(err);
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('aborted', onAborted);
    req.once('error', onError);
  });
}

export function createClipboardStore(filePath, { now = () => Date.now(), assetsDir = null } = {}) {
  const assetRoot = path.resolve(assetsDir || path.join(path.dirname(filePath), 'clipboard-assets'));
  let queue = Promise.resolve();

  function serialized(fn) {
    const next = queue.catch(() => {}).then(fn);
    queue = next;
    return next;
  }

  async function readAll() {
    try {
      const raw = JSON.parse(await fs.readFile(filePath, 'utf8'));
      return Array.isArray(raw?.items) ? raw.items : [];
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  async function writeAll(items) {
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const temp = `${filePath}.${crypto.randomUUID()}.tmp`;
    const payload = JSON.stringify({ schemaVersion: 1, items }, null, 2);
    try {
      await fs.writeFile(temp, payload, { mode: 0o600, encoding: 'utf8' });
      await fs.rename(temp, filePath);
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {});
    }
  }

  async function writeAsset(buffer, mimeType) {
    const ext = IMAGE_EXTENSIONS.get(mimeType);
    if (!ext) throw clipError(415, '仅支持 PNG、JPEG、WebP 或 GIF 图片格式');
    await fs.mkdir(assetRoot, { recursive: true, mode: 0o700 });
    const realRoot = await fs.realpath(assetRoot);
    const assetId = `img-${crypto.randomUUID().slice(0, 12)}`;
    const fileName = `${assetId}${ext}`;
    const target = path.join(realRoot, fileName);
    if (!isContainedInRoot(realRoot, target)) {
      throw clipError(400, '非法的剪贴板图片路径');
    }
    const temp = path.join(realRoot, `.${assetId}-${crypto.randomUUID().slice(0, 8)}.tmp`);
    try {
      await fs.writeFile(temp, buffer, { mode: 0o600 });
      await fs.rename(temp, target);
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {});
    }
    return {
      id: assetId,
      fileName,
      mimeType,
      size: buffer.length,
    };
  }

  async function resolveSafeAssetPath(fileName) {
    if (typeof fileName !== 'string' || !VALID_ASSET_NAME.test(fileName)) {
      throw clipError(404, '剪贴板图片不存在');
    }
    let realRoot;
    try {
      realRoot = await fs.realpath(assetRoot);
    } catch (error) {
      if (error?.code === 'ENOENT') throw clipError(404, '剪贴板图片不存在');
      throw error;
    }
    const candidate = path.join(realRoot, fileName);
    if (!isContainedInRoot(realRoot, candidate)) {
      throw clipError(404, '剪贴板图片不存在');
    }
    let stat;
    try {
      stat = await fs.lstat(candidate);
    } catch (error) {
      if (error?.code === 'ENOENT') throw clipError(404, '剪贴板图片不存在');
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw clipError(404, '剪贴板图片不存在');
    }
    const realCandidate = await fs.realpath(candidate);
    if (!isContainedInRoot(realRoot, realCandidate)) {
      throw clipError(404, '剪贴板图片不存在');
    }
    return realCandidate;
  }

  async function deleteAsset(fileName) {
    if (typeof fileName !== 'string' || !VALID_ASSET_NAME.test(fileName)) return;
    try {
      const target = await resolveSafeAssetPath(fileName);
      await fs.rm(target, { force: true });
    } catch {
      // Best-effort orphan cleanup.
    }
  }

  async function list() {
    return sortItems(await readAll()).map(decorateItem);
  }

  async function get(id) {
    if (!VALID_ID.test(id || '')) throw clipError(400, '剪贴板 ID 格式无效');
    const items = await readAll();
    const found = items.find((item) => item.id === id);
    if (!found) throw clipError(404, '剪贴板条目不存在');
    return decorateItem(found);
  }

  async function readImage(id) {
    if (!VALID_ID.test(id || '')) throw clipError(400, '剪贴板 ID 格式无效');
    const items = await readAll();
    const found = items.find((item) => item.id === id);
    if (!found || !found.image?.fileName) throw clipError(404, '剪贴板图片不存在');
    const filePathOnDisk = await resolveSafeAssetPath(found.image.fileName);
    let buffer;
    try {
      buffer = await fs.readFile(filePathOnDisk);
    } catch (error) {
      if (error?.code === 'ENOENT') throw clipError(404, '剪贴板图片文件不存在');
      throw error;
    }
    const mimeType = detectClipboardImageMime(buffer, found.image.mimeType);
    const ext = IMAGE_EXTENSIONS.get(mimeType) || '.png';
    return {
      buffer,
      mimeType,
      downloadName: `${found.id}${ext}`,
      image: found.image,
    };
  }

  function create({ title = '', content, pinned = false } = {}) {
    return serialized(async () => {
      if (typeof content !== 'string' || !content.length) {
        throw clipError(400, '剪贴板内容不能为空');
      }
      if (content.length > MAX_CONTENT_CHARS) {
        throw clipError(400, `单条剪贴板内容不能超过 ${MAX_CONTENT_CHARS} 字符`);
      }
      if (title !== undefined && title !== null && typeof title !== 'string') {
        throw clipError(400, '剪贴板标题须为文本');
      }
      const items = await readAll();
      if (items.length >= MAX_ITEMS) {
        throw clipError(409, `剪贴板条目已达上限（${MAX_ITEMS} 条），请先清理旧条目`);
      }
      const stamp = new Date(now()).toISOString();
      const item = {
        id: `clip-${crypto.randomUUID().slice(0, 12)}`,
        title: deriveTitle(title, content),
        content,
        pinned: Boolean(pinned),
        createdAt: stamp,
        updatedAt: stamp,
      };
      items.push(item);
      await writeAll(items);
      return decorateItem(item);
    });
  }

  function createImage({ buffer, contentType = '', title = '', content = '', fileName = '', pinned = false } = {}) {
    let mimeType;
    try {
      mimeType = detectClipboardImageMime(buffer, contentType);
    } catch (error) {
      return Promise.reject(error);
    }
    return serialized(async () => {
      if (title !== undefined && title !== null && typeof title !== 'string') {
        throw clipError(400, '剪贴板标题须为文本');
      }
      const safeContent = content === undefined || content === null ? '' : content;
      if (typeof safeContent !== 'string') {
        throw clipError(400, '剪贴板内容须为文本');
      }
      if (safeContent.length > MAX_CONTENT_CHARS) {
        throw clipError(400, `单条剪贴板内容不能超过 ${MAX_CONTENT_CHARS} 字符`);
      }
      const items = await readAll();
      if (items.length >= MAX_ITEMS) {
        throw clipError(409, `剪贴板条目已达上限（${MAX_ITEMS} 条），请先清理旧条目`);
      }
      const image = await writeAsset(buffer, mimeType);
      const stamp = new Date(now()).toISOString();
      const item = {
        id: `clip-${crypto.randomUUID().slice(0, 12)}`,
        title: deriveTitle(title, safeContent, { fileName, hasImage: true }),
        content: safeContent,
        image,
        pinned: Boolean(pinned),
        createdAt: stamp,
        updatedAt: stamp,
      };
      items.push(item);
      try {
        await writeAll(items);
      } catch (error) {
        await deleteAsset(image.fileName);
        throw error;
      }
      return decorateItem(item);
    });
  }

  function setImage(id, { buffer, contentType = '', fileName = '', replaceContent = false } = {}) {
    if (!VALID_ID.test(id || '')) return Promise.reject(clipError(400, '剪贴板 ID 格式无效'));
    let mimeType;
    try {
      mimeType = detectClipboardImageMime(buffer, contentType);
    } catch (error) {
      return Promise.reject(error);
    }
    return serialized(async () => {
      const items = await readAll();
      const idx = items.findIndex((item) => item.id === id);
      if (idx === -1) throw clipError(404, '剪贴板条目不存在');
      const current = items[idx];
      const nextImage = await writeAsset(buffer, mimeType);
      const nextContent = replaceContent ? '' : (typeof current.content === 'string' ? current.content : '');
      const updated = {
        ...current,
        title: current.title || deriveTitle('', nextContent, { fileName, hasImage: true }),
        content: nextContent,
        image: nextImage,
        updatedAt: new Date(now()).toISOString(),
      };
      items[idx] = updated;
      try {
        await writeAll(items);
      } catch (error) {
        await deleteAsset(nextImage.fileName);
        throw error;
      }
      if (current.image?.fileName && current.image.fileName !== nextImage.fileName) {
        await deleteAsset(current.image.fileName);
      }
      return decorateItem(updated);
    });
  }

  function update(id, patch = {}) {
    return serialized(async () => {
      if (!VALID_ID.test(id || '')) throw clipError(400, '剪贴板 ID 格式无效');
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw clipError(400, '更新内容格式无效');
      }
      const hasChange = patch.title !== undefined
        || patch.content !== undefined
        || patch.pinned !== undefined
        || patch.removeImage === true;
      if (!hasChange) {
        throw clipError(400, '请提供要更新的标题、内容或置顶状态');
      }
      const items = await readAll();
      const idx = items.findIndex((item) => item.id === id);
      if (idx === -1) throw clipError(404, '剪贴板条目不存在');
      const current = items[idx];

      const removeImage = patch.removeImage === true;
      const nextImage = removeImage ? null : (current.image || null);
      let nextContent = typeof current.content === 'string' ? current.content : '';
      if (patch.content !== undefined) {
        if (typeof patch.content !== 'string') {
          throw clipError(400, '剪贴板内容须为文本');
        }
        if (patch.content.length > MAX_CONTENT_CHARS) {
          throw clipError(400, `单条剪贴板内容不能超过 ${MAX_CONTENT_CHARS} 字符`);
        }
        nextContent = patch.content;
      }
      if (!nextContent.length && !nextImage) {
        throw clipError(400, '剪贴板内容不能为空');
      }
      let nextTitle = current.title;
      if (patch.title !== undefined) {
        if (typeof patch.title !== 'string') throw clipError(400, '剪贴板标题须为文本');
        nextTitle = deriveTitle(patch.title, nextContent, { hasImage: Boolean(nextImage) });
      }
      const nextPinned = patch.pinned === undefined ? Boolean(current.pinned) : Boolean(patch.pinned);
      const updated = {
        ...current,
        title: nextTitle,
        content: nextContent,
        pinned: nextPinned,
        updatedAt: new Date(now()).toISOString(),
      };
      if (nextImage) updated.image = nextImage;
      else delete updated.image;

      items[idx] = updated;
      await writeAll(items);
      if (removeImage && current.image?.fileName) {
        await deleteAsset(current.image.fileName);
      }
      return decorateItem(updated);
    });
  }

  function remove(id) {
    return serialized(async () => {
      if (!VALID_ID.test(id || '')) throw clipError(400, '剪贴板 ID 格式无效');
      const items = await readAll();
      const target = items.find((item) => item.id === id);
      if (!target) throw clipError(404, '剪贴板条目不存在');
      const next = items.filter((item) => item.id !== id);
      await writeAll(next);
      if (target.image?.fileName) await deleteAsset(target.image.fileName);
      return { deleted: true, id };
    });
  }

  function clear({ ids = null, keepPinned = false } = {}) {
    return serialized(async () => {
      if (ids !== null && ids !== undefined && !Array.isArray(ids)) {
        throw clipError(400, '剪贴板 ID 列表格式无效');
      }
      const items = await readAll();
      let toDelete;
      if (Array.isArray(ids)) {
        if (!ids.length) throw clipError(400, '请提供要删除的剪贴板 ID 列表');
        const idSet = new Set();
        for (const id of ids) {
          if (!VALID_ID.test(id || '')) throw clipError(400, '剪贴板 ID 格式无效');
          idSet.add(id);
        }
        toDelete = items.filter((item) => idSet.has(item.id));
      } else {
        toDelete = keepPinned ? items.filter((item) => !item.pinned) : items;
      }
      const deleteSet = new Set(toDelete.map((item) => item.id));
      const remaining = items.filter((item) => !deleteSet.has(item.id));
      if (deleteSet.size > 0) {
        await writeAll(remaining);
        for (const item of toDelete) {
          if (item.image?.fileName) await deleteAsset(item.image.fileName);
        }
      }
      return {
        deletedCount: deleteSet.size,
        deletedIds: [...deleteSet],
        remainingCount: remaining.length,
      };
    });
  }

  return { list, get, readImage, create, createImage, setImage, update, remove, clear };
}

export function mountClipboardRoutes(app, { store, ownerOnly }) {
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

  const queryFlag = (value) => value === '1' || value === 'true';

  app.get('/api/clipboards', ownerOnly, noCache, run(async (_req, res) => {
    res.json({ clipboards: await store.list() });
  }));

  app.post('/api/clipboards/image', ownerOnly, noCache, run(async (req, res) => {
    req.setTimeout(180_000);
    const buffer = await readRawImageBody(req);
    const created = await store.createImage({
      buffer,
      contentType: req.headers['content-type'] || '',
      title: typeof req.query.title === 'string' ? req.query.title : '',
      content: typeof req.query.content === 'string' ? req.query.content : '',
      fileName: typeof req.query.name === 'string' ? req.query.name : '',
      pinned: queryFlag(req.query.pinned),
    });
    res.status(201).json(created);
  }));

  app.post('/api/clipboards/clear', ownerOnly, noCache, run(async (req, res) => {
    const body = req.body || {};
    if (body.ids !== undefined && body.ids !== null && !Array.isArray(body.ids)) {
      return res.status(400).json({ error: '剪贴板 ID 列表格式无效' });
    }
    res.json(await store.clear({
      ids: body.ids ?? null,
      keepPinned: Boolean(body.keepPinned),
    }));
  }));

  app.get('/api/clipboards/:id/image', ownerOnly, noCache, run(async (req, res) => {
    const { buffer, mimeType, downloadName } = await store.readImage(req.params.id);
    const disposition = queryFlag(req.query.download) ? 'attachment' : 'inline';
    res.set({
      'Content-Type': mimeType,
      'Content-Length': String(buffer.length),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': `${disposition}; filename="${downloadName}"`,
    });
    res.send(buffer);
  }));

  app.put('/api/clipboards/:id/image', ownerOnly, noCache, run(async (req, res) => {
    req.setTimeout(180_000);
    const buffer = await readRawImageBody(req);
    const updated = await store.setImage(req.params.id, {
      buffer,
      contentType: req.headers['content-type'] || '',
      fileName: typeof req.query.name === 'string' ? req.query.name : '',
      replaceContent: queryFlag(req.query.replaceContent),
    });
    res.json(updated);
  }));

  app.get('/api/clipboards/:id', ownerOnly, noCache, run(async (req, res) => {
    res.json(await store.get(req.params.id));
  }));

  app.post('/api/clipboards', ownerOnly, noCache, run(async (req, res) => {
    const body = req.body || {};
    const created = await store.create({
      title: body.title,
      content: body.content,
      pinned: Boolean(body.pinned),
    });
    res.status(201).json(created);
  }));

  app.patch('/api/clipboards/:id', ownerOnly, noCache, run(async (req, res) => {
    res.json(await store.update(req.params.id, req.body || {}));
  }));

  app.delete('/api/clipboards/:id', ownerOnly, noCache, run(async (req, res) => {
    await store.remove(req.params.id);
    res.sendStatus(204);
  }));
}
