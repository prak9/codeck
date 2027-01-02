import MarkdownIt from './vendor/markdown-it.js?v=15.0.3';
import {
  clampDecisionIndex,
  classifyDiffLines,
  nextDecisionIndex,
  resolveQuickDecisionShortcut,
} from './inbox-quick-decisions.js?v=1';
import {
  expandInlineNumberedList,
  formatNightlyDisplay,
  inboxItemKey,
  parseEvidenceLinks,
  parseMessageSummary,
  parseProposalDisplay,
  safeInboxUrl,
} from './inbox-format.js?v=5';
import { createSpeechInput, mergeSpeechDraft } from './remote-speech.js?v=8';

const relativeTime = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });

const inboxMarkdown = new MarkdownIt({ html: false, breaks: true, linkify: false });
// Never fetch arbitrary external images inside Inbox cards.
inboxMarkdown.renderer.rules.image = (tokens, index) => {
  const token = tokens[index];
  return inboxMarkdown.utils.escapeHtml(token.content || token.attrGet('src') || '');
};

const providerNames = {
  codex: 'Codex',
  claude: 'Claude',
  qodercli: 'Qoder',
  agy: 'AGY',
  shell: 'Shell',
};

const reviewKindLabels = {
  correction: '纠偏复盘',
  repeated_ask: '重复交代',
  skill_candidate: 'Skill 候选',
};

const dispatchStatusLabels = {
  launched: '独立会话已启动',
  submitted: '已投递到会话',
  accepted: '已采纳',
  unknown: '状态待核实',
  failed: '派发失败',
};

const TONE_PRIORITY = {
  danger: 0,
  warn: 1,
  accent: 2,
  success: 3,
  info: 4,
  neutral: 5,
};

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function field(label, input) {
  const node = el('label', label);
  input.setAttribute('aria-label', label);
  node.append(input);
  return node;
}

function option(text, value) {
  const node = el('option', text);
  node.value = value;
  return node;
}

function formatAge(timestamp) {
  if (!timestamp) return '';
  const seconds = Math.round((timestamp - Date.now()) / 1000);
  if (Math.abs(seconds) < 60) return '刚刚';
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return relativeTime.format(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return relativeTime.format(hours, 'hour');
  return relativeTime.format(Math.round(hours / 24), 'day');
}

function pillClassForTone(tone) {
  switch (tone) {
    case 'danger': return 'ws-pill ws-pill-danger';
    case 'warn': return 'ws-pill ws-pill-warn';
    case 'success': return 'ws-pill ws-pill-success';
    case 'info': return 'ws-pill ws-pill-info';
    case 'accent': return 'ws-pill ws-pill-accent';
    case 'session': return 'ws-pill ws-pill-session';
    default: return 'ws-pill';
  }
}

function renderSafeMarkdown(container, text, openPage = null) {
  container.innerHTML = inboxMarkdown.render(String(text || ''));
  for (const link of [...container.querySelectorAll('a')]) {
    const safe = safeInboxUrl(link.getAttribute('href') || '');
    if (safe) {
      link.setAttribute('href', safe);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      bindInPlacePageLink(link, safe, openPage);
    } else {
      link.replaceWith(...link.childNodes);
    }
  }
  for (const table of [...container.querySelectorAll('table')]) {
    const scroller = el('div', null, 'ws-inbox-table-scroll');
    scroller.tabIndex = 0;
    scroller.setAttribute('role', 'region');
    scroller.setAttribute('aria-label', '数据表格');
    table.replaceWith(scroller);
    scroller.append(table);
  }
}

function renderFormattedProse(rawText, { mode = 'summary', collapsible = true, openPage = null } = {}) {
  const wrap = el('div', null, 'ws-inbox-prose-wrap');
  const prose = el('div', null, 'ws-inbox-prose');
  let telemetry = [];
  let charCount = 0;
  let shouldCollapse = false;

  if (mode === 'summary') {
    const parsed = parseMessageSummary(rawText);
    telemetry = parsed.telemetry;
    charCount = parsed.charCount;
    shouldCollapse = collapsible && parsed.shouldCollapse;
    for (const sec of parsed.sections) {
      const block = el('div', null, 'ws-inbox-md-section');
      if (sec.label) {
        block.append(el('div', sec.label, 'ws-inbox-section-label'));
      }
      const mdHost = el('div', null, 'ws-inbox-md');
      renderSafeMarkdown(mdHost, sec.markdown, openPage);
      block.append(mdHost);
      prose.append(block);
    }
  } else {
    const formatted = expandInlineNumberedList(rawText);
    charCount = formatted.length;
    const lineCount = formatted.split('\n').filter((l) => l.trim()).length;
    shouldCollapse = collapsible && (charCount > 320 || lineCount > 6);
    const mdHost = el('div', null, 'ws-inbox-md');
    renderSafeMarkdown(mdHost, formatted, openPage);
    prose.append(mdHost);
  }

  wrap.append(prose);

  if (shouldCollapse) {
    prose.classList.add('is-collapsed');
    const toggleBtn = el('button', `展开全文（共 ${charCount.toLocaleString('zh-CN')} 字）`, 'ws-expand-btn');
    toggleBtn.type = 'button';
    toggleBtn.setAttribute('aria-expanded', 'false');
    toggleBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const collapsed = prose.classList.toggle('is-collapsed');
      toggleBtn.setAttribute('aria-expanded', String(!collapsed));
      toggleBtn.textContent = collapsed
        ? `展开全文（共 ${charCount.toLocaleString('zh-CN')} 字）`
        : '收起全文';
    });
    wrap.append(toggleBtn);
  }

  return { node: wrap, telemetry, charCount };
}

function localPageIdFromUrl(url) {
  const match = /^\/pages\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?:[?#]|$)/.exec(String(url || '').trim());
  return match ? match[1] : '';
}

function bindInPlacePageLink(anchor, url, openPage, meta = undefined) {
  if (typeof openPage !== 'function') return;
  const pageId = localPageIdFromUrl(url);
  if (!pageId) return;
  anchor.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    openPage(pageId, anchor, meta);
  });
}

function renderEvidenceRow(rawEvidence, primaryUrl = '', sourceSession = '', openPage = null) {
  const { links, notes } = parseEvidenceLinks(rawEvidence, primaryUrl, sourceSession);
  if (!links.length && !notes.length) return null;
  const row = el('div', null, 'ws-card-evidence-row');
  for (const item of links) {
    const a = el('a', `${item.label} ↗`, 'ws-evidence-chip');
    a.href = item.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    bindInPlacePageLink(a, item.url, openPage);
    row.append(a);
  }
  for (const note of notes) {
    row.append(el('span', note, 'ws-evidence-note'));
  }
  return row;
}

function proposalLinkUrl(proposal) {
  const direct = safeInboxUrl(proposal?.dispatchConfig?.url);
  if (direct) return direct;
  const match = String(proposal?.evidence || '').match(/\/pages\/[a-zA-Z0-9_-]+/);
  return match ? match[0] : '';
}

function proposalSourceSession(proposal) {
  const s = proposal?.dispatchConfig?.sourceSession;
  return typeof s === 'string' && s.trim() ? s.trim() : '';
}

function formatDispatchSummary(proposal) {
  const cfg = proposal.dispatchConfig || {};
  if (proposal.dispatchMode === 'project') {
    const provider = providerNames[cfg.provider] || cfg.provider || 'Agent';
    return `新建 ${provider} 独立会话 · ${cfg.cwd || '未指定目录'}`;
  }
  if (proposal.dispatchMode === 'session') {
    return `发送到会话 ${cfg.target?.session || '未指定'}`;
  }
  return '';
}

function dotTone(update) {
  if (update.needsUser || update.attentionKind === 'question' || update.attentionKind === 'failed') return 'attention';
  if (update.executionState === 'working' || update.executionState === 'background') return 'working';
  return 'idle';
}

