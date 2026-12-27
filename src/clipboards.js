import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_ITEMS = 200;
const MAX_TITLE_CHARS = 120;
const MAX_CONTENT_CHARS = 200_000;
const VALID_ID = /^clip-[a-z0-9-]+$/i;

function clipError(status, message) {
  return Object.assign(new Error(message), { status });
}

function deriveTitle(title, content) {
  const clean = typeof title === 'string' ? title.replace(/\s+/gu, ' ').trim() : '';
  if (clean) return clean.slice(0, MAX_TITLE_CHARS);
  const firstLine = String(content || '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) || '未命名剪贴板';
  return firstLine.length > 48 ? `${firstLine.slice(0, 47)}…` : firstLine;
}

function sortItems(items) {
  return [...items].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
}

export function createClipboardStore(filePath, { now = () => Date.now() } = {}) {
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

  async function list() {
    return sortItems(await readAll());
  }

  async function get(id) {
    if (!VALID_ID.test(id || '')) throw clipError(400, '剪贴板 ID 格式无效');
    const items = await readAll();
    const found = items.find((item) => item.id === id);
    if (!found) throw clipError(404, '剪贴板条目不存在');
    return found;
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
      return item;
    });
  }

  function update(id, patch = {}) {
    return serialized(async () => {
      if (!VALID_ID.test(id || '')) throw clipError(400, '剪贴板 ID 格式无效');
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw clipError(400, '更新内容格式无效');
      }
      if (patch.title === undefined && patch.content === undefined && patch.pinned === undefined) {
        throw clipError(400, '请提供要更新的标题、内容或置顶状态');
      }
      const items = await readAll();
      const idx = items.findIndex((item) => item.id === id);
      if (idx === -1) throw clipError(404, '剪贴板条目不存在');
      const current = items[idx];

      let nextContent = current.content;
      if (patch.content !== undefined) {
        if (typeof patch.content !== 'string' || !patch.content.length) {
          throw clipError(400, '剪贴板内容不能为空');
        }
        if (patch.content.length > MAX_CONTENT_CHARS) {
          throw clipError(400, `单条剪贴板内容不能超过 ${MAX_CONTENT_CHARS} 字符`);
        }
        nextContent = patch.content;
      }
      let nextTitle = current.title;
      if (patch.title !== undefined) {
        if (typeof patch.title !== 'string') throw clipError(400, '剪贴板标题须为文本');
        nextTitle = deriveTitle(patch.title, nextContent);
      }
      const nextPinned = patch.pinned === undefined ? Boolean(current.pinned) : Boolean(patch.pinned);
      const updated = {
        ...current,
        title: nextTitle,
        content: nextContent,
        pinned: nextPinned,
        updatedAt: new Date(now()).toISOString(),
      };
      items[idx] = updated;
      await writeAll(items);
      return updated;
    });
  }

  function remove(id) {
    return serialized(async () => {
      if (!VALID_ID.test(id || '')) throw clipError(400, '剪贴板 ID 格式无效');
      const items = await readAll();
      const next = items.filter((item) => item.id !== id);
      if (next.length === items.length) throw clipError(404, '剪贴板条目不存在');
      await writeAll(next);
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
      if (deleteSet.size > 0) await writeAll(remaining);
      return {
        deletedCount: deleteSet.size,
        deletedIds: [...deleteSet],
        remainingCount: remaining.length,
      };
    });
  }

  return { list, get, create, update, remove, clear };
}

export function mountClipboardRoutes(app, { store, ownerOnly }) {
  const run = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch((error) => {
    if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message });
    next(error);
  });

  const noCache = (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  };

  app.get('/api/clipboards', ownerOnly, noCache, run(async (_req, res) => {
    res.json({ clipboards: await store.list() });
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
}
