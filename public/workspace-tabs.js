import { selectRecentSessions } from './session-visibility.js?v=12';

export const WORKSPACE_TABS_STORAGE_KEY = 'codeck-workspace-tabs-v1';
export const WORKSPACE_TABS_POLICY_STORAGE_KEY = 'codeck-workspace-tabs-policy-v1';
export const DEFAULT_WORKSPACE_TABS_LIMIT = 10;
export const DEFAULT_WORKSPACE_TABS_MAX_DAYS = 0; // 0 = unlimited
export const INITIAL_SESSION_SEED_LIMIT = 4;

const DAY_MS = 86_400_000;
const MAX_CONFIGURABLE_TABS = 1000;
const MAX_CONFIGURABLE_DAYS = 3650;
const VALID_KINDS = new Set(['session', 'page', 'inbox-item', 'view']);
const VALID_VIEWS = new Set(['inbox', 'pages', 'docs', 'drive']);

const DEFAULT_VIEW_TITLES = {
  inbox: 'Inbox',
  pages: 'Outbox',
  docs: 'Docs',
  drive: 'Drive',
};

function cleanText(value, maxLen = 160) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function positiveTimestamp(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : fallback;
}

function parseNonNegativeInt(value, fallback, max) {
  if (value === '' || value === null || value === undefined) return fallback;
  if (value === 'unlimited' || value === Infinity) return 0;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const int = Math.trunc(num);
  if (int <= 0) return 0;
  return Math.min(int, max);
}

export function normalizeWorkspaceTabPolicy(raw, fallback = { maxCount: DEFAULT_WORKSPACE_TABS_LIMIT, maxDays: DEFAULT_WORKSPACE_TABS_MAX_DAYS }) {
  const baseCount = parseNonNegativeInt(fallback?.maxCount, DEFAULT_WORKSPACE_TABS_LIMIT, MAX_CONFIGURABLE_TABS);
  const baseDays = parseNonNegativeInt(fallback?.maxDays, DEFAULT_WORKSPACE_TABS_MAX_DAYS, MAX_CONFIGURABLE_DAYS);
  if (!raw || typeof raw !== 'object') {
    return { maxCount: baseCount, maxDays: baseDays };
  }
  return {
    maxCount: parseNonNegativeInt(raw.maxCount, baseCount, MAX_CONFIGURABLE_TABS),
    maxDays: parseNonNegativeInt(raw.maxDays, baseDays, MAX_CONFIGURABLE_DAYS),
  };
}

export function loadWorkspaceTabPolicy(storage, fallback = { maxCount: DEFAULT_WORKSPACE_TABS_LIMIT, maxDays: DEFAULT_WORKSPACE_TABS_MAX_DAYS }) {
  try {
    const raw = storage?.getItem(WORKSPACE_TABS_POLICY_STORAGE_KEY);
    if (!raw) return normalizeWorkspaceTabPolicy(null, fallback);
    return normalizeWorkspaceTabPolicy(JSON.parse(raw), fallback);
  } catch {
    return normalizeWorkspaceTabPolicy(null, fallback);
  }
}

