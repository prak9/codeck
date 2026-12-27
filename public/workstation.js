import { reconcileChildOrder } from './keyed-children.js?v=1';
import { renderAutomations, workstationRunLabel } from './workstation-automations.js?v=4';
import { renderInbox } from './workstation-inbox.js?v=14';
import { safeInboxUrl } from './inbox-format.js?v=3';
import { executionLabel, sessionExecutionState } from './execution-status.js?v=3';

const base = '/api/workstation';
const statuses = { planned: '待开始', active: '进行中', delivered: '已交付', stopped: '已停止' };

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, action, className) {
  const node = el('button', text, className);
  node.type = 'button';
  node.addEventListener('click', () => action(node));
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

export function workstationTarget(session) {
  if (!session?.name || !session.agent?.kind || !session.agent?.id || !Number.isSafeInteger(session.createdAt) || session.createdAt <= 0) return null;
  return { session: session.name, provider: session.agent.kind, threadId: session.agent.id, createdAt: session.createdAt };
}

export function sameWorkstationTarget(a, b) {
  return Boolean(a && b && a.session === b.session && a.provider === b.provider && a.threadId === b.threadId && a.createdAt === b.createdAt);
}

const BOT_ROLE_PRIORITY = { lead: 0, critic: 1, worker: 2 };
const BOT_ROLE_LABELS = { lead: '主管', critic: '审查' };

export function botExecutionPresence(session) {
  if (!session) return { state: 'offline', tone: 'offline', label: '离线' };
  const execState = typeof session.executionState === 'string' && session.executionState
    ? session.executionState
    : sessionExecutionState(session);
  const label = executionLabel(execState);
  if (execState === 'working') return { state: execState, tone: 'working', label };
  if (execState === 'background') return { state: execState, tone: 'background', label };
  if (execState === 'waitingForInput' || execState === 'failed') return { state: execState, tone: 'intervention', label };
  if (execState === 'idle') return { state: execState, tone: 'done', label };
  return { state: execState, tone: 'unknown', label };
}

export function sortWorkstationBots(bots, liveSessions = []) {
  const list = Array.isArray(bots) ? [...bots] : [];
  const liveEntries = (Array.isArray(liveSessions) ? liveSessions : [])
    .map(session => ({ session, target: workstationTarget(session) }))
    .filter(entry => entry.target);
  const findLive = (bot) => (bot?.target
    ? (liveEntries.find(entry => sameWorkstationTarget(entry.target, bot.target))?.session || null)
    : null);
  return list
    .map((bot, index) => {
      const session = findLive(bot);
      const live = Boolean(session);
      return {
        bot,
        index,
        roleRank: BOT_ROLE_PRIORITY[bot?.role] ?? 2,
        liveRank: live ? 0 : 1,
        live,
        session,
        presence: botExecutionPresence(session),
      };
    })
    .sort((a, b) => (a.roleRank - b.roleRank)
      || (a.liveRank - b.liveRank)
      || String(a.bot?.name || '').localeCompare(String(b.bot?.name || ''))
      || (a.index - b.index));
}

export function liveBotSessionNames(bots, liveSessions = []) {
  const names = new Set();
  for (const { bot, live } of sortWorkstationBots(bots, liveSessions)) {
    if (live && bot?.target?.session) names.add(bot.target.session);
  }
  return names;
}

export function bindWorkstation({ host, token, enabled, active, sessions, openSession, openDrawer, closeDrawer, newSession, openLegacy, onBotsChange }) {
  const nav = document.getElementById('workstationNav');
  const botsSection = document.getElementById('botsSection');
  const botsCountBadge = document.getElementById('botsCountBadge');
  const botsToggle = document.getElementById('botsToggle'), botsList = document.getElementById('stationBots');
  const panel = el('section', null, 'station-panel'); panel.hidden = true;
  panel.setAttribute('aria-labelledby', 'stationTitle');
  panel.innerHTML = '<div class="station-inner"><header class="station-heading"><h2 id="stationTitle" tabindex="-1"></h2><div class="station-actions" data-tools></div></header><p class="station-error" role="status" hidden></p><div data-body></div></div>';
  host.append(panel);
  const heading = panel.querySelector('h2'), tools = panel.querySelector('[data-tools]'), body = panel.querySelector('[data-body]'), error = panel.querySelector('[role=status]');
  let tasks = [], bots = [], authenticated = '', timer, generation = 0, lastBotLiveSignature = '', lastBotSessionsKey = '';
  let route = null, opener = null, revision = 0, inflight, loaded = false, pendingRead = 0, cleanupCurrentView = null;
  function disposeCurrentView() {
    const fn = cleanupCurrentView;
    cleanupCurrentView = null;
    if (typeof fn === 'function') {
      try { fn(); } catch { /* Ignore view cleanup errors. */ }
    }
  }
  const expanded = new Set(), inerted = new Set();
  const legacy = new URLSearchParams(location.search).get('workstation') === 'legacy';
  const inboxButton = document.getElementById('inboxButton');
  const inboxCountBadge = document.getElementById('inboxCountBadge');
  const pagesButton = document.getElementById('pagesButton');
  const pagesCountBadge = document.getElementById('pagesCountBadge');
  const stationInboxBadge = document.getElementById('stationInboxBadge');
  const workstationGroup = document.getElementById('workstationGroup') || nav.querySelector('.station-group');
  const showWorkstationToggle = document.getElementById('showWorkstationToggle');
  const automationButton = document.getElementById('alwaysOnButton');
  const showWorkstationStorageKey = 'codeck-show-workstation';
  const botsCollapsedStorageKey = 'codeck-bots-collapsed';
  function isBotsCollapsed() {
    try { return localStorage.getItem(botsCollapsedStorageKey) === '1'; } catch { return false; }
  }
  function setBotsCollapsed(collapsed) {
    try {
      if (collapsed) localStorage.setItem(botsCollapsedStorageKey, '1');
      else localStorage.removeItem(botsCollapsedStorageKey);
    } catch {}
  }
  function syncBotsDisclosure() {
    const showList = bots.length > 0 && !isBotsCollapsed();
    botsList.hidden = !showList;
    botsToggle.setAttribute('aria-expanded', String(showList));
  }
  function isWorkstationGroupEnabled() {
    try { return localStorage.getItem(showWorkstationStorageKey) === '1'; } catch { return false; }
  }
  function applyWorkstationGroupVisibility(owner) {
    const visible = Boolean(owner && !legacy && isWorkstationGroupEnabled());
    if (workstationGroup) workstationGroup.hidden = !visible;
    if (automationButton) automationButton.hidden = !visible;
    if (showWorkstationToggle) showWorkstationToggle.checked = isWorkstationGroupEnabled();
  }
  if (showWorkstationToggle) {
    showWorkstationToggle.checked = isWorkstationGroupEnabled();
    showWorkstationToggle.addEventListener('change', () => {
      try {
        if (showWorkstationToggle.checked) localStorage.setItem(showWorkstationStorageKey, '1');
        else localStorage.removeItem(showWorkstationStorageKey);
      } catch {}
      applyWorkstationGroupVisibility(authenticated);
    });
  }
  const pageKey = Math.random().toString(36).slice(2);
  let depth = 0;
  const newSessionDialog = document.querySelector('#newSessionDialog, #newDialog');
  const available = () => Boolean(enabled() && token());

  async function request(url, method = 'GET', value) {
    const owner = token();
    const response = await fetch(url, { method, headers: { Authorization: `Bearer ${owner}`, ...(value ? { 'Content-Type': 'application/json' } : {}) }, ...(value ? { body: JSON.stringify(value) } : {}) });
    if (!available() || owner !== token()) throw new Error('登录状态已变化，请重新打开。');
    const result = response.status === 204 ? {} : await response.json();
    if (!response.ok) throw new Error(result.error || `请求失败（${response.status}）`);
    return result;
  }

  function showError(message) {
    error.hidden = !message;
    error.textContent = message || '';
  }

  function withAction(control, action) {
    const current = revision;
    control.disabled = true; showError('');
    return Promise.resolve().then(action).catch(e => {
      if (current === revision) showError(e.message);
    }).finally(() => { control.disabled = false; });
  }

  function action(text, fn, style) {
    return button(text, control => withAction(control, () => fn(control)), style);
  }

  function updateInboxBadges(counts) {
    const total = Number(counts?.todos) || 0;
    const label = total > 99 ? '99+' : String(total);
    if (inboxCountBadge) {
      inboxCountBadge.hidden = total <= 0;
      inboxCountBadge.textContent = total > 0 ? label : '';
    }
    if (stationInboxBadge) {
      stationInboxBadge.hidden = true;
      stationInboxBadge.textContent = '';
    }
  }

  function updatePagesBadge(count) {
    if (!pagesCountBadge) return;
    const total = Number(count) || 0;
    pagesCountBadge.hidden = total <= 0;
    pagesCountBadge.textContent = total > 99 ? '99+' : (total > 0 ? String(total) : '');
  }

  let pagesCountInflight = null;
  function refreshPagesCount() {
    if (pagesCountInflight) return pagesCountInflight;
    const owner = generation;
    const job = request('/api/pages').then(data => {
      if (owner !== generation) return;
      updatePagesBadge(data?.pages?.length || 0);
    }).catch(() => {}).finally(() => { if (pagesCountInflight === job) pagesCountInflight = null; });
    pagesCountInflight = job;
    return job;
  }

  let inboxPollInflight = null;
  function refreshInboxCounts() {
    if (inboxPollInflight) return inboxPollInflight;
    const owner = generation;
    const job = request(base + '/inbox').then(data => {
      if (owner !== generation) return;
      updateInboxBadges(data.counts);
    }).catch(() => {}).finally(() => { if (inboxPollInflight === job) inboxPollInflight = null; });
    inboxPollInflight = job;
    return job;
  }

  function refresh() {
    if (inflight) return inflight;
    const owner = generation;
    const job = request(base).then(snapshot => {
      if (owner !== generation) return;
      tasks = snapshot.tasks; bots = snapshot.bots;
      loaded = true;
      renderBots();
    }).finally(() => { if (inflight === job) inflight = null; });
    inflight = job;
    return job;
  }

  async function mutation(path, method, value) {
    const result = await request(base + path, method, value);
    // A poll already in flight may have read the pre-mutation snapshot.
    if (inflight) await inflight.catch(() => {});
    await refresh();
    return result;
  }

  function stopView() {
    revision++; route = null; depth = 0;
    panel.hidden = true;
    disposeCurrentView();
    body.replaceChildren();
    syncNavigation();
    for (const node of inerted) node.inert = false;
    inerted.clear();
    if (opener?.isConnected && opener.getBoundingClientRect().right > 0 && opener.getClientRects().length) opener.focus({ preventScroll: true });
    else document.querySelector('#drawerButton, #menuButton')?.focus({ preventScroll: true });
    opener = null;
  }

  let pendingClose = null;
  let navSeq = 0;

  function close() {
    navSeq++;
    if (!route) return pendingClose || Promise.resolve();
    const steps = depth;
    stopView();
    if (history.state?.stationKey !== pageKey || !steps) return Promise.resolve();
    let settled = false;
    let fallbackTimer = null;
    let onPop = null;
    const job = new Promise(resolve => {
      const finish = () => {
        if (settled) return;
        settled = true;
        if (onPop) window.removeEventListener('popstate', onPop);
        clearTimeout(fallbackTimer);
        if (pendingClose === job) pendingClose = null;
        resolve();
      };
      onPop = (event) => {
        if (event?.state?.stationKey === pageKey) return;
        finish();
      };
      fallbackTimer = setTimeout(finish, 1000);
      window.addEventListener('popstate', onPop);
      history.go(-steps);
    });
    pendingClose = job;
    return job;
  }

  function back() {
    if (depth > 1 && history.state?.stationKey === pageKey) history.back();
    else close();
  }

  function present(next, trigger) {
    if (!available()) return;
    if (!route) {
      opener = trigger || document.activeElement;
      for (const child of host.children) {
        if (child !== panel && child.tagName !== 'DIALOG' && !child.inert) { child.inert = true; inerted.add(child); }
      }
    }
    closeDrawer();
    route = next; revision++; panel.hidden = false;
    syncNavigation();
    paint();
    heading.focus({ preventScroll: true });
  }

  function applyNavigate(next, trigger, replace = false) {
    if (!available()) return;
    if ((replace && route) || (!route && history.state?.stationKey === pageKey)) {
      depth = Math.max(1, Number(history.state?.stationDepth) || depth || 1);
      history.replaceState({ ...history.state, stationKey: pageKey, stationRoute: next, stationDepth: depth }, '');
    } else {
      depth++;
      history.pushState({ ...history.state, stationKey: pageKey, stationRoute: next, stationDepth: depth }, '');
    }
    present(next, trigger);
  }

  function navigate(next, trigger, replace = false) {
    if (!available()) return;
    const seq = ++navSeq;
    if (pendingClose) {
      void pendingClose.then(() => {
        if (seq !== navSeq || !available()) return;
        applyNavigate(next, trigger, replace);
      });
      return;
    }
    applyNavigate(next, trigger, replace);
  }

  window.addEventListener('popstate', event => {
    if (pendingClose) return;
    if (available() && event.state?.stationKey === pageKey) {
      depth = event.state.stationDepth; present(event.state.stationRoute);
    } else if (route) stopView();
  });
  panel.addEventListener('keydown', event => { if (event.key === 'Escape' && !document.querySelector('dialog[open]')) { event.preventDefault(); back(); } });

  async function freshSessions() {
    const result = await request('/api/sessions');
    return result.sessions;
  }

  async function jump(target, anchor = '') {
    const current = revision;
    const found = (await freshSessions()).find(session => sameWorkstationTarget(workstationTarget(session), target));
    if (current !== revision) return;
    if (!found) throw new Error('来源会话已结束或已更换。历史任务和已关联成果仍可查看。');
    const previous = route, trigger = opener;
    await close();
    try { await openSession(target, anchor); }
    catch (e) {
      if (!previous) throw e;
      navigate(previous, trigger); showError(e.message);
    }
  }

  async function jumpByName(sessionName) {
    const current = revision;
    const found = (await freshSessions()).find(session => session.name === sessionName);
    if (current !== revision) return;
    if (!found) throw new Error('会话尚未就绪或已结束，请刷新会话列表。');
    const fullTarget = workstationTarget(found);
    if (fullTarget) return jump(fullTarget);
    const previous = route, trigger = opener;
    await close();
    try {
      await openSession({ session: found.name, createdAt: found.createdAt, provider: found.agent?.kind || 'shell', threadId: '' }, '');
    } catch (e) {
      if (!previous) throw e;
      navigate(previous, trigger); showError(e.message);
    }
  }

  function syncNavigation() {
    for (const entry of nav.querySelectorAll('[aria-current]')) entry.removeAttribute('aria-current');
    if (!route) {
      const currentTarget = typeof active === 'function' ? active()?.target : null;
      if (currentTarget) {
        const matched = bots.find(bot => bot?.target && sameWorkstationTarget(bot.target, currentTarget));
        if (matched) {
          botsList.querySelector(`[data-focus-key="bot:${CSS.escape(matched.id)}"]`)?.setAttribute('aria-current', 'page');
        }
      }
      return;
    }
    if (route.view === 'inbox') inboxButton?.setAttribute('aria-current', 'page');
    else if (route.view === 'pages') pagesButton?.setAttribute('aria-current', 'page');
    else if (route.view === 'automations') automationButton.setAttribute('aria-current', 'page');
    else {
      botsToggle.setAttribute('aria-current', 'location');
      const control = route.view === 'bind' ? document.getElementById('bindBotButton')
        : botsList.querySelector(`[data-focus-key="${route.view === 'detail' ? 'task' : 'manage'}:${CSS.escape(route.id)}"]`);
      control?.setAttribute('aria-current', 'page');
    }
  }

  function botSessionNames() {
    if (!authenticated || legacy || !bots.length) return new Set();
    const liveSessions = typeof sessions === 'function' ? (sessions() || []) : [];
    return liveBotSessionNames(bots, liveSessions);
  }

  function notifyBotSessionsChange(liveSessions) {
    const names = authenticated && !legacy ? liveBotSessionNames(bots, liveSessions) : new Set();
    const nextKey = [...names].sort().join('\0');
    if (nextKey !== lastBotSessionsKey) {
      lastBotSessionsKey = nextKey;
      if (typeof onBotsChange === 'function') queueMicrotask(() => onBotsChange(names));
    }
  }

  function renderBots() {
    const focusKey = botsList.contains(document.activeElement) ? document.activeElement.dataset.focusKey : '';
    const liveSessions = typeof sessions === 'function' ? (sessions() || []) : [];
    const ordered = sortWorkstationBots(bots, liveSessions);
    lastBotLiveSignature = ordered.map(item => `${item.bot.id}:${item.bot.role || ''}:${item.live ? 1 : 0}:${item.presence.state}`).join('|');
    if (botsCountBadge) {
      botsCountBadge.hidden = ordered.length <= 0;
      botsCountBadge.textContent = ordered.length > 99 ? '99+' : (ordered.length > 0 ? String(ordered.length) : '');
    }
    const nodes = [];
    for (const { bot, live, presence } of ordered) {
      const row = el('div', null, `station-bot-row${live ? ' is-live' : ' is-offline'}`);
      const home = button('', async control => {
        const current = revision; control.disabled = true;
        try { await jump(bot.target); }
        catch (e) {
          if (current === revision) { if (!route) navigate({ view: 'bot', id: bot.id }, control); showError(e.message); }
        } finally { control.disabled = false; }
      }, 'station-bot');
      home.append(el('span', bot.name, 'station-bot-name'));
      const roleLabel = BOT_ROLE_LABELS[bot.role];
      if (roleLabel) {
        home.append(el('span', roleLabel, `station-bot-role${bot.role === 'lead' ? ' station-bot-role-lead' : ''}`));
      }
      if (live) {
        const dot = el('span', '', `station-bot-dot ${presence.tone}`);
        dot.title = presence.label;
        dot.dataset.state = presence.state;
        dot.setAttribute('aria-hidden', 'true');
        home.append(dot);
      }
      home.title = `打开 ${bot.name} 的主会话 · ${bot.target.session}（${live ? presence.label : '离线'}）`;
      home.dataset.focusKey = 'bot:' + bot.id;
      const opened = expanded.has(bot.id);
      const arrow = button('', () => { if (opened) expanded.delete(bot.id); else expanded.add(bot.id); renderBots(); }, 'station-twist');
      arrow.append(el('span', '', 'station-chevron'));
      arrow.dataset.focusKey = 'expand:' + bot.id;
      arrow.setAttribute('aria-expanded', String(opened)); arrow.setAttribute('aria-label', `${opened ? '收起' : '展开'} ${bot.name} 的任务`);
      row.append(arrow, home); nodes.push(row);
      if (opened) {
        const children = el('div', null, 'station-children');
        for (const task of tasks.filter(item => item.botId === bot.id && !['delivered', 'stopped'].includes(item.status))) {
          const entry = button(task.title, control => navigate({ view: 'detail', id: task.id }, control), 'station-child');
          entry.dataset.focusKey = 'task:' + task.id; entry.title = task.title; children.append(entry);
        }
        const manage = button('管理 Bot', control => navigate({ view: 'bot', id: bot.id }, control), 'station-child');
        manage.dataset.focusKey = 'manage:' + bot.id; children.append(manage); nodes.push(children);
      }
    }
    botsList.replaceChildren(...nodes);
    syncBotsDisclosure();
    syncNavigation();
    notifyBotSessionsChange(liveSessions);
    if (focusKey) [...botsList.querySelectorAll('button')].find(node => node.dataset.focusKey === focusKey)?.focus({ preventScroll: true });
  }

  function taskRow(task) {
    const row = button('', control => navigate({ view: 'detail', id: task.id }, control), 'station-item');
    const bot = bots.find(b => b.id === task.botId);
    row.append(el('strong', task.title), el('span', [bot?.name || task.target.session, statuses[task.status], task.progress].filter(Boolean).join(' · '), 'station-meta'));
    return row;
  }

  function renderPending(item) {
    const card = el('article', null, 'station-card');
    card.append(el('small', `${item.target.session} · ${item.kind === 'approval' ? '待审批' : '待回答'}`, 'station-meta'), el('p', item.text));
    const actions = el('div', null, 'station-actions');
    const send = async value => {
      await request(base + '/pending/answer', 'POST', { key: item.key, target: item.target, ...value });
      await refreshPending();
    };
    if (!item.actionable) actions.append(action('回到来源会话', () => jump(item.target)));
    else if (item.kind === 'approval') {
      actions.append(action('允许', () => send({ decision: 'accept' })), action('拒绝', () => send({ decision: 'decline' })));
    } else if (item.options?.length) {
      for (const answer of item.options) actions.append(action(answer, () => send({ answer })));
    } else {
      const form = el('form'), input = el('input'); input.required = true;
      form.append(field('回答', input)); submit(form, '发送回答', () => send({ answer: input.value }));
      card.append(form);
    }
    card.append(actions);
    return card;
  }

  async function refreshPending() {
    if (route?.view !== 'detail') return;
    const group = body.querySelector('[data-pending]');
    const target = tasks.find(task => task.id === route.id)?.target;
    if (!group || !target) return;
    const ticket = ++pendingRead, current = revision;
    const status = group.querySelector('[role=status]');
    let items;
    try {
      const result = await request(base + '/pending');
      if (current !== revision || ticket !== pendingRead) return;
      items = result.items.filter(item => sameWorkstationTarget(item.target, target));
      const note = sessions().find(session => sameWorkstationTarget(workstationTarget(session), target))?.checkpoint;
      if (!items.length && !note?.stale && note?.progress?.needsUser) {
        items.push({ kind: 'note', target, text: note.progress.needsUser, actionable: false });
      }
      status.hidden = true;
    } catch (e) {
      if (current !== revision || ticket !== pendingRead) return;
      status.textContent = e.message; status.hidden = false;
      group.hidden = false; group.lastElementChild.replaceChildren();
      return;
    }
    const entries = group.lastElementChild;
    const existing = new Map([...entries.children].map(node => [node.pendingFingerprint, node]));
    const nodes = items.map(item => {
      const fingerprint = JSON.stringify(item);
      if (existing.has(fingerprint)) return existing.get(fingerprint);
      const card = renderPending(item); card.pendingFingerprint = fingerprint;
      return card;
    });
    reconcileChildOrder(entries, nodes);
    group.hidden = !items.length;
  }

  function submit(form, label, fn) {
    const save = el('button', label, 'station-primary'); save.type = 'submit'; form.append(save);
    form.addEventListener('submit', event => { event.preventDefault(); if (!save.disabled) void withAction(save, fn); });
  }

  async function bindBotForm() {
    const here = revision;
    const form = el('form'), title = el('input'), picker = el('select'), purpose = el('textarea');
    title.required = true; title.maxLength = 256; picker.required = true; purpose.maxLength = 2048;
    async function refreshChoices() {
      const result = await freshSessions();
      if (here !== revision) return;
      const before = picker.value, choices = [];
      for (const session of result) {
        const target = workstationTarget(session);
        if (target) choices.push(option(session.name, JSON.stringify(target)));
      }
      picker.replaceChildren(option('选择已就绪的 Agent 会话', ''), ...choices);
      if (before && choices.some(choice => choice.value === before)) picker.value = before;
    }
    await refreshChoices();
    if (here !== revision) return;
    form.append(field('Bot 名称', title), field('主会话', picker), button('新建会话…', () => {
      newSessionDialog.addEventListener('close', () => { if (here === revision) void withAction(picker, refreshChoices); }, { once: true });
      newSession();
    }), action('刷新会话', refreshChoices), field('职责', purpose));
    submit(form, '绑定 Bot', async () => {
      if (!picker.value || !title.value.trim()) throw new Error('请填写名称并选择现有会话。');
      const saved = await mutation('/bots', 'POST', { name: title.value.trim(), purpose: purpose.value.trim(), target: JSON.parse(picker.value) });
      if (here === revision) navigate({ view: 'bot', id: saved.id }, null, true);
    });
    body.append(form);
  }

  function filePath(name) { return `/api/sessions/${encodeURIComponent(name)}/workfiles`; }

  async function chooseOutput(task, card) {
    const current = revision;
    const sources = [{ target: task.target }, ...(task.runs || []).filter(run => !sameWorkstationTarget(run.target, task.target))];
    const catalog = await Promise.allSettled(sources.map(({ target }) => request(filePath(target.session) + '?' +
      new URLSearchParams({ workCreated: target.createdAt, workProvider: target.provider, workThread: target.threadId }))));
    if (current !== revision) return;
    const select = el('select');
    for (const [index, result] of catalog.entries()) {
      if (result.status !== 'fulfilled') continue;
      const source = sources[index];
      for (const item of result.value.items.filter(record => record.kind === 'result')) {
        for (const version of [...item.versions].reverse()) {
          if (task.outputs.some(out => out.itemId === item.id && out.versionId === version.id)) continue;
          const ref = { itemId: item.id, versionId: version.id, ...(source.id ? { runId: source.id } : {}) };
          select.append(option(`${item.title} · ${version.revision || version.at || version.id} · ${source.target.session}`, JSON.stringify(ref)));
        }
      }
    }
    const failures = catalog.flatMap((result, index) => result.status === 'rejected' ? [sources[index].target.session + '：' + result.reason.message] : []);
    if (failures.length) showError(failures.join('\n'));
    if (!select.options.length) { card.replaceChildren(el('p', '暂无可关联的成果版本。', 'station-empty'), action('重新读取', () => chooseOutput(task, card))); return; }
    const form = el('form'); form.append(field('选择成果版本', select));
    submit(form, '关联此版本', async () => { await mutation('/tasks/' + task.id, 'PATCH', { output: JSON.parse(select.value) }); if (current === revision) paint(); });
    card.replaceChildren(form); select.focus();
  }

  function outputCard(task, out) {
    const card = el('div', null, 'station-card');
    card.append(el('strong', out.title), el('p', [out.revision || out.versionId, out.evidence?.summary || '未附验证记录'].join(' · '), 'station-meta'));
    if (out.evidence?.checks?.length) {
      const checks = el('ul');
      for (const check of out.evidence.checks) checks.append(el('li', [check.method, ({ passed: '通过', failed: '失败', 'not-run': '未执行' })[check.result], check.reference].filter(Boolean).join(' · ')));
      card.append(checks);
    }
    if (out.evidence?.limitations?.length) card.append(el('p', '未验证：' + out.evidence.limitations.join('、')));
    const linkTo = (label, url) => {
      const normalized = safeInboxUrl(url);
      if (!normalized) throw new Error('链接格式无效。');
      const a = el('a', label); a.href = normalized; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a;
    };
    if (out.url) card.append(linkTo('打开来源链接', out.url));
    else card.append(action('下载此版本', async control => {
      const files = await request(filePath(out.session || task.target.session) + '?' + new URLSearchParams({ archive: out.identity }));
      const version = files.items.find(i => i.id === out.itemId)?.versions.find(v => v.id === out.versionId);
      if (!version?.downloadUrl) throw new Error('此版本文件暂不可用。');
      if (control.isConnected) {
        const a = linkTo('下载此版本', version.downloadUrl);
        a.download = out.fileName || ''; a.target = '_self';
        card.append(a); a.click(); a.remove();
      }
    }));
    return card;
  }

  function detail(task) {
    body.append(el('p', [task.target.session, bots.find(b => b.id === task.botId)?.name, statuses[task.status]].filter(Boolean).join(' · '), 'station-meta'));
    const actions = el('div', null, 'station-actions');
    actions.append(action('打开来源会话', () => jump(task.target, task.anchor)));
    body.append(actions);
    const pending = el('section'), statusMessage = el('p', null, 'station-error');
    pending.dataset.pending = ''; pending.hidden = true;
    statusMessage.setAttribute('role', 'status'); statusMessage.hidden = true;
    pending.append(el('h3', '来源会话待你处理'), statusMessage, el('div')); body.append(pending);
    void refreshPending();
    if (task.progress) body.append(el('h3', '进展'), el('p', task.progress));
    body.append(el('h3', '当次成果'));
    for (const out of task.outputs) body.append(outputCard(task, out));
    if (!task.outputs.length) body.append(el('p', '尚未关联成果。', 'station-empty'));
    const pick = el('div'); pick.append(action('关联成果版本', () => chooseOutput(task, pick))); body.append(pick);
    const runs = task.runs || [];
    if (runs.length) {
      body.append(el('h3', '执行记录'));
      for (const run of runs) {
        const row = el('div', null, 'station-card');
        row.append(el('p', [run.target?.session, workstationRunLabel(run.status), run.summary].filter(Boolean).join(' · '), 'station-meta'));
        row.append(action('打开执行会话', () => jump(run.target))); body.append(row);
      }
    }
    const edit = el('details'); edit.append(el('summary', '更新任务'));
    const form = el('form'), status = el('select'), progress = el('textarea');
    for (const [value, label] of Object.entries(statuses)) status.append(option(label, value));
    status.value = task.status; progress.value = task.progress || '';
    form.append(field('任务状态', status), field('进展', progress));
    const current = revision;
    submit(form, '保存', async () => {
      const changes = {};
      if (status.value !== task.status) changes.status = status.value;
      if (progress.value.trim() !== task.progress) changes.progress = progress.value.trim();
      if (Object.keys(changes).length) await mutation('/tasks/' + task.id, 'PATCH', changes);
      if (current === revision) paint();
    });
    edit.append(form); body.append(edit);
  }

  function botDetails(bot) {
    const current = revision;
    if (bot.purpose) body.append(el('p', bot.purpose, 'station-description'));
    const rows = el('div', null, 'station-settings');
    const home = action('', () => jump(bot.target), 'station-setting');
    home.setAttribute('aria-label', '打开主会话 · ' + bot.target.session);
    home.append(el('span', '主会话'), el('span', bot.target.session, 'station-value'));
    const rebind = el('details');
    rebind.append(el('summary', '更换主会话', 'station-setting'));
    const rebindBody = el('div', null, 'station-setting-body');
    const rebindForm = el('form'), rebindPicker = el('select');
    rebindPicker.required = true;
    let rebindLoaded = false;
    async function loadRebindChoices() {
      const list = await freshSessions();
      if (current !== revision || !rows.isConnected) return;
      const previous = rebindPicker.value;
      const choices = [];
      for (const session of list) {
        const target = workstationTarget(session);
        if (!target) continue;
        const value = JSON.stringify(target);
        const label = `${session.name} · ${target.provider}${sameWorkstationTarget(target, bot.target) ? '（当前）' : ''}`;
        choices.push(option(label, value));
      }
      rebindPicker.replaceChildren(option('选择已就绪的 Agent 会话', ''), ...choices);
      if (previous && choices.some(c => c.value === previous)) rebindPicker.value = previous;
      rebindLoaded = true;
    }
    rebindForm.append(
      field('新主会话', rebindPicker),
      action('刷新会话', loadRebindChoices),
    );
    submit(rebindForm, '更新主会话', async () => {
      if (!rebindPicker.value) throw new Error('请选择一个在线 Agent 会话');
      await mutation('/bots/' + bot.id, 'PATCH', { target: JSON.parse(rebindPicker.value) });
      if (current === revision) paint();
    });
    rebindBody.append(
      el('p', '更换主会话会保留 Bot ID、SOUL.md 与已绑定的 Telegram 通道，并自动同步 Telegram 目标。', 'station-meta'),
      rebindForm,
    );
    rebind.append(rebindBody);
    rebind.addEventListener('toggle', () => {
      if (rebind.open && !rebindLoaded) void withAction(rebindPicker, loadRebindChoices);
    });

    const telegram = el('details'), channel = el('div', null, 'station-setting-body');
    const summary = el('summary', 'Telegram', 'station-setting'), handle = el('span', '', 'station-value');
    summary.append(handle); telegram.append(summary, channel);

    const soulSection = el('details');
    soulSection.append(el('summary', 'SOUL.md 准则', 'station-setting'));
    const soulBody = el('div', null, 'station-setting-body');
    const soulForm = el('form'), soulInput = el('textarea'), soulMeta = el('p', '展开后加载 SOUL.md…', 'station-meta');
    soulInput.rows = 12;
    soulInput.disabled = true;
    let soulLoaded = false;
    let soulLoading = false;
    const soulRetry = button('重新读取', () => void loadSoul());
    soulRetry.hidden = true;
    soulForm.append(field('SOUL.md 内容', soulInput));
    submit(soulForm, '保存 SOUL.md', async () => {
      if (!soulLoaded || soulLoading) throw new Error('SOUL.md 尚未加载完成，请稍候再试');
      await request(base + '/bots/' + bot.id + '/soul', 'PUT', { content: soulInput.value, syncDb: true });
      if (inflight) await inflight.catch(() => {});
      await refresh();
      if (current === revision) paint();
    });
    const soulSubmitButton = soulForm.querySelector('button[type="submit"]');
    if (soulSubmitButton) soulSubmitButton.disabled = true;
    async function loadSoul() {
      if (soulLoading) return;
      soulLoading = true;
      soulRetry.hidden = true;
      soulInput.disabled = true;
      if (soulSubmitButton) soulSubmitButton.disabled = true;
      soulMeta.textContent = '正在读取 SOUL.md…';
      try {
        const data = await request(base + '/bots/' + bot.id + '/soul');
        if (current !== revision || !rows.isConnected) return;
        soulInput.value = data.content || '';
        soulInput.disabled = false;
        if (soulSubmitButton) soulSubmitButton.disabled = false;
        soulMeta.textContent = data.exists ? '保存时会自动备份历史版本，并同步更新职责与偏好。' : '尚未创建 SOUL.md，保存后自动生成。';
        soulLoaded = true;
      } catch (error) {
        if (current === revision && rows.isConnected) {
          soulMeta.textContent = error.message || '读取 SOUL.md 失败';
          soulRetry.hidden = false;
        }
      } finally {
        soulLoading = false;
      }
    }
    soulBody.append(soulMeta, soulRetry, soulForm);
    soulSection.append(soulBody);
    soulSection.addEventListener('toggle', () => {
      if (soulSection.open && !soulLoaded) void loadSoul();
    });

    const settings = el('details'); settings.append(el('summary', '职责与偏好', 'station-setting'));
    rows.append(home, rebind, telegram, soulSection, settings); body.append(rows);
    const form = el('form'), purpose = el('textarea'), instructions = el('textarea');
    purpose.value = bot.purpose || ''; instructions.value = bot.instructions || '';
    form.append(field('职责', purpose), field('专属偏好（可选）', instructions));
    submit(form, '保存设置', async () => {
      const changes = {};
      if (purpose.value.trim() !== (bot.purpose || '')) changes.purpose = purpose.value.trim();
      if (instructions.value.trim() !== (bot.instructions || '')) changes.instructions = instructions.value.trim();
      if (Object.keys(changes).length) await mutation('/bots/' + bot.id, 'PATCH', changes);
      if (current === revision) paint();
    });
    const edit = el('div', null, 'station-setting-body');
    edit.append(form, action('解除主会话绑定', async () => {
      await mutation('/bots/' + bot.id, 'DELETE');
      if (current === revision) await close();
    }, 'station-secondary'));
    settings.append(edit);
    const owned = tasks.filter(t => t.botId === bot.id);
    if (owned.length) {
      body.append(el('h3', '关联任务'));
      for (const task of owned) body.append(taskRow(task));
    }
    const endpoint = base + '/bots/' + bot.id + '/telegram';
    let read = 0;
    async function loadTelegram() {
      const ticket = ++read;
      let result;
      try { result = await request(endpoint); }
      catch (error) {
        if (ticket === read && rows.isConnected) {
          handle.textContent = '读取失败';
          channel.replaceChildren(el('p', error.message), action('重试', loadTelegram));
        }
        return;
      }
      if (ticket !== read || !rows.isConnected) return;
      const { bound, available } = result;
      handle.textContent = bound ? '@' + bound.username + ' · ' + (bound.status === 'connected' ? '已连接' : '离线') : '未绑定';
      channel.replaceChildren();
      if (bound) {
        channel.append(action('解除 Telegram 绑定', async () => {
          await request(endpoint, 'DELETE', { channelId: bound.id, key: bound.key });
          await loadTelegram();
          if (rows.isConnected) summary.focus();
        }, 'station-secondary'));
      } else if (available.length) {
        const select = el('select');
        for (const item of available) select.add(new Option('@' + item.username, item.id));
        channel.append(field('Telegram 机器人', select), action('绑定 Telegram', async () => {
          await request(endpoint, 'PUT', { channelId: select.value });
          await loadTelegram();
          if (rows.isConnected) summary.focus();
        }, 'station-primary'));
      } else channel.append(el('p', '暂无可绑定的机器人。请检查 Telegram 后台服务或已有关联。', 'station-meta'));
    }
    channel.textContent = '正在读取机器人…';
    void loadTelegram();
    telegram.addEventListener('toggle', () => {
      if (telegram.open && handle.textContent) void loadTelegram();
    });
  }

  function formatPageTime(iso) {
    if (!iso) return '';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return '';
    return new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  async function renderPagesView(hostNode, currentRevision) {
    const view = el('section', null, 'ws-pages');
    const modeTabs = el('div', null, 'ws-inbox-filters ws-pages-tabs');
    const pagesPane = el('div', null, 'ws-pages-pane');
    const bbPane = el('div', null, 'ws-pages-pane');
    bbPane.hidden = true;
    const clipPane = el('div', null, 'ws-clip-pane');
    clipPane.hidden = true;

    const toolbar = el('div', null, 'ws-inbox-toolbar');
    const summaryLine = el('p', '正在加载页面…', 'station-meta');
    const toolbarActions = el('div', null, 'station-actions');
    toolbar.append(summaryLine, toolbarActions);

    const controls = el('div', null, 'ws-pages-controls');
    const searchInput = el('input');
    searchInput.type = 'search';
    searchInput.placeholder = '搜索页面标题或目录…';
    searchInput.setAttribute('aria-label', '搜索页面');
    const filterBar = el('div', null, 'ws-inbox-filters ws-pages-filters');
    controls.append(searchInput, filterBar);

    const listHost = el('div', null, 'ws-pages-groups');
    const batchBar = el('div', null, 'ws-pages-batch-bar');
    batchBar.hidden = true;
    const cleanupPanel = el('div', null, 'ws-pages-cleanup-panel');
    cleanupPanel.hidden = true;
    pagesPane.append(toolbar, controls, batchBar, cleanupPanel, listHost);

    // System Clipboard pane (multiple durable cross-device clipboards)
    const clipToolbar = el('div', null, 'ws-inbox-toolbar');
    const clipSummary = el('p', '正在加载剪贴板…', 'station-meta');
    const clipActions = el('div', null, 'station-actions');
    clipToolbar.append(clipSummary, clipActions);

    const clipSearch = el('input');
    clipSearch.type = 'search';
    clipSearch.placeholder = '搜索剪贴板标题或内容…';
    clipSearch.setAttribute('aria-label', '搜索剪贴板');
    const clipEditorHost = el('div', null, 'ws-clip-editor-host');
    clipEditorHost.hidden = true;
    const clipListHost = el('div', null, 'ws-clip-list');
    clipPane.append(clipToolbar, clipSearch, clipEditorHost, clipListHost);

    // Project Blackboard pane (zero-copy local doc mounting + llms.txt + adversarial review + sidecar notes)
    const bbToolbar = el('div', null, 'ws-inbox-toolbar');
    const bbSummary = el('p', '正在加载项目黑板…', 'station-meta');
    const bbActions = el('div', null, 'station-actions');
    bbToolbar.append(bbSummary, bbActions);

    const bbMountHost = el('div', null, 'ws-clip-editor-host');
    bbMountHost.hidden = true;
    const bbPickerBar = el('div', null, 'ws-inbox-filters ws-pages-filters');
    const bbHeaderHost = el('div', null, 'ws-bb-header-host');
    const bbReviewHost = el('div', null, 'ws-clip-editor-host');
    bbReviewHost.hidden = true;
    const bbDispatchHost = el('div', null, 'ws-clip-editor-host');
    bbDispatchHost.hidden = true;
    const bbWorkspace = el('div', null, 'ws-bb-workspace');
    bbPane.append(bbToolbar, bbMountHost, bbPickerBar, bbHeaderHost, bbReviewHost, bbDispatchHost, bbWorkspace);

    view.append(modeTabs, pagesPane, bbPane, clipPane);
    hostNode.replaceChildren(view);

    let activeTab = 'pages';
    let allPages = [];
    let allBlackboards = [];
    let allClipboards = [];
    let selectedFolder = '__all__';
    let query = '';
    let clipQuery = '';
    let selectMode = false;
    let showCleanup = false;
    let editingClip = null; // null | { mode: 'create' | 'edit', item?: object }
    let showBbMount = false;
    let showBbReview = false;
    let bbDispatchTarget = null; // null | { docPath?: string, noteId?: string, label?: string }
    let selectedBbId = '';
    let activeBbTree = null;
    let activeBbDocPath = '';
    let activeBbFile = null;
    let bbFileQuery = '';
    let bbContentHits = null; // null | { query, results }
    let bbSearchTimer = null;
    let bbTreeLoading = false;
    let bbFileLoading = false;
    const selectedIds = new Set();

    async function copyTextToDevice(text) {
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          return true;
        } catch {}
      }
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      let copied = false;
      try { copied = document.execCommand('copy'); } catch {}
      ta.remove();
      return copied;
    }

    function switchTab(next) {
      activeTab = next;
      pagesPane.hidden = activeTab !== 'pages';
      bbPane.hidden = activeTab !== 'blackboards';
      clipPane.hidden = activeTab !== 'clipboards';
      paintTabs();
      if (activeTab === 'clipboards') paintClipboards();
      if (activeTab === 'blackboards') {
        paintBlackboards();
        if (selectedBbId && !activeBbTree && !bbTreeLoading) void loadBlackboardTree(selectedBbId);
      }
    }

    function paintTabs() {
      const pagesBtn = el('button', `已发布页面（${allPages.length}）`, 'ws-filter-btn' + (activeTab === 'pages' ? ' active' : ''));
      pagesBtn.type = 'button';
      pagesBtn.setAttribute('aria-pressed', String(activeTab === 'pages'));
      pagesBtn.onclick = () => switchTab('pages');

      const bbBtn = el('button', `项目黑板（${allBlackboards.length}）`, 'ws-filter-btn' + (activeTab === 'blackboards' ? ' active' : ''));
      bbBtn.type = 'button';
      bbBtn.setAttribute('aria-pressed', String(activeTab === 'blackboards'));
      bbBtn.onclick = () => switchTab('blackboards');

      const clipBtn = el('button', `系统剪贴板（${allClipboards.length}）`, 'ws-filter-btn' + (activeTab === 'clipboards' ? ' active' : ''));
      clipBtn.type = 'button';
      clipBtn.setAttribute('aria-pressed', String(activeTab === 'clipboards'));
      clipBtn.onclick = () => switchTab('clipboards');

      modeTabs.replaceChildren(pagesBtn, bbBtn, clipBtn);
    }

    function getFilteredPages() {
      const q = query.trim().toLowerCase();
      return allPages.filter(p => {
        if (selectedFolder === '__none__' && p.folder) return false;
        if (selectedFolder !== '__all__' && selectedFolder !== '__none__' && (p.folder || '') !== selectedFolder) return false;
        if (q && !`${p.title || ''} ${p.folder || ''}`.toLowerCase().includes(q)) return false;
        return true;
      });
    }

    async function deleteSinglePage(page, triggerBtn) {
      if (!window.confirm(`确认永久删除页面「${page.title}」？此操作不可恢复。`)) return;
      if (triggerBtn) { triggerBtn.disabled = true; triggerBtn.textContent = '…'; }
      try {
        await request('/api/pages/' + encodeURIComponent(page.id), 'DELETE');
        selectedIds.delete(page.id);
        allPages = allPages.filter(item => item.id !== page.id);
        updatePagesBadge(allPages.length);
        paintList();
      } catch (err) {
        if (triggerBtn) {
          triggerBtn.disabled = false;
          triggerBtn.textContent = '删除';
        }
        alert(err.message || '删除页面失败');
      }
    }

    function buildPageCard(page) {
      const card = el('article', null, 'station-card ws-page-card' + (selectedIds.has(page.id) ? ' ws-page-selected' : ''));
      if (selectMode) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'ws-page-checkbox';
        cb.checked = selectedIds.has(page.id);
        cb.setAttribute('aria-label', `选择页面 ${page.title}`);
        cb.onchange = () => {
          if (cb.checked) selectedIds.add(page.id);
          else selectedIds.delete(page.id);
          card.classList.toggle('ws-page-selected', cb.checked);
          paintBatchBar();
        };
        card.append(cb);
      }

      const main = el('div', null, 'ws-page-main');
      const titleLink = el('a', page.title, 'ws-page-title-link');
      titleLink.href = '/pages/' + encodeURIComponent(page.id);
      titleLink.target = '_blank';
      titleLink.rel = 'noopener';

      const meta = el('div', null, 'ws-page-meta');
      if (page.folder) meta.append(el('span', page.folder, 'ws-pill ws-pill-info'));
      const timeLabel = formatPageTime(page.updatedAt || page.createdAt);
      if (timeLabel) meta.append(el('span', `更新于 ${timeLabel}`, 'station-meta'));
      main.append(titleLink, meta);

      const actions = el('div', null, 'station-actions ws-page-actions');
      const openLink = el('a', '打开', 'station-primary ws-page-open');
      openLink.href = '/pages/' + encodeURIComponent(page.id);
      openLink.target = '_blank';
      openLink.rel = 'noopener';

      const shareBtn = el('button', '分享', 'station-page-share ws-page-share-btn');
      shareBtn.type = 'button';
      shareBtn.title = '生成 7 天安全分享链接并复制';
      shareBtn.setAttribute('aria-label', `分享页面 ${page.title}`);
      shareBtn.onclick = async (event) => {
        event.stopPropagation();
        if (shareBtn.disabled) return;
        shareBtn.disabled = true;
        shareBtn.dataset.active = '1';
        shareBtn.textContent = '…';
        try {
          const data = await request('/api/pages/' + encodeURIComponent(page.id) + '/share', 'POST', { ttl: '7d' });
          const url = new URL(data.url, location.origin).href;
          const until = data.expiresAt ? new Date(data.expiresAt).toLocaleString('zh-CN', { hour12: false }) : '';
          shareBtn.title = until ? `安全分享链接（有效至 ${until}）` : '安全分享链接';
          try {
            await navigator.clipboard.writeText(url);
            shareBtn.textContent = '已复制';
          } catch {
            window.prompt('安全分享链接（7 天有效）', url);
            shareBtn.textContent = '已生成';
          }
          setTimeout(() => { shareBtn.textContent = '分享'; delete shareBtn.dataset.active; }, 2000);
        } catch (err) {
          shareBtn.textContent = '失败';
          shareBtn.title = err.message || '分享失败';
          setTimeout(() => { shareBtn.textContent = '分享'; delete shareBtn.dataset.active; }, 2000);
        } finally {
          shareBtn.disabled = false;
        }
      };

      const deleteBtn = el('button', '删除', 'ws-page-delete-btn');
      deleteBtn.type = 'button';
      deleteBtn.title = '永久删除此页面';
      deleteBtn.setAttribute('aria-label', `删除页面 ${page.title}`);
      deleteBtn.onclick = (event) => {
        event.stopPropagation();
        deleteSinglePage(page, deleteBtn);
      };

      actions.append(openLink, shareBtn, deleteBtn);
      card.append(main, actions);
      return card;
    }

    function paintBatchBar() {
      batchBar.hidden = !selectMode;
      if (!selectMode) return;
      const filtered = getFilteredPages();
      const filteredIds = filtered.map(p => p.id);
      const count = selectedIds.size;
      const statusText = el('span', `已选 ${count} / ${filtered.length} 个页面`, 'station-meta');
      const barActions = el('div', null, 'station-actions');
      barActions.append(
        button('全选当前', () => { for (const id of filteredIds) selectedIds.add(id); paintList(); }),
        button('取消全选', () => { selectedIds.clear(); paintList(); }),
        action(`删除已选（${count}）`, async () => {
          if (!selectedIds.size) return;
          const ids = [...selectedIds];
          if (!window.confirm(`确认永久删除已选中的 ${ids.length} 个页面？此操作不可恢复。`)) return;
          await request('/api/pages/cleanup', 'POST', { ids });
          selectedIds.clear();
          await loadPages();
        }, 'station-danger'),
      );
      const delBtn = barActions.lastElementChild;
      if (delBtn && count === 0) delBtn.disabled = true;
      batchBar.replaceChildren(statusText, barActions);
    }

    function paintCleanupPanel() {
      cleanupPanel.hidden = !showCleanup;
      if (!showCleanup) return;
      const scopeLabel = selectedFolder === '__all__' ? '全部目录' : selectedFolder === '__none__' ? '未归档' : `目录「${selectedFolder}」`;
      const desc = el('p', `按条件清理（当前范围：${scopeLabel}）`, 'station-meta');
      const row = el('div', null, 'ws-pages-cleanup-row');
      const modeSelect = document.createElement('select');
      modeSelect.setAttribute('aria-label', '清理规则');
      for (const [val, text] of [
        ['older:30', '清理 30 天前页面'],
        ['older:7', '清理 7 天前页面'],
        ['keep:20', '仅保留最新 20 篇'],
        ['keep:5', '仅保留最新 5 篇'],
        ['all', '清空当前范围内全部页面'],
      ]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        modeSelect.append(opt);
      }
      const feedback = el('p', '', 'station-meta');

      function buildCleanupPayload(dryRun) {
        const payload = { dryRun };
        if (selectedFolder === '__none__') payload.folder = '';
        else if (selectedFolder !== '__all__') payload.folder = selectedFolder;
        const val = modeSelect.value;
        if (val.startsWith('older:')) payload.olderThanDays = Number(val.slice(6));
        else if (val.startsWith('keep:')) payload.keepLatest = Number(val.slice(5));
        else if (val === 'all') payload.keepLatest = 0;
        return payload;
      }

      const previewBtn = action('预览命中', async () => {
        const res = await request('/api/pages/cleanup', 'POST', buildCleanupPayload(true));
        feedback.textContent = res.matchedCount
          ? `预计清理 ${res.matchedCount} 个页面（示例：${(res.matched || []).slice(0, 3).map(p => p.title).join('、')}）`
          : '当前条件下没有需要清理的页面。';
      });
      const runBtn = action('执行清理', async () => {
        const preview = await request('/api/pages/cleanup', 'POST', buildCleanupPayload(true));
        if (!preview.matchedCount) {
          feedback.textContent = '当前条件下没有需要清理的页面。';
          return;
        }
        if (!window.confirm(`确认永久清理 ${preview.matchedCount} 个页面（范围：${scopeLabel}）？此操作不可恢复。`)) return;
        const res = await request('/api/pages/cleanup', 'POST', buildCleanupPayload(false));
        feedback.textContent = `已清理 ${res.deletedCount} 个页面。`;
        selectedIds.clear();
        await loadPages();
      }, 'station-danger');

      row.append(modeSelect, previewBtn, runBtn);
      cleanupPanel.replaceChildren(desc, row, feedback);
    }

    function paintToolbar() {
      const batchToggle = button(selectMode ? '退出批量' : '批量删除', () => {
        selectMode = !selectMode;
        if (!selectMode) selectedIds.clear();
        paintToolbar();
        paintList();
      });
      const cleanupToggle = button(showCleanup ? '收起清理' : '清理旧页', () => {
        showCleanup = !showCleanup;
        paintToolbar();
        paintCleanupPanel();
      });
      toolbarActions.replaceChildren(batchToggle, cleanupToggle, action('刷新', loadPages));
    }

    function paintList() {
      const folderNames = [];
      let hasUngrouped = false;
      for (const p of allPages) {
        if (p.folder) {
          if (!folderNames.includes(p.folder)) folderNames.push(p.folder);
        } else {
          hasUngrouped = true;
        }
      }
      if (selectedFolder !== '__all__' && selectedFolder !== '__none__' && !folderNames.includes(selectedFolder)) {
        selectedFolder = '__all__';
      }

      const filters = [['__all__', `全部（${allPages.length}）`], ...folderNames.map(f => [f, f])];
      if (hasUngrouped && folderNames.length) filters.push(['__none__', '未归档']);
      filterBar.replaceChildren();
      for (const [key, label] of filters) {
        const btn = el('button', label, 'ws-filter-btn' + (selectedFolder === key ? ' active' : ''));
        btn.type = 'button';
        btn.setAttribute('aria-pressed', String(selectedFolder === key));
        btn.addEventListener('click', () => { selectedFolder = key; paintList(); paintCleanupPanel(); });
        filterBar.append(btn);
      }

      const filtered = getFilteredPages();

      summaryLine.textContent = allPages.length
        ? (filtered.length === allPages.length ? `共 ${allPages.length} 个已发布页面` : `显示 ${filtered.length} / ${allPages.length} 个页面`)
        : '暂无已发布页面';

      paintBatchBar();
      paintCleanupPanel();

      listHost.replaceChildren();
      if (!filtered.length) {
        listHost.append(el('p', allPages.length ? '没有匹配的页面。' : '暂无已发布的页面。', 'station-empty'));
        return;
      }

      if (selectedFolder === '__all__' && folderNames.length > 0) {
        const grouped = new Map();
        for (const p of filtered) {
          const key = p.folder || '';
          if (!grouped.has(key)) grouped.set(key, []);
          grouped.get(key).push(p);
        }
        for (const [folder, items] of grouped.entries()) {
          const group = el('details', null, 'ws-inbox-section ws-inbox-collapsible');
          group.open = true;
          const head = el('summary', null, 'ws-inbox-section-head');
          head.append(el('h3', `${folder || '未归档'}（${items.length}）`));
          const bodyList = el('div', null, 'ws-pages-list');
          for (const page of items) bodyList.append(buildPageCard(page));
          group.append(head, bodyList);
          listHost.append(group);
        }
      } else {
        const bodyList = el('div', null, 'ws-pages-list');
        for (const page of filtered) bodyList.append(buildPageCard(page));
        listHost.append(bodyList);
      }
    }

    function paintClipEditor() {
      clipEditorHost.hidden = !editingClip;
      if (!editingClip) {
        clipEditorHost.replaceChildren();
        return;
      }
      const isEdit = editingClip.mode === 'edit' && editingClip.item;
      const form = el('form', null, 'station-card ws-clip-editor');
      const headingText = el('h3', isEdit ? `编辑剪贴板：${editingClip.item.title}` : '新建系统剪贴板');
      const titleInput = document.createElement('input');
      titleInput.type = 'text';
      titleInput.maxLength = 120;
      titleInput.placeholder = '标题（可选，留空自动取内容首行）';
      titleInput.value = isEdit ? (editingClip.item.title || '') : (editingClip.draftTitle || '');

      const contentInput = document.createElement('textarea');
      contentInput.rows = 6;
      contentInput.placeholder = '输入或粘贴要跨设备同步的内容（文本、命令、Prompt、链接、代码片段…）';
      contentInput.value = isEdit ? (editingClip.item.content || '') : (editingClip.draftContent || '');

      const footer = el('div', null, 'ws-clip-editor-footer');
      const pinLabel = el('label', null, 'ws-deck-toggle');
      const pinCheck = document.createElement('input');
      pinCheck.type = 'checkbox';
      pinCheck.checked = isEdit ? Boolean(editingClip.item.pinned) : Boolean(editingClip.draftPinned);
      pinLabel.append(pinCheck, '置顶');

      const btns = el('div', null, 'station-actions');
      const saveBtn = el('button', isEdit ? '保存修改' : '创建剪贴板', 'station-primary');
      saveBtn.type = 'submit';
      const cancelBtn = button('取消', () => {
        editingClip = null;
        paintClipEditor();
      });
      btns.append(saveBtn, cancelBtn);
      footer.append(pinLabel, btns);

      form.onsubmit = async (event) => {
        event.preventDefault();
        const content = contentInput.value;
        if (!content.length) {
          alert('剪贴板内容不能为空');
          contentInput.focus();
          return;
        }
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        try {
          if (isEdit) {
            await request('/api/clipboards/' + encodeURIComponent(editingClip.item.id), 'PATCH', {
              title: titleInput.value,
              content,
              pinned: pinCheck.checked,
            });
          } else {
            await request('/api/clipboards', 'POST', {
              title: titleInput.value,
              content,
              pinned: pinCheck.checked,
            });
          }
          editingClip = null;
          paintClipEditor();
          await loadClipboards();
        } catch (err) {
          alert(err.message || '保存剪贴板失败');
          saveBtn.disabled = false;
          saveBtn.textContent = isEdit ? '保存修改' : '创建剪贴板';
        }
      };

      form.append(headingText, titleInput, contentInput, footer);
      clipEditorHost.replaceChildren(form);
      contentInput.focus();
    }

    function buildClipboardCard(item) {
      const card = el('article', null, 'station-card ws-clip-card' + (item.pinned ? ' ws-clip-pinned' : ''));
      const header = el('div', null, 'ws-clip-card-head');
      const titleWrap = el('div', null, 'ws-clip-title-wrap');
      if (item.pinned) titleWrap.append(el('span', '★ 置顶', 'ws-pill ws-pill-recommend'));
      titleWrap.append(el('strong', item.title || '未命名剪贴板', 'ws-clip-title'));
      const meta = el('div', null, 'ws-page-meta');
      meta.append(el('span', `${(item.content || '').length} 字`, 'station-meta'));
      const t = formatPageTime(item.updatedAt || item.createdAt);
      if (t) meta.append(el('span', `更新于 ${t}`, 'station-meta'));
      header.append(titleWrap, meta);

      const preview = el('pre', item.content || '', 'ws-clip-preview');
      preview.title = '点击展开/收起完整内容';
      preview.onclick = () => preview.classList.toggle('expanded');

      const actions = el('div', null, 'station-actions ws-clip-actions');
      const copyBtn = el('button', '复制', 'station-primary');
      copyBtn.type = 'button';
      copyBtn.onclick = async () => {
        const ok = await copyTextToDevice(item.content || '');
        copyBtn.textContent = ok ? '已复制' : '复制失败';
        setTimeout(() => { copyBtn.textContent = '复制'; }, 1800);
      };

      const pasteOverwriteBtn = button('用剪贴板覆盖', async () => {
        if (!navigator.clipboard?.readText) {
          editingClip = { mode: 'edit', item };
          paintClipEditor();
          return;
        }
        try {
          const text = await navigator.clipboard.readText();
          if (!text) { alert('当前设备剪贴板为空'); return; }
          await request('/api/clipboards/' + encodeURIComponent(item.id), 'PATCH', { content: text });
          await loadClipboards();
        } catch (err) {
          alert(err.message || '读取系统剪贴板失败，请点「编辑」手动粘贴');
        }
      });

      const editBtn = button('编辑', () => {
        editingClip = { mode: 'edit', item };
        paintClipEditor();
      });

      const pinBtn = button(item.pinned ? '取消置顶' : '置顶', async () => {
        try {
          await request('/api/clipboards/' + encodeURIComponent(item.id), 'PATCH', { pinned: !item.pinned });
          await loadClipboards();
        } catch (err) {
          alert(err.message || '更新置顶状态失败');
        }
      });

      const delBtn = el('button', '删除', 'ws-page-delete-btn');
      delBtn.type = 'button';
      delBtn.onclick = async () => {
        if (!window.confirm(`确认删除剪贴板「${item.title}」？`)) return;
        delBtn.disabled = true;
        try {
          await request('/api/clipboards/' + encodeURIComponent(item.id), 'DELETE');
          if (editingClip?.item?.id === item.id) {
            editingClip = null;
            paintClipEditor();
          }
          await loadClipboards();
        } catch (err) {
          alert(err.message || '删除失败');
          delBtn.disabled = false;
        }
      };

      actions.append(copyBtn, pasteOverwriteBtn, editBtn, pinBtn, delBtn);
      card.append(header, preview, actions);
      return card;
    }

    function paintClipToolbar() {
      const createBtn = el('button', '＋ 新建剪贴板', 'station-primary');
      createBtn.type = 'button';
      createBtn.onclick = () => {
        editingClip = { mode: 'create' };
        paintClipEditor();
      };
      const pasteNewBtn = action('粘贴新建', async () => {
        if (!navigator.clipboard?.readText) {
          editingClip = { mode: 'create' };
          paintClipEditor();
          return;
        }
        try {
          const text = await navigator.clipboard.readText();
          if (!text) {
            editingClip = { mode: 'create' };
            paintClipEditor();
            return;
          }
          await request('/api/clipboards', 'POST', { content: text });
          await loadClipboards();
        } catch {
          editingClip = { mode: 'create' };
          paintClipEditor();
        }
      });
      const clearUnpinnedBtn = action('清理非置顶', async () => {
        const unpinnedCount = allClipboards.filter(c => !c.pinned).length;
        if (!unpinnedCount) {
          alert('当前没有可清理的非置顶剪贴板条目。');
          return;
        }
        if (!window.confirm(`确认清空 ${unpinnedCount} 条未置顶剪贴板？置顶条目会保留。`)) return;
        await request('/api/clipboards/clear', 'POST', { keepPinned: true });
        await loadClipboards();
      });
      clipActions.replaceChildren(createBtn, pasteNewBtn, clearUnpinnedBtn, action('刷新', loadClipboards));
    }

    function paintClipboards() {
      const q = clipQuery.trim().toLowerCase();
      const filtered = allClipboards.filter(c => !q || `${c.title || ''} ${c.content || ''}`.toLowerCase().includes(q));
      clipSummary.textContent = allClipboards.length
        ? (filtered.length === allClipboards.length ? `共 ${allClipboards.length} 个系统剪贴板` : `显示 ${filtered.length} / ${allClipboards.length} 个剪贴板`)
        : '暂无系统剪贴板（点「＋ 新建剪贴板」可创建多个跨设备剪贴板）';
      clipListHost.replaceChildren();
      if (!filtered.length) {
        clipListHost.append(el('p', allClipboards.length ? '没有匹配的剪贴板条目。' : '还没有剪贴板条目，点击上方「＋ 新建剪贴板」或「粘贴新建」。', 'station-empty'));
        return;
      }
      for (const item of filtered) clipListHost.append(buildClipboardCard(item));
    }

    async function loadClipboards() {
      const data = await request('/api/clipboards');
      if (currentRevision !== revision || !view.isConnected) return;
      allClipboards = data.clipboards || [];
      paintTabs();
      paintClipboards();
    }

    function paintBbMountForm() {
      bbMountHost.hidden = !showBbMount;
      if (!showBbMount) {
        bbMountHost.replaceChildren();
        return;
      }
      const form = el('form', null, 'station-card ws-clip-editor');
      form.append(el('h3', '挂载本地项目公共黑板（零拷贝只读，绝不改动你的 Git 仓库）'));

      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.maxLength = 80;
      nameInput.placeholder = '项目名称（可选，留空自动取目录名，如 Codeck / py）';

      const rootInput = document.createElement('input');
      rootInput.type = 'text';
      rootInput.required = true;
      rootInput.placeholder = '项目根目录绝对路径（如 /data/code/codeck 或 /home/x/py）';

      const docsInput = document.createElement('input');
      docsInput.type = 'text';
      docsInput.placeholder = '文档路径（可选，逗号分隔，如 AGENTS.md,docs,spec,journal；留空自动发现）';

      const descInput = document.createElement('input');
      descInput.type = 'text';
      descInput.maxLength = 400;
      descInput.placeholder = '一句话说明（可选）';

      const btns = el('div', null, 'station-actions');
      const submitBtn = el('button', '挂载黑板', 'station-primary');
      submitBtn.type = 'submit';
      btns.append(submitBtn, button('取消', () => { showBbMount = false; paintBbMountForm(); }));

      form.onsubmit = async (event) => {
        event.preventDefault();
        const rootPath = rootInput.value.trim();
        if (!rootPath) { rootInput.focus(); return; }
        submitBtn.disabled = true;
        submitBtn.textContent = '挂载中…';
        try {
          const docPaths = docsInput.value.split(',').map(s => s.trim()).filter(Boolean);
          const created = await request('/api/blackboards', 'POST', {
            ...(nameInput.value.trim() ? { name: nameInput.value.trim() } : {}),
            rootPath,
            ...(docPaths.length ? { docPaths } : {}),
            ...(descInput.value.trim() ? { description: descInput.value.trim() } : {}),
          });
          showBbMount = false;
          selectedBbId = created.id;
          activeBbTree = null;
          activeBbDocPath = '';
          activeBbFile = null;
          paintBbMountForm();
          await loadBlackboards();
        } catch (err) {
          alert(err.message || '挂载项目黑板失败');
          submitBtn.disabled = false;
          submitBtn.textContent = '挂载黑板';
        }
      };

      form.append(nameInput, rootInput, docsInput, descInput, btns);
      bbMountHost.replaceChildren(form);
      rootInput.focus();
    }

    function paintBbReviewPanel() {
      bbReviewHost.hidden = !showBbReview || !selectedBbId;
      if (!showBbReview || !selectedBbId) {
        bbReviewHost.replaceChildren();
        return;
      }
      const form = el('form', null, 'station-card ws-clip-editor');
      const targetDesc = activeBbDocPath ? `当前文档：${activeBbDocPath}` : '当前黑板总览（llms.txt）';
      form.append(el('h3', `冷启动异构对抗 Review（${targetDesc}）`));

      const row = el('div', null, 'ws-pages-cleanup-row');
      const providerSelect = document.createElement('select');
      providerSelect.setAttribute('aria-label', '选择审稿引擎');
      for (const [val, label] of [
        ['codex', 'Codex (gpt-6-luna)'],
        ['claude', 'Claude Code'],
        ['agy', 'Antigravity (AGY)'],
        ['qodercli', 'QoderCLI'],
      ]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        providerSelect.append(opt);
      }
      const diffLabel = el('label', null, 'ws-deck-toggle');
      const diffCheck = document.createElement('input');
      diffCheck.type = 'checkbox';
      diffLabel.append(diffCheck, '附带 git diff');

      const pubLabel = el('label', null, 'ws-deck-toggle');
      const pubCheck = document.createElement('input');
      pubCheck.type = 'checkbox';
      pubCheck.checked = true;
      pubLabel.append(pubCheck, '同步发布为 Page');

      row.append(providerSelect, diffLabel, pubLabel);

      const focusInput = document.createElement('input');
      focusInput.type = 'text';
      focusInput.placeholder = '可选：指定审查重点（如「找出过度抽象、安全漏洞与缺少证伪条件的地方」）';

      const statusLine = el('p', '', 'station-meta');
      const btns = el('div', null, 'station-actions');
      const runBtn = el('button', '发起对抗 Review', 'station-primary');
      runBtn.type = 'submit';
      btns.append(runBtn, button('收起', () => { showBbReview = false; paintBbReviewPanel(); }));

      form.onsubmit = async (event) => {
        event.preventDefault();
        runBtn.disabled = true;
        runBtn.textContent = '审稿中（冷启动只读）…';
        statusLine.textContent = '正在调用异构引擎独立挑刺，请稍候…';
        try {
          const res = await request('/api/blackboards/' + encodeURIComponent(selectedBbId) + '/review', 'POST', {
            docPath: activeBbDocPath || '',
            provider: providerSelect.value,
            focus: focusInput.value.trim(),
            includeDiff: diffCheck.checked,
            publishPage: pubCheck.checked,
          });
          statusLine.textContent = res.page?.url
            ? '对抗 Review 已完成并写入黑板批注，同时发布为 Page。'
            : '对抗 Review 已完成并写入黑板批注。';
          await loadBlackboardTree(selectedBbId, { keepDoc: true });
          if (res.page?.url) void loadPages().catch(() => {});
          showBbReview = false;
          paintBbReviewPanel();
        } catch (err) {
          statusLine.textContent = err.message || '对抗 Review 失败';
          runBtn.disabled = false;
          runBtn.textContent = '发起对抗 Review';
        }
      };

      form.append(row, focusInput, statusLine, btns);
      bbReviewHost.replaceChildren(form);
    }

    async function paintBbDispatchPanel() {
      bbDispatchHost.hidden = !bbDispatchTarget || !selectedBbId;
      if (!bbDispatchTarget || !selectedBbId) {
        bbDispatchHost.replaceChildren();
        return;
      }
      const ctx = bbDispatchTarget;
      const currentBb = allBlackboards.find(b => b.id === selectedBbId);
      const form = el('form', null, 'station-card ws-clip-editor');
      form.append(el('h3', `派发黑板任务到活会话（${ctx.label || ctx.docPath || currentBb?.name || selectedBbId}）`));

      const row = el('div', null, 'ws-pages-cleanup-row');
      const sessionSelect = document.createElement('select');
      sessionSelect.setAttribute('aria-label', '选择目标活会话');
      const loadingOpt = document.createElement('option');
      loadingOpt.value = '';
      loadingOpt.textContent = '正在加载活会话…';
      sessionSelect.append(loadingOpt);
      row.append(sessionSelect);

      const instrInput = document.createElement('input');
      instrInput.type = 'text';
      instrInput.placeholder = '可选：补充一句具体指示（如「按这条 Review 意见补齐边界测试」）';

      const statusLine = el('p', '', 'station-meta');
      const btns = el('div', null, 'station-actions');
      const sendBtn = el('button', '立即派发', 'station-primary');
      sendBtn.type = 'submit';
      sendBtn.disabled = true;
      btns.append(sendBtn, button('取消', () => {
        bbDispatchTarget = null;
        void paintBbDispatchPanel();
      }));

      form.onsubmit = async (event) => {
        event.preventDefault();
        const session = sessionSelect.value;
        if (!session) return;
        sendBtn.disabled = true;
        sendBtn.textContent = '派发中…';
        statusLine.textContent = '';
        try {
          const res = await request('/api/blackboards/' + encodeURIComponent(selectedBbId) + '/dispatch', 'POST', {
            session,
            docPath: ctx.docPath || '',
            noteId: ctx.noteId || '',
            instruction: instrInput.value.trim(),
          });
          statusLine.textContent = `已派发到会话「${res.session}」（commandId: ${res.commandId}）。`;
          sendBtn.textContent = '已派发';
          setTimeout(() => {
            if (bbDispatchTarget === ctx) {
              bbDispatchTarget = null;
              void paintBbDispatchPanel();
            }
          }, 1600);
        } catch (err) {
          statusLine.textContent = err.message || '派发失败';
          sendBtn.disabled = false;
          sendBtn.textContent = '立即派发';
        }
      };

      form.append(row, instrInput, statusLine, btns);
      bbDispatchHost.replaceChildren(form);

      try {
        const res = await request('/api/sessions');
        if (bbDispatchTarget !== ctx || !sessionSelect.isConnected) return;
        const liveAgents = (res.sessions || []).filter(s => s.agent?.id && s.agent?.kind);
        sessionSelect.replaceChildren();
        if (!liveAgents.length) {
          const emptyOpt = document.createElement('option');
          emptyOpt.value = '';
          emptyOpt.textContent = '暂无可用 Agent 活会话';
          sessionSelect.append(emptyOpt);
          return;
        }
        let defaultName = liveAgents[0].name;
        const root = currentBb?.rootPath || '';
        for (const s of liveAgents) {
          const cwd = s.agent?.cwd || s.cwd || '';
          const match = Boolean(root && cwd && (cwd === root || cwd.startsWith(`${root}/`)));
          if (match) defaultName = s.name;
          const opt = document.createElement('option');
          opt.value = s.name;
          opt.textContent = `${s.name} (${s.agent.kind})${match ? ' · 同目录' : ''}`;
          sessionSelect.append(opt);
        }
        sessionSelect.value = defaultName;
        sendBtn.disabled = false;
      } catch (err) {
        statusLine.textContent = err.message || '读取会话列表失败';
      }
    }

    function paintBbToolbar() {
      const addBtn = el('button', '＋ 挂载黑板', 'station-primary');
      addBtn.type = 'button';
      addBtn.onclick = () => {
        showBbMount = !showBbMount;
        paintBbMountForm();
      };
      bbActions.replaceChildren(addBtn, action('刷新', async () => {
        await loadBlackboards();
        if (selectedBbId) await loadBlackboardTree(selectedBbId, { keepDoc: true });
      }));
    }

    let bbFileSeq = 0;
    let bbTreeSeq = 0;

    async function loadBlackboardFile(bbId, docPath) {
      if (!bbId || !docPath) return;
      const seq = ++bbFileSeq;
      activeBbDocPath = docPath;
      bbFileLoading = true;
      paintBbWorkspace();
      try {
        const data = await request('/api/blackboards/' + encodeURIComponent(bbId) + '/file?path=' + encodeURIComponent(docPath));
        if (seq !== bbFileSeq || currentRevision !== revision || !view.isConnected || selectedBbId !== bbId || activeBbDocPath !== docPath) return;
        activeBbFile = data;
      } catch (err) {
        if (seq !== bbFileSeq) return;
        if (selectedBbId === bbId && activeBbDocPath === docPath) {
          activeBbFile = { error: err.message || '读取文档失败', path: docPath };
        }
      } finally {
        if (seq !== bbFileSeq) return;
        bbFileLoading = false;
        if (currentRevision === revision && view.isConnected) {
          paintBbReviewPanel();
          paintBbWorkspace();
        }
      }
    }

    async function loadBlackboardTree(bbId, { keepDoc = false } = {}) {
      if (!bbId) return;
      const seq = ++bbTreeSeq;
      bbTreeLoading = true;
      paintBlackboards();
      try {
        const data = await request('/api/blackboards/' + encodeURIComponent(bbId));
        if (seq !== bbTreeSeq || currentRevision !== revision || !view.isConnected || selectedBbId !== bbId) return;
        activeBbTree = data;
        const files = data.files || [];
        const hasCurrent = keepDoc && activeBbDocPath && files.some(f => f.path === activeBbDocPath);
        const targetDoc = hasCurrent ? activeBbDocPath : (data.constitution?.[0]?.path || files[0]?.path || '');
        bbTreeLoading = false;
        paintBlackboards();
        if (targetDoc) {
          await loadBlackboardFile(bbId, targetDoc);
        } else {
          activeBbDocPath = '';
          activeBbFile = null;
          paintBbWorkspace();
        }
      } catch (err) {
        if (seq !== bbTreeSeq) return;
        bbTreeLoading = false;
        if (selectedBbId === bbId && currentRevision === revision && view.isConnected) {
          activeBbTree = { error: err.message || '读取项目黑板失败' };
          paintBlackboards();
        }
      }
    }

    function paintBbWorkspace() {
      bbWorkspace.replaceChildren();
      if (!selectedBbId) return;
      if (bbTreeLoading && !activeBbTree) {
        bbWorkspace.append(el('p', '正在扫描项目黑板文档…', 'station-empty'));
        return;
      }
      if (!activeBbTree) return;
      if (activeBbTree.error) {
        bbWorkspace.append(el('p', activeBbTree.error, 'station-empty'));
        return;
      }

      const sidebar = el('aside', null, 'ws-bb-sidebar');
      const fileSearch = document.createElement('input');
      fileSearch.type = 'search';
      fileSearch.placeholder = '搜索文档标题、路径或正文内容…';
      fileSearch.setAttribute('aria-label', '搜索黑板文档与正文');
      fileSearch.value = bbFileQuery;
      const contentHitsHost = el('div', null, 'ws-bb-file-list');
      const fileListHost = el('div', null, 'ws-bb-file-list');
      sidebar.append(fileSearch, contentHitsHost, fileListHost);

      function paintBbContentHits() {
        contentHitsHost.replaceChildren();
        const q = bbFileQuery.trim();
        if (q.length < 2 || !bbContentHits || bbContentHits.query !== q) return;
        const hits = bbContentHits.results || [];
        if (!hits.length) return;
        const details = el('details', null, 'ws-bb-group');
        details.open = true;
        details.append(el('summary', `正文与批注全文命中（${hits.length}）`));
        const ul = el('div', null, 'ws-bb-group-items');
        for (const h of hits.slice(0, 12)) {
          const btn = el('button', null, 'ws-bb-file-btn' + (h.docPath && activeBbDocPath === h.docPath ? ' active' : ''));
          btn.type = 'button';
          btn.append(el('span', `${h.subKind === 'note' ? '[批注] ' : ''}${h.title}${h.line ? ` :L${h.line}` : ''}`, 'ws-bb-file-title'));
          btn.append(el('span', h.excerpt || h.docPath || '', 'ws-bb-file-sub'));
          btn.onclick = () => {
            if (h.docPath) void loadBlackboardFile(selectedBbId, h.docPath);
          };
          ul.append(btn);
        }
        details.append(ul);
        contentHitsHost.append(details);
      }

      fileSearch.oninput = () => {
        bbFileQuery = fileSearch.value;
        paintBbFileList(fileListHost);
        clearTimeout(bbSearchTimer);
        const q = bbFileQuery.trim();
        if (q.length < 2) {
          bbContentHits = null;
          paintBbContentHits();
          return;
        }
        const curBbId = selectedBbId;
        bbSearchTimer = setTimeout(async () => {
          try {
            const res = await request(`/api/blackboards/${encodeURIComponent(curBbId)}/search?q=${encodeURIComponent(q)}&limit=12`);
            if (selectedBbId !== curBbId || bbFileQuery.trim() !== q || !fileSearch.isConnected) return;
            bbContentHits = { query: q, results: res.results || [] };
            paintBbContentHits();
          } catch {}
        }, 260);
      };
      paintBbContentHits();

      function paintBbFileList(host) {
        host.replaceChildren();
        const q = bbFileQuery.trim().toLowerCase();
        const sections = [];
        if (activeBbTree.constitution?.length) sections.push({ group: '项目宪法', files: activeBbTree.constitution });
        for (const grp of (activeBbTree.groups || [])) sections.push(grp);

        let renderedCount = 0;
        for (const sec of sections) {
          const matched = sec.files.filter(f => !q || `${f.title || ''} ${f.path || ''}`.toLowerCase().includes(q));
          if (!matched.length) continue;
          renderedCount += matched.length;
          const details = el('details', null, 'ws-bb-group');
          details.open = true;
          const sum = el('summary', `${sec.group}（${matched.length}）`);
          const ul = el('div', null, 'ws-bb-group-items');
          for (const f of matched) {
            const itemBtn = el('button', null, 'ws-bb-file-btn' + (activeBbDocPath === f.path ? ' active' : ''));
            itemBtn.type = 'button';
            itemBtn.title = f.path;
            itemBtn.append(el('span', f.title || f.name, 'ws-bb-file-title'));
            const sub = el('span', f.path + (f.status ? ` · [${f.status}]` : '') + (f.noteCount ? ` · ${f.noteCount}注` : ''), 'ws-bb-file-sub');
            itemBtn.append(sub);
            itemBtn.onclick = () => void loadBlackboardFile(selectedBbId, f.path);
            ul.append(itemBtn);
          }
          details.append(sum, ul);
          host.append(details);
        }
        if (!renderedCount) {
          host.append(el('p', activeBbTree.files?.length ? '没有匹配的文档。' : '未在该黑板路径下发现可读文档。', 'station-empty'));
        }
      }
      paintBbFileList(fileListHost);

      const reader = el('section', null, 'ws-bb-reader');
      if (bbFileLoading) {
        reader.append(el('p', `正在读取 ${activeBbDocPath}…`, 'station-empty'));
      } else if (activeBbFile?.error) {
        reader.append(el('p', activeBbFile.error, 'station-empty'));
      } else if (activeBbFile) {
        const docHead = el('div', null, 'ws-bb-doc-head');
        const docTitleBox = el('div', null, 'ws-page-main');
        docTitleBox.append(el('strong', activeBbFile.title || activeBbFile.path, 'ws-clip-title'));
        const docMeta = el('div', null, 'ws-page-meta');
        docMeta.append(el('span', activeBbFile.path, 'ws-pill ws-pill-info'));
        docMeta.append(el('span', `${Math.max(1, Math.round((activeBbFile.bytes || 0) / 1024))} KB`, 'station-meta'));
        const t = formatPageTime(activeBbFile.updatedAt);
        if (t) docMeta.append(el('span', `修改于 ${t}`, 'station-meta'));
        docTitleBox.append(docMeta);

        const docBtns = el('div', null, 'station-actions');
        const fullLink = el('a', '文档站阅读 ↗', 'station-primary ws-page-open');
        fullLink.href = `/blackboards/${encodeURIComponent(selectedBbId)}/doc/${activeBbFile.path.split('/').map(encodeURIComponent).join('/')}`;
        fullLink.target = '_blank';
        fullLink.rel = 'noopener';

        const copyPathBtn = button('复制路径', async () => {
          const ok = await copyTextToDevice(activeBbFile.absPath || activeBbFile.path);
          copyPathBtn.textContent = ok ? '已复制' : '失败';
          setTimeout(() => { copyPathBtn.textContent = '复制路径'; }, 1500);
        });
        const copyRawBtn = button('复制原文', async () => {
          const ok = await copyTextToDevice(activeBbFile.raw || '');
          copyRawBtn.textContent = ok ? '已复制' : '失败';
          setTimeout(() => { copyRawBtn.textContent = '复制原文'; }, 1500);
        });
        const dispatchDocBtn = button('派发到会话', () => {
          bbDispatchTarget = { docPath: activeBbFile.path, label: activeBbFile.path };
          void paintBbDispatchPanel();
        });
        docBtns.append(fullLink, dispatchDocBtn, copyPathBtn, copyRawBtn);
        docHead.append(docTitleBox, docBtns);

        const frame = document.createElement('iframe');
        frame.className = 'ws-bb-frame';
        frame.title = activeBbFile.title || activeBbFile.path;
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.srcdoc = activeBbFile.html || '';

        reader.append(docHead, frame);
      } else {
        reader.append(el('p', '从左侧选择一份文档开始阅读。', 'station-empty'));
      }

      // Sidecar human notes & adversarial review strip (stored in ~/.codeck/blackboards.json, zero git pollution)
      const notesBox = el('div', null, 'station-card ws-bb-notes');
      notesBox.append(el('h3', `黑板批注与对抗 Review（${(activeBbTree.notes || []).length}）`));
      const noteForm = el('form', null, 'ws-quick-note-row');
      const noteInput = document.createElement('input');
      noteInput.type = 'text';
      noteInput.className = 'ws-quick-note-input';
      noteInput.placeholder = activeBbDocPath
        ? `给 ${activeBbDocPath} 记一条批注或纠偏（存于 Codeck 侧栏，不改 git）…`
        : '给本项目黑板记一条全局批注或架构指示…';
      const noteBtn = el('button', '记批注', 'station-primary');
      noteBtn.type = 'submit';
      noteForm.onsubmit = async (event) => {
        event.preventDefault();
        const text = noteInput.value.trim();
        if (!text) return;
        noteBtn.disabled = true;
        try {
          await request('/api/blackboards/' + encodeURIComponent(selectedBbId) + '/notes', 'POST', {
            docPath: activeBbDocPath || '',
            text,
          });
          noteInput.value = '';
          await loadBlackboardTree(selectedBbId, { keepDoc: true });
        } catch (err) {
          alert(err.message || '保存批注失败');
          noteBtn.disabled = false;
        }
      };
      noteForm.append(noteInput, noteBtn);
      notesBox.append(noteForm);

      const notes = (activeBbTree.notes || []).filter(n => !activeBbDocPath || !n.docPath || n.docPath === activeBbDocPath);
      if (!notes.length) {
        notesBox.append(el('p', '暂无批注或 Review 记录。', 'station-meta'));
      } else {
        const noteList = el('div', null, 'ws-bb-note-list');
        for (const n of notes.slice(0, 12)) {
          const card = el('article', null, 'ws-bb-note-item');
          const head = el('div', null, 'ws-clip-card-head');
          const badges = el('div', null, 'ws-page-meta');
          badges.append(el('span', n.docPath || '全局', 'ws-pill ws-pill-info'));
          if (n.kind === 'review') {
            badges.append(el('span', `对抗Review${n.provider ? ` · ${n.provider}` : ''}`, 'ws-pill ws-pill-recommend'));
          }
          const nt = formatPageTime(n.createdAt);
          if (nt) badges.append(el('span', nt, 'station-meta'));
          const noteActs = el('div', null, 'station-actions');
          const dispatchNoteBtn = button('派发到会话', () => {
            bbDispatchTarget = {
              docPath: n.docPath || activeBbDocPath || '',
              noteId: n.id,
              label: `${n.kind === 'review' ? '对抗Review' : '批注'} · ${n.docPath || '全局'}`,
            };
            void paintBbDispatchPanel();
          });
          const delNote = el('button', '删除', 'ws-page-delete-btn');
          delNote.type = 'button';
          delNote.onclick = async () => {
            const bbId = selectedBbId;
            if (!bbId || delNote.disabled || !window.confirm('确认删除此条黑板批注？')) return;
            delNote.disabled = true;
            try {
              await request(`/api/blackboards/${encodeURIComponent(bbId)}/notes/${encodeURIComponent(n.id)}`, 'DELETE');
              if (selectedBbId === bbId) await loadBlackboardTree(bbId, { keepDoc: true });
            } catch (err) {
              alert(err.message || '删除批注失败');
            } finally {
              delNote.disabled = false;
            }
          };
          noteActs.append(dispatchNoteBtn, delNote);
          head.append(badges, noteActs);
          const body = el('pre', n.text || '', 'ws-clip-preview');
          body.title = '点击展开/收起';
          body.onclick = () => body.classList.toggle('expanded');
          card.append(head, body);
          noteList.append(card);
        }
        notesBox.append(noteList);
      }

      reader.append(notesBox);
      bbWorkspace.append(sidebar, reader);
    }

    function paintBlackboards() {
      bbSummary.textContent = allBlackboards.length
        ? `已挂载 ${allBlackboards.length} 个项目公共黑板（零拷贝直读本地文档 + llms.txt）`
        : '尚未挂载项目黑板（点「＋ 挂载黑板」即可将本地项目的 AGENTS.md / docs / spec 变成随身伴生文档站）';

      bbPickerBar.replaceChildren();
      for (const bb of allBlackboards) {
        const btn = el('button', `${bb.name}${bb.noteCount ? ` (${bb.noteCount})` : ''}`, 'ws-filter-btn' + (selectedBbId === bb.id ? ' active' : ''));
        btn.type = 'button';
        btn.setAttribute('aria-pressed', String(selectedBbId === bb.id));
        btn.onclick = () => {
          if (selectedBbId === bb.id) return;
          selectedBbId = bb.id;
          activeBbTree = null;
          activeBbDocPath = '';
          activeBbFile = null;
          bbFileQuery = '';
          bbContentHits = null;
          showBbReview = false;
          bbDispatchTarget = null;
          paintBbReviewPanel();
          void paintBbDispatchPanel();
          void loadBlackboardTree(bb.id);
        };
        bbPickerBar.append(btn);
      }

      bbHeaderHost.replaceChildren();
      const currentBb = allBlackboards.find(b => b.id === selectedBbId);
      if (currentBb) {
        const bar = el('div', null, 'station-card ws-bb-active-bar');
        const info = el('div', null, 'ws-page-main');
        const titleRow = el('div', null, 'ws-page-meta');
        titleRow.append(el('strong', currentBb.name, 'ws-clip-title'));
        titleRow.append(el('span', currentBb.id, 'ws-pill ws-pill-info'));
        if (activeBbTree?.stats) {
          titleRow.append(el('span', `${activeBbTree.stats.totalFiles} 份文档 · ${activeBbTree.stats.constitutionCount} 份宪法`, 'station-meta'));
        }
        info.append(titleRow, el('span', currentBb.rootPath + (currentBb.description ? ` · ${currentBb.description}` : ''), 'station-meta'));

        const acts = el('div', null, 'station-actions');
        const siteLink = el('a', '打开文档站 ↗', 'station-primary ws-page-open');
        siteLink.href = `/blackboards/${encodeURIComponent(currentBb.id)}/`;
        siteLink.target = '_blank';
        siteLink.rel = 'noopener';
        const copyLlmsBtn = button('复制 llms.txt', async () => {
          copyLlmsBtn.disabled = true;
          try {
            const res = await request('/api/blackboards/' + encodeURIComponent(currentBb.id) + '/llms.txt?format=json');
            const ok = await copyTextToDevice(res.llmsTxt || '');
            copyLlmsBtn.textContent = ok ? '已复制 llms.txt' : '复制失败';
            setTimeout(() => { copyLlmsBtn.textContent = '复制 llms.txt'; }, 1800);
          } catch (err) {
            alert(err.message || '生成 llms.txt 失败');
          } finally {
            copyLlmsBtn.disabled = false;
          }
        });
        const copyAnchorBtn = button('复制交接锚点', async () => {
          copyAnchorBtn.disabled = true;
          try {
            const q = activeBbDocPath ? `?path=${encodeURIComponent(activeBbDocPath)}` : '';
            const res = await request('/api/blackboards/' + encodeURIComponent(currentBb.id) + '/anchor' + q);
            const ok = await copyTextToDevice(res.prompt || '');
            copyAnchorBtn.textContent = ok ? '已复制锚点' : '复制失败';
            setTimeout(() => { copyAnchorBtn.textContent = '复制交接锚点'; }, 1800);
          } catch (err) {
            alert(err.message || '生成交接锚点失败');
          } finally {
            copyAnchorBtn.disabled = false;
          }
        });
        const reviewBtn = button(showBbReview ? '收起 Review' : '对抗 Review', () => {
          showBbReview = !showBbReview;
          paintBbReviewPanel();
        });
        const removeBtn = el('button', '移除挂载', 'ws-page-delete-btn');
        removeBtn.type = 'button';
        removeBtn.onclick = async () => {
          if (removeBtn.disabled || !window.confirm(`确认从 Codeck 移除项目黑板「${currentBb.name}」？（仅移除挂载配置，绝不会删除你本地目录里的任何文件）`)) return;
          removeBtn.disabled = true;
          try {
            await request('/api/blackboards/' + encodeURIComponent(currentBb.id), 'DELETE');
            selectedBbId = '';
            activeBbTree = null;
            activeBbDocPath = '';
            activeBbFile = null;
            showBbReview = false;
            paintBbReviewPanel();
            await loadBlackboards();
          } catch (err) {
            alert(err.message || '移除黑板失败');
          } finally {
            removeBtn.disabled = false;
          }
        };
        acts.append(siteLink, copyLlmsBtn, copyAnchorBtn, reviewBtn, removeBtn);
        bar.append(info, acts);
        bbHeaderHost.append(bar);
      }
      paintBbWorkspace();
    }

    async function loadBlackboards() {
      const data = await request('/api/blackboards');
      if (currentRevision !== revision || !view.isConnected) return;
      allBlackboards = data.blackboards || [];
      if (!allBlackboards.some(b => b.id === selectedBbId)) {
        selectedBbId = allBlackboards[0]?.id || '';
        activeBbTree = null;
        activeBbDocPath = '';
        activeBbFile = null;
      }
      paintTabs();
      paintBlackboards();
      if (activeTab === 'blackboards' && selectedBbId && !activeBbTree && !bbTreeLoading) {
        void loadBlackboardTree(selectedBbId);
      }
    }

    async function loadPages() {
      const data = await request('/api/pages');
      if (currentRevision !== revision || !view.isConnected) return;
      allPages = data.pages || [];
      const liveSet = new Set(allPages.map(p => p.id));
      for (const id of [...selectedIds]) {
        if (!liveSet.has(id)) selectedIds.delete(id);
      }
      updatePagesBadge(allPages.length);
      paintTabs();
      paintList();
    }

    searchInput.addEventListener('input', () => {
      query = searchInput.value;
      paintList();
    });
    clipSearch.addEventListener('input', () => {
      clipQuery = clipSearch.value;
      paintClipboards();
    });
    paintTabs();
    paintToolbar();
    paintBbToolbar();
    paintClipToolbar();
    await Promise.all([loadPages(), loadBlackboards().catch(() => {}), loadClipboards().catch(() => {})]);
  }

  function paint() {
    if (!route) return;
    const current = revision, view = route.view;
    const task = tasks.find(t => t.id === route.id), bot = bots.find(b => b.id === route.id);
    heading.textContent = ({ inbox: 'Inbox', pages: 'Outbox', automations: 'Automations', bind: '绑定 Bot', detail: task?.title || '任务详情', bot: bot?.name || 'Bot' })[view];
    tools.replaceChildren(button(depth < 2 ? '返回会话' : '返回', back));
    if (openDrawer) {
      const menu = button('☰', openDrawer);
      menu.id = 'stationMenu'; menu.setAttribute('aria-label', '打开会话列表'); menu.setAttribute('aria-controls', 'threadDrawer');
      tools.prepend(menu);
    }
    showError(''); disposeCurrentView(); body.replaceChildren();
    if (view === 'inbox') {
      const content = el('div'); body.append(content);
      void renderInbox(content, {
        token,
        jump,
        jumpByName,
        openTask: id => navigate({ view: 'detail', id }),
        openPages: () => navigate({ view: 'pages' }),
        onCountsChange: updateInboxBadges,
      }).then(handle => {
        if (!handle?.dispose) return;
        if (current !== revision) handle.dispose();
        else cleanupCurrentView = handle.dispose;
      }).catch(e => {
        if (current === revision) { showError(e.message); body.append(button('重试', () => paint())); }
      });
    } else if (view === 'pages') {
      const content = el('div'); body.append(content);
      void renderPagesView(content, current).catch(e => {
        if (current === revision) { showError(e.message); body.append(button('重试', () => paint())); }
      });
    } else if (view === 'automations') {
      const content = el('div'); body.append(content);
      void renderAutomations(content, { token, activeSession: () => active()?.target?.session || '', openLegacy: control => openLegacy('timers', control) }).catch(e => {
        if (current === revision) { showError(e.message); body.append(button('重试', () => paint())); }
      });
    } else if (!loaded) {
      body.append(el('p', '正在读取工作台…', 'station-empty'));
      refresh().then(() => { if (current === revision) paint(); }).catch(e => {
        if (current === revision) { showError(e.message); body.replaceChildren(button('重试', () => paint())); }
      });
    } else if (view === 'bind') bindBotForm().catch(e => { if (current === revision) { showError(e.message); body.append(button('重试', () => paint())); } });
    else if (view === 'detail' && task) detail(task);
    else if (view === 'bot' && bot) botDetails(bot);
    else body.append(el('p', '记录已移除。', 'station-empty'));
    panel.scrollTop = 0;
  }

  if (inboxButton) inboxButton.onclick = () => { if (route?.view !== 'inbox') navigate({ view: 'inbox' }, inboxButton); else closeDrawer(); };
  if (pagesButton) pagesButton.onclick = () => { if (route?.view !== 'pages') navigate({ view: 'pages' }, pagesButton); else closeDrawer(); };
  automationButton.onclick = () => { if (route?.view !== 'automations') navigate({ view: 'automations' }, automationButton); else closeDrawer(); };

  botsToggle.onclick = () => {
    const nextHidden = !botsList.hidden;
    botsList.hidden = nextHidden;
    botsToggle.setAttribute('aria-expanded', String(!nextHidden));
    setBotsCollapsed(nextHidden);
  };
  document.getElementById('bindBotButton').onclick = event => navigate({ view: 'bind' }, event.currentTarget);

  function sync() {
    const owner = available() ? token() : '';
    if (owner === authenticated) {
      if (owner && loaded && bots.length) {
        const liveSessions = typeof sessions === 'function' ? (sessions() || []) : [];
        const sig = sortWorkstationBots(bots, liveSessions).map(item => `${item.bot.id}:${item.bot.role || ''}:${item.live ? 1 : 0}:${item.presence.state}`).join('|');
        if (sig !== lastBotLiveSignature) renderBots();
        else syncNavigation();
      }
      return;
    }
    if (workstationGroup) workstationGroup.open = false;
    expanded.clear();
    lastBotLiveSignature = '';
    botsList.hidden = true;
    botsToggle.setAttribute('aria-expanded', 'false');
    generation++; authenticated = owner; loaded = false; inflight = null; inboxPollInflight = null; pagesCountInflight = null; tasks = []; bots = []; pendingRead++;
    updateInboxBadges(null);
    updatePagesBadge(0);
    renderBots(); clearInterval(timer);
    nav.hidden = !owner || legacy;
    applyWorkstationGroupVisibility(owner);
    if (inboxButton) inboxButton.hidden = !owner;
    if (pagesButton) pagesButton.hidden = !owner;
    if (botsSection) botsSection.hidden = !owner || legacy;
    document.getElementById('legacyStationEntry').hidden = !owner || !legacy;
    if (!owner || legacy) { if (route) close(); return; }
    const poll = () => {
      if (document.hidden) return;
      void refresh().catch(() => {});
      void refreshPending();
      void refreshInboxCounts();
      void refreshPagesCount();
    };
    poll(); timer = setInterval(poll, 30_000);
  }

  return { sync, close, visible: () => Boolean(route), closing: () => Boolean(pendingClose), botSessionNames };
}