export async function renderInbox(host, {
  token,
  jump,
  jumpByName,
  openTask,
  openPage = null,
  openAllInbox = null,
  onClose = null,
  onCountsChange,
  focusItemKey = '',
  initialData = null,
  onSelectItem = null,
  headerMeta = null,
  headerTools = null,
  renderOverflowMenu = null,
  backLabel = '返回会话',
  onBack = null,
}) {
  const singleItemMode = Boolean(focusItemKey);
  const view = el('section', null, singleItemMode ? 'ws-inbox ws-inbox-native' : 'ws-inbox');
  const toolbar = el('div', null, 'ws-inbox-toolbar');
  const summaryLine = el('p', '正在加载收件箱…', 'station-meta');
  const toolbarActions = el('div', null, 'station-actions');
  toolbar.append(summaryLine, toolbarActions);
  const notice = el('div', null, 'station-error ws-inbox-notice');
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  const composerHost = el('div');
  composerHost.hidden = true;
  const content = el('div', null, 'ws-inbox-sections');
  let nativeScroll = null;
  let nativeActionBar = null;
  let nativeActionBarInner = null;
  if (singleItemMode) {
    nativeScroll = el('div', null, 'ws-inbox-native-scroll');
    const nativeInner = el('div', null, 'ws-inbox-native-inner');
    nativeInner.append(composerHost, content);
    nativeScroll.append(nativeInner);
    nativeActionBar = el('div', null, 'ws-inbox-native-bar');
    nativeActionBar.hidden = true;
    nativeActionBarInner = el('div', null, 'ws-inbox-native-bar-inner');
    nativeActionBar.append(nativeActionBarInner);
    notice.className = 'ws-inbox-native-notice';
    view.append(nativeScroll, notice, nativeActionBar);
  } else if (headerTools) {
    view.append(notice, composerHost, content);
  } else {
    view.append(toolbar, notice, composerHost, content);
  }
  host.replaceChildren(view);

  let activeItemKey = String(focusItemKey || '');
  let activeItemIndex = 0;
  let singleItemEntries = [];
  let generation = 0;
  let viewMode = 'inbox';
  let todoFilter = 'all';
  let updateFilter = 'all';
  let readFilter = 'all';
  let latestData = null;
  let latestReadData = null;
  let todosOpen = true;
  let nightlyGroupOpen = false;
  let updatesOpen = false;
  let recentOpen = false;
  let focusedDecisionIndex = 0;
  let autoAdvance = true;
  let activeDecisionDeck = [];
  let shortcutBusy = false;
  let disposed = false;
  const activeSpeechInputs = new Set();

  function disposeSpeechInputs() {
    for (const speech of activeSpeechInputs) {
      try { speech.dispose?.(); } catch { /* Ignore speech teardown errors. */ }
    }
    activeSpeechInputs.clear();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    disposeSpeechInputs();
    window.removeEventListener('keydown', onQuickKeyDown);
  }

  function syncFocusedDecisionCard() {
    focusedDecisionIndex = clampDecisionIndex(focusedDecisionIndex, activeDecisionDeck.length);
    activeDecisionDeck.forEach((entry, idx) => {
      entry.card.classList.toggle('ws-decision-focused', idx === focusedDecisionIndex);
    });
    const counter = view.querySelector('.ws-deck-counter');
    if (counter) {
      counter.textContent = activeDecisionDeck.length
        ? `当前焦点 ${focusedDecisionIndex + 1} / ${activeDecisionDeck.length}`
        : '';
    }
  }

  function registerDecisionCard(card, { accept = null, skip = null } = {}) {
    const idx = activeDecisionDeck.length;
    activeDecisionDeck.push({ card, accept, skip });
    card.addEventListener('pointerdown', () => {
      focusedDecisionIndex = idx;
      syncFocusedDecisionCard();
    });
    return card;
  }

  function createQuickNoteControl(placeholder = '可选短评 / 语音备注…') {
    const row = el('div', null, 'ws-quick-note-row');
    const input = el('input', null, 'ws-quick-note-input');
    input.type = 'text';
    input.placeholder = placeholder;
    input.setAttribute('aria-label', placeholder);
    row.append(input);
    let baseDraft = '';
    const speech = createSpeechInput({
      scope: window,
      lang: document.documentElement.lang || navigator.language || 'zh-CN',
      onListeningChange: (listening) => {
        micBtn.classList.toggle('listening', listening);
        micBtn.setAttribute('aria-pressed', String(listening));
        micBtn.textContent = listening ? '⏹' : '🎤';
      },
      onTranscript: ({ transcript }) => {
        input.value = mergeSpeechDraft(baseDraft, transcript);
      },
      onError: (msg) => showNotice(msg),
    });
    const micBtn = el('button', '🎤', 'ws-quick-mic-btn');
    micBtn.type = 'button';
    micBtn.setAttribute('aria-label', '语音备注');
    micBtn.title = '语音输入备注';
    if (speech.supported) {
      activeSpeechInputs.add(speech);
      micBtn.addEventListener('click', () => {
        if (speech.active) {
          speech.stop();
          return;
        }
        baseDraft = input.value;
        speech.start();
      });
      row.append(micBtn);
    } else {
      speech.dispose?.();
    }
    return {
      node: row,
      value: () => input.value.trim(),
    };
  }

  function renderSoulDiffBlock(unifiedDiff) {
    const details = el('details', null, 'ws-soul-diff-wrap');
    details.append(el('summary', '查看 SOUL.md 变更预览'));
    const pre = el('pre', null, 'ws-soul-diff');
    pre.setAttribute('aria-label', 'SOUL.md 变更预览');
    for (const line of classifyDiffLines(unifiedDiff)) {
      pre.append(el('span', `${line.text}\n`, `ws-diff-line ws-diff-${line.kind}`));
    }
    details.append(pre);
    return details;
  }

  function onQuickKeyDown(event) {
    if (disposed || !view.isConnected) {
      dispose();
      return;
    }
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
    if (view.closest('[hidden]') || document.querySelector('dialog[open]')) return;
    if (viewMode !== 'inbox' || !activeDecisionDeck.length || !todosOpen) return;
    const action = resolveQuickDecisionShortcut(event);
    if (!action) return;
    event.preventDefault();
    if (action === 'next' || action === 'prev') {
      if (singleItemMode) {
        if (singleItemEntries.length > 1) {
          const nextIdx = nextDecisionIndex(activeItemIndex, singleItemEntries.length, action);
          selectSingleEntryByIndex(nextIdx);
        }
        return;
      }
      focusedDecisionIndex = nextDecisionIndex(focusedDecisionIndex, activeDecisionDeck.length, action);
      syncFocusedDecisionCard();
      activeDecisionDeck[focusedDecisionIndex]?.card?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    const current = activeDecisionDeck[clampDecisionIndex(focusedDecisionIndex, activeDecisionDeck.length)];
    if (!current || shortcutBusy) return;
    const handler = action === 'accept' ? current.accept : action === 'skip' ? current.skip : null;
    if (typeof handler !== 'function') return;
    shortcutBusy = true;
    showNotice('');
    Promise.resolve()
      .then(() => handler())
      .catch((error) => {
        if (view.isConnected && !disposed) showNotice(error?.message || '快捷操作失败');
      })
      .finally(() => {
        shortcutBusy = false;
      });
  }
  window.addEventListener('keydown', onQuickKeyDown);

  function showNotice(message, isError = true, { undoLabel = '', onUndo = null } = {}) {
    notice.hidden = !message;
    notice.replaceChildren();
    if (!message) return;
    if (singleItemMode) {
      notice.className = `ws-inbox-native-notice${isError ? ' is-error' : ''}`;
      const inner = el('div', null, 'ws-inbox-native-notice-inner');
      inner.append(el('span', message));
      if (undoLabel && typeof onUndo === 'function') {
        inner.append(actionButton(undoLabel, onUndo, 'ws-notice-undo'));
      }
      notice.append(inner);
      return;
    }
    notice.className = isError ? 'station-error' : 'station-meta';
    notice.append(el('span', message));
  }

  async function request(path, method = 'GET', data) {
    const headers = { Authorization: 'Bearer ' + token() };
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, {
      method,
      headers,
      body: data === undefined ? undefined : JSON.stringify(data),
      cache: 'no-store',
    });
    const json = res.status === 204 ? {} : await res.json();
    if (!res.ok) throw new Error(json.error || `请求失败（${res.status}）`);
    return json;
  }

  function actionButton(text, handler, className = '') {
    const btn = el('button', text, className);
    btn.type = 'button';
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      showNotice('');
      try { await handler(btn); }
      catch (error) { showNotice(error.message || '操作失败'); }
      finally { btn.disabled = false; }
    });
    return btn;
  }

  function dispatchableSessions() {
    return (latestData?.updates || []).filter(u =>
      u.target && ['codex', 'claude', 'qodercli', 'agy'].includes(u.provider),
    );
  }

  function buildDispatchControls({ mode = 'project', provider = 'codex', cwd = '', target = null }) {
    const wrap = el('div', null, 'ws-dispatch-fields');
    const modeSelect = el('select');
    modeSelect.append(
      option('新建独立会话（按项目目录）', 'project'),
      option('发送到已有运行中会话', 'session'),
      option('仅记录采纳，不立即派工', 'none'),
    );
    modeSelect.value = mode;

    const projectBox = el('div', null, 'ws-dispatch-sub');
    const providerSelect = el('select');
    providerSelect.append(option('Codex', 'codex'), option('Claude Code', 'claude'), option('Qoder CLI', 'qodercli'));
    providerSelect.value = ['codex', 'claude', 'qodercli'].includes(provider) ? provider : 'codex';
    const cwdInput = el('input');
    cwdInput.placeholder = '/data/code/project';
    cwdInput.value = cwd || '';
    projectBox.append(field('执行 Agent', providerSelect), field('项目目录（绝对路径）', cwdInput));

    const sessionBox = el('div', null, 'ws-dispatch-sub');
    const sessionSelect = el('select');
    const candidates = dispatchableSessions();
    sessionSelect.append(option(candidates.length ? '选择运行中的 Agent 会话' : '暂无可派工的运行中会话', ''));
    for (const item of candidates) {
      const value = JSON.stringify(item.target);
      const opt = option(`${item.session} · ${providerNames[item.provider] || item.provider}`, value);
      sessionSelect.append(opt);
      if (target && item.target.session === target.session && item.target.threadId === target.threadId) {
        sessionSelect.value = value;
      }
    }
    sessionBox.append(field('目标会话', sessionSelect));

    const syncVisibility = () => {
      projectBox.hidden = modeSelect.value !== 'project';
      sessionBox.hidden = modeSelect.value !== 'session';
    };
    modeSelect.addEventListener('change', syncVisibility);
    syncVisibility();

    wrap.append(field('派工方式', modeSelect), projectBox, sessionBox);
    return {
      node: wrap,
      read() {
        const dispatchMode = modeSelect.value;
        if (dispatchMode === 'project') {
          return { dispatchMode, project: { provider: providerSelect.value, cwd: cwdInput.value.trim() } };
        }
        if (dispatchMode === 'session') {
          if (!sessionSelect.value) throw new Error('请选择一个运行中的目标会话');
          return { dispatchMode, target: JSON.parse(sessionSelect.value) };
        }
        return { dispatchMode: 'none' };
      },
    };
  }

  function openComposer(prefill = {}) {
    composerHost.hidden = false;
    const card = el('section', null, 'station-card ws-inbox-composer');
    const head = el('div', null, 'ws-inbox-card-head');
    head.append(el('strong', prefill.fromNightly ? '将夜间复盘转为派工提议' : '新建提议任务 / 发现'));
    head.append(actionButton('收起', () => { composerHost.hidden = true; composerHost.replaceChildren(); }, 'station-secondary'));

    const form = el('form');
    const titleInput = el('input');
    titleInput.required = true;
    titleInput.maxLength = 256;
    titleInput.placeholder = '例如：补齐并发测试并更新文档';
    titleInput.value = prefill.title || '';

    const kindSelect = el('select');
    kindSelect.append(option('待批准任务（Proposed Task）', 'task'), option('发现（Finding）', 'finding'));
    kindSelect.value = prefill.kind || 'task';

    const summaryInput = el('textarea');
    summaryInput.maxLength = 4000;
    summaryInput.placeholder = '背景与目标说明（可选）';
    summaryInput.value = prefill.summary || '';

    const promptInput = el('textarea');
    promptInput.maxLength = 12000;
    promptInput.placeholder = '批准后将发送给 Agent 的具体执行指令';
    promptInput.value = prefill.prompt || '';

    const evidenceInput = el('input');
    evidenceInput.maxLength = 4000;
    evidenceInput.placeholder = '来源会话、日志或依据（可选）';
    evidenceInput.value = prefill.evidence || '';

    const defaultCwd = prefill.cwd || latestData?.updates?.find(u => u.cwd)?.cwd || '';
    const dispatch = buildDispatchControls({
      mode: prefill.dispatchMode || (defaultCwd ? 'project' : 'none'),
      provider: prefill.provider || 'codex',
      cwd: defaultCwd,
    });

    const saveBtn = el('button', '加入 Inbox', 'station-primary');
    saveBtn.type = 'submit';
    form.append(
      field('标题', titleInput),
      field('类型', kindSelect),
      field('摘要', summaryInput),
      field('执行提示词', promptInput),
      field('依据 / 来源说明', evidenceInput),
      dispatch.node,
      saveBtn,
    );
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (saveBtn.disabled) return;
      saveBtn.disabled = true;
      showNotice('');
      try {
        const dispatchPayload = dispatch.read();
        await request('/api/workstation/proposals', 'POST', {
          title: titleInput.value.trim(),
          kind: kindSelect.value,
          summary: summaryInput.value.trim(),
          prompt: promptInput.value.trim(),
          evidence: evidenceInput.value.trim(),
          source: prefill.source || 'manual',
          ...(prefill.dedupeKey ? { dedupeKey: prefill.dedupeKey } : {}),
          ...dispatchPayload,
        });
        if (prefill.fromNightly) {
          await request(`/api/nightly-reviews/${encodeURIComponent(prefill.fromNightly.date)}/decisions`, 'POST', {
            id: prefill.fromNightly.id,
            status: 'approved',
          }).catch(() => {});
        }
        composerHost.hidden = true;
        composerHost.replaceChildren();
        await load();
        showNotice('已添加到 Inbox 待处理列表。', false);
      } catch (error) {
        showNotice(error.message || '创建提议失败');
      } finally {
        saveBtn.disabled = false;
      }
    });

    card.append(head, form);
    composerHost.replaceChildren(card);
    titleInput.focus();
  }

  function renderInteractionCard(item, { expandProse = false } = {}) {
    const card = el('article', null, 'station-card ws-inbox-card ws-tone-warn');
    const top = el('div', null, 'ws-card-top');
    const badges = el('div', null, 'ws-card-badges');
    badges.append(el('span', item.label || '待处理', 'ws-pill ws-pill-warn'));
    if (item.target?.session) {
      badges.append(el('span', item.target.session, 'ws-pill ws-pill-session'));
    }
    if (item.target?.provider) {
      badges.append(el('span', providerNames[item.target.provider] || item.target.provider, 'ws-pill'));
    }
    top.append(badges);
    card.append(top);

    const { node: proseNode } = renderFormattedProse(item.text || '', { mode: 'interaction', collapsible: !expandProse });
    card.append(proseNode);

    if (item.kind === 'note' && item.actionable) {
      const noteCtrl = createQuickNoteControl('补充批示或直接输入回复（可选，支持语音）…');
      card.append(noteCtrl.node);

      const resolveNote = async (decision) => {
        const note = noteCtrl.value();
        if (decision === 'reply' && !note) {
          showNotice('请先在输入框填写要回复给会话的内容，或直接点击「批准」。');
          noteCtrl.node.querySelector('input')?.focus();
          return;
        }
        await request('/api/workstation/inbox/note/resolve', 'POST', {
          key: item.key,
          target: item.target,
          decision,
          ...(note ? { note } : {}),
        });
        if (!autoAdvance) focusedDecisionIndex = 0;
        await load();
        if (decision === 'approve') showNotice(`已批准并通知会话 ${item.target?.session || ''}。`, false);
        else if (decision === 'reply') showNotice(`已发送回复至会话 ${item.target?.session || ''}。`, false);
        else showNotice('已忽略该条待确认提醒。', false);
      };

      const footer = el('div', null, 'ws-card-footer');
      const actions = el('div', null, 'station-actions');
      actions.append(
        actionButton('★ 批准', () => resolveNote('approve'), 'station-primary'),
        actionButton('发送回复', () => resolveNote('reply')),
        actionButton('忽略', () => resolveNote('dismiss'), 'station-secondary'),
      );
      if (item.target) {
        actions.append(actionButton(`打开会话 ${item.target.session || ''}`.trim(), () => jump(item.target, item.anchor || ''), 'station-secondary'));
      }
      footer.append(actions);
      card.append(footer);

      return registerDecisionCard(card, {
        accept: () => resolveNote('approve'),
        skip: () => resolveNote('dismiss'),
      });
    }

    const sendAnswer = async value => {
      await request('/api/workstation/pending/answer', 'POST', { key: item.key, target: item.target, ...value });
      await load();
    };

    if (item.actionable && item.kind !== 'approval' && !item.options?.length) {
      const form = el('form', null, 'ws-inline-form');
      const input = el('input');
      input.required = true;
      input.placeholder = '输入回答…';
      const sendBtn = el('button', '发送回答', 'station-primary');
      sendBtn.type = 'submit';
      form.append(input, sendBtn);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (sendBtn.disabled) return;
        sendBtn.disabled = true;
        try { await sendAnswer({ answer: input.value }); }
        catch (error) { showNotice(error.message); }
        finally { sendBtn.disabled = false; }
      });
      card.append(form);
    }

    const footer = el('div', null, 'ws-card-footer');
    const actions = el('div', null, 'station-actions');
    if (!item.actionable) {
      actions.append(actionButton(`回到会话 ${item.target?.session || ''}`.trim(), () => jump(item.target, item.anchor || ''), 'station-primary'));
    } else if (item.kind === 'approval') {
      actions.append(
        actionButton('允许', () => sendAnswer({ decision: 'accept' }), 'station-primary'),
        actionButton('拒绝', () => sendAnswer({ decision: 'decline' }), 'station-secondary'),
      );
      if (item.target) actions.append(actionButton('打开原会话', () => jump(item.target, item.anchor || ''), 'station-secondary'));
    } else {
      if (item.options?.length) {
        for (const opt of item.options) actions.append(actionButton(opt, () => sendAnswer({ answer: opt })));
      }
      if (item.target) actions.append(actionButton('打开原会话', () => jump(item.target, item.anchor || ''), 'station-secondary'));
    }
    footer.append(actions);
    card.append(footer);

    return registerDecisionCard(card, {
      accept: !item.actionable
        ? () => jump(item.target, item.anchor || '')
        : item.kind === 'approval'
          ? () => sendAnswer({ decision: 'accept' })
          : (item.options?.length ? () => sendAnswer({ answer: item.options[0] }) : null),
      skip: item.actionable && item.kind === 'approval' ? () => sendAnswer({ decision: 'decline' }) : null,
    });
  }

  function renderApprovalCard(item) {
    const card = el('article', null, 'station-card ws-inbox-card ws-tone-warn');
    const top = el('div', null, 'ws-card-top');
    const badges = el('div', null, 'ws-card-badges');
    badges.append(
      el('span', '风控审批', 'ws-pill ws-pill-warn'),
      el('span', '★ 推荐批准', 'ws-pill ws-pill-recommend'),
    );
    if (item.sessionName) badges.append(el('span', item.sessionName, 'ws-pill ws-pill-session'));
    top.append(badges, el('span', formatAge(item.createdAt), 'ws-card-time'));

    const titleEl = el('h4', item.summary, 'ws-card-title');
    const sub = [item.scopeKey && item.scopeKey !== item.sessionName ? item.scopeKey : '', item.action?.kind].filter(Boolean).join(' · ');
    const noteCtrl = createQuickNoteControl('审批备注（可选，支持语音）…');

    const resolve = async (decision) => {
      const decisionNote = noteCtrl.value();
      await request(`/api/always-on/approvals/${encodeURIComponent(item.id)}/resolve`, 'POST', {
        decision,
        ...(decisionNote ? { decisionNote } : {}),
      });
      if (!autoAdvance) focusedDecisionIndex = 0;
      await load();
      if (singleItemMode) showNotice(decision === 'approved' ? '已批准该条风控审批。' : '已拒绝该条风控审批。', false);
    };

    const footer = el('div', null, 'ws-card-footer');
    const actions = el('div', null, 'station-actions');
    actions.append(
      actionButton('★ 批准', () => resolve('approved'), 'station-primary'),
      actionButton('拒绝', () => resolve('rejected'), 'station-secondary'),
    );
    footer.append(actions);

    card.append(top, titleEl);
    if (sub) card.append(el('p', sub, 'station-meta ws-card-subline'));
    card.append(noteCtrl.node, footer);
    return registerDecisionCard(card, {
      accept: () => resolve('approved'),
      skip: () => resolve('rejected'),
    });
  }

  function renderProposalCard(proposal, { display = parseProposalDisplay(proposal), expandProse = false } = {}) {
    const card = el('article', null, `station-card ws-inbox-card ws-proposal-card ws-tone-${display.cardTone}`);
    const isFinding = proposal.kind === 'finding';
    const isDailyReport = proposal.source === 'daily_report';
    const isSignalCard = ['daily_report', 'invest_monitor', 'session_signal', 'quant_researcher', 'quant_weekly_reflection'].includes(proposal.source);
    const linkUrl = proposalLinkUrl(proposal);
    const sourceSession = proposalSourceSession(proposal);

    // Zone 1: Top badge row + relative time
    const top = el('div', null, 'ws-card-top');
    const badgesWrap = el('div', null, 'ws-card-badges');
    for (const badge of display.badges) {
      badgesWrap.append(el('span', badge.label, pillClassForTone(badge.tone)));
    }
    const timeLabel = formatAge(proposal.createdAt) || display.dateTag;
    top.append(badgesWrap);
    if (timeLabel) top.append(el('span', timeLabel, 'ws-card-time'));
    card.append(top);

    // Zone 2: Dedicated full-width title (directly links to archived report page when available)
    const pageMeta = {
      title: display.title,
      inboxProposalId: proposal.id,
      inboxItemKey: inboxItemKey('proposal', proposal),
    };
    const titleEl = el('h4', null, 'ws-card-title');
    if (linkUrl) {
      const titleLink = el('a', display.title, 'ws-card-title-link');
      titleLink.href = linkUrl;
      titleLink.target = '_blank';
      titleLink.rel = 'noopener noreferrer';
      bindInPlacePageLink(titleLink, linkUrl, openPage, pageMeta);
      titleEl.append(titleLink);
    } else {
      titleEl.textContent = display.title;
    }
    if (display.rawTitle && display.rawTitle !== display.title) titleEl.title = display.rawTitle;
    card.append(titleEl);

    // Zone 3: Rich formatted summary + subtle telemetry + clickable evidence chips
    let telemetry = [];
    if (proposal.summary) {
      const rendered = renderFormattedProse(proposal.summary, { mode: 'summary', collapsible: !expandProse, openPage });
      telemetry = rendered.telemetry;
      card.append(rendered.node);
    }

    const evidenceRow = renderEvidenceRow(proposal.evidence, linkUrl, sourceSession, openPage);
    if (evidenceRow) card.append(evidenceRow);

    if (proposal.status === 'failed' && proposal.dispatchResult?.error) {
      card.append(el('p', `上次派发失败：${proposal.dispatchResult.error}`, 'station-error ws-card-error'));
    }

    const dispatchMeta = formatDispatchSummary(proposal);
    const metaChips = [...telemetry, dispatchMeta].filter(Boolean);
    if (metaChips.length) {
      card.append(el('p', metaChips.join(' · '), 'station-meta ws-card-telemetry'));
    }

    const noteCtrl = proposal.status !== 'dispatching' && !isSignalCard
      ? createQuickNoteControl('快速决定短评（可选，支持语音）…')
      : null;
    if (noteCtrl) card.append(noteCtrl.node);

    // Zone 4: Clear footer actions bar
    const doAccept = async () => {
      const note = noteCtrl ? noteCtrl.value() : '';
      const result = await request(`/api/workstation/proposals/${encodeURIComponent(proposal.id)}/accept`, 'POST', note ? { note } : {});
      if (!autoAdvance) focusedDecisionIndex = 0;
      await load();
      const spawned = result.proposal?.dispatchResult?.sessionName;
      if (spawned) showNotice(`已批准并派工至会话 ${spawned}。`, false);
      else if (singleItemMode && proposal.dispatchMode === 'none') {
        showNotice(`已处理「${display.title}」。`, false, {
          undoLabel: '撤回',
          onUndo: async () => {
            await request(`/api/workstation/proposals/${encodeURIComponent(proposal.id)}/reopen`, 'POST', {});
            activeItemKey = inboxItemKey('proposal', proposal);
            await load();
            showNotice(`已撤回「${display.title}」。`, false);
          },
        });
      } else showNotice(`已处理「${display.title}」。`, false);
    };
    const doDismiss = async () => {
      const note = noteCtrl ? noteCtrl.value() : '';
      await request(`/api/workstation/proposals/${encodeURIComponent(proposal.id)}/dismiss`, 'POST', note ? { note } : {});
      if (!autoAdvance) focusedDecisionIndex = 0;
      await load();
      if (singleItemMode) {
        showNotice(`已忽略「${display.title}」。`, false, {
          undoLabel: '撤回',
          onUndo: async () => {
            await request(`/api/workstation/proposals/${encodeURIComponent(proposal.id)}/reopen`, 'POST', {});
            activeItemKey = inboxItemKey('proposal', proposal);
            await load();
            showNotice(`已撤回「${display.title}」。`, false);
          },
        });
      }
    };

    const footer = el('div', null, 'ws-card-footer');
    const actions = el('div', null, 'station-actions');
    if (linkUrl) {
      const openLink = el('a', isDailyReport ? '阅读完整日报 ↗' : '阅读完整报告 ↗', 'station-primary');
      openLink.href = linkUrl;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      bindInPlacePageLink(openLink, linkUrl, openPage, pageMeta);
      actions.append(openLink);
    }
    if (sourceSession) {
      actions.append(actionButton(`打开会话 ${sourceSession}`, () => jumpByName(sourceSession), linkUrl ? '' : 'station-primary'));
    }
    const hasPrimaryJump = Boolean(linkUrl || sourceSession);
    const primaryLabel = proposal.dispatchMode !== 'none'
      ? (proposal.status === 'failed' ? '重试派工' : '★ 批准并派工')
      : (isSignalCard ? '标为已读' : (isFinding ? '知道了' : '★ 批准'));
    if (proposal.status !== 'dispatching') {
      actions.append(actionButton(primaryLabel, doAccept, hasPrimaryJump ? '' : 'station-primary'));
      actions.append(actionButton('忽略', doDismiss, 'station-secondary'));
    } else {
      actions.append(el('span', '正在派发…', 'station-meta'));
    }
    footer.append(actions);
    card.append(footer);

    if (proposal.status !== 'dispatching' && !isSignalCard) {
      const adjust = el('details', null, 'ws-proposal-adjust');
      adjust.append(el('summary', '查看 / 调整派工配置'));
      const form = el('form');
      const promptInput = el('textarea');
      promptInput.value = proposal.prompt || '';
      promptInput.placeholder = '执行提示词';
      const dispatch = buildDispatchControls({
        mode: proposal.dispatchMode || 'none',
        provider: proposal.dispatchConfig?.provider || 'codex',
        cwd: proposal.dispatchConfig?.cwd || latestData?.updates?.find(u => u.cwd)?.cwd || '',
        target: proposal.dispatchConfig?.target || null,
      });
      const goBtn = el('button', '按此配置批准并派工', 'station-primary');
      goBtn.type = 'submit';
      form.append(field('执行提示词', promptInput), dispatch.node, goBtn);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (goBtn.disabled) return;
        goBtn.disabled = true;
        showNotice('');
        try {
          const override = dispatch.read();
          const result = await request(`/api/workstation/proposals/${encodeURIComponent(proposal.id)}/accept`, 'POST', {
            prompt: promptInput.value.trim(),
            ...override,
          });
          await load();
          const spawned = result.proposal?.dispatchResult?.sessionName;
          if (spawned) showNotice(`已批准并派工至会话 ${spawned}。`, false);
        } catch (error) {
          showNotice(error.message || '派工失败');
        } finally {
          goBtn.disabled = false;
        }
      });
      adjust.append(form);
      card.append(adjust);
    }

    return registerDecisionCard(card, {
      accept: proposal.status !== 'dispatching' ? doAccept : null,
      skip: proposal.status !== 'dispatching' ? doDismiss : null,
    });
  }

  function renderNightlyCard(item, { register = true } = {}) {
    const info = formatNightlyDisplay(item);
    const card = el('article', null, 'station-card ws-inbox-card ws-nightly-card');
    const top = el('div', null, 'ws-card-top');
    const badges = el('div', null, 'ws-card-badges');
    badges.append(
      el('span', info.hasSoulDiff ? 'SOUL 进化' : (reviewKindLabels[item.kind] || '夜间复盘'), 'ws-pill ' + (info.hasSoulDiff ? 'ws-pill-recommend' : '')),
      el('span', info.id, 'ws-pill'),
    );
    if (info.targetLabel) badges.append(el('span', info.targetLabel, 'ws-pill'));
    for (const s of info.sessions) badges.append(el('span', s, 'ws-pill ws-pill-session'));
    top.append(badges, el('span', info.date, 'ws-card-time'));

    const titleEl = el('h4', info.title, 'ws-card-title');
    card.append(top, titleEl);

    if (info.evidence) {
      card.append(el('p', info.evidence, 'ws-inbox-evidence ws-nightly-quote'));
    }
    if (info.suggestion) {
      card.append(el('p', info.suggestion, 'station-meta ws-card-subline'));
    }
    if (info.hasSoulDiff) {
      card.append(renderSoulDiffBlock(item.soulDiff));
    }

    const noteCtrl = createQuickNoteControl('复盘审批备注（可选，支持语音）…');
    const noteWrap = el('details', null, 'ws-proposal-adjust');
    noteWrap.append(el('summary', '添加备注'), noteCtrl.node);
    card.append(noteWrap);

    const decideNightly = async (status, applyToSoul = false) => {
      const note = noteCtrl.value();
      await request(`/api/nightly-reviews/${encodeURIComponent(item.date)}/decisions`, 'POST', {
        id: item.id,
        status,
        ...(applyToSoul ? { applyToSoul: true } : {}),
        ...(note ? { note } : {}),
      });
      if (!autoAdvance) focusedDecisionIndex = 0;
      await load();
      if (applyToSoul) showNotice(`已备份并写入 ${item.botName || item.botId} 的 SOUL.md。`, false);
      else if (singleItemMode) showNotice(status === 'approved' ? '已批准该条夜间复盘。' : '已忽略该条夜间复盘。', false);
    };

    const footer = el('div', null, 'ws-card-footer');
    const actions = el('div', null, 'station-actions');
    if (info.hasSoulDiff) {
      actions.append(actionButton('★ 写入 SOUL.md', () => decideNightly('approved', true), 'station-primary'));
    }
    actions.append(
      actionButton('转为派工任务', () => openComposer({
        title: `落实复盘 ${item.id}：${info.title}`,
        summary: item.suggestion,
        evidence: `${item.date}（会话：${info.sessions.join(', ')}）${item.evidence}`,
        prompt: `根据夜间复盘提案（${item.date} ${item.id}）：\n- 建议落点：${item.target}\n- 证据：${item.evidence}\n- 建议：${item.suggestion}\n请先核对目标文件与上下文，再实施最小、可验证的改动。`,
        source: 'nightly_review',
        dedupeKey: `nightly:${item.date}:${item.id}`,
        fromNightly: { date: item.date, id: item.id },
      }), info.hasSoulDiff ? '' : 'station-primary'),
      actionButton(info.hasSoulDiff ? '仅标记通过' : '批准记录', () => decideNightly('approved', false)),
      actionButton('忽略', () => decideNightly('rejected', false), 'station-secondary'),
    );
    footer.append(actions);
    card.append(footer);

    if (!register) return card;
    return registerDecisionCard(card, {
      accept: () => decideNightly('approved', info.hasSoulDiff),
      skip: () => decideNightly('rejected', false),
    });
  }

  function renderUpdateRow(update) {
    const row = actionButton('', () => {
      if (update.target) return jump(update.target, update.sourceTurnId ? `turn:${update.sourceTurnId}` : '');
      return jumpByName(update.session);
    }, 'ws-update-row');
    const dot = el('span', '', `ws-update-dot ${dotTone(update)}`);
    dot.setAttribute('aria-hidden', 'true');
    const copy = el('div', null, 'ws-update-copy');
    const line1 = el('div', null, 'ws-update-head');
    line1.append(el('strong', update.session));
    line1.append(el('span', providerNames[update.provider] || update.provider, 'ws-pill'));
    const context = [update.bot?.name, update.task?.title].filter(Boolean).join(' · ');
    if (context) line1.append(el('span', context, 'ws-update-context'));
    line1.append(el('span', `${update.statusLabel}${update.activityAt ? ' · ' + formatAge(update.activityAt) : ''}`, 'ws-update-time'));

    const text = update.needsUser
      ? `待确认：${update.needsUser}`
      : (update.summary || (update.cwd ? `目录：${update.cwd}` : '运行中，暂无进度摘要'));
    copy.append(line1, el('p', text, 'ws-update-summary'));
    if (update.nextStep && !update.needsUser) {
      copy.append(el('p', `下一步：${update.nextStep}`, 'ws-update-next'));
    }
    row.append(dot, copy);
    return row;
  }

  function canReopenProposal(proposal) {
    return proposal && (proposal.status === 'dismissed' || proposal.dispatchMode === 'none');
  }

  function renderReadProposalCard(proposal) {
    const display = parseProposalDisplay(proposal);
    const card = el('article', null, `station-card ws-inbox-card ws-read-card ws-tone-${display.cardTone}`);
    const isDailyReport = proposal.source === 'daily_report';
    const isSignalCard = ['daily_report', 'invest_monitor', 'session_signal', 'quant_researcher', 'quant_weekly_reflection'].includes(proposal.source);
    const statusText = proposal.status === 'dismissed'
      ? '已忽略'
      : (isSignalCard && proposal.dispatchMode === 'none'
        ? '已读'
        : (dispatchStatusLabels[proposal.dispatchResult?.status] || '已批准'));
    const sourceSession = proposalSourceSession(proposal);
    const linkUrl = proposalLinkUrl(proposal);

    const top = el('div', null, 'ws-card-top');
    const badgesWrap = el('div', null, 'ws-card-badges');
    for (const badge of display.badges) {
      badgesWrap.append(el('span', badge.label, pillClassForTone(badge.tone)));
    }
    badgesWrap.append(el('span', statusText, 'ws-pill'));
    top.append(badgesWrap, el('span', formatAge(proposal.decidedAt || proposal.updatedAt), 'ws-card-time'));
    const readTitleEl = el('h4', null, 'ws-card-title');
    if (linkUrl) {
      const readTitleLink = el('a', display.title, 'ws-card-title-link');
      readTitleLink.href = linkUrl;
      readTitleLink.target = '_blank';
      readTitleLink.rel = 'noopener noreferrer';
      bindInPlacePageLink(readTitleLink, linkUrl, openPage, { title: display.title });
      readTitleEl.append(readTitleLink);
    } else {
      readTitleEl.textContent = display.title;
    }
    card.append(top, readTitleEl);

    if (proposal.summary) {
      const rendered = renderFormattedProse(proposal.summary, { mode: 'summary', openPage });
      card.append(rendered.node);
    }
    const evidenceRow = renderEvidenceRow(proposal.evidence, linkUrl, sourceSession, openPage);
    if (evidenceRow) card.append(evidenceRow);

    const meta = [
      proposal.dispatchResult?.sessionName ? `执行会话 ${proposal.dispatchResult.sessionName}` : '',
      proposal.dispatchResult?.error || '',
      proposal.decisionNote ? `备注：${proposal.decisionNote}` : '',
    ].filter(Boolean).join(' · ');
    if (meta) card.append(el('p', meta, 'station-meta ws-card-telemetry'));

    const footer = el('div', null, 'ws-card-footer');
    const actions = el('div', null, 'station-actions');
    if (linkUrl) {
      const openLink = el('a', isDailyReport ? '阅读完整日报 ↗' : '阅读完整报告 ↗', 'station-primary');
      openLink.href = linkUrl;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      bindInPlacePageLink(openLink, linkUrl, openPage, { title: display.title });
      actions.append(openLink);
    }
    if (sourceSession) {
      actions.append(actionButton(`打开会话 ${sourceSession}`, () => jumpByName(sourceSession), linkUrl ? '' : 'station-primary'));
    }
    if (proposal.dispatchResult?.target) {
      actions.append(actionButton('打开执行会话', () => jump(proposal.dispatchResult.target)));
    } else if (proposal.dispatchResult?.sessionName) {
      actions.append(actionButton('打开执行会话', () => jumpByName(proposal.dispatchResult.sessionName)));
    }
    if (proposal.dispatchResult?.taskId && openTask) {
      actions.append(actionButton('任务详情', () => openTask(proposal.dispatchResult.taskId), 'station-secondary'));
    }
    if (canReopenProposal(proposal)) {
      actions.append(actionButton('标为未读', async () => {
        await request(`/api/workstation/proposals/${encodeURIComponent(proposal.id)}/reopen`, 'POST', {});
        showNotice(`已将「${display.title}」重新标为未读。`, false);
        await refreshCurrentView();
      }, 'station-secondary'));
    }
    if (actions.childElementCount) {
      footer.append(actions);
      card.append(footer);
    }
    return card;
  }

  function renderReadNightlyCard(item) {
    const info = formatNightlyDisplay(item);
    const card = el('article', null, 'station-card ws-inbox-card ws-read-card');
    const top = el('div', null, 'ws-card-top');
    const badges = el('div', null, 'ws-card-badges');
    badges.append(
      el('span', item.status === 'approved' ? '已批准复盘' : '已忽略复盘', 'ws-pill'),
      el('span', info.id, 'ws-pill'),
    );
    top.append(badges, el('span', info.date, 'ws-card-time'));
    card.append(top, el('h4', info.title, 'ws-card-title'));
    if (info.evidence) card.append(el('p', info.evidence, 'ws-inbox-evidence ws-nightly-quote'));
    if (info.suggestion) card.append(el('p', info.suggestion, 'station-meta ws-card-subline'));
    return card;
  }

  function renderReadApprovalCard(item) {
    const card = el('article', null, 'station-card ws-inbox-card ws-read-card');
    const top = el('div', null, 'ws-card-top');
    const badges = el('div', null, 'ws-card-badges');
    badges.append(el('span', item.status === 'approved' ? '已批准审批' : '已拒绝审批', 'ws-pill'));
    if (item.sessionName) badges.append(el('span', item.sessionName, 'ws-pill ws-pill-session'));
    top.append(badges, el('span', formatAge(item.resolvedAt || item.createdAt), 'ws-card-time'));
    const meta = [item.scopeKey && item.scopeKey !== item.sessionName ? item.scopeKey : '', item.action?.kind].filter(Boolean).join(' · ');
    card.append(top, el('h4', item.summary, 'ws-card-title'));
    if (meta) card.append(el('p', meta, 'station-meta ws-card-subline'));
    return card;
  }

  function renderRecentProposal(proposal) {
    const display = parseProposalDisplay(proposal);
    const row = el('div', null, 'ws-recent-row');
    const info = el('div', null, 'ws-recent-info');
    const isDailyReport = proposal.source === 'daily_report';
    const isSignalCard = ['daily_report', 'invest_monitor', 'session_signal', 'quant_researcher', 'quant_weekly_reflection'].includes(proposal.source);
    const statusText = proposal.status === 'dismissed'
      ? '已忽略'
      : (isSignalCard && proposal.dispatchMode === 'none'
        ? '已读'
        : (dispatchStatusLabels[proposal.dispatchResult?.status] || '已批准'));
    const head = el('div', null, 'ws-recent-head');
    if (display.badges[0]) head.append(el('span', display.badges[0].label, pillClassForTone(display.badges[0].tone)));
    head.append(el('strong', display.title));

    const meta = [
      statusText,
      proposal.dispatchResult?.sessionName ? `会话 ${proposal.dispatchResult.sessionName}` : '',
      proposal.dispatchResult?.error || '',
      formatAge(proposal.decidedAt || proposal.updatedAt),
    ].filter(Boolean).join(' · ');
    info.append(head, el('span', meta, 'station-meta'));
    if (proposal.summary) {
      const parsed = parseMessageSummary(proposal.summary);
      const preview = parsed.sections.map((s) => s.markdown).join(' ').replace(/[*`#>-]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (preview) info.append(el('p', preview.length > 160 ? `${preview.slice(0, 159)}…` : preview, 'ws-recent-summary'));
    }
    const actions = el('div', null, 'station-actions');
    const sourceSession = proposalSourceSession(proposal);
    if (sourceSession) {
      actions.append(actionButton(`打开会话 ${sourceSession}`, () => jumpByName(sourceSession)));
    }
    const linkUrl = proposalLinkUrl(proposal);
    if (linkUrl) {
      const openLink = el('a', isDailyReport ? '打开日报 ↗' : '打开页面 ↗');
      openLink.href = linkUrl;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      actions.append(openLink);
    }
    if (proposal.dispatchResult?.target) {
      actions.append(actionButton('打开执行会话', () => jump(proposal.dispatchResult.target)));
    } else if (proposal.dispatchResult?.sessionName) {
      actions.append(actionButton('打开执行会话', () => jumpByName(proposal.dispatchResult.sessionName)));
    }
    if (proposal.dispatchResult?.taskId && openTask) {
      actions.append(actionButton('任务详情', () => openTask(proposal.dispatchResult.taskId), 'station-secondary'));
    }
    if (canReopenProposal(proposal)) {
      actions.append(actionButton('标为未读', async () => {
        await request(`/api/workstation/proposals/${encodeURIComponent(proposal.id)}/reopen`, 'POST', {});
        showNotice(`已将「${display.title}」重新标为未读。`, false);
        await load();
      }, 'station-secondary'));
    }
    row.append(info, actions);
    return row;
  }

  function paintReadView(readData) {
    latestReadData = readData;
    const total = Number(readData?.counts?.total) || 0;
    const readSummary = total
      ? `已读列表 · 共 ${total} 条已处理记录`
      : '已读列表 · 暂无已读记录';
    if (headerTools) {
      if (nativeActionBar) nativeActionBar.hidden = true;
      if (headerMeta) { headerMeta.textContent = readSummary; headerMeta.hidden = false; }
      const backToInbox = actionButton(singleItemMode ? '← 返回待处理' : '← 返回收件箱', async () => {
        viewMode = 'inbox';
        await load();
      }, 'ws-topbar-btn');
      if (typeof renderOverflowMenu === 'function') {
        const overflowItems = [
          { label: '刷新', action: () => loadReadList() },
        ];
        if (typeof onBack === 'function') {
          overflowItems.push({ label: backLabel, title: '返回会话（Esc）', action: () => onBack() });
        }
        headerTools.replaceChildren(backToInbox, renderOverflowMenu(overflowItems));
      } else {
        const refreshBtn = actionButton('刷新', () => loadReadList(), 'ws-topbar-btn');
        const barNodes = [backToInbox, refreshBtn];
        if (typeof onBack === 'function') {
          const closeBtn = actionButton(backLabel, () => onBack(), 'ws-topbar-btn ws-topbar-close');
          closeBtn.title = '返回会话（Esc）';
          barNodes.push(closeBtn);
        }
        headerTools.replaceChildren(...barNodes);
      }
    } else {
      summaryLine.textContent = readSummary;
      toolbarActions.replaceChildren(
        actionButton('← 返回收件箱', async () => {
          viewMode = 'inbox';
          await load();
        }, 'station-primary'),
        actionButton('刷新', () => loadReadList()),
      );
    }

    composerHost.hidden = true;
    composerHost.replaceChildren();
    disposeSpeechInputs();
    content.replaceChildren();

    const filters = el('div', null, 'ws-inbox-filters ws-read-filters');
    const filterTabs = [
      ['all', `全部（${total}）`],
      ['invest', `投研监控（${(readData.proposals || []).filter(p => p.source === 'invest_monitor').length}）`],
      ['signal', `会话信号（${(readData.proposals || []).filter(p => p.source === 'session_signal').length}）`],
      ['daily', `每日简报（${(readData.proposals || []).filter(p => p.source === 'daily_report').length}）`],
      ['accepted', `已读 / 已批准（${(readData.proposals || []).filter(p => p.status === 'accepted').length}）`],
      ['dismissed', `已忽略（${(readData.proposals || []).filter(p => p.status === 'dismissed').length}）`],
      ['other', `复盘 / 审批（${(readData.nightlyReviews?.length || 0) + (readData.approvals?.length || 0)}）`],
    ];
    for (const [key, label] of filterTabs) {
      const btn = el('button', label, 'ws-filter-btn' + (readFilter === key ? ' active' : ''));
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(readFilter === key));
      btn.addEventListener('click', () => {
        readFilter = key;
        paintReadView(latestReadData);
      });
      filters.append(btn);
    }
    content.append(filters);

    const list = el('div', null, 'ws-inbox-list');
    const proposals = readData.proposals || [];
    const approvals = readData.approvals || [];
    const reviews = readData.nightlyReviews || [];

    let rendered = 0;
    if (readFilter !== 'other') {
      const matched = proposals.filter(p => {
        if (readFilter === 'invest') return p.source === 'invest_monitor';
        if (readFilter === 'signal') return p.source === 'session_signal';
        if (readFilter === 'daily') return p.source === 'daily_report';
        if (readFilter === 'accepted') return p.status === 'accepted';
        if (readFilter === 'dismissed') return p.status === 'dismissed';
        return true;
      });
      for (const p of matched) { list.append(renderReadProposalCard(p)); rendered++; }
    }
    if (readFilter === 'all' || readFilter === 'other') {
      for (const a of approvals) { list.append(renderReadApprovalCard(a)); rendered++; }
      for (const r of reviews) { list.append(renderReadNightlyCard(r)); rendered++; }
    }

    if (!rendered) {
      list.append(el('p', total ? '当前筛选下没有匹配的已读记录。' : '暂无已读或已处理的记录。', 'station-empty'));
    }
    content.append(list);
  }

  function paintData(data) {
    latestData = data;
    onCountsChange?.(data.counts, data);
    const readCount = Number(data.counts?.read ?? data.recentProposals?.length) || 0;
    const updatesCount = Number(data.counts?.updates ?? data.updates?.length) || 0;
    const primaryTodoCount = (data.todos.interactions?.length || 0) + (data.todos.approvals?.length || 0) + (data.todos.proposals?.length || 0);
    const nightlyCount = data.todos.nightlyReviews?.length || 0;
    const overviewSummary = data.counts.todos
      ? `${primaryTodoCount} 项重点消息${nightlyCount ? ` · ${nightlyCount} 项夜间复盘` : ''} · ${updatesCount} 个会话`
      : `待办已清空 · ${updatesCount} 个运行中会话`;
    if (headerTools) {
      if (headerMeta) { headerMeta.textContent = overviewSummary; headerMeta.hidden = false; }
      const newBtn = actionButton('＋ 新建提议', () => openComposer(), 'ws-topbar-btn ws-topbar-primary');
      if (typeof renderOverflowMenu === 'function') {
        const overflowItems = [
          {
            label: readCount > 0 ? `已读列表 (${readCount})` : '已读列表',
            action: async () => { viewMode = 'read'; await loadReadList(); },
          },
          { label: '刷新', action: () => load() },
        ];
        if (typeof onBack === 'function') {
          overflowItems.push({ label: backLabel, title: '返回会话（Esc）', action: () => onBack() });
        }
        headerTools.replaceChildren(newBtn, renderOverflowMenu(overflowItems));
      } else {
        const barNodes = [
          actionButton(readCount > 0 ? `已读 (${readCount})` : '已读列表', async () => {
            viewMode = 'read';
            await loadReadList();
          }, 'ws-topbar-btn'),
          newBtn,
          actionButton('刷新', () => load(), 'ws-topbar-btn'),
        ];
        if (typeof onBack === 'function') {
          const closeBtn = actionButton(backLabel, () => onBack(), 'ws-topbar-btn ws-topbar-close');
          closeBtn.title = '返回会话（Esc）';
          barNodes.push(closeBtn);
        }
        headerTools.replaceChildren(...barNodes);
      }
    } else {
      summaryLine.textContent = overviewSummary;
      toolbarActions.replaceChildren(
        actionButton(readCount > 0 ? `已读列表（${readCount}）` : '已读列表', async () => {
          viewMode = 'read';
          await loadReadList();
        }),
        actionButton('＋ 新建提议', () => openComposer(), 'station-primary'),
        actionButton('刷新', () => load()),
      );
    }

    disposeSpeechInputs();
    content.replaceChildren();

    // Pre-parse proposals so we can sort urgent alerts above calm digests & compute accurate filter counts.
    const enrichedProposals = (data.todos.proposals || []).map((proposal) => ({
      proposal,
      display: parseProposalDisplay(proposal),
    })).sort((a, b) => {
      const pa = TONE_PRIORITY[a.display.cardTone] ?? 5;
      const pb = TONE_PRIORITY[b.display.cardTone] ?? 5;
      if (pa !== pb) return pa - pb;
      return (b.proposal.createdAt || 0) - (a.proposal.createdAt || 0);
    });

    const decisionCount = (data.todos.interactions?.length || 0)
      + (data.todos.approvals?.length || 0)
      + enrichedProposals.filter((x) => x.display.category === 'decision').length;
    const alertCount = enrichedProposals.filter((x) => x.display.category === 'alert').length;
    const digestCount = enrichedProposals.filter((x) => x.display.category === 'digest').length;

    // 1. To do's section (open by default when there are pending items)
    const todoSection = el('details', null, 'ws-inbox-section ws-inbox-collapsible');
    todoSection.open = todosOpen;
    todoSection.addEventListener('toggle', () => { todosOpen = todoSection.open; });
    const todoHead = el('summary', null, 'ws-inbox-section-head');
    todoHead.append(el('h3', `待处理（${data.counts.todos}）`));
    const dismissibleCount = data.counts.proposals + data.counts.nightlyReviews + data.counts.approvals;
    if (dismissibleCount > 0) {
      const dismissAllBtn = actionButton('全部忽略', async () => {
        if (!window.confirm(`确认忽略当前全部 ${dismissibleCount} 项待处理提议、复盘与审批？`)) return;
        const result = await request('/api/workstation/inbox/dismiss-all', 'POST', {});
        showNotice(`已忽略 ${result.total ?? dismissibleCount} 项待处理事项。`, false);
        await load();
      });
      dismissAllBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      todoHead.append(dismissAllBtn);
    }
    todoSection.append(todoHead);

    const todoBody = el('div', null, 'ws-inbox-list');
    activeDecisionDeck = [];
    const hasTodos = data.counts.todos > 0;
    if (!hasTodos) {
      todoBody.append(el('p', '当前没有需要你批准、回答或决定的事项。', 'station-empty'));
    } else {
      // Filter bar for quick triage across categories
      const availableTabs = [
        ['all', `全部（${data.counts.todos}）`],
        decisionCount > 0 ? ['decision', `需决策（${decisionCount}）`] : null,
        alertCount > 0 ? ['alert', `告警与信号（${alertCount}）`] : null,
        digestCount > 0 ? ['digest', `日报与简报（${digestCount}）`] : null,
        nightlyCount > 0 ? ['nightly', `夜间复盘（${nightlyCount}）`] : null,
      ].filter(Boolean);
      if (!availableTabs.some(([k]) => k === todoFilter)) todoFilter = 'all';

      if (availableTabs.length > 2) {
        const todoFilters = el('div', null, 'ws-inbox-filters ws-todo-filters');
        for (const [key, label] of availableTabs) {
          const btn = el('button', label, 'ws-filter-btn' + (todoFilter === key ? ' active' : ''));
          btn.type = 'button';
          btn.setAttribute('aria-pressed', String(todoFilter === key));
          btn.addEventListener('click', () => {
            todoFilter = key;
            paintData(latestData);
          });
          todoFilters.append(btn);
        }
        todoBody.append(todoFilters);
      }

      const deckBar = el('div', null, 'ws-quick-deck-bar');
      deckBar.append(
        el('span', '快捷键：J/K 切换 · T 采纳推荐 · S 忽略', 'station-meta'),
        el('span', '', 'station-meta ws-deck-counter'),
      );
      const autoLabel = el('label', null, 'ws-deck-toggle');
      const autoBox = el('input');
      autoBox.type = 'checkbox';
      autoBox.checked = autoAdvance;
      autoBox.addEventListener('change', () => { autoAdvance = autoBox.checked; });
      autoLabel.append(autoBox, el('span', '自动推进'));
      deckBar.append(autoLabel);
      todoBody.append(deckBar);

      if (todoFilter === 'all' || todoFilter === 'decision') {
        for (const item of data.todos.interactions) todoBody.append(renderInteractionCard(item));
        for (const item of data.todos.approvals) todoBody.append(renderApprovalCard(item));
      }

      if (todoFilter !== 'nightly') {
        const matchedProposals = enrichedProposals.filter((x) => todoFilter === 'all' || x.display.category === todoFilter);
        for (const { proposal, display } of matchedProposals) {
          todoBody.append(renderProposalCard(proposal, { display }));
        }
      }

      if (nightlyCount > 0 && (todoFilter === 'all' || todoFilter === 'nightly')) {
        if (todoFilter === 'all' && primaryTodoCount > 0) {
          const nightlyGroup = el('details', null, 'ws-nightly-group');
          nightlyGroup.open = nightlyGroupOpen;
          nightlyGroup.addEventListener('toggle', () => {
            if (nightlyGroupOpen !== nightlyGroup.open) {
              nightlyGroupOpen = nightlyGroup.open;
              paintData(latestData);
            }
          });
          const nSum = el('summary', null, 'ws-nightly-group-head');
          nSum.append(
            el('strong', `夜间复盘提案（${nightlyCount}）`),
            el('span', '默认折叠，避免淹没重点消息 · 点击展开逐条审查', 'station-meta'),
          );
          const nList = el('div', null, 'ws-inbox-list');
          for (const item of data.todos.nightlyReviews) {
            nList.append(renderNightlyCard(item, { register: nightlyGroupOpen }));
          }
          nightlyGroup.append(nSum, nList);
          todoBody.append(nightlyGroup);
        } else {
          for (const item of data.todos.nightlyReviews) todoBody.append(renderNightlyCard(item));
        }
      }

      syncFocusedDecisionCard();
    }
    todoSection.append(todoBody);
    content.append(todoSection);

    // 2. Updates section (collapsed by default)
    const updatesSection = el('details', null, 'ws-inbox-section ws-inbox-collapsible');
    updatesSection.open = updatesOpen;
    updatesSection.addEventListener('toggle', () => { updatesOpen = updatesSection.open; });
    const updatesHead = el('summary', null, 'ws-inbox-section-head');
    updatesHead.append(el('h3', `后台动态（${data.updates.length}）`));
    const filters = el('div', null, 'ws-inbox-filters');
    for (const [key, label] of [['all', '全部'], ['active', '进行中'], ['attention', '待关注']]) {
      const btn = el('button', label, 'ws-filter-btn' + (updateFilter === key ? ' active' : ''));
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(updateFilter === key));
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        updateFilter = key;
        updatesOpen = true;
        paintData(latestData);
      });
      filters.append(btn);
    }
    updatesHead.append(filters);
    updatesSection.append(updatesHead);

    const updatesBody = el('div', null, 'ws-inbox-list');
    const filteredUpdates = data.updates.filter(u => {
      if (updateFilter === 'active') return u.executionState === 'working' || u.executionState === 'background';
      if (updateFilter === 'attention') return Boolean(u.needsUser || u.attentionKind);
      return true;
    });
    if (!filteredUpdates.length) {
      updatesBody.append(el('p', data.updates.length ? '当前筛选下没有匹配的会话。' : '暂无运行中的会话。', 'station-empty'));
    } else {
      const list = el('div', null, 'ws-updates-list');
      for (const update of filteredUpdates) list.append(renderUpdateRow(update));
      updatesBody.append(list);
    }
    updatesSection.append(updatesBody);
    content.append(updatesSection);

    // 3. Read / decided items section (collapsed by default, with quick button to full Read List)
    const recent = el('details', null, 'ws-inbox-section ws-inbox-collapsible ws-inbox-recent');
    recent.open = recentOpen;
    recent.addEventListener('toggle', () => { recentOpen = recent.open; });
    const recentHead = el('summary', null, 'ws-inbox-section-head');
    recentHead.append(el('h3', `已读列表（${readCount}）`));
    const openFullReadBtn = actionButton('查看全部', async () => {
      viewMode = 'read';
      await loadReadList();
    });
    openFullReadBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    recentHead.append(openFullReadBtn);
    recent.append(recentHead);

    const recentBody = el('div', null, 'ws-inbox-list');
    if (data.recentProposals?.length) {
      const list = el('div', null, 'ws-recent-list');
      for (const p of data.recentProposals) list.append(renderRecentProposal(p));
      recentBody.append(list);
    } else {
      recentBody.append(el('p', '暂无已读记录，点击「查看全部」可查看历史已处理复盘与审批。', 'station-empty'));
    }
    recent.append(recentBody);
    content.append(recent);
  }

  function orderedPendingEntries(data) {
    const todos = data?.todos || {};
    const entries = [];
    for (const item of todos.interactions || []) {
      const raw = item?.title || item?.text || item?.prompt || item?.question || item?.summary || item?.label || '等待回复';
      entries.push({
        itemKey: inboxItemKey('interaction', item),
        kind: 'interaction',
        title: String(raw).trim() || '等待回复',
        render: () => renderInteractionCard(item, { expandProse: true }),
      });
    }
    for (const item of todos.approvals || []) {
      entries.push({
        itemKey: inboxItemKey('approval', item),
        kind: 'approval',
        title: item?.summary || item?.title || '风控审批',
        render: () => renderApprovalCard(item),
      });
    }
    const enrichedProposals = (todos.proposals || []).map((proposal) => ({
      proposal,
      display: parseProposalDisplay(proposal),
    })).sort((a, b) => {
      const pa = TONE_PRIORITY[a.display.cardTone] ?? 5;
      const pb = TONE_PRIORITY[b.display.cardTone] ?? 5;
      if (pa !== pb) return pa - pb;
      return (b.proposal.createdAt || 0) - (a.proposal.createdAt || 0);
    });
    for (const { proposal, display } of enrichedProposals) {
      entries.push({
        itemKey: inboxItemKey('proposal', proposal),
        kind: 'proposal',
        title: display.title || proposal?.title || '未命名消息',
        render: () => renderProposalCard(proposal, { display, expandProse: true }),
      });
    }
    for (const item of todos.nightlyReviews || []) {
      const info = formatNightlyDisplay(item);
      entries.push({
        itemKey: inboxItemKey('nightly', item),
        kind: 'nightly',
        title: info.title || item?.title || '夜间复盘',
        render: () => renderNightlyCard(item),
      });
    }
    return entries;
  }

  function selectSingleEntryByIndex(index) {
    if (!singleItemEntries.length) return;
    const clamped = clampDecisionIndex(index, singleItemEntries.length);
    const next = singleItemEntries[clamped];
    if (!next) return;
    activeItemIndex = clamped;
    activeItemKey = next.itemKey;
    onSelectItem?.(next.itemKey, next.title);
    if (latestData) paintSingleItem(latestData);
  }

  function paintSingleHeader(metaText, buttons = [], overflowItems = null) {
    if (headerMeta) {
      headerMeta.textContent = metaText || '';
      headerMeta.hidden = !metaText;
    }
    if (headerTools) {
      const nodes = [...buttons];
      if (Array.isArray(overflowItems) && typeof renderOverflowMenu === 'function') {
        const items = [...overflowItems];
        if (typeof onBack === 'function') {
          items.push({ label: backLabel, title: '返回会话（Esc）', action: () => onBack() });
        }
        if (items.length) nodes.push(renderOverflowMenu(items));
      } else if (typeof onBack === 'function') {
        const closeBtn = actionButton(backLabel, () => onBack(), 'ws-topbar-btn ws-topbar-close');
        closeBtn.title = '返回会话（Esc）';
        nodes.push(closeBtn);
      }
      headerTools.replaceChildren(...nodes);
      return;
    }
    summaryLine.textContent = metaText || '';
    toolbarActions.replaceChildren(...buttons);
  }

  function paintSingleItem(data) {
    latestData = data;
    onCountsChange?.(data.counts, data);
    disposeSpeechInputs();
    content.replaceChildren();
    if (nativeActionBarInner) nativeActionBarInner.replaceChildren();
    activeDecisionDeck = [];

    const entries = orderedPendingEntries(data);
    singleItemEntries = entries;

    if (!entries.length) {
      activeItemIndex = 0;
      if (nativeActionBar) nativeActionBar.hidden = true;
      if (typeof renderOverflowMenu === 'function') {
        const overflow = [];
        if (typeof openAllInbox === 'function') {
          overflow.push({ label: '全部 Inbox', title: '打开全部 Inbox 视图', action: () => openAllInbox() });
        }
        overflow.push({ label: '刷新', action: () => load() });
        paintSingleHeader('待处理已清空', [
          actionButton('已读列表', async () => { viewMode = 'read'; await loadReadList(); }, 'ws-topbar-btn'),
        ], overflow);
      } else {
        const bar = [];
        if (typeof openAllInbox === 'function') {
          const allBtn = actionButton('全部', () => openAllInbox(), 'ws-topbar-btn');
          allBtn.title = '打开全部 Inbox 视图';
          bar.push(allBtn);
        }
        bar.push(actionButton('已读列表', async () => { viewMode = 'read'; await loadReadList(); }, 'ws-topbar-btn'));
        bar.push(actionButton('刷新', () => load(), 'ws-topbar-btn'));
        paintSingleHeader('待处理已清空', bar);
      }

      const doneCard = el('article', null, 'ws-inbox-single-done');
      doneCard.append(
        el('h3', '当前待处理事项已全部清空', 'ws-native-done-title'),
        el('p', '可以从左侧继续切换会话，或查看历史已读记录。', 'station-meta'),
      );
      const actions = el('div', null, 'station-actions');
      if (typeof onClose === 'function') actions.append(actionButton('返回会话', () => onClose(), 'station-primary'));
      actions.append(actionButton('查看已读列表', async () => { viewMode = 'read'; await loadReadList(); }, 'station-secondary'));
      if (typeof openAllInbox === 'function') actions.append(actionButton('打开完整 Inbox', () => openAllInbox(), 'station-secondary'));
      doneCard.append(actions);
      content.append(doneCard);
      return;
    }

    let idx = entries.findIndex((entry) => entry.itemKey === activeItemKey);
    if (idx < 0) {
      idx = clampDecisionIndex(activeItemIndex, entries.length);
      activeItemKey = entries[idx].itemKey;
      onSelectItem?.(entries[idx].itemKey, entries[idx].title);
    } else {
      onSelectItem?.(entries[idx].itemKey, entries[idx].title);
    }
    activeItemIndex = idx;

    const bar = [];
    if (entries.length > 1) {
      const prevBtn = actionButton('↑', () => selectSingleEntryByIndex(idx - 1), 'ws-topbar-btn ws-topbar-icon');
      prevBtn.disabled = idx <= 0;
      prevBtn.title = '上一条（K）';
      prevBtn.setAttribute('aria-label', '上一条');
      const nextBtn = actionButton('↓', () => selectSingleEntryByIndex(idx + 1), 'ws-topbar-btn ws-topbar-icon');
      nextBtn.disabled = idx >= entries.length - 1;
      nextBtn.title = '下一条（J）';
      nextBtn.setAttribute('aria-label', '下一条');
      bar.push(prevBtn, nextBtn);
    }
    if (typeof renderOverflowMenu === 'function') {
      const overflow = [];
      if (typeof openAllInbox === 'function') {
        overflow.push({ label: '全部 Inbox', title: '打开全部 Inbox 视图', action: () => openAllInbox() });
      }
      overflow.push({ label: '已读列表', action: async () => { viewMode = 'read'; await loadReadList(); } });
      overflow.push({ label: '刷新', action: () => load() });
      paintSingleHeader(`第 ${idx + 1} / ${entries.length} 条`, bar, overflow);
    } else {
      if (typeof openAllInbox === 'function') {
        const allBtn = actionButton('全部', () => openAllInbox(), 'ws-topbar-btn');
        allBtn.title = '打开全部 Inbox 视图';
        bar.push(allBtn);
      }
      const refreshBtn = actionButton('刷新', () => load(), 'ws-topbar-btn');
      bar.push(refreshBtn);
      paintSingleHeader(`第 ${idx + 1} / ${entries.length} 条`, bar);
    }

    const card = entries[idx].render();
    card.classList.add('ws-inbox-card-native');
    const noteRow = card.querySelector(':scope > .ws-quick-note-row');
    const inlineForm = card.querySelector(':scope > .ws-inline-form');
    const footer = card.querySelector(':scope > .ws-card-footer');
    if (nativeActionBar && nativeActionBarInner && (noteRow || inlineForm || footer)) {
      if (noteRow) nativeActionBarInner.append(noteRow);
      if (inlineForm) nativeActionBarInner.append(inlineForm);
      if (footer) {
        const hint = el('span', 'T 采纳 · S 忽略 · J/K 切换', 'ws-native-shortcut-hint');
        footer.append(hint);
        nativeActionBarInner.append(footer);
      }
      nativeActionBar.hidden = false;
    } else if (nativeActionBar) {
      nativeActionBar.hidden = true;
    }

    const list = el('div', null, 'ws-inbox-list ws-inbox-single');
    list.append(card);
    content.append(list);
    if (nativeScroll) nativeScroll.scrollTop = 0;
    focusedDecisionIndex = 0;
    syncFocusedDecisionCard();
  }

  function paintCurrentInbox(data) {
    if (singleItemMode) paintSingleItem(data);
    else paintData(data);
  }

  async function loadReadList() {
    const ticket = ++generation;
    const [readData, inboxData] = await Promise.all([
      request('/api/workstation/inbox/read'),
      request('/api/workstation/inbox').catch(() => null),
    ]);
    if (ticket !== generation || disposed || !view.isConnected) return;
    if (inboxData?.counts) {
      latestData = inboxData;
      onCountsChange?.(inboxData.counts, inboxData);
    }
    paintReadView(readData);
  }

  async function load({ preserveFocusInput = false } = {}) {
    const ticket = ++generation;
    const data = await request('/api/workstation/inbox');
    if (ticket !== generation || disposed || !view.isConnected) return;
    if (preserveFocusInput && view.querySelector('input:focus, textarea:focus')) {
      latestData = data;
      onCountsChange?.(data.counts, data);
      return;
    }
    paintCurrentInbox(data);
  }

  async function refreshCurrentView() {
    if (viewMode === 'read') return loadReadList();
    return load();
  }

  function focusItem(nextItemKey) {
    if (!singleItemMode || disposed) return;
    const clean = String(nextItemKey || '');
    if (!clean) return;
    viewMode = 'inbox';
    composerHost.hidden = true;
    composerHost.replaceChildren();
    showNotice('');
    activeItemKey = clean;
    if (latestData) paintSingleItem(latestData);
    else void load();
  }

  try {
    if (singleItemMode && initialData?.todos) {
      paintSingleItem(initialData);
      void load({ preserveFocusInput: true }).catch(() => {});
    } else {
      await load();
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return { refresh: refreshCurrentView, dispose, focusItem };
}
