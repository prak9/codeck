import {
  clampDecisionIndex,
  classifyDiffLines,
  nextDecisionIndex,
  resolveQuickDecisionShortcut,
} from './inbox-quick-decisions.js?v=1';
import { createSpeechInput, mergeSpeechDraft } from './remote-speech.js?v=7';

const relativeTime = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });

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

function safeLinkUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : '';
  } catch {
    return '';
  }
}

function proposalLinkUrl(proposal) {
  const direct = safeLinkUrl(proposal?.dispatchConfig?.url);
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
    return `派工：新建 ${provider} 独立会话 · ${cfg.cwd || '未指定目录'}`;
  }
  if (proposal.dispatchMode === 'session') {
    return `派工：发送到会话 ${cfg.target?.session || '未指定'}`;
  }
  if (proposal.source === 'daily_report') {
    return '期货日报 · 已归档至 Pages';
  }
  if (proposal.source === 'invest_monitor') {
    return cfg.sourceSession ? `投研监控 · 已联动会话 ${cfg.sourceSession}` : '投研监控 · 每日追踪';
  }
  if (proposal.source === 'session_signal') {
    return cfg.sourceSession ? `会话信号 · 来自会话 ${cfg.sourceSession}` : '会话突破 / 关键信号';
  }
  return proposal.kind === 'finding' ? '仅同步发现（可随时调整为派工任务）' : '暂未指定派工目标（仅标记采纳或展开调整派工）';
}

function dotTone(update) {
  if (update.needsUser || update.attentionKind === 'question' || update.attentionKind === 'failed') return 'attention';
  if (update.executionState === 'working' || update.executionState === 'background') return 'working';
  return 'idle';
}