export function saveWorkspaceTabPolicy(storage, policy) {
  const normalized = normalizeWorkspaceTabPolicy(policy);
  try {
    storage?.setItem(WORKSPACE_TABS_POLICY_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage write errors in restricted browsing modes.
  }
  return normalized;
}

export function makeSessionTab(name, now = Date.now()) {
  const session = cleanText(name, 120);
  if (!session) return null;
  const ts = positiveTimestamp(now, Date.now());
  return {
    id: `session:${session}`,
    kind: 'session',
    title: session,
    session,
    openedAt: ts,
    lastUsedAt: ts,
  };
}

export function makePageTab(pageId, title = '', meta = {}, now = Date.now()) {
  const idVal = cleanText(pageId, 160);
  if (!idVal) return null;
  const ts = positiveTimestamp(now, Date.now());
  const tab = {
    id: `page:${idVal}`,
    kind: 'page',
    title: cleanText(title, 160) || idVal,
    pageId: idVal,
    openedAt: ts,
    lastUsedAt: ts,
  };
  const inboxProposalId = cleanText(meta?.inboxProposalId, 160);
  const inboxItemKey = cleanText(meta?.inboxItemKey, 200);
  if (inboxProposalId) tab.inboxProposalId = inboxProposalId;
  if (inboxItemKey) tab.inboxItemKey = inboxItemKey;
  return tab;
}

export function makeInboxItemTab(itemKey, title = '', now = Date.now()) {
  const key = cleanText(itemKey, 200);
  if (!key) return null;
  const ts = positiveTimestamp(now, Date.now());
  return {
    id: `inbox-item:${key}`,
    kind: 'inbox-item',
    title: cleanText(title, 160) || 'Inbox',
    inboxItemKey: key,
    openedAt: ts,
    lastUsedAt: ts,
  };
}

export function makeViewTab(view, title = '', extra = {}, now = Date.now()) {
  const v = cleanText(view, 32);
  if (!VALID_VIEWS.has(v)) return null;
  const ts = positiveTimestamp(now, Date.now());
  const tab = {
    id: `view:${v}`,
    kind: 'view',
    view: v,
    title: cleanText(title, 120) || DEFAULT_VIEW_TITLES[v] || v,
    openedAt: ts,
    lastUsedAt: ts,
  };
  if (v === 'docs') {
    const bbId = cleanText(extra?.bbId, 160);
    if (bbId) tab.bbId = bbId;
  }
  return tab;
}

export function routeToWorkspaceTab(route, now = Date.now()) {
  if (!route || typeof route !== 'object') return null;
  if (route.view === 'page-item' && route.id) {
    return makePageTab(route.id, route.title || route.id, {
      inboxProposalId: route.inboxProposalId,
      inboxItemKey: route.inboxItemKey,
    }, now);
  }
  if (route.view === 'inbox-item' && route.itemKey) {
    return makeInboxItemTab(route.itemKey, route.title || 'Inbox', now);
  }
  if (VALID_VIEWS.has(route.view)) {
    return makeViewTab(route.view, route.title || DEFAULT_VIEW_TITLES[route.view], { bbId: route.bbId }, now);
  }
  return null;
}

function normalizeSingleTab(raw, fallbackNow = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = String(raw.kind || '').trim();
  if (!VALID_KINDS.has(kind)) return null;
  const openedAt = positiveTimestamp(raw.openedAt, fallbackNow);
  const lastUsedAt = Math.max(openedAt, positiveTimestamp(raw.lastUsedAt, openedAt));
  if (kind === 'session') {
    const session = cleanText(raw.session || (String(raw.id || '').startsWith('session:') ? String(raw.id).slice(8) : ''), 120);
    if (!session) return null;
    return {
      id: `session:${session}`,
      kind: 'session',
      title: session,
      session,
      openedAt,
      lastUsedAt,
    };
  }
  if (kind === 'page') {
    const pageId = cleanText(raw.pageId || (String(raw.id || '').startsWith('page:') ? String(raw.id).slice(5) : ''), 160);
    if (!pageId) return null;
    const tab = {
      id: `page:${pageId}`,
      kind: 'page',
      title: cleanText(raw.title, 160) || pageId,
      pageId,
      openedAt,
      lastUsedAt,
    };
    const inboxProposalId = cleanText(raw.inboxProposalId, 160);
    const inboxItemKey = cleanText(raw.inboxItemKey, 200);
    if (inboxProposalId) tab.inboxProposalId = inboxProposalId;
    if (inboxItemKey) tab.inboxItemKey = inboxItemKey;
    return tab;
  }
  if (kind === 'inbox-item') {
    const key = cleanText(raw.inboxItemKey || (String(raw.id || '').startsWith('inbox-item:') ? String(raw.id).slice(11) : ''), 200);
    if (!key) return null;
    return {
      id: `inbox-item:${key}`,
      kind: 'inbox-item',
      title: cleanText(raw.title, 160) || 'Inbox',
      inboxItemKey: key,
      openedAt,
      lastUsedAt,
    };
  }
  if (kind === 'view') {
    const view = cleanText(raw.view || (String(raw.id || '').startsWith('view:') ? String(raw.id).slice(5) : ''), 32);
    if (!VALID_VIEWS.has(view)) return null;
    const tab = {
      id: `view:${view}`,
      kind: 'view',
      view,
      title: cleanText(raw.title, 120) || DEFAULT_VIEW_TITLES[view] || view,
      openedAt,
      lastUsedAt,
    };
    if (view === 'docs') {
      const bbId = cleanText(raw.bbId, 160);
      if (bbId) tab.bbId = bbId;
    }
    return tab;
  }
  return null;
}

function evictLeastRecentlyUsed(tabs, maxCount, protectTabId = '') {
  const cap = parseNonNegativeInt(maxCount, 0, MAX_CONFIGURABLE_TABS);
  if (cap === 0) return [...tabs]; // 0 = unlimited
  const next = [...tabs];
  while (next.length > cap) {
    let victimIdx = -1;
    for (let i = 0; i < next.length; i += 1) {
      const candidate = next[i];
      if (protectTabId && candidate.id === protectTabId && next.length > 1) continue;
      if (victimIdx < 0) {
        victimIdx = i;
        continue;
      }
      const victim = next[victimIdx];
      if (
        candidate.lastUsedAt < victim.lastUsedAt
        || (candidate.lastUsedAt === victim.lastUsedAt && candidate.openedAt < victim.openedAt)
      ) {
        victimIdx = i;
      }
    }
    if (victimIdx < 0) victimIdx = 0;
    next.splice(victimIdx, 1);
  }
  return next;
}

export function applyWorkspaceTabPolicy(
  tabs,
  policy,
  { now = Date.now(), protectTabId = '' } = {},
) {
  const normalizedPolicy = normalizeWorkspaceTabPolicy(policy);
  const ts = positiveTimestamp(now, Date.now());
  const source = Array.isArray(tabs) ? tabs : [];
  let next = [...source];

  if (normalizedPolicy.maxDays > 0) {
    const cutoff = ts - normalizedPolicy.maxDays * DAY_MS;
    next = next.filter((tab) => (
      (protectTabId && tab.id === protectTabId)
      || (Number(tab.lastUsedAt) || 0) >= cutoff
    ));
  }

  if (normalizedPolicy.maxCount > 0 && next.length > normalizedPolicy.maxCount) {
    next = evictLeastRecentlyUsed(next, normalizedPolicy.maxCount, protectTabId);
  }

  const changed = next.length !== source.length || next.some((tab, i) => tab !== source[i]);
  return { tabs: next, changed };
}

function resolveLimitOption(limitOrPolicy) {
  if (limitOrPolicy && typeof limitOrPolicy === 'object') {
    return normalizeWorkspaceTabPolicy(limitOrPolicy);
  }
  if (limitOrPolicy === undefined) {
    return { maxCount: DEFAULT_WORKSPACE_TABS_LIMIT, maxDays: DEFAULT_WORKSPACE_TABS_MAX_DAYS };
  }
  return {
    maxCount: parseNonNegativeInt(limitOrPolicy, DEFAULT_WORKSPACE_TABS_LIMIT, MAX_CONFIGURABLE_TABS),
    maxDays: DEFAULT_WORKSPACE_TABS_MAX_DAYS,
  };
}

export function normalizeWorkspaceTabs(entries, limitOrPolicy = DEFAULT_WORKSPACE_TABS_LIMIT, { now = Date.now(), protectTabId = '' } = {}) {
  const policy = resolveLimitOption(limitOrPolicy);
  const seen = new Map();
  const ordered = [];
  const fallbackNow = positiveTimestamp(now, Date.now());
  if (Array.isArray(entries)) {
    for (const raw of entries) {
      const tab = normalizeSingleTab(raw, fallbackNow);
      if (!tab) continue;
      if (seen.has(tab.id)) {
        const idx = seen.get(tab.id);
        const prev = ordered[idx];
        ordered[idx] = {
          ...prev,
          ...tab,
          openedAt: Math.min(prev.openedAt, tab.openedAt),
          lastUsedAt: Math.max(prev.lastUsedAt, tab.lastUsedAt),
        };
      } else {
        seen.set(tab.id, ordered.length);
        ordered.push(tab);
      }
    }
  }
  return applyWorkspaceTabPolicy(ordered, policy, { now: fallbackNow, protectTabId }).tabs;
}

export function hasStoredWorkspaceTabs(storage) {
  try {
    return storage?.getItem(WORKSPACE_TABS_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

export function loadWorkspaceTabs(storage, limitOrPolicy = 0, opts = {}) {
  try {
    const raw = storage?.getItem(WORKSPACE_TABS_STORAGE_KEY);
    if (!raw) return [];
    return normalizeWorkspaceTabs(JSON.parse(raw), limitOrPolicy, opts);
  } catch {
    return [];
  }
}

export function saveWorkspaceTabs(storage, tabs, limitOrPolicy = 0, opts = {}) {
  const normalized = normalizeWorkspaceTabs(tabs, limitOrPolicy, opts);
  try {
    storage?.setItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Private browsing or quota errors should not break in-memory tabs.
  }
  return normalized;
}

export function upsertWorkspaceTab(
  tabs,
  tabInput,
  {
    limit = undefined,
    maxCount = undefined,
    maxDays = undefined,
    now = Date.now(),
    preserveOrder = true,
    replaceMeta = false,
  } = {},
) {
  const ts = positiveTimestamp(now, Date.now());
  const incoming = normalizeSingleTab(tabInput, ts);
  const policy = normalizeWorkspaceTabPolicy({
    maxCount: maxCount !== undefined ? maxCount : (limit !== undefined ? limit : DEFAULT_WORKSPACE_TABS_LIMIT),
    maxDays: maxDays !== undefined ? maxDays : DEFAULT_WORKSPACE_TABS_MAX_DAYS,
  });
  const normalizedExisting = normalizeWorkspaceTabs(tabs, { maxCount: 0, maxDays: policy.maxDays }, {
    now: ts,
    protectTabId: incoming?.id || '',
  });
  if (!incoming) {
    return applyWorkspaceTabPolicy(normalizedExisting, policy, { now: ts }).tabs;
  }

  const existingIdx = normalizedExisting.findIndex((item) => item.id === incoming.id);
  if (existingIdx >= 0) {
    const prev = normalizedExisting[existingIdx];
    const nextTab = {
      ...(replaceMeta ? {} : prev),
      ...incoming,
      title: incoming.title && incoming.title !== incoming.pageId ? incoming.title : (prev.title || incoming.title),
      openedAt: prev.openedAt,
      lastUsedAt: Math.max(prev.lastUsedAt, ts),
    };
    if (replaceMeta && incoming.kind === 'page') {
      if (!incoming.inboxProposalId) delete nextTab.inboxProposalId;
      if (!incoming.inboxItemKey) delete nextTab.inboxItemKey;
    }
    const copy = [...normalizedExisting];
    if (preserveOrder) {
      copy[existingIdx] = nextTab;
    } else {
      copy.splice(existingIdx, 1);
      copy.push(nextTab);
    }
    return applyWorkspaceTabPolicy(copy, policy, { now: ts, protectTabId: incoming.id }).tabs;
  }

  const base = policy.maxCount > 0 && normalizedExisting.length >= policy.maxCount
    ? evictLeastRecentlyUsed(normalizedExisting, policy.maxCount - 1)
    : [...normalizedExisting];
  base.push({ ...incoming, openedAt: ts, lastUsedAt: ts });
  return base;
}

export function closeWorkspaceTab(tabs, tabId, activeTabId = '') {
  const normalized = normalizeWorkspaceTabs(tabs, 0);
  const idx = normalized.findIndex((tab) => tab.id === tabId);
  if (idx < 0) return { tabs: normalized, nextActiveTab: null, closed: false };
  const next = normalized.filter((tab) => tab.id !== tabId);
  if (tabId !== activeTabId) {
    return { tabs: next, nextActiveTab: null, closed: true };
  }
  const nextActiveTab = next[idx] || next[idx - 1] || null;
  return { tabs: next, nextActiveTab, closed: true };
}

export function pruneWorkspaceSessionTabs(tabs, liveSessionNames) {
  const liveSet = liveSessionNames instanceof Set
    ? liveSessionNames
    : new Set(Array.isArray(liveSessionNames) ? liveSessionNames : []);
  const next = [];
  let changed = false;
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    if (tab?.kind === 'session' && !liveSet.has(tab.session)) {
      changed = true;
      continue;
    }
    next.push(tab);
  }
  return { tabs: next, changed };
}

export function renameWorkspaceSessionTab(tabs, oldName, newName, limitOrPolicy = 0) {
  const from = cleanText(oldName, 120);
  const to = cleanText(newName, 120);
  if (!from || !to || from === to) return { tabs: normalizeWorkspaceTabs(tabs, limitOrPolicy), changed: false };
  let changed = false;
  const mapped = (Array.isArray(tabs) ? tabs : []).map((tab) => {
    if (tab?.kind === 'session' && tab.session === from) {
      changed = true;
      return { ...tab, id: `session:${to}`, session: to, title: to };
    }
    return tab;
  });
  return { tabs: normalizeWorkspaceTabs(mapped, limitOrPolicy), changed };
}

export function seedInitialWorkspaceTabs(
  tabs,
  liveSessions,
  recentRecords,
  {
    activeName = '',
    initialLimit = INITIAL_SESSION_SEED_LIMIT,
    maxLimit = DEFAULT_WORKSPACE_TABS_LIMIT,
    getName = (item) => item?.name ?? item?.tmux?.name,
    now = Date.now(),
  } = {},
) {
  const normalizedCap = parseNonNegativeInt(maxLimit, DEFAULT_WORKSPACE_TABS_LIMIT, MAX_CONFIGURABLE_TABS);
  if (Array.isArray(tabs) && tabs.length > 0) return normalizeWorkspaceTabs(tabs, normalizedCap, { now });
  const seedCap = normalizedCap > 0 ? Math.min(initialLimit, normalizedCap) : initialLimit;
  const picked = selectRecentSessions(liveSessions, recentRecords, {
    limit: seedCap,
    activeName,
    getName,
  });
  if (!picked.length) return [];
  const baseTs = positiveTimestamp(now, Date.now());
  return picked.map((entry, idx) => {
    const ts = positiveTimestamp(entry.at, baseTs - idx);
    return {
      id: `session:${entry.name}`,
      kind: 'session',
      title: entry.name,
      session: entry.name,
      openedAt: ts,
      lastUsedAt: Math.max(ts, baseTs - idx),
    };
  });
}

export function orderTabsForDropdown(tabs, activeTabId = '') {
  return [...(Array.isArray(tabs) ? tabs : [])].sort((a, b) => {
    if (a.id === activeTabId && b.id !== activeTabId) return -1;
    if (b.id === activeTabId && a.id !== activeTabId) return 1;
    return (b.lastUsedAt || 0) - (a.lastUsedAt || 0) || (b.openedAt || 0) - (a.openedAt || 0);
  });
}

export function workspaceTabsSignature(tabs, activeTabId = '', getSessionMeta = null) {
  const parts = [`a:${activeTabId}`];
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    const meta = tab.kind === 'session' && typeof getSessionMeta === 'function' ? getSessionMeta(tab.session) : null;
    parts.push(`${tab.id}:${tab.title}:${meta?.status || ''}:${meta?.timeText || ''}`);
  }
  return parts.join('|');
}

export function createWorkspaceTabStore({
  storage = globalThis.localStorage,
  limit = DEFAULT_WORKSPACE_TABS_LIMIT,
  maxDays = DEFAULT_WORKSPACE_TABS_MAX_DAYS,
} = {}) {
  const defaultPolicy = normalizeWorkspaceTabPolicy({ maxCount: limit, maxDays });
  let policy = loadWorkspaceTabPolicy(storage, defaultPolicy);
  let initialized = hasStoredWorkspaceTabs(storage);
  let tabs = loadWorkspaceTabs(storage, policy);
  const listeners = new Set();

  function emit() {
    for (const listener of listeners) {
      try { listener(tabs, policy); } catch { /* Ignore subscriber errors. */ }
    }
  }

  function persist(nextTabs, { protectTabId = '', now = Date.now() } = {}) {
    initialized = true;
    tabs = saveWorkspaceTabs(storage, nextTabs, policy, { protectTabId, now });
    emit();
    return tabs;
  }

  function reloadFromStorage() {
    const nextPolicy = loadWorkspaceTabPolicy(storage, defaultPolicy);
    const policyChanged = nextPolicy.maxCount !== policy.maxCount || nextPolicy.maxDays !== policy.maxDays;
    policy = nextPolicy;
    initialized = hasStoredWorkspaceTabs(storage);
    const next = loadWorkspaceTabs(storage, policy);
    const same = !policyChanged && next.length === tabs.length && next.every((t, i) => (
      t.id === tabs[i].id && t.title === tabs[i].title && t.lastUsedAt === tabs[i].lastUsedAt
      && t.inboxProposalId === tabs[i].inboxProposalId && t.bbId === tabs[i].bbId
    ));
    if (!same) {
      tabs = next;
      emit();
    }
    return tabs;
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', (event) => {
      if (event.key === WORKSPACE_TABS_STORAGE_KEY || event.key === WORKSPACE_TABS_POLICY_STORAGE_KEY) {
        reloadFromStorage();
      }
    });
  }

  return {
    getTabs() {
      return tabs;
    },
    getPolicy() {
      return { ...policy };
    },
    setPolicy(nextPolicy, { activeTabId = '', now = Date.now() } = {}) {
      const normalized = saveWorkspaceTabPolicy(storage, { ...policy, ...(nextPolicy || {}) });
      const policyChanged = normalized.maxCount !== policy.maxCount || normalized.maxDays !== policy.maxDays;
      policy = normalized;
      const applied = applyWorkspaceTabPolicy(tabs, policy, { now, protectTabId: activeTabId });
      if (applied.changed) {
        persist(applied.tabs, { protectTabId: activeTabId, now });
      } else if (policyChanged) {
        emit();
      }
      return { ...policy };
    },
    enforcePolicy({ activeTabId = '', now = Date.now() } = {}) {
      const applied = applyWorkspaceTabPolicy(tabs, policy, { now, protectTabId: activeTabId });
      if (applied.changed) persist(applied.tabs, { protectTabId: activeTabId, now });
      return tabs;
    },
    isInitialized() {
      return initialized;
    },
    open(tabInput, opts = {}) {
      if (!tabInput) return tabs;
      const now = opts.now ?? Date.now();
      const next = upsertWorkspaceTab(tabs, tabInput, {
        maxCount: policy.maxCount,
        maxDays: policy.maxDays,
        ...opts,
        now,
      });
      return persist(next, { protectTabId: tabInput.id || '', now });
    },
    updatePageMeta(pageId, { title, inboxProposalId = '', inboxItemKey = '' } = {}) {
      const id = `page:${cleanText(pageId, 160)}`;
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx < 0) return tabs;
      const prev = tabs[idx];
      const nextTab = {
        ...prev,
        title: cleanText(title, 160) || prev.title,
      };
      if (inboxProposalId) nextTab.inboxProposalId = cleanText(inboxProposalId, 160);
      else delete nextTab.inboxProposalId;
      if (inboxItemKey) nextTab.inboxItemKey = cleanText(inboxItemKey, 200);
      else delete nextTab.inboxItemKey;
      const copy = [...tabs];
      copy[idx] = nextTab;
      return persist(copy);
    },
    close(tabId, activeTabId = '') {
      const result = closeWorkspaceTab(tabs, tabId, activeTabId);
      if (!result.closed) return null;
      persist(result.tabs, { protectTabId: result.nextActiveTab?.id || activeTabId });
      return result.nextActiveTab;
    },
    pruneSessions(liveSessionNames, { activeTabId = '', now = Date.now() } = {}) {
      const { tabs: pruned, changed } = pruneWorkspaceSessionTabs(tabs, liveSessionNames);
      const applied = applyWorkspaceTabPolicy(pruned, policy, { now, protectTabId: activeTabId });
      if (changed || applied.changed) persist(applied.tabs, { protectTabId: activeTabId, now });
      return tabs;
    },
    renameSession(oldName, newName) {
      const { tabs: next, changed } = renameWorkspaceSessionTab(tabs, oldName, newName, policy);
      if (changed) persist(next);
      return tabs;
    },
    seedIfEmpty(liveSessions, recentRecords, opts = {}) {
      if (initialized || tabs.length > 0) return tabs;
      const seeded = seedInitialWorkspaceTabs(tabs, liveSessions, recentRecords, {
        maxLimit: policy.maxCount,
        ...opts,
      });
      if (!seeded.length) return tabs;
      return persist(seeded);
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    reloadFromStorage,
  };
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function createKindSvg(kind, view = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('ws-tab-kind-icon');
  const add = (tag, attrs) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.append(node);
  };
  if (kind === 'inbox-item' || (kind === 'view' && view === 'inbox')) {
    add('path', { d: 'M4 13.5 6.5 5h11L20 13.5V19a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 19v-5.5Z' });
    add('path', { d: 'M4 13.5h5l1.3 2h3.4l1.3-2h5' });
  } else if (kind === 'view' && view === 'docs') {
    add('path', { d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H20v17H6.5A2.5 2.5 0 0 0 4 22V5.5Z' });
    add('path', { d: 'M4 18.5A2.5 2.5 0 0 1 6.5 16H20' });
  } else if (kind === 'view' && view === 'drive') {
    add('rect', { x: '3', y: '5', width: '18', height: '14', rx: '2.5' });
    add('path', { d: 'M3 13h18M7 16h.01M10.5 16h.01' });
  } else {
    // Outbox page / pages list
    add('path', { d: 'M7 3.5h7l4 4V20a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 20V5A1.5 1.5 0 0 1 7.5 3.5Z' });
    add('path', { d: 'M14 3.5V8h4' });
  }
  return svg;
}

function tabKindTag(tab) {
  if (tab.kind === 'page') return 'Outbox';
  if (tab.kind === 'inbox-item') return 'Inbox';
  if (tab.kind === 'view') return DEFAULT_VIEW_TITLES[tab.view] || '';
  return '';
}

function canCloseTab(tab, tabs, activeTabId, allowCloseLastSession) {
  if (tab.kind !== 'session') return true;
  if (allowCloseLastSession) return true;
  if (tabs.length <= 1 && tab.id === activeTabId) return false;
  return true;
}

function bindHorizontalWheel(container) {
  if (!container || container.dataset.wsWheelBound === '1') return;
  container.dataset.wsWheelBound = '1';
  container.addEventListener('wheel', (event) => {
    if (container.scrollWidth <= container.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      container.scrollLeft += event.deltaY;
      event.preventDefault();
    }
  }, { passive: false });
}

export function renderWorkspaceTabStrip(
  container,
  tabs,
  {
    activeTabId = '',
    getSessionMeta = null,
    onSelect = null,
    onClose = null,
    disabled = false,
    allowCloseLastSession = false,
  } = {},
) {
  if (!container) return;
  bindHorizontalWheel(container);
  const list = Array.isArray(tabs) ? tabs : [];
  if (!list.length) {
    container.replaceChildren();
    container.hidden = true;
    container.dataset.lastActiveTabId = '';
    return;
  }
  container.hidden = false;

  const nodes = list.map((tab) => {
    const isActive = Boolean(activeTabId) && tab.id === activeTabId;
    const meta = tab.kind === 'session' && typeof getSessionMeta === 'function' ? getSessionMeta(tab.session) : null;
    const status = meta?.status || '';
    const closable = canCloseTab(tab, list, activeTabId, allowCloseLastSession);

    const wrap = document.createElement('div');
    wrap.className = `recent-tab${isActive ? ' active' : ''}${closable ? ' has-close' : ''}`;
    wrap.dataset.tabId = tab.id;
    wrap.dataset.tabKind = tab.kind;
    if (tab.kind === 'session') wrap.dataset.recentSession = tab.session;
    if (status) wrap.dataset.status = status;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'recent-tab-btn';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(isActive));
    btn.disabled = Boolean(disabled);
    const kindPrefix = tabKindTag(tab);
    const tooltipParts = tab.kind === 'session'
      ? [tab.title, meta?.statusLabel, meta?.timeText]
      : [kindPrefix && kindPrefix !== tab.title ? kindPrefix : '', tab.title];
    btn.title = tooltipParts.filter(Boolean).join(' · ');

    if (tab.kind === 'session') {
      const dot = document.createElement('span');
      dot.className = `presence ${status || 'done'}`;
      dot.setAttribute('aria-hidden', 'true');
      btn.append(dot);
    } else {
      btn.append(createKindSvg(tab.kind, tab.view));
    }

    const label = document.createElement('span');
    label.className = 'recent-tab-name';
    label.textContent = tab.title;
    btn.append(label);

    btn.addEventListener('click', (event) => {
      event.preventDefault();
      if (disabled) return;
      onSelect?.(tab);
    });

    wrap.append(btn);

    if (closable) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'recent-tab-close';
      closeBtn.disabled = Boolean(disabled);
      closeBtn.setAttribute('aria-label', `关闭标签 ${tab.title}`);
      closeBtn.title = '关闭标签';
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (disabled) return;
        onClose?.(tab);
      });
      wrap.append(closeBtn);

      wrap.addEventListener('auxclick', (event) => {
        if (event.button !== 1 || disabled) return;
        event.preventDefault();
        event.stopPropagation();
        onClose?.(tab);
      });
    }

    return wrap;
  });

  container.replaceChildren(...nodes);

  if (activeTabId && container.dataset.lastActiveTabId !== activeTabId) {
    container.dataset.lastActiveTabId = activeTabId;
    const activeNode = container.querySelector('.recent-tab.active');
    if (activeNode && typeof activeNode.scrollIntoView === 'function') {
      try { activeNode.scrollIntoView({ inline: 'nearest', block: 'nearest' }); } catch {}
    }
  } else if (!activeTabId) {
    container.dataset.lastActiveTabId = '';
  }
}

