// The opaque-origin page may only propose a quote or highlight a requested paragraph.
// Saving, sending, and syncing require explicit actions in the authenticated parent,
// never an iframe message.
function picker() {
  let active = false;
  let highlightTimer = null;
  let highlightedEl = null;
  const paragraphs = () => [...document.querySelectorAll('p,li,h1,h2,h3,h4,blockquote,pre,td')];
  addEventListener('message', event => {
    if (event.source !== parent || !event.data) return;
    if (event.data.type === 'codeck:annotate') {
      active = event.data.enabled === true;
      document.body.style.cursor = active ? 'text' : '';
      return;
    }
    if (event.data.type === 'codeck:focus-paragraph' && Number.isSafeInteger(event.data.paragraph)) {
      const target = paragraphs()[event.data.paragraph];
      if (!target) return;
      if (highlightedEl && highlightedEl !== target) {
        highlightedEl.style.outline = '';
        highlightedEl.style.outlineOffset = '';
      }
      highlightedEl = target;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.style.outline = '2px solid #2563eb';
      target.style.outlineOffset = '4px';
      clearTimeout(highlightTimer);
      highlightTimer = setTimeout(() => {
        if (highlightedEl === target) {
          target.style.outline = '';
          target.style.outlineOffset = '';
          highlightedEl = null;
        }
      }, 2200);
    }
  });
  document.addEventListener('click', event => {
    if (!active) return;
    if (event.target.closest?.('a[href^="#"]')) return;
    const paragraph = event.target.closest('p,li,h1,h2,h3,h4,blockquote,pre,td');
    if (!paragraph) return;
    const selected = getSelection()?.toString().trim();
    parent.postMessage({ type: 'codeck:quote', quote: (selected || paragraph.textContent).slice(0, 8000), paragraph: paragraphs().indexOf(paragraph) }, '*');
  });
}
export const paragraphPicker = `(${picker.toString()})();`;

