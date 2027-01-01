const VALID_SCOPES = new Set(['all', 'history', 'blackboard', 'page', 'clipboard', 'soul']);

function ctxError(status, message) {
  return Object.assign(new Error(message), { status });
}

function parseQuery(raw) {
  const clean = String(raw || '').trim();
  if (!clean || clean.length > 200) throw ctxError(400, '搜索词需要 1–200 字');
  const phrase = clean.toLowerCase();
  const terms = [...new Set(phrase.split(/\s+/u).filter(Boolean))].slice(0, 8);
  return { clean, phrase, terms };
}

function matchAllTerms(text, terms, phrase) {
  const lower = String(text || '').toLowerCase();
  if (!lower || !terms.length) return null;
  let firstPos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx === -1) return null;
    if (firstPos === -1 || idx < firstPos) firstPos = idx;
  }
  const exactPos = phrase ? lower.indexOf(phrase) : -1;
  return { pos: exactPos >= 0 ? exactPos : firstPos, exact: exactPos >= 0 };
}

function makeExcerpt(raw, pos, queryLen) {
  const text = String(raw || '');
  const start = Math.max(0, pos - 90);
  const end = Math.min(text.length, pos + Math.max(queryLen, 20) + 180);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end).replace(/\s+/gu, ' ').trim()}${suffix}`;
}

function stripHtmlText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style[\s\S]*?<\/style>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function createContextHub({
  historySearch = null,
  blackboardStore = null,
  pageStore = null,
  clipboardStore = null,
  botSoulStore = null,
  workstation = null,
  legacyMemoryStore = null,
} = {}) {
  async function searchHistory(clean, { provider = '', limit = 20 } = {}) {
    if (!historySearch) return { hits: [], status: null };
    try {
      const res = await historySearch.search(clean, { provider, limit });
      const hits = (res.results || []).map((r, idx) => ({
        kind: 'history',
        id: r.id,
        provider: r.provider,
        threadId: r.threadId,
        cwd: r.cwd || '',
        role: r.role || '',
        title: `${r.provider} · ${String(r.threadId || '').slice(0, 18)}`,
        subtitle: `${r.role === 'user' ? '用户' : 'Agent'}${r.cwd ? ` · ${r.cwd}` : ''}`,
        excerpt: r.excerpt || '',
        at: r.at || '',
        score: Math.max(60, 100 - idx),
      }));
      return { hits, status: res.status || null };
    } catch (error) {
      return { hits: [], status: { error: error.message } };
    }
  }

  async function searchBlackboards(clean, { blackboardId = '', limit = 20 } = {}) {
    if (!blackboardStore) return [];
    try {
      const res = await blackboardStore.searchAll(clean, { blackboardId, limit });
      return (res.results || []).map((r) => ({
        kind: 'blackboard',
        subKind: r.subKind,
        id: r.subKind === 'note' ? `${r.blackboardId}:${r.noteId}` : `${r.blackboardId}:${r.docPath}`,
        blackboardId: r.blackboardId,
        blackboardName: r.blackboardName,
        docPath: r.docPath || '',
        absPath: r.absPath || '',
        noteId: r.noteId || null,
        noteKind: r.noteKind || null,
        provider: r.provider || null,
        line: r.line || 1,
        title: r.title,
        subtitle: `${r.blackboardName} · ${r.docPath || '全局'}${r.line ? `:${r.line}` : ''}`,
        excerpt: r.excerpt || '',
        at: r.updatedAt || '',
        url: r.viewUrl || '',
        score: r.score || 80,
      }));
    } catch {
      return [];
    }
  }

  async function searchPages({ clean, phrase, terms }, { limit = 15 } = {}) {
    if (!pageStore) return [];
    try {
      const list = await pageStore.list();
      const hits = [];
      for (const meta of list.slice(0, 150)) {
        const titleText = `${meta.title || ''} ${meta.folder || ''}`;
        const titleHit = matchAllTerms(titleText, terms, phrase);
        let bodyText = '';
        let bodyHit = null;
        try {
          const full = await pageStore.get(meta.id);
          bodyText = typeof full?.markdown === 'string' && full.markdown.trim()
            ? full.markdown
            : stripHtmlText(full?.html || '').slice(0, 40_000);
          bodyHit = matchAllTerms(bodyText, terms, phrase);
        } catch {}
        if (!titleHit && !bodyHit) continue;
        const excerpt = bodyHit
          ? makeExcerpt(bodyText, bodyHit.pos, clean.length)
          : bodyText.replace(/\s+/gu, ' ').trim().slice(0, 220);
        hits.push({
          kind: 'page',
          id: meta.id,
          folder: meta.folder || '',
          title: meta.title || meta.id,
          subtitle: meta.folder ? `Pages · ${meta.folder}` : 'Pages · 未归档',
          excerpt,
          at: meta.updatedAt || meta.createdAt || '',
          url: meta.url || `/pages/${encodeURIComponent(meta.id)}`,
          score: (titleHit?.exact ? 110 : titleHit ? 92 : 76) + (bodyHit?.exact ? 12 : 0),
        });
      }
      hits.sort((a, b) => (b.score - a.score) || String(b.at).localeCompare(String(a.at)));
      return hits.slice(0, limit);
    } catch {
      return [];
    }
  }

  async function searchClipboards({ clean, phrase, terms }, { limit = 15 } = {}) {
    if (!clipboardStore) return [];
    try {
      const items = await clipboardStore.list();
      const hits = [];
      for (const item of items) {
        const titleHit = matchAllTerms(item.title || '', terms, phrase);
        const bodyHit = matchAllTerms(item.content || '', terms, phrase);
        if (!titleHit && !bodyHit) continue;
        const excerpt = bodyHit
          ? makeExcerpt(item.content || '', bodyHit.pos, clean.length)
          : String(item.content || '').replace(/\s+/gu, ' ').trim().slice(0, 220);
        const imgTag = item.image ? ` · 图片(${Math.max(1, Math.round((item.image.size || 0) / 1024))}KB)` : '';
        const textLen = (item.content || '').length;
        const sizeLabel = textLen > 0 ? ` · ${textLen} 字` : (item.image ? '' : ' · 0 字');
        hits.push({
          kind: 'clipboard',
          id: item.id,
          pinned: Boolean(item.pinned),
          title: item.title || '未命名剪贴板',
          subtitle: `系统剪贴板${item.pinned ? ' · ★置顶' : ''}${imgTag}${sizeLabel}`,
          excerpt: excerpt || (item.image ? '[图片剪贴板]' : ''),
          content: item.content || '',
          at: item.updatedAt || item.createdAt || '',
          score: (titleHit?.exact ? 105 : titleHit ? 88 : 74) + (item.pinned ? 8 : 0),
        });
      }
      hits.sort((a, b) => (b.score - a.score) || String(b.at).localeCompare(String(a.at)));
      return hits.slice(0, limit);
    } catch {
      return [];
    }
  }

  async function searchSouls({ clean, phrase, terms }, { limit = 10 } = {}) {
    if (!botSoulStore || !workstation) return [];
    try {
      const bots = workstation.listBots ? workstation.listBots() : [];
      const hits = [];
      for (const bot of bots) {
        const soul = await botSoulStore.read(bot.id).catch(() => null);
        const content = soul?.content || '';
        const nameHit = matchAllTerms(`${bot.name || ''} ${bot.purpose || ''}`, terms, phrase);
        const bodyHit = matchAllTerms(content, terms, phrase);
        if (!nameHit && !bodyHit) continue;
        const excerpt = bodyHit
          ? makeExcerpt(content, bodyHit.pos, clean.length)
          : String(content || bot.purpose || '').replace(/\s+/gu, ' ').trim().slice(0, 220);
        hits.push({
          kind: 'soul',
          id: `soul:${bot.id}`,
          botId: bot.id,
          botName: bot.name,
          role: bot.role || 'worker',
          title: `${bot.name} · SOUL.md`,
          subtitle: `Bot 角色 ${bot.role || 'worker'} · 主会话 ${bot.target?.session || '-'}`,
          excerpt,
          content: content.slice(0, 4000),
          at: soul?.updatedAt || '',
          score: (nameHit?.exact ? 102 : nameHit ? 86 : 75) + (bodyHit?.exact ? 10 : 0),
        });
      }
      hits.sort((a, b) => (b.score - a.score) || String(b.at).localeCompare(String(a.at)));
      return hits.slice(0, limit);
    } catch {
      return [];
    }
  }

  async function search(query, {
    scope = 'all',
    provider = '',
    blackboardId = '',
    limit = 30,
  } = {}) {
    const parsed = parseQuery(query);
    const cleanScope = String(scope || 'all').trim().toLowerCase();
    if (!VALID_SCOPES.has(cleanScope)) {
      throw ctxError(400, `不支持的检索范围：${cleanScope}`);
    }
    const cap = Math.min(100, Math.max(1, Number(limit) || 30));
    const perLimit = cleanScope === 'all' ? Math.max(8, Math.ceil(cap * 0.6)) : cap;

    const want = (name) => cleanScope === 'all' || cleanScope === name;
    const [hist, bbHits, pageHits, clipHits, soulHits] = await Promise.all([
      want('history') ? searchHistory(parsed.clean, { provider, limit: perLimit }) : Promise.resolve({ hits: [], status: null }),
      want('blackboard') ? searchBlackboards(parsed.clean, { blackboardId, limit: perLimit }) : Promise.resolve([]),
      want('page') ? searchPages(parsed, { limit: perLimit }) : Promise.resolve([]),
      want('clipboard') ? searchClipboards(parsed, { limit: perLimit }) : Promise.resolve([]),
      want('soul') ? searchSouls(parsed, { limit: perLimit }) : Promise.resolve([]),
    ]);

    const merged = [...bbHits, ...hist.hits, ...pageHits, ...clipHits, ...soulHits];
    merged.sort((a, b) => (b.score - a.score) || String(b.at || '').localeCompare(String(a.at || '')));

    return {
      query: parsed.clean,
      scope: cleanScope,
      total: merged.length,
      counts: {
        history: hist.hits.length,
        blackboard: bbHits.length,
        page: pageHits.length,
        clipboard: clipHits.length,
        soul: soulHits.length,
      },
      historyStatus: hist.status,
      results: merged.slice(0, cap),
    };
  }

  async function inspectLegacyMemory() {
    if (!legacyMemoryStore) return { status: 'absent', customFiles: 0 };
    try {
      const listed = await legacyMemoryStore.listFiles();
      const files = Array.isArray(listed)
        ? listed
        : [
          ...(listed?.baseline || []),
          ...(listed?.notes || []),
          ...(listed?.progress || []),
          ...(listed?.archive || []),
          ...(listed?.blueprints || []),
        ];
      const custom = files.filter((f) => !['instructions.md', 'index.md', 'reported.md'].includes(f?.path));
      return {
        status: 'frozen-compatibility',
        directory: legacyMemoryStore.directory,
        totalFiles: files.length,
        customFiles: custom.length,
        note: '旧版 Always-On 记忆库已冻结仅作兼容保留；项目文档请用项目公共黑板，Bot 偏好请用白盒 SOUL.md。',
      };
    } catch {
      return { status: 'frozen-compatibility', customFiles: 0 };
    }
  }

  async function overview() {
    const [blackboards, pages, clipboards, historyStats, legacyMemory] = await Promise.all([
      blackboardStore ? blackboardStore.list().catch(() => []) : Promise.resolve([]),
      pageStore ? pageStore.list().catch(() => []) : Promise.resolve([]),
      clipboardStore ? clipboardStore.list().catch(() => []) : Promise.resolve([]),
      historySearch?.stats ? historySearch.stats().catch(() => null) : Promise.resolve(null),
      inspectLegacyMemory(),
    ]);

    const bots = workstation?.listBots ? workstation.listBots() : [];
    let soulsReady = 0;
    if (botSoulStore && bots.length) {
      const stats = await Promise.all(bots.map((b) => botSoulStore.stat(b.id).catch(() => null)));
      soulsReady = stats.filter((s) => s?.exists).length;
    }

    const folderSet = new Set(pages.map((p) => p.folder).filter(Boolean));
    return {
      architecture: 'whitebox-layered',
      layers: {
        blackboards: {
          count: blackboards.length,
          totalNotes: blackboards.reduce((acc, b) => acc + (b.noteCount || 0), 0),
          items: blackboards.map((b) => ({ id: b.id, name: b.name, rootPath: b.rootPath, noteCount: b.noteCount || 0 })),
        },
        history: historyStats || { filesByProvider: {}, totalFiles: 0, totalChunks: 0, totalCommits: 0 },
        pages: {
          count: pages.length,
          folders: [...folderSet].sort(),
        },
        clipboards: {
          count: clipboards.length,
          pinnedCount: clipboards.filter((c) => c.pinned).length,
        },
        botSouls: {
          bots: bots.length,
          withSoul: soulsReady,
        },
        legacyMemory,
      },
    };
  }

  return { search, overview };
}

export function mountContextRoutes(app, { contextHub, ownerOnly }) {
  const run = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch((error) => {
    if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message });
    next(error);
  });

  const noCache = (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  };

  app.get('/api/context/search', ownerOnly, noCache, run(async (req, res) => {
    res.json(await contextHub.search(String(req.query.q || ''), {
      scope: String(req.query.scope || 'all'),
      provider: String(req.query.provider || ''),
      blackboardId: String(req.query.blackboardId || ''),
      limit: req.query.limit,
    }));
  }));

  app.get('/api/context/overview', ownerOnly, noCache, run(async (_req, res) => {
    res.json(await contextHub.overview());
  }));
}
