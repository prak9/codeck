// The opaque-origin page may only propose a quote or highlight a requested paragraph.
// Saving, sending, follow-up, and syncing require explicit actions in the authenticated
// parent, never an iframe message.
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
    if (event.target.closest?.('a[href]')) return;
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
  const followUpDrafts = new Map();
  let hash = panel.dataset.version, paragraph = null, comments = [], sourceSession = '';
  let busy = false, pollTimer = null, polling = false, pendingReloadVerify = false;
  let lastRenderSig = '', deferredRender = false, composingFollowUp = false;
  let navConfirmBar = null, navConfirmTimer = null;

  const isEntryAwaiting = (entry, resolved) => Boolean(
    entry && !resolved && entry.delivery?.commandId
    && ['accepted', 'unknown', 'dispatching'].includes(entry.delivery.status)
    && (!entry.reply || entry.reply.status === 'running')
  );
  const hasUnsettledEntry = c => Boolean(
    c && (isEntryAwaiting(c, false) || (Array.isArray(c.followUps) && c.followUps.some(fu => isEntryAwaiting(fu, false))))
  );
  const isAwaiting = c => Boolean(c && !c.resolved && hasUnsettledEntry(c));

  function safeRelativeDocPath(raw) {
    const s = String(raw || '').trim().replace(/^\/+/, '');
    if (!s || s.includes('\0') || s.includes('\\') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(s)) return '';
    const segs = s.split('/');
    for (const seg of segs) {
      if (!seg || seg === '.' || seg === '..') return '';
    }
    return segs.join('/');
  }
  function safeAnchorHash(raw) {
    const s = String(raw || '').trim();
    if (!s || !s.startsWith('#') || /[\s\r\n\0]/.test(s)) return '';
    return s;
  }
  function showNavConfirmBar({ label, href, external = false }) {
    if (!navConfirmBar) {
      navConfirmBar = document.createElement('div');
      navConfirmBar.className = 'codeck-nav-confirm';
      navConfirmBar.setAttribute('role', 'status');
      document.body.append(navConfirmBar);
    }
    clearTimeout(navConfirmTimer);
    navConfirmBar.replaceChildren();
    const txt = document.createElement('span');
    txt.textContent = label;
    const link = document.createElement('a');
    link.className = 'codeck-nav-confirm-link';
    link.textContent = external ? '新标签打开 ↗' : '前往查看 ↗';
    link.href = href;
    if (external) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
    link.onclick = () => { navConfirmBar.hidden = true; };
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '关闭';
    closeBtn.onclick = () => { navConfirmBar.hidden = true; };
    navConfirmBar.append(txt, link, closeBtn);
    navConfirmBar.hidden = false;
    navConfirmTimer = setTimeout(() => { if (navConfirmBar) navConfirmBar.hidden = true; }, 12000);
  }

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

  function appendInlineMarkdown(parent, line) {
    const pattern = /(\*\*([^*\n]+)\*\*|`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\))/g;
    let last = 0;
    let m;
    while ((m = pattern.exec(line)) !== null) {
      if (m.index > last) parent.append(document.createTextNode(line.slice(last, m.index)));
      if (m[2] !== undefined) {
        const strong = document.createElement('strong');
        strong.textContent = m[2];
        parent.append(strong);
      } else if (m[3] !== undefined) {
        const code = document.createElement('code');
        code.textContent = m[3];
        parent.append(code);
      } else if (m[4] !== undefined && m[5] !== undefined) {
        const href = m[5].trim();
        if (/^(?:https?:\/\/|\/pages\/|\/blackboards\/)/i.test(href)) {
          const a = document.createElement('a');
          a.textContent = m[4];
          a.href = href;
          if (/^https?:\/\//i.test(href)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
          parent.append(a);
        } else {
          parent.append(document.createTextNode(m[4]));
        }
      }
      last = pattern.lastIndex;
    }
    if (last < line.length) parent.append(document.createTextNode(line.slice(last)));
  }

  function renderSafeMarkdown(container, rawText) {
    const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i += 1; continue; }
      const fence = /^(`{3,}|~{3,})(.*)$/.exec(line.trim());
      if (fence) {
        const ch = fence[1][0], len = fence[1].length;
        const buf = [];
        i += 1;
        while (i < lines.length) {
          const close = /^(`{3,}|~{3,})\s*$/.exec(lines[i].trim());
          if (close && close[1][0] === ch && close[1].length >= len) { i += 1; break; }
          buf.push(lines[i]);
          i += 1;
        }
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = buf.join('\n');
        pre.append(code);
        container.append(pre);
        continue;
      }
      if (/^---+$/.test(line.trim())) {
        container.append(document.createElement('hr'));
        i += 1;
        continue;
      }
      const heading = /^(#{1,4})\s+(.+)$/.exec(line.trim());
      if (heading) {
        const h = document.createElement('div');
        h.className = 'feedback-md-h';
        appendInlineMarkdown(h, heading[2]);
        container.append(h);
        i += 1;
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const splitCells = row => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(s => s.trim());
        const headers = splitCells(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          rows.push(splitCells(lines[i]));
          i += 1;
        }
        const wrap = document.createElement('div');
        wrap.className = 'feedback-md-table-wrap';
        const tbl = document.createElement('table');
        const thead = document.createElement('thead');
        const htr = document.createElement('tr');
        for (const hText of headers) {
          const th = document.createElement('th');
          appendInlineMarkdown(th, hText);
          htr.append(th);
        }
        thead.append(htr);
        tbl.append(thead);
        const tbody = document.createElement('tbody');
        for (const r of rows) {
          const tr = document.createElement('tr');
          for (let cIdx = 0; cIdx < Math.max(headers.length, r.length); cIdx += 1) {
            const td = document.createElement('td');
            appendInlineMarkdown(td, r[cIdx] || '');
            tr.append(td);
          }
          tbody.append(tr);
        }
        tbl.append(tbody);
        wrap.append(tbl);
        container.append(wrap);
        continue;
      }
      if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
        const ordered = /^\s*\d+[.)]\s+/.test(line);
        const ul = document.createElement(ordered ? 'ol' : 'ul');
        ul.className = 'feedback-md-list';
        while (i < lines.length && (ordered ? /^\s*\d+[.)]\s+/.test(lines[i]) : /^\s*[-*+]\s+/.test(lines[i]))) {
          const li = document.createElement('li');
          appendInlineMarkdown(li, lines[i].replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ''));
          ul.append(li);
          i += 1;
        }
        container.append(ul);
        continue;
      }
      const paraLines = [];
      while (i < lines.length && lines[i].trim()
        && !/^(`{3,}|~{3,})/.test(lines[i].trim())
        && !/^#{1,4}\s+/.test(lines[i].trim())
        && !/^---+$/.test(lines[i].trim())
        && !/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])
        && !(lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]))) {
        paraLines.push(lines[i]);
        i += 1;
      }
      const p = document.createElement('p');
      p.className = 'feedback-md-p';
      paraLines.forEach((pl, idx) => {
        if (idx > 0) p.append(document.createElement('br'));
        appendInlineMarkdown(p, pl);
      });
      container.append(p);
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

  function applyLoadedData(data, { autoReload = false, forceRender = false } = {}) {
    const prevAwaiting = new Set(comments.filter(isAwaiting).map(c => c.id));
    const prevHash = hash;
    comments = Array.isArray(data.comments) ? data.comments : [];
    sourceSession = data.source?.session || '';
    const pageChanged = Boolean(data.contentHash && prevHash && data.contentHash !== prevHash);
    if (pageChanged && autoReload) {
      reloadPageFrame(data.contentHash);
    }
    const nextSig = JSON.stringify({ h: hash, s: sourceSession, c: comments });
    const activeEl = document.activeElement;
    const typingFollowUp = Boolean(
      composingFollowUp
      || (activeEl && activeEl.tagName === 'TEXTAREA' && activeEl.dataset?.followupFor && list.contains(activeEl)),
    );
    if (forceRender || nextSig !== lastRenderSig || !list.childElementCount) {
      if (typingFollowUp && !forceRender) {
        deferredRender = true;
      } else {
        deferredRender = false;
        lastRenderSig = nextSig;
        render();
      }
    }
    updateToggleLabel();
    const unavailable = !sourceSession || data.contentHash !== hash;
    document.getElementById('feedback-save').disabled = document.getElementById('feedback-send').disabled = unavailable;
    if (pageChanged && autoReload) {
      status.textContent = '页面已由 Agent 自动更新，批注结果已同步。';
    } else if (unavailable) {
      status.textContent = data.contentHash !== hash ? '页面已更新，点击下方重新加载新版页面后可继续批注。' : '页面未关联会话，请让发布者补充来源会话。';
      if (data.contentHash && data.contentHash !== hash) {
        const reloadBtn = document.createElement('button');
        reloadBtn.type = 'button';
        reloadBtn.className = 'feedback-inline-reload';
        reloadBtn.textContent = '加载新版页面';
        reloadBtn.onclick = () => {
          reloadPageFrame(data.contentHash);
          applyLoadedData(data, { autoReload: false });
        };
        status.append(' ', reloadBtn);
      }
    } else if (prevAwaiting.size && comments.some(c => prevAwaiting.has(c.id) && !isAwaiting(c))) {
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

  function buildReplyBlock(entry, expandKey, resolved) {
    const awaiting = isEntryAwaiting(entry, resolved);
    if (!awaiting && !entry.reply) return null;
    const box = document.createElement('div');
    const rStatus = awaiting ? 'running' : (entry.reply?.status || 'completed');
    box.className = 'feedback-reply feedback-reply-' + rStatus;
    const head = document.createElement('div');
    head.className = 'feedback-reply-head';
    const title = document.createElement('strong');
    title.textContent = awaiting
      ? (entry.reply?.text ? 'Agent 回复中…' : '等待 Agent 处理，结果将自动返回…')
      : ({ completed: 'Agent 回复', error: '处理异常', timeout: '等待回复超时', session_gone: '来源会话不可用' }[rStatus] || 'Agent 回复');
    head.append(title);
    if (entry.reply?.pageUpdated) {
      const badge = document.createElement('span');
      badge.className = 'feedback-reply-badge';
      badge.textContent = '页面已更新';
      head.append(badge);
    }
    if (entry.reply?.sharedBatch) {
      const batchBadge = document.createElement('span');
      batchBadge.className = 'feedback-reply-badge is-muted';
      batchBadge.textContent = '批量回复';
      head.append(batchBadge);
    }
    const timeTxt = formatTime(entry.reply?.at);
    if (timeTxt) {
      const ts = document.createElement('span');
      ts.className = 'feedback-reply-time';
      ts.textContent = timeTxt;
      head.append(ts);
    }
    box.append(head);

    const text = String(entry.reply?.text || '').trim();
    const errText = String(entry.reply?.error || '').trim();
    if (text) {
      const body = document.createElement('div');
      const isLong = text.length > 420 || text.split('\n').length > 8;
      const expanded = expandedReplies.has(expandKey);
      body.className = 'feedback-reply-body' + (isLong && !expanded ? ' is-clamped' : '');
      renderSafeMarkdown(body, text);
      box.append(body);
      if (isLong) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'feedback-reply-more';
        more.textContent = expanded ? '收起' : '展开全部';
        more.onclick = () => {
          if (expanded) expandedReplies.delete(expandKey);
          else expandedReplies.add(expandKey);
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
    if (isAwaiting(c)) return '等待回复…';
    const latestEntry = Array.isArray(c.followUps) && c.followUps.length ? c.followUps[c.followUps.length - 1] : c;
    if (latestEntry.reply?.status === 'completed') return latestEntry.reply.pageUpdated ? '已回复 · 页面已更新' : '已回复';
    if (latestEntry.reply?.status === 'error') return '回复异常';
    if (latestEntry.reply?.status === 'timeout') return '等待回复超时';
    if (latestEntry.reply?.status === 'session_gone') return '来源会话已变更';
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

      const replyBox = buildReplyBlock(c, c.id, c.resolved);
      if (replyBox) row.append(replyBox);

      if (Array.isArray(c.followUps) && c.followUps.length) {
        const thread = document.createElement('div');
        thread.className = 'feedback-followup-thread';
        for (const fu of c.followUps) {
          const item = document.createElement('div');
          item.className = 'feedback-followup-item';
          const qLine = document.createElement('p');
          qLine.className = 'feedback-followup-q';
          const qTag = document.createElement('strong');
          qTag.textContent = '追问：';
          qLine.append(qTag, document.createTextNode(fu.text || ''));
          item.append(qLine);
          const fuReply = buildReplyBlock(fu, c.id + ':' + fu.id, c.resolved);
          if (fuReply) item.append(fuReply);
          thread.append(item);
        }
        row.append(thread);
      }

      if (followUpDrafts.has(c.id)) {
        const composer = document.createElement('div');
        composer.className = 'feedback-followup-composer';
        const ta = document.createElement('textarea');
        ta.rows = 2;
        ta.maxLength = 4000;
        ta.dataset.followupFor = c.id;
        ta.placeholder = '输入追问内容（Ctrl/Cmd + Enter 发送）…';
        ta.value = followUpDrafts.get(c.id) || '';
        ta.oninput = () => followUpDrafts.set(c.id, ta.value);
        ta.addEventListener('compositionstart', () => { composingFollowUp = true; });
        ta.addEventListener('compositionend', () => { composingFollowUp = false; });
        ta.addEventListener('blur', () => {
          setTimeout(() => {
            const ae = document.activeElement;
            const stillTyping = Boolean(
              composingFollowUp
              || (ae && ae.tagName === 'TEXTAREA' && ae.dataset?.followupFor && list.contains(ae)),
            );
            if (deferredRender && !stillTyping && !busy) {
              deferredRender = false;
              lastRenderSig = JSON.stringify({ h: hash, s: sourceSession, c: comments });
              render();
            }
          }, 120);
        });
        const submitFollowUp = () => action(async () => {
          const fuText = (followUpDrafts.get(c.id) || '').trim();
          if (!fuText) { ta.focus(); throw new Error('请填写追问内容'); }
          const res = await request('/comments/' + encodeURIComponent(c.id) + '/followup', 'POST', { text: fuText });
          followUpDrafts.delete(c.id);
          composingFollowUp = false;
          deferredRender = false;
          await load({ autoReload: true, forceRender: true });
          status.textContent = res.status === 'accepted'
            ? '追问已发送到来源会话，结果将自动返回…'
            : '追问投递待核实，不会自动重发；如会话已收到回复会自动同步。';
          schedulePoll(2000);
        });
        ta.onkeydown = (ev) => {
          if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
            ev.preventDefault();
            submitFollowUp();
          }
        };
        const cBtns = document.createElement('div');
        cBtns.className = 'feedback-item-actions';
        const sendFu = document.createElement('button');
        sendFu.type = 'button';
        sendFu.textContent = '发送追问';
        sendFu.onclick = submitFollowUp;
        const cancelFu = document.createElement('button');
        cancelFu.type = 'button';
        cancelFu.textContent = '取消';
        cancelFu.onclick = () => { followUpDrafts.delete(c.id); composingFollowUp = false; deferredRender = false; render(); };
        cBtns.append(sendFu, cancelFu);
        composer.append(ta, cBtns);
        row.append(composer);
      }

      const foot = document.createElement('div');
      foot.className = 'feedback-item-foot';
      const context = document.createElement('small');
      context.textContent = [c.contentHash !== hash ? '旧版批注' : '', statusLabel(c)].filter(Boolean).join(' · ');
      const btns = document.createElement('div');
      btns.className = 'feedback-item-actions';
      const latestEntry = Array.isArray(c.followUps) && c.followUps.length ? c.followUps[c.followUps.length - 1] : c;
      if (c.delivery?.commandId && !hasUnsettledEntry(c) && sourceSession) {
        const fuBtn = document.createElement('button');
        fuBtn.type = 'button';
        fuBtn.textContent = followUpDrafts.has(c.id) ? '收起追问' : '追问';
        fuBtn.onclick = () => {
          const opening = !followUpDrafts.has(c.id);
          if (opening) followUpDrafts.set(c.id, '');
          else followUpDrafts.delete(c.id);
          render();
          if (opening) {
            const box = list.querySelector('textarea[data-followup-for="' + CSS.escape(c.id) + '"]');
            if (box) box.focus();
          }
        };
        btns.append(fuBtn);
      }
      if (isAwaiting(c) || ['timeout', 'error', 'session_gone'].includes(latestEntry.reply?.status)) {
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
      if ((c.reply || (Array.isArray(c.followUps) && c.followUps.some(fu => fu.reply))) && sourceSession) {
        const sessLink = document.createElement('a');
        sessLink.className = 'feedback-session-link';
        sessLink.href = '/?session=' + encodeURIComponent(sourceSession);
        sessLink.textContent = '原会话';
        btns.append(sessLink);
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

  async function load({ autoReload = false, forceRender = false } = {}) {
    const data = await request('/comments');
    applyLoadedData(data, { autoReload, forceRender });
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
    if (location.hash && location.hash.length > 1) {
      frame.contentWindow?.postMessage({ type: 'codeck:scroll-hash', hash: location.hash }, '*');
    }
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
    sourceSession = data.source?.session || '';
    updateToggleLabel();
    if (comments.some(isAwaiting)) schedulePoll(1500);
  }).catch(() => {});

  addEventListener('message', event => {
    if (event.source !== frame.contentWindow || !event.data || typeof event.data !== 'object') return;
    if (event.data.type === 'codeck:open-page' && typeof event.data.pageId === 'string') {
      const pid = event.data.pageId.trim();
      if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(pid)) {
        const h = safeAnchorHash(event.data.hash);
        showNavConfirmBar({ label: '打开页面 /pages/' + pid + h, href: '/pages/' + encodeURIComponent(pid) + h });
      }
      return;
    }
    if (event.data.type === 'codeck:open-blackboard' && typeof event.data.bbId === 'string') {
      const bbId = event.data.bbId.trim();
      if (/^bb-[a-zA-Z0-9-]+$/.test(bbId)) {
        const rawDoc = typeof event.data.docPath === 'string' ? event.data.docPath.trim() : '';
        const doc = rawDoc ? safeRelativeDocPath(rawDoc) : '';
        if (rawDoc && !doc) return;
        const h = safeAnchorHash(event.data.hash);
        const href = '/blackboards/' + encodeURIComponent(bbId) + (doc ? '/doc/' + doc.split('/').map(encodeURIComponent).join('/') : '/') + h;
        showNavConfirmBar({ label: '打开黑板 ' + bbId + (doc ? ' · ' + doc : ''), href });
      }
      return;
    }
    if (event.data.type === 'codeck:open-external' && typeof event.data.url === 'string') {
      try {
        const parsed = new URL(event.data.url);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          const shortUrl = parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname.slice(0, 48));
          showNavConfirmBar({ label: '打开外部链接：' + shortUrl, href: parsed.href, external: true });
        }
      } catch {}
      return;
    }
    if (panel.hidden || event.data.type !== 'codeck:quote' || typeof event.data.quote !== 'string') return;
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