export async function renderInbox(host, { token, jump, jumpByName, openTask, onCountsChange }) {
  const view = el('section', null, 'ws-inbox');
  const toolbar = el('div', null, 'ws-inbox-toolbar');
  const summaryLine = el('p', '正在加载收件箱…', 'station-meta');
  const toolbarActions = el('div', null, 'station-actions');
  toolbar.append(summaryLine, toolbarActions);
  const notice = el('p', '', 'station-error');
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  const composerHost = el('div');
  composerHost.hidden = true;
  const content = el('div', null, 'ws-inbox-sections');
  view.append(toolbar, notice, composerHost, content);
  host.replaceChildren(view);

  let generation = 0;
  let viewMode = 'inbox';
  let updateFilter = 'all';
  let readFilter = 'all';
  let latestData = null;
  let latestReadData = null;
  let todosOpen = false;
  let updatesOpen = false;
  let recentOpen = false;
  let focusedDecisionIndex = 0;
  let autoAdvance = true;
  let activeDecisionDeck = [];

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
      micBtn.addEventListener('click', () => {
        if (speech.active) {
          speech.stop();
          return;
        }
        baseDraft = input.value;
        speech.start();
      });
      row.append(micBtn);
    }
    return {
      node: row,
      value: () => input.value.trim(),
    };
  }

  function renderSoulDiffBlock(unifiedDiff) {
    const pre = el('pre', null, 'ws-soul-diff');
    pre.setAttribute('aria-label', 'SOUL.md 变更预览');
    for (const line of classifyDiffLines(unifiedDiff)) {
      pre.append(el('span', `${line.text}\n`, `ws-diff-line ws-diff-${line.kind}`));
    }
    return pre;
  }

  function onQuickKeyDown(event) {
    if (!view.isConnected) {
      window.removeEventListener('keydown', onQuickKeyDown);
      return;
    }
    if (viewMode !== 'inbox' || !activeDecisionDeck.length || !todosOpen) return;
    const action = resolveQuickDecisionShortcut(event);
    if (!action) return;
    event.preventDefault();
    if (action === 'next' || action === 'prev') {
      focusedDecisionIndex = nextDecisionIndex(focusedDecisionIndex, activeDecisionDeck.length, action);
      syncFocusedDecisionCard();
      activeDecisionDeck[focusedDecisionIndex]?.card?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    const current = activeDecisionDeck[clampDecisionIndex(focusedDecisionIndex, activeDecisionDeck.length)];
    if (!current) return;
    if (action === 'accept' && typeof current.accept === 'function') {
      void current.accept();
    } else if (action === 'skip' && typeof current.skip === 'function') {
      void current.skip();
    }
  }
  window.addEventListener('keydown', onQuickKeyDown);

  function showNotice(message, isError = true) {
    notice.hidden = !message;
    notice.textContent = message || '';
    notice.className = isError ? 'station-error' : 'station-meta';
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
      u.target && ['codex', 'claude', 'qodercli'].includes(u.provider),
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

  function renderInteractionCard(item) {
    const card = el('article', null, 'station-card ws-inbox-card');
    const head = el('div', null, 'ws-inbox-card-head');
    const meta = el('div', null, 'ws-inbox-title-wrap');
    meta.append(
      el('span', item.label || '待处理', 'ws-pill ws-pill-warn'),
      el('strong', item.target?.session || '会话'),
    );
    const actions = el('div', null, 'station-actions');
    const sendAnswer = async value => {
      await request('/api/workstation/pending/answer', 'POST', { key: item.key, target: item.target, ...value });
      await load();
    };
    if (!item.actionable) {
      actions.append(actionButton('回到来源会话', () => jump(item.target, item.anchor || ''), 'station-primary'));
    } else if (item.kind === 'approval') {
      actions.append(
        actionButton('允许', () => sendAnswer({ decision: 'accept' }), 'station-primary'),
        actionButton('拒绝', () => sendAnswer({ decision: 'decline' }), 'station-secondary'),
      );
    } else if (item.options?.length) {
      for (const opt of item.options) actions.append(actionButton(opt, () => sendAnswer({ answer: opt })));
    }
    head.append(meta, actions);
    card.append(head, el('p', item.text, 'ws-inbox-body'));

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
    if (item.actionable && item.target) {
      const foot = el('div', null, 'ws-inbox-foot');
      foot.append(actionButton('打开原会话', () => jump(item.target, item.anchor || ''), 'station-secondary'));
      card.append(foot);
    }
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
    const card = el('article', null, 'station-card ws-inbox-card');
    const head = el('div', null, 'ws-inbox-card-head');
    const meta = el('div', null, 'ws-inbox-title-wrap');
    meta.append(
      el('span', '风控审批', 'ws-pill ws-pill-warn'),
      el('span', '★ 推荐批准', 'ws-pill ws-pill-recommend'),
      el('strong', item.summary),
    );
    const noteCtrl = createQuickNoteControl('审批备注（可选，支持语音）…');
    const actions = el('div', null, 'station-actions');
    const resolve = async (decision) => {
      const decisionNote = noteCtrl.value();
      await request(`/api/always-on/approvals/${encodeURIComponent(item.id)}/resolve`, 'POST', {
        decision,
        ...(decisionNote ? { decisionNote } : {}),
      });
      if (!autoAdvance) focusedDecisionIndex = 0;
      await load();
    };
    actions.append(
      actionButton('★ 批准', () => resolve('approved'), 'station-primary'),
      actionButton('拒绝', () => resolve('rejected'), 'station-secondary'),
    );
    head.append(meta, actions);
    const sub = [item.sessionName || item.scopeKey, item.action?.kind, formatAge(item.createdAt)].filter(Boolean).join(' · ');
    card.append(head, el('p', sub, 'station-meta'), noteCtrl.node);
    return registerDecisionCard(card, {
      accept: () => resolve('approved'),
      skip: () => resolve('rejected'),
    });
  }

  function renderProposalCard(proposal) {
    const card = el('article', null, 'station-card ws-inbox-card ws-proposal-card');
    const head = el('div', null, 'ws-inbox-card-head');
    const titleWrap = el('div', null, 'ws-inbox-title-wrap');
    const isFinding = proposal.kind === 'finding';
    const isDailyReport = proposal.source === 'daily_report';
    const isInvestMonitor = proposal.source === 'invest_monitor';
    const isSessionSignal = proposal.source === 'session_signal';
    const isSignalCard = isDailyReport || isInvestMonitor || isSessionSignal;
    const linkUrl = proposalLinkUrl(proposal);
    const sourceSession = proposalSourceSession(proposal);
    const badgeLabel = isDailyReport ? '期货日报' : (isInvestMonitor ? '投研监控' : (isSessionSignal ? '会话信号' : (isFinding ? '发现' : '待批准任务')));
    const badgeTone = (isInvestMonitor || isSessionSignal) ? 'ws-pill-accent' : ((isFinding || isDailyReport) ? 'ws-pill-info' : 'ws-pill-accent');
    titleWrap.append(
      el('span', badgeLabel, 'ws-pill ' + badgeTone),
      el('strong', proposal.title),
    );
    const actions = el('div', null, 'station-actions');
    if (sourceSession) {
      actions.append(actionButton(`打开会话 ${sourceSession}`, () => jumpByName(sourceSession), 'station-primary'));
    }
    if (linkUrl) {
      const openLink = el('a', isDailyReport ? '阅读完整日报 ↗' : '打开页面 ↗', sourceSession ? '' : 'station-primary');
      openLink.href = linkUrl;
      openLink.target = '_blank';
      openLink.rel = 'noopener';
      actions.append(openLink);
    }
    const hasPrimaryJump = Boolean(linkUrl || sourceSession);
    const primaryLabel = proposal.dispatchMode !== 'none'
      ? (proposal.status === 'failed' ? '重试派工' : '★ 批准并派工')
      : (isSignalCard ? '★ 已读' : (isFinding ? '★ 知道了' : '★ 批准'));
    const noteCtrl = proposal.status !== 'dispatching' && !isSignalCard
      ? createQuickNoteControl('快速决定短评（可选，支持语音）…')
      : null;
    const doAccept = async () => {
      const note = noteCtrl ? noteCtrl.value() : '';
      const result = await request(`/api/workstation/proposals/${encodeURIComponent(proposal.id)}/accept`, 'POST', note ? { note } : {});
      if (!autoAdvance) focusedDecisionIndex = 0;
      await load();
      const spawned = result.proposal?.dispatchResult?.sessionName;
      if (spawned) showNotice(`已批准并派工至会话 ${spawned}。`, false);
      else showNotice(`已处理「${proposal.title}」。`, false);
    };
    const doDismiss = async () => {
      const note = noteCtrl ? noteCtrl.value() : '';
      await request(`/api/workstation/proposals/${encodeURIComponent(proposal.id)}/dismiss`, 'POST', note ? { note } : {});
      if (!autoAdvance) focusedDecisionIndex = 0;
      await load();
    };
    if (proposal.status !== 'dispatching') {
      actions.append(actionButton(primaryLabel, doAccept, hasPrimaryJump ? '' : 'station-primary'));
      actions.append(actionButton('忽略', doDismiss, 'station-secondary'));
    } else {
      actions.append(el('span', '正在派发…', 'station-meta'));
    }
    head.append(titleWrap, actions);
    card.append(head);

    if (proposal.summary) card.append(el('p', proposal.summary, 'ws-inbox-body'));
    if (proposal.evidence) card.append(el('p', `依据：${proposal.evidence}`, 'ws-inbox-evidence'));
    if (proposal.status === 'failed' && proposal.dispatchResult?.error) {
      card.append(el('p', `上次派发失败：${proposal.dispatchResult.error}`, 'station-error'));
    }

    const metaParts = [
      formatDispatchSummary(proposal),
      proposal.source && !['manual', 'daily_report', 'invest_monitor', 'session_signal'].includes(proposal.source) ? `来源 ${proposal.source}` : '',
      `等待 ${formatAge(proposal.createdAt)}`,
    ].filter(Boolean);
    card.append(el('p', metaParts.join(' · '), 'station-meta'));
    if (noteCtrl) card.append(noteCtrl.node);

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

  function renderNightlyCard(item) {
    const card = el('article', null, 'station-card ws-inbox-card');
    const head = el('div', null, 'ws-inbox-card-head');
    const titleWrap = el('div', null, 'ws-inbox-title-wrap');
    const hasSoulDiff = Boolean(item.soulDiff && item.botId);
    titleWrap.append(
      el('span', hasSoulDiff ? 'SOUL 进化提案' : (reviewKindLabels[item.kind] || '夜间复盘'), 'ws-pill ' + (hasSoulDiff ? 'ws-pill-recommend' : '')),
      el('strong', item.botName ? `${item.botName} · ${item.id} · ${item.target}` : `${item.date} · ${item.id} · ${item.target}`),
    );
    const noteCtrl = createQuickNoteControl('复盘审批备注（可选，支持语音）…');
    const decideNightly = async (status, applyToSoul = false) => {
      const note = noteCtrl.value();
      await request(`/api/nightly-reviews/${encodeURIComponent(item.date)}/decisions`, 'POST', {
        id: item.id,
        status,
        ...(applyToSoul ? { applyToSoul: true } : {}),
        ...(note ? { note } : {}),
      });
      if (!autoAdvance) focusedDecisionIndex = 0;
      if (applyToSoul) showNotice(`已备份并写入 ${item.botName || item.botId} 的 SOUL.md。`, false);
      await load();
    };
    const actions = el('div', null, 'station-actions');
    if (hasSoulDiff) {
      actions.append(actionButton('★ 批准写入 SOUL.md', () => decideNightly('approved', true), 'station-primary'));
    }
    actions.append(
      actionButton('转为派工任务', () => openComposer({
        title: `落实复盘 ${item.id}：${item.target}`,
        summary: item.suggestion,
        evidence: `${item.date}（会话：${(item.sessions || []).join(', ')}）${item.evidence}`,
        prompt: `根据夜间复盘提案（${item.date} ${item.id}）：\n- 建议落点：${item.target}\n- 证据：${item.evidence}\n- 建议：${item.suggestion}\n请先核对目标文件与上下文，再实施最小、可验证的改动。`,
        source: 'nightly_review',
        dedupeKey: `nightly:${item.date}:${item.id}`,
        fromNightly: { date: item.date, id: item.id },
      }), hasSoulDiff ? '' : 'station-primary'),
      actionButton(hasSoulDiff ? '仅标记通过' : '批准记录', () => decideNightly('approved', false)),
      actionButton('忽略', () => decideNightly('rejected', false), 'station-secondary'),
    );
    head.append(titleWrap, actions);
    card.append(
      head,
      el('p', item.suggestion, 'ws-inbox-body'),
      el('p', `证据：${item.evidence}`, 'ws-inbox-evidence'),
    );
    if (hasSoulDiff) {
      card.append(renderSoulDiffBlock(item.soulDiff));
    }
    card.append(
      el('p', `来源会话：${(item.sessions || []).join(', ') || '—'}`, 'station-meta'),
      noteCtrl.node,
    );
    return registerDecisionCard(card, {
      accept: () => decideNightly('approved', hasSoulDiff),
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
    const card = el('article', null, 'station-card ws-inbox-card ws-read-card');
    const head = el('div', null, 'ws-inbox-card-head');
    const titleWrap = el('div', null, 'ws-inbox-title-wrap');
    const isDailyReport = proposal.source === 'daily_report';
    const isInvestMonitor = proposal.source === 'invest_monitor';
    const isSessionSignal = proposal.source === 'session_signal';
    const isSignalCard = isDailyReport || isInvestMonitor || isSessionSignal;
    const statusText = proposal.status === 'dismissed'
      ? '已忽略'
      : (isSignalCard && proposal.dispatchMode === 'none'
        ? '已读'
        : (dispatchStatusLabels[proposal.dispatchResult?.status] || '已批准'));
    titleWrap.append(
      el('span', isDailyReport ? '期货日报' : (isInvestMonitor ? '投研监控' : (isSessionSignal ? '会话信号' : (proposal.kind === 'finding' ? '发现' : '提议'))), 'ws-pill ' + ((isInvestMonitor || isSessionSignal) ? 'ws-pill-accent' : 'ws-pill-info')),
      el('span', statusText, 'ws-pill'),
      el('strong', proposal.title),
    );
    const actions = el('div', null, 'station-actions');
    const sourceSession = proposalSourceSession(proposal);
    if (sourceSession) {
      actions.append(actionButton(`打开会话 ${sourceSession}`, () => jumpByName(sourceSession), 'station-primary'));
    }
    const linkUrl = proposalLinkUrl(proposal);
    if (linkUrl) {
      const openLink = el('a', isDailyReport ? '打开日报 ↗' : '打开页面 ↗', sourceSession ? '' : 'station-primary');
      openLink.href = linkUrl;
      openLink.target = '_blank';
      openLink.rel = 'noopener';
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
        showNotice(`已将「${proposal.title}」重新标为未读。`, false);
        await refreshCurrentView();
      }, 'station-secondary'));
    }
    head.append(titleWrap, actions);
    card.append(head);
    if (proposal.summary) card.append(el('p', proposal.summary, 'ws-inbox-body'));
    if (proposal.evidence) card.append(el('p', `依据：${proposal.evidence}`, 'ws-inbox-evidence'));
    const meta = [
      proposal.dispatchResult?.sessionName ? `会话 ${proposal.dispatchResult.sessionName}` : '',
      proposal.dispatchResult?.error || '',
      proposal.decisionNote ? `备注：${proposal.decisionNote}` : '',
      `处理于 ${formatAge(proposal.decidedAt || proposal.updatedAt)}`,
    ].filter(Boolean).join(' · ');
    card.append(el('p', meta, 'station-meta'));
    return card;
  }

  function renderReadNightlyCard(item) {
    const card = el('article', null, 'station-card ws-inbox-card ws-read-card');
    const head = el('div', null, 'ws-inbox-card-head');
    const titleWrap = el('div', null, 'ws-inbox-title-wrap');
    titleWrap.append(
      el('span', item.status === 'approved' ? '已批准复盘' : '已忽略复盘', 'ws-pill'),
      el('strong', `${item.date} · ${item.id} · ${item.target}`),
    );
    head.append(titleWrap);
    card.append(head);
    if (item.suggestion) card.append(el('p', item.suggestion, 'ws-inbox-body'));
    if (item.evidence) card.append(el('p', `证据：${item.evidence}`, 'ws-inbox-evidence'));
    return card;
  }

  function renderReadApprovalCard(item) {
    const card = el('article', null, 'station-card ws-inbox-card ws-read-card');
    const head = el('div', null, 'ws-inbox-card-head');
    const titleWrap = el('div', null, 'ws-inbox-title-wrap');
    titleWrap.append(
      el('span', item.status === 'approved' ? '已批准审批' : '已拒绝审批', 'ws-pill'),
      el('strong', item.summary),
    );
    head.append(titleWrap);
    const meta = [item.sessionName || item.scopeKey, item.action?.kind, formatAge(item.resolvedAt || item.createdAt)].filter(Boolean).join(' · ');
    card.append(head, el('p', meta, 'station-meta'));
    return card;
  }

  function renderRecentProposal(proposal) {
    const row = el('div', null, 'ws-recent-row');
    const info = el('div', null, 'ws-recent-info');
    const isDailyReport = proposal.source === 'daily_report';
    const isInvestMonitor = proposal.source === 'invest_monitor';
    const isSessionSignal = proposal.source === 'session_signal';
    const statusText = proposal.status === 'dismissed'
      ? '已忽略'
      : ((isDailyReport || isInvestMonitor || isSessionSignal) && proposal.dispatchMode === 'none'
        ? '已读'
        : (dispatchStatusLabels[proposal.dispatchResult?.status] || '已批准'));
    const meta = [
      statusText,
      proposal.dispatchResult?.sessionName ? `会话 ${proposal.dispatchResult.sessionName}` : '',
      proposal.dispatchResult?.error || '',
      formatAge(proposal.decidedAt || proposal.updatedAt),
    ].filter(Boolean).join(' · ');
    info.append(el('strong', proposal.title), el('span', meta, 'station-meta'));
    if (proposal.summary) {
      info.append(el('p', proposal.summary, 'ws-recent-summary'));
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
      openLink.rel = 'noopener';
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
        showNotice(`已将「${proposal.title}」重新标为未读。`, false);
        await load();
      }, 'station-secondary'));
    }
    row.append(info, actions);
    return row;
  }

  function paintReadView(readData) {
    latestReadData = readData;
    const total = Number(readData?.counts?.total) || 0;
    summaryLine.textContent = total
      ? `已读列表 · 共 ${total} 条已处理记录`
      : '已读列表 · 暂无已读记录';
    toolbarActions.replaceChildren(
      actionButton('← 返回收件箱', async () => {
        viewMode = 'inbox';
        await load();
      }, 'station-primary'),
      actionButton('刷新', () => loadReadList()),
    );

    composerHost.hidden = true;
    composerHost.replaceChildren();
    content.replaceChildren();

    const filters = el('div', null, 'ws-inbox-filters ws-read-filters');
    const filterTabs = [
      ['all', `全部（${total}）`],
      ['invest', `投研监控（${(readData.proposals || []).filter(p => p.source === 'invest_monitor').length}）`],
      ['signal', `会话信号（${(readData.proposals || []).filter(p => p.source === 'session_signal').length}）`],
      ['daily', `期货日报（${(readData.proposals || []).filter(p => p.source === 'daily_report').length}）`],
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

    const list = el('div', null, 'ws-inbox-body');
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
    onCountsChange?.(data.counts);
    const readCount = Number(data.counts?.read ?? data.recentProposals?.length) || 0;
    summaryLine.textContent = data.counts.todos
      ? `${data.counts.todos} 项待决定 · ${data.counts.updates} 个运行中会话`
      : `待办已清空 · ${data.counts.updates} 个运行中会话`;
    toolbarActions.replaceChildren(
      actionButton(readCount > 0 ? `已读列表（${readCount}）` : '已读列表', async () => {
        viewMode = 'read';
        await loadReadList();
      }),
      actionButton('＋ 新建提议', () => openComposer(), 'station-primary'),
      actionButton('刷新', () => load()),
    );

    content.replaceChildren();

    // 1. To do's section (collapsed by default)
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

    const todoBody = el('div', null, 'ws-inbox-body');
    activeDecisionDeck = [];
    const hasTodos = data.counts.todos > 0;
    if (!hasTodos) {
      todoBody.append(el('p', '当前没有需要你批准、回答或决定的事项。', 'station-empty'));
    } else {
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
      for (const item of data.todos.interactions) todoBody.append(renderInteractionCard(item));
      for (const item of data.todos.approvals) todoBody.append(renderApprovalCard(item));
      for (const item of data.todos.proposals) todoBody.append(renderProposalCard(item));
      for (const item of data.todos.nightlyReviews) todoBody.append(renderNightlyCard(item));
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

    const updatesBody = el('div', null, 'ws-inbox-body');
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

    const recentBody = el('div', null, 'ws-inbox-body');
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

  async function loadReadList() {
    const ticket = ++generation;
    const [readData, inboxData] = await Promise.all([
      request('/api/workstation/inbox/read'),
      request('/api/workstation/inbox').catch(() => null),
    ]);
    if (ticket !== generation || !view.isConnected) return;
    if (inboxData?.counts) {
      latestData = inboxData;
      onCountsChange?.(inboxData.counts);
    }
    paintReadView(readData);
  }

  async function load() {
    const ticket = ++generation;
    const data = await request('/api/workstation/inbox');
    if (ticket !== generation || !view.isConnected) return;
    paintData(data);
  }

  async function refreshCurrentView() {
    if (viewMode === 'read') return loadReadList();
    return load();
  }

  await load();
  return { refresh: refreshCurrentView };
}
