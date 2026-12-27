export function bindHistorySearch({ token }) {
  const button = document.getElementById('historySearchButton');
  if (!button) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'history-search-dialog';
  dialog.setAttribute('aria-label', '全局上下文与历史检索');
  dialog.innerHTML = [
    '<header><strong>全局上下文检索</strong><button type="button" data-close aria-label="关闭历史搜索">×</button></header>',
    '<form>',
    '<label for="history-query">检索关键词（对话历史含 AGY / 项目黑板 / 已发布页面 / 系统剪贴板 / Bot SOUL）</label>',
    '<div class="history-query-row"><input id="history-query" type="search" maxlength="200" required autocomplete="off" placeholder="搜索历史讨论、黑板文档正文、批注、页面或剪贴板…"><button>搜索</button></div>',
    '<div class="history-filters" role="group" aria-label="检索范围">',
    '<div class="history-scope-tabs">',
    '<button type="button" data-scope="all" aria-pressed="true" class="active">全部</button>',
    '<button type="button" data-scope="history" aria-pressed="false">对话历史</button>',
    '<button type="button" data-scope="blackboard" aria-pressed="false">项目黑板</button>',
    '<button type="button" data-scope="page" aria-pressed="false">已发布页面</button>',
    '<button type="button" data-scope="clipboard" aria-pressed="false">剪贴板</button>',
    '<button type="button" data-scope="soul" aria-pressed="false">Bot SOUL</button>',
    '</div>',
    '<select class="history-provider-select" aria-label="按引擎过滤历史">',
    '<option value="">全部引擎</option>',
    '<option value="agy">AGY</option>',
    '<option value="codex">Codex</option>',
    '<option value="claude">Claude</option>',
    '<option value="qodercli">QoderCLI</option>',
    '</select>',
    '</div>',
    '</form>',
    '<p class="history-status" role="status"></p>',
    '<div class="history-results"></div>',
    '<section class="history-context" hidden aria-label="原始上下文"></section>',
  ].join('');
  document.body.append(dialog);

  const form = dialog.querySelector('form');
  const query = form.querySelector('input');
  const scopeButtons = [...dialog.querySelectorAll('[data-scope]')];
  const providerSelect = dialog.querySelector('.history-provider-select');
  const status = dialog.querySelector('.history-status');
  const results = dialog.querySelector('.history-results');
  const context = dialog.querySelector('.history-context');

  let activeScope = 'all';
  let generation = 0;
  let contextGeneration = 0;
  let controller;
  let contextController;
  let timer;

  async function request(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
      signal: options.signal ?? controller?.signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(new Error(data.error || '检索失败'), { status: response.status });
    }
    return data;
  }

  const text = (tag, value, parent, cls = '') => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    el.textContent = value;
    parent.append(el);
    return el;
  };

  async function copyText(str) {
    if (navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(str); return true; } catch {}
    }
    return false;
  }

  function syncScopeUi() {
    for (const btn of scopeButtons) {
      const active = btn.dataset.scope === activeScope;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    providerSelect.hidden = activeScope !== 'all' && activeScope !== 'history';
  }

  async function showHistoryContext(id, run) {
    contextController?.abort();
    contextController = new AbortController();
    const ctxRun = ++contextGeneration;
    try {
      const value = await request('/api/history/context/' + encodeURIComponent(id), {
        signal: contextController.signal,
      });
      if (run !== generation || ctxRun !== contextGeneration || !dialog.open) return;
      context.replaceChildren();
      context.hidden = false;
      text('h3', '原始上下文', context);
      text('small', `${value.provider} · ${value.threadId} · ${value.cwd || '项目未知'}`, context);
      for (const message of value.messages) {
        const block = document.createElement('article');
        if (message.id === id) block.className = 'history-match';
        text('small', `${message.role === 'user' ? '用户' : 'Agent'} · ${message.at || '时间未知'}`, block);
        text('p', message.text, block);
        context.append(block);
      }
      text('h4', '关联提交', context);
      if (!value.commits.length) text('p', '暂无已核验关联；正文中的提交号不代表已经核验。', context);
      for (const commit of value.commits) text('p', `${commit.sha.slice(0, 12)} · ${commit.subject}\n${commit.repo}`, context);
      const linkForm = document.createElement('form');
      linkForm.innerHTML = '<label>项目路径<input name="repo" required placeholder="/data/code/project"></label><label>提交 SHA<input name="commit" required pattern="[a-fA-F0-9]{7,40}" placeholder="提交号"></label><button>核验并关联</button><span role="status"></span>';
      linkForm.elements.repo.value = value.cwd || '';
      if (value.mentions?.length) {
        const candidates = document.createElement('p');
        text('small', '正文候选（未核验）：', candidates);
        for (const sha of value.mentions) {
          const choice = text('button', sha, candidates);
          choice.type = 'button';
          choice.onclick = () => { linkForm.elements.commit.value = sha; };
        }
        context.append(candidates);
      }
      linkForm.onsubmit = async (event) => {
        event.preventDefault();
        const submit = linkForm.querySelector('button');
        submit.disabled = true;
        try {
          await request('/api/history/commits', {
            method: 'POST',
            body: JSON.stringify({
              provider: value.provider,
              threadId: value.threadId,
              repo: linkForm.elements.repo.value,
              commit: linkForm.elements.commit.value,
            }),
          });
          if (run !== generation || ctxRun !== contextGeneration || !dialog.open) return;
          await showHistoryContext(id, run);
        } catch (error) {
          linkForm.querySelector('span').textContent = error.message;
        } finally {
          submit.disabled = false;
        }
      };
      context.append(linkForm);
      context.scrollIntoView({ block: 'start', behavior: 'instant' });
    } catch (error) {
      if (run === generation && ctxRun === contextGeneration && error.name !== 'AbortError') status.textContent = error.message;
    }
  }

  function showInlineAssetDetail(item) {
    contextController?.abort();
    contextGeneration += 1;
    context.replaceChildren();
    context.hidden = false;
    text('h3', item.title || '上下文详情', context);
    text('small', `${item.subtitle || ''}${item.at ? ` · ${item.at.slice(0, 16).replace('T', ' ')}` : ''}`, context);
    const bar = document.createElement('div');
    bar.className = 'history-detail-actions';
    if (item.url) {
      const link = document.createElement('a');
      link.href = item.url;
      link.target = '_blank';
      link.rel = 'noopener';
      link.className = 'history-action-link';
      link.textContent = item.kind === 'blackboard' ? '打开黑板全文' : '打开页面';
      bar.append(link);
    }
    if (item.absPath) {
      const copyPathBtn = text('button', '复制本地路径', bar);
      copyPathBtn.type = 'button';
      copyPathBtn.onclick = async () => {
        const ok = await copyText(item.absPath);
        copyPathBtn.textContent = ok ? '已复制路径' : '复制失败';
        setTimeout(() => { copyPathBtn.textContent = '复制本地路径'; }, 1500);
      };
    }
    const rawBody = item.content || item.excerpt || '';
    if (rawBody) {
      const copyBtn = text('button', '复制内容', bar);
      copyBtn.type = 'button';
      copyBtn.onclick = async () => {
        const ok = await copyText(rawBody);
        copyBtn.textContent = ok ? '已复制' : '复制失败';
        setTimeout(() => { copyBtn.textContent = '复制内容'; }, 1500);
      };
    }
    if (bar.childElementCount) context.append(bar);
    const article = document.createElement('article');
    article.className = 'history-match';
    text('p', rawBody, article);
    context.append(article);
    context.scrollIntoView({ block: 'start', behavior: 'instant' });
  }

  function badgeLabel(item) {
    if (item.kind === 'history') return `历史 · ${item.provider || ''}`;
    if (item.kind === 'blackboard') return item.subKind === 'note' ? `黑板批注 · ${item.blackboardName || ''}` : `黑板 · ${item.blackboardName || ''}`;
    if (item.kind === 'page') return item.folder ? `页面 · ${item.folder}` : '页面';
    if (item.kind === 'clipboard') return item.pinned ? '剪贴板 ★' : '剪贴板';
    if (item.kind === 'soul') return 'Bot SOUL';
    return item.kind || '结果';
  }

  function renderUnifiedResults(items, run) {
    results.replaceChildren();
    for (const item of items) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'history-result';
      const head = document.createElement('div');
      head.className = 'history-result-head';
      text('span', badgeLabel(item), head, `history-badge kind-${item.kind || 'history'}`);
      const meta = item.kind === 'history'
        ? `${item.provider} · ${item.threadId} · ${item.at || '时间未知'}`
        : `${item.subtitle || item.title}${item.at ? ` · ${item.at.slice(0, 16).replace('T', ' ')}` : ''}`;
      text('small', meta, head);
      row.append(head);
      if (item.kind !== 'history' && item.title) {
        text('strong', item.title, row, 'history-result-title');
      }
      text('p', item.excerpt || '', row);
      row.onclick = () => {
        clearTimeout(timer);
        if (item.kind === 'history') {
          void showHistoryContext(item.id, run);
        } else {
          showInlineAssetDetail(item);
        }
      };
      results.append(row);
    }
  }

  async function search(run, q) {
    if (!q) return;
    try {
      let data;
      let usedLegacyHistory = false;
      try {
        const params = new URLSearchParams({ q, scope: activeScope });
        if ((activeScope === 'all' || activeScope === 'history') && providerSelect.value) {
          params.set('provider', providerSelect.value);
        }
        data = await request('/api/context/search?' + params);
      } catch (err) {
        // Fallback cleanly to /api/history/search in standalone history-only fixtures.
        if (err?.status === 404) {
          usedLegacyHistory = true;
          const params = new URLSearchParams({ q });
          if (providerSelect.value) params.set('provider', providerSelect.value);
          const legacy = await request('/api/history/search?' + params);
          data = {
            results: (legacy.results || []).map((r) => ({ ...r, kind: 'history' })),
            counts: { history: (legacy.results || []).length },
            historyStatus: legacy.status,
          };
        } else {
          throw err;
        }
      }
      if (run !== generation || !dialog.open) return;

      const items = data.results || [];
      renderUnifiedResults(items, run);

      const state = data.historyStatus;
      const c = data.counts || {};
      const breakdown = !usedLegacyHistory && activeScope === 'all'
        ? [
          c.blackboard ? `黑板 ${c.blackboard}` : '',
          c.history ? `历史 ${c.history}` : '',
          c.page ? `页面 ${c.page}` : '',
          c.clipboard ? `剪贴板 ${c.clipboard}` : '',
          c.soul ? `SOUL ${c.soul}` : '',
        ].filter(Boolean).join(' / ')
        : '';

      status.textContent = [
        state?.indexing
          ? `对话索引中 ${state.scanned}/${state.total}（结果尚不完整）`
          : state?.error
            ? `历史索引异常：${state.error}`
            : `共命中 ${items.length} 条${breakdown ? `（${breakdown}）` : ''}`,
        state?.skipped ? `${state.skipped} 条异常记录未索引` : '',
        '历史对话不代表当前最新结论',
      ].filter(Boolean).join(' · ');

      if (state?.indexing && (activeScope === 'all' || activeScope === 'history')) {
        timer = setTimeout(() => search(run, q), 1500);
      }
    } catch (error) {
      if (run === generation && error.name !== 'AbortError') status.textContent = error.message;
    }
  }

  function triggerSearch() {
    const q = query.value.trim();
    if (!q) return;
    controller?.abort();
    contextController?.abort();
    clearTimeout(timer);
    controller = new AbortController();
    generation += 1;
    contextGeneration += 1;
    context.hidden = true;
    results.replaceChildren();
    status.textContent = '正在检索…';
    void search(generation, q);
  }

  for (const btn of scopeButtons) {
    btn.onclick = () => {
      activeScope = btn.dataset.scope || 'all';
      syncScopeUi();
      if (query.value.trim()) triggerSearch();
    };
  }
  providerSelect.onchange = () => {
    if (query.value.trim()) triggerSearch();
  };

  form.onsubmit = (event) => {
    event.preventDefault();
    triggerSearch();
  };
  button.onclick = () => {
    syncScopeUi();
    dialog.showModal();
    query.focus();
  };
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    generation += 1;
    contextGeneration += 1;
    controller?.abort();
    contextController?.abort();
    clearTimeout(timer);
    button.focus();
  });
}