function feedbackClient() {
  const panel = document.getElementById('feedback-panel'), toggle = document.getElementById('feedback-toggle');
  const status = document.getElementById('feedback-status'), list = document.getElementById('feedback-list');
  const quote = document.getElementById('feedback-quote'), note = document.getElementById('feedback-note');
  const frame = document.querySelector('iframe');
  const base = location.pathname.replace(/\/$/, '');
  const expandedReplies = new Set();
  let hash = panel.dataset.version, paragraph = null, comments = [], busy = false, pollTimer = null, polling = false, pendingReloadVerify = false;

  const isAwaiting = c => Boolean(
    c && !c.resolved && c.delivery?.commandId
    && ['accepted', 'unknown', 'dispatching'].includes(c.delivery.status)
    && (!c.reply || c.reply.status === 'running')
  );

  const request = async (suffix, method = 'GET', body) => {
    const response = await fetch(base + suffix, {
      method,
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Codeck-Page-Action': 'feedback' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '操作失败，请刷新后核实');
    return data;
  };

  function formatTime(iso) {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function updateToggleLabel() {
    const pendingCount = comments.filter(isAwaiting).length;
    if (pendingCount > 0) toggle.textContent = `批注 (${comments.length} · 处理中)`;
    else toggle.textContent = comments.length > 0 ? `批注 (${comments.length})` : '批注';
  }

  function stopPoll() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function schedulePoll(delayMs = 2500) {
    stopPoll();
    if (!comments.some(isAwaiting)) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void pollOnce();
    }, delayMs);
  }

  function reloadPageFrame(nextHash) {
    hash = nextHash;
    panel.dataset.version = nextHash;
    pendingReloadVerify = true;
    frame.src = base + '/content?revision=' + encodeURIComponent(nextHash);
  }

  function applyLoadedData(data, { autoReload = false } = {}) {
    const prevAwaiting = new Set(comments.filter(isAwaiting).map(c => c.id));
    const prevHash = hash;
    comments = Array.isArray(data.comments) ? data.comments : [];
    const pageChanged = Boolean(data.contentHash && prevHash && data.contentHash !== prevHash);
    if (pageChanged && autoReload) {
      reloadPageFrame(data.contentHash);
    }
    render();
    updateToggleLabel();
    const unavailable = !data.source?.session || data.contentHash !== hash;
    document.getElementById('feedback-save').disabled = document.getElementById('feedback-send').disabled = unavailable;
    if (pageChanged && autoReload) {
      status.textContent = '页面已由 Agent 自动更新，批注结果已同步。';
    } else if (unavailable) {
      status.textContent = data.contentHash !== hash ? '页面已更新，请刷新后继续批注。' : '页面未关联会话，请让发布者补充来源会话。';
    } else if (prevAwaiting.size && comments.some(c => prevAwaiting.has(c.id) && c.reply?.status === 'completed')) {
      status.textContent = 'Agent 回复已自动返回到批注下方。';
    }
    if (comments.some(isAwaiting)) schedulePoll();
    else stopPoll();
    return { pageChanged };
  }

  async function pollOnce() {
    if (busy || polling || document.hidden || !comments.some(isAwaiting)) {
      if (comments.some(isAwaiting)) schedulePoll(3000);
      return;
    }
    polling = true;
    try {
      const data = await request('/comments');
      applyLoadedData(data, { autoReload: true });
    } catch {
      if (comments.some(isAwaiting)) schedulePoll(4000);
    } finally {
      polling = false;
    }
  }

  function buildReplyBlock(c) {
    const awaiting = isAwaiting(c);
    if (!awaiting && !c.reply) return null;
    const box = document.createElement('div');
    const rStatus = awaiting ? 'running' : (c.reply?.status || 'completed');
    box.className = 'feedback-reply feedback-reply-' + rStatus;
    const head = document.createElement('div');
    head.className = 'feedback-reply-head';
    const title = document.createElement('strong');
    title.textContent = awaiting
      ? (c.reply?.text ? 'Agent 回复中…' : '等待 Agent 处理，结果将自动返回…')
      : ({ completed: 'Agent 回复', error: '处理异常', timeout: '等待回复超时', session_gone: '来源会话不可用' }[rStatus] || 'Agent 回复');
    head.append(title);
    if (c.reply?.pageUpdated) {
      const badge = document.createElement('span');
      badge.className = 'feedback-reply-badge';
      badge.textContent = '页面已更新';
      head.append(badge);
    }
    if (c.reply?.sharedBatch) {
      const batchBadge = document.createElement('span');
      batchBadge.className = 'feedback-reply-badge is-muted';
      batchBadge.textContent = '批量回复';
      head.append(batchBadge);
    }
    const timeTxt = formatTime(c.reply?.at);
    if (timeTxt) {
      const ts = document.createElement('span');
      ts.className = 'feedback-reply-time';
      ts.textContent = timeTxt;
      head.append(ts);
    }
    box.append(head);

    const text = String(c.reply?.text || '').trim();
    const errText = String(c.reply?.error || '').trim();
    if (text) {
      const body = document.createElement('div');
      body.className = 'feedback-reply-body';
      const isLong = text.length > 500;
      const expanded = expandedReplies.has(c.id);
      body.textContent = isLong && !expanded ? text.slice(0, 499) + '…' : text;
      box.append(body);
      if (isLong) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'feedback-reply-more';
        more.textContent = expanded ? '收起' : '展开全部';
        more.onclick = () => {
          if (expanded) expandedReplies.delete(c.id);
          else expandedReplies.add(c.id);
          render();
        };
        box.append(more);
      }
    }
    if (errText) {
      const errNode = document.createElement('p');
      errNode.className = 'feedback-reply-error';
      errNode.textContent = errText;
      box.append(errNode);
    }
    return box;
  }

  function statusLabel(c) {
    if (c.resolved) return '已解决';
    if (isAwaiting(c)) return c.delivery?.status === 'unknown' ? '投递待核实 · 等待回复…' : '已发送 · 等待回复…';
    if (c.reply?.status === 'completed') return c.reply.pageUpdated ? '已回复 · 页面已更新' : '已回复';
    if (c.reply?.status === 'error') return '回复异常';
    if (c.reply?.status === 'timeout') return '等待回复超时';
    if (c.reply?.status === 'session_gone') return '来源会话已变更';
    if (c.delivery) return ({ accepted: '已尝试发送', unknown: '发送未确认，勿重复提交', dispatching: '投递结果待核实' }[c.delivery.status] || c.delivery.status);
    return '待发送';
  }

  function render() {
    list.replaceChildren();
    for (const c of comments) {
      const row = document.createElement('li');
      if (c.resolved) row.className = 'is-resolved';
      if (c.quote) {
        const q = document.createElement('blockquote');
        q.className = 'feedback-quote-item';
        q.textContent = c.quote.length > 180 ? c.quote.slice(0, 179) + '…' : c.quote;
        if (Number.isSafeInteger(c.paragraph) && (!c.contentHash || c.contentHash === hash)) {
          q.title = '点击定位到正文段落';
          q.classList.add('is-clickable');
          q.onclick = () => frame.contentWindow?.postMessage({ type: 'codeck:focus-paragraph', paragraph: c.paragraph }, '*');
        }
        row.append(q);
      }
      const text = document.createElement('p');
      text.className = 'feedback-note-text';
      text.textContent = c.text;
      row.append(text);

      const replyBox = buildReplyBlock(c);
      if (replyBox) row.append(replyBox);

      const foot = document.createElement('div');
      foot.className = 'feedback-item-foot';
      const context = document.createElement('small');
      context.textContent = [c.contentHash !== hash ? '旧版批注' : '', statusLabel(c)].filter(Boolean).join(' · ');
      const btns = document.createElement('div');
      btns.className = 'feedback-item-actions';
      if (isAwaiting(c) || ['timeout', 'error', 'session_gone'].includes(c.reply?.status)) {
        const syncBtn = document.createElement('button');
        syncBtn.type = 'button';
        syncBtn.textContent = '刷新回复';
        syncBtn.onclick = () => action(async () => {
          const data = await request('/feedback/sync', 'POST', {});
          const { pageChanged } = applyLoadedData(data, { autoReload: true });
          if (!pageChanged && !data.synced && data.pending > 0) status.textContent = 'Agent 仍在处理中，完成后会自动回填。';
        });
        btns.append(syncBtn);
      }
      const resolve = document.createElement('button');
      resolve.type = 'button';
      resolve.textContent = c.resolved ? '重新打开' : '标记解决';
      resolve.onclick = () => action(async () => { await request('/comments/' + c.id, 'PATCH', { resolved: !c.resolved }); await load(); });
      btns.append(resolve);
      foot.append(context, btns);
      row.append(foot);
      list.append(row);
    }
  }

  async function load({ autoReload = false } = {}) {
    const data = await request('/comments');
    applyLoadedData(data, { autoReload });
  }

  async function action(fn) {
    if (busy) return;
    busy = true; status.textContent = '';
    try { await fn(); } catch (error) { status.textContent = error.message; }
    finally { busy = false; }
  }

  toggle.onclick = () => {
    panel.hidden = !panel.hidden;
    document.body.classList.toggle('feedback-open', !panel.hidden);
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    frame.contentWindow?.postMessage({ type: 'codeck:annotate', enabled: !panel.hidden }, '*');
    if (!panel.hidden) action(() => load({ autoReload: false }));
  };
  frame.addEventListener('load', () => {
    frame.contentWindow?.postMessage({ type: 'codeck:annotate', enabled: !panel.hidden }, '*');
    if (pendingReloadVerify) {
      pendingReloadVerify = false;
      void request('/comments').then((data) => {
        if (data.contentHash && data.contentHash !== hash) applyLoadedData(data, { autoReload: true });
      }).catch(() => {});
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && comments.some(isAwaiting)) schedulePoll(500);
  });
  // Silently hydrate toggle badge and resume auto-polling if this page already has pending deliveries.
  void request('/comments').then((data) => {
    if (!panel.hidden || comments.length) return;
    comments = Array.isArray(data.comments) ? data.comments : [];
    updateToggleLabel();
    if (comments.some(isAwaiting)) schedulePoll(1500);
  }).catch(() => {});
  addEventListener('message', event => {
    if (panel.hidden || event.source !== frame.contentWindow || event.data?.type !== 'codeck:quote' || typeof event.data.quote !== 'string') return;
    quote.value = event.data.quote.slice(0, 8000); paragraph = Number.isSafeInteger(event.data.paragraph) ? event.data.paragraph : null;
  });
  document.getElementById('feedback-save').onclick = () => action(async () => {
    if (!note.value.trim()) { note.focus(); throw new Error('请填写反馈'); }
    await request('/comments', 'POST', { text: note.value, quote: quote.value, paragraph, contentHash: hash });
    note.value = ''; quote.value = ''; paragraph = null; await load(); status.textContent = '批注已保存';
  });
  document.getElementById('feedback-send').onclick = () => action(async () => {
    const ids = comments.filter(c => !c.resolved && !c.delivery).map(c => c.id);
    if (!ids.length) throw new Error('没有待发送批注');
    const result = await request('/feedback', 'POST', { ids });
    await load();
    status.textContent = result.status === 'accepted'
      ? '已发送到来源会话，结果将自动返回到页面和批注下方…'
      : '投递结果待核实，不会自动重发；如会话已收到回复会自动同步。';
    schedulePoll(2000);
  });
}

export function feedbackControls(nonce, contentHash) {
  return `<aside id="feedback-panel" data-version="${contentHash}" hidden aria-label="页面批注">
  <p>点击正文段落，或选中文字后点击。也可以直接填写全文反馈。</p>
  <label for="feedback-quote">引用</label><textarea id="feedback-quote" rows="2" maxlength="8000"></textarea>
  <label for="feedback-note">反馈</label><textarea id="feedback-note" rows="2" maxlength="4000"></textarea>
  <div><button id="feedback-save" type="button">保存批注</button> <button id="feedback-send" type="button">发送待处理批注</button></div>
  <p id="feedback-status" role="status"></p><ul id="feedback-list"></ul></aside>
  <script nonce="${nonce}">addEventListener('DOMContentLoaded', ${feedbackClient.toString()});</script>`;
}