export function renderWorkspaceDropdownMenu(
  container,
  tabs,
  {
    activeTabId = '',
    getSessionMeta = null,
    onSelect = null,
    onClose = null,
    disabled = false,
    allowCloseLastSession = false,
  } = {},
) {
  if (!container) return;
  const ordered = orderTabsForDropdown(tabs, activeTabId);
  if (!ordered.length) {
    container.replaceChildren();
    container.hidden = true;
    return;
  }

  const head = document.createElement('div');
  head.className = 'recent-dropdown-head';
  head.textContent = `已打开标签 (${ordered.length})`;

  const rows = ordered.map((tab) => {
    const isActive = Boolean(activeTabId) && tab.id === activeTabId;
    const meta = tab.kind === 'session' && typeof getSessionMeta === 'function' ? getSessionMeta(tab.session) : null;
    const status = meta?.status || '';
    const closable = canCloseTab(tab, ordered, activeTabId, allowCloseLastSession);

    const row = document.createElement('div');
    row.className = `recent-dropdown-row${isActive ? ' active' : ''}`;
    row.dataset.tabId = tab.id;
    row.dataset.tabKind = tab.kind;
    if (tab.kind === 'session') row.dataset.recentSession = tab.session;
    if (status) row.dataset.status = status;

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = `recent-dropdown-item${isActive ? ' active' : ''}`;
    mainBtn.setAttribute('role', 'menuitem');
    mainBtn.disabled = Boolean(disabled);
    mainBtn.dataset.tabId = tab.id;
    mainBtn.dataset.tabKind = tab.kind;
    if (tab.kind === 'session') mainBtn.dataset.recentSession = tab.session;
    if (status) mainBtn.dataset.status = status;

    if (tab.kind === 'session') {
      const dot = document.createElement('span');
      dot.className = `presence ${status || 'done'}`;
      dot.setAttribute('aria-hidden', 'true');
      mainBtn.append(dot);
    } else {
      mainBtn.append(createKindSvg(tab.kind, tab.view));
    }

    const nameSpan = document.createElement('span');
    nameSpan.className = 'recent-dropdown-name';
    nameSpan.textContent = tab.title;
    mainBtn.append(nameSpan);

    const suffix = tab.kind === 'session' ? (meta?.timeText || '') : tabKindTag(tab);
    if (suffix && suffix !== tab.title) {
      const metaSpan = document.createElement('span');
      metaSpan.className = 'recent-dropdown-time';
      metaSpan.textContent = suffix;
      mainBtn.append(metaSpan);
    }

    mainBtn.addEventListener('click', (event) => {
      event.preventDefault();
      if (disabled) return;
      onSelect?.(tab);
    });

    row.append(mainBtn);

    if (closable) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'recent-dropdown-close';
      closeBtn.disabled = Boolean(disabled);
      closeBtn.setAttribute('aria-label', `关闭标签 ${tab.title}`);
      closeBtn.title = '关闭标签';
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (disabled) return;
        onClose?.(tab);
      });
      row.append(closeBtn);
    }

    return row;
  });

  container.replaceChildren(head, ...rows);
}
