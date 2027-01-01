export const SESSION_VISIBILITY_STORAGE_KEY = 'codeck-hidden-session-prefixes-v1';
export const SESSION_FOLDER_PREFIXES_STORAGE_KEY = 'codeck-session-folder-prefixes-v1';
export const SESSION_FOLDER_EXPANSION_STORAGE_KEY = 'codeck-expanded-session-folders-v1';
export const SESSION_FOLDER_MINIMIZED_STORAGE_KEY = 'codeck-minimized-session-folders-v1';
export const SESSION_MINIMIZED_STORAGE_KEY = 'codeck-minimized-sessions-v1';
export const SESSION_COLLAPSED_DRAWER_OPEN_STORAGE_KEY = 'codeck-collapsed-sessions-open-v1';
export const SESSION_SECTION_COLLAPSED_STORAGE_KEY = 'codeck-sessions-section-collapsed-v1';
export const SESSION_SECTION_MINIMIZED_STORAGE_KEY = 'codeck-sessions-section-minimized-v1';
export const SESSION_SEARCH_COLLAPSED_STORAGE_KEY = 'codeck-session-search-collapsed-v1';
export const SESSION_RECENT_INTERACTIONS_STORAGE_KEY = 'codeck-recent-sessions-v1';
export const SESSION_RECENT_COLLAPSED_STORAGE_KEY = 'codeck-recent-section-collapsed-v1';
export const SESSION_RECENT_MINIMIZED_STORAGE_KEY = 'codeck-recent-section-minimized-v1';

const MAX_PREFIX_RULES = 100;
const MAX_MINIMIZED_SESSIONS = 200;
const MAX_RECENT_SESSIONS = 30;
export const DEFAULT_RECENT_SESSIONS_LIMIT = 5;

function normalizeStoredList(values, limit = MAX_PREFIX_RULES) {
  const normalized = [];
  const seen = new Set();
  if (!Array.isArray(values)) return normalized;
  for (const value of values) {
    if (value == null) continue;
    const item = String(value).trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    normalized.push(item);
    if (normalized.length >= limit) break;
  }
  return normalized;
}

export function normalizeSessionPrefixes(prefixes) {
  return normalizeStoredList(prefixes, MAX_PREFIX_RULES);
}

export function parseSessionPrefixInput(value) {
  return normalizeSessionPrefixes(String(value || '').split(/\r?\n/));
}

function hasWildcard(pattern) {
  return pattern.includes('*') || pattern.includes('?');
}

function matchGlob(text, pattern) {
  const chars = Array.from(text);
  const pat = Array.from(pattern);
  let ti = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < chars.length) {
    if (pi < pat.length && (pat[pi] === '?' || pat[pi] === chars[ti])) {
      ti += 1;
      pi += 1;
    } else if (pi < pat.length && pat[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === '*') pi += 1;
  return pi === pat.length;
}

// Match a session name against either a plain prefix (e.g. `work-`) or a glob pattern
// containing `*` (0+ chars) and `?` (single char), case-sensitive and ReDoS-free.
export function matchesSessionRule(sessionName, rule) {
  const name = String(sessionName || '');
  const pattern = String(rule || '').trim();
  if (!name || !pattern) return false;
  if (!hasWildcard(pattern)) return name.startsWith(pattern);
  return matchGlob(name, pattern);
}

function ruleSpecificity(rule, index) {
  let literals = 0;
  let stars = 0;
  let length = 0;
  for (const ch of rule) {
    length += 1;
    if (ch === '*') stars += 1;
    else if (ch !== '?') literals += 1;
  }
  return {
    rule,
    literals,
    wildcard: hasWildcard(rule) ? 1 : 0,
    stars,
    length,
    index,
  };
}

function compareRuleSpecificity(left, right) {
  return right.literals - left.literals
    || left.wildcard - right.wildcard
    || left.stars - right.stars
    || right.length - left.length
    || left.index - right.index;
}

export function isSessionVisible(sessionName, hiddenPrefixes) {
  const name = String(sessionName || '');
  return !hiddenPrefixes.some((rule) => matchesSessionRule(name, rule));
}

export function partitionSessionsByPrefix(items, hiddenPrefixes, getName = (item) => item?.name) {
  const prefixes = normalizeSessionPrefixes(hiddenPrefixes);
  const visible = [];
  const hidden = [];
  for (const item of items || []) {
    (isSessionVisible(getName(item), prefixes) ? visible : hidden).push(item);
  }
  return { visible, hidden };
}

export function defaultSessionCreatedTime(item) {
  return Number(item?.createdAt ?? item?.tmux?.createdAt ?? 0) || 0;
}

export function defaultSessionInteractionTime(item) {
  const interactionAt = Number(item?.interactionAt ?? item?.tmux?.interactionAt ?? 0);
  const activityAt = Number(item?.activityAt ?? item?.tmux?.activityAt ?? 0);
  if (interactionAt > 0 || activityAt > 0) return Math.max(interactionAt, activityAt);
  return defaultSessionCreatedTime(item);
}

// Keep sidebar ordering deterministic by creation time + name so background session
// activity never reshuffles rows or folders underneath the user's pointer.
export function sortSessionsStable(
  items,
  getName = (item) => item?.name ?? item?.tmux?.name,
  getCreatedAt = defaultSessionCreatedTime,
) {
  return [...(items || [])]
    .map((item, index) => ({
      item,
      index,
      createdAt: Number(getCreatedAt(item)) || 0,
      name: String(getName(item) || ''),
    }))
    .sort((left, right) => (
      right.createdAt - left.createdAt
      || left.name.localeCompare(right.name)
      || left.index - right.index
    ))
    .map((entry) => entry.item);
}

export function sortSessionsByInteraction(items, getTime = defaultSessionInteractionTime) {
  return [...(items || [])]
    .map((item, index) => ({ item, index, time: Number(getTime(item)) || 0 }))
    .sort((left, right) => right.time - left.time || left.index - right.index)
    .map((entry) => entry.item);
}

export function groupSessionsByPrefix(
  items,
  folderPrefixes,
  getName = (item) => item?.name,
  getTime = null,
) {
  const rules = normalizeSessionPrefixes(folderPrefixes)
    .map((rule, index) => ruleSpecificity(rule, index))
    .sort(compareRuleSpecificity)
    .map((entry) => entry.rule);
  const dynamicSort = typeof getTime === 'function';
  const folders = new Map();
  const sessions = [];
  for (const [index, item] of (items || []).entries()) {
    const name = String(getName(item) || '');
    const prefix = rules.find((candidate) => matchesSessionRule(name, candidate));
    const time = dynamicSort ? (Number(getTime(item)) || 0) : 0;
    if (!prefix) {
      sessions.push({ type: 'session', item, time, index });
      continue;
    }
    let folder = folders.get(prefix);
    if (!folder) {
      folder = { type: 'folder', prefix, items: [], latestTime: time, firstIndex: index };
      folders.set(prefix, folder);
    } else if (dynamicSort && time > folder.latestTime) {
      folder.latestTime = time;
    }
    folder.items.push({ item, time, index });
  }
  const orderedFolders = [...folders.values()]
    .sort((left, right) => (dynamicSort ? right.latestTime - left.latestTime : 0) || left.firstIndex - right.firstIndex)
    .map(({ type, prefix, items: entries }) => ({
      type,
      prefix,
      items: (dynamicSort
        ? entries.sort((left, right) => right.time - left.time || left.index - right.index)
        : entries
      ).map((entry) => entry.item),
    }));
  const orderedSessions = (dynamicSort
    ? sessions.sort((left, right) => right.time - left.time || left.index - right.index)
    : sessions
  ).map(({ type, item }) => ({ type, item }));
  return [...orderedFolders, ...orderedSessions];
}

export function setSessionFolderExpanded(expandedPrefixes, prefix, expanded) {
  const normalized = normalizeSessionPrefixes(expandedPrefixes);
  const selected = normalizeSessionPrefixes([prefix])[0];
  if (!selected) return normalized;
  if (expanded && !normalized.includes(selected)) return [...normalized, selected];
  if (!expanded) return normalized.filter((candidate) => candidate !== selected);
  return normalized;
}

export function setSessionFolderMinimized(minimizedPrefixes, prefix, minimized) {
  return setSessionFolderExpanded(minimizedPrefixes, prefix, minimized);
}

export function setSessionMinimized(minimizedSessions, sessionName, minimized) {
  const normalized = normalizeStoredList(minimizedSessions, MAX_MINIMIZED_SESSIONS);
  const selected = normalizeStoredList([sessionName], 1)[0];
  if (!selected) return normalized;
  if (minimized && !normalized.includes(selected)) {
    return normalized.length >= MAX_MINIMIZED_SESSIONS ? normalized : [...normalized, selected];
  }
  if (!minimized) return normalized.filter((candidate) => candidate !== selected);
  return normalized;
}

function loadStoredList(storage, key, limit = MAX_PREFIX_RULES) {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return [];
    return normalizeStoredList(JSON.parse(raw), limit);
  } catch {
    return [];
  }
}

function saveStoredList(storage, key, items, limit = MAX_PREFIX_RULES) {
  const normalized = normalizeStoredList(items, limit);
  try {
    if (normalized.length) storage?.setItem(key, JSON.stringify(normalized));
    else storage?.removeItem(key);
  } catch {
    // Browser privacy modes can deny localStorage writes. The in-memory rules still apply
    // for this page, while the next load safely falls back to showing every session.
  }
  return normalized;
}

export function loadHiddenSessionPrefixes(storage) {
  return loadStoredList(storage, SESSION_VISIBILITY_STORAGE_KEY);
}

export function saveHiddenSessionPrefixes(storage, prefixes) {
  return saveStoredList(storage, SESSION_VISIBILITY_STORAGE_KEY, prefixes);
}

export function loadSessionFolderPrefixes(storage) {
  return loadStoredList(storage, SESSION_FOLDER_PREFIXES_STORAGE_KEY);
}

export function saveSessionFolderPrefixes(storage, prefixes) {
  return saveStoredList(storage, SESSION_FOLDER_PREFIXES_STORAGE_KEY, prefixes);
}

export function loadExpandedSessionFolders(storage) {
  return loadStoredList(storage, SESSION_FOLDER_EXPANSION_STORAGE_KEY);
}

export function saveExpandedSessionFolders(storage, prefixes) {
  return saveStoredList(storage, SESSION_FOLDER_EXPANSION_STORAGE_KEY, prefixes);
}

export function loadMinimizedSessionFolders(storage) {
  return loadStoredList(storage, SESSION_FOLDER_MINIMIZED_STORAGE_KEY);
}

export function saveMinimizedSessionFolders(storage, prefixes) {
  return saveStoredList(storage, SESSION_FOLDER_MINIMIZED_STORAGE_KEY, prefixes);
}

export function loadMinimizedSessions(storage) {
  return loadStoredList(storage, SESSION_MINIMIZED_STORAGE_KEY, MAX_MINIMIZED_SESSIONS);
}

export function saveMinimizedSessions(storage, sessions) {
  return saveStoredList(storage, SESSION_MINIMIZED_STORAGE_KEY, sessions, MAX_MINIMIZED_SESSIONS);
}

export function loadCollapsedSessionsDrawerOpen(storage) {
  try {
    return storage?.getItem(SESSION_COLLAPSED_DRAWER_OPEN_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveCollapsedSessionsDrawerOpen(storage, open) {
  const value = Boolean(open);
  try {
    if (value) storage?.setItem(SESSION_COLLAPSED_DRAWER_OPEN_STORAGE_KEY, '1');
    else storage?.removeItem(SESSION_COLLAPSED_DRAWER_OPEN_STORAGE_KEY);
  } catch {
    // Ignore storage write denial in private browsing modes.
  }
  return value;
}

export function loadSessionsSectionCollapsed(storage) {
  try {
    return storage?.getItem(SESSION_SECTION_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveSessionsSectionCollapsed(storage, collapsed) {
  const value = Boolean(collapsed);
  try {
    if (value) storage?.setItem(SESSION_SECTION_COLLAPSED_STORAGE_KEY, '1');
    else storage?.removeItem(SESSION_SECTION_COLLAPSED_STORAGE_KEY);
  } catch {
    // Ignore storage write denial in private browsing modes.
  }
  return value;
}

export function loadSessionsSectionMinimized(storage) {
  try {
    return storage?.getItem(SESSION_SECTION_MINIMIZED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveSessionsSectionMinimized(storage, minimized) {
  const value = Boolean(minimized);
  try {
    if (value) storage?.setItem(SESSION_SECTION_MINIMIZED_STORAGE_KEY, '1');
    else storage?.removeItem(SESSION_SECTION_MINIMIZED_STORAGE_KEY);
  } catch {
    // Ignore storage write denial in private browsing modes.
  }
  return value;
}

export function loadSessionSearchCollapsed(storage) {
  try {
    return storage?.getItem(SESSION_SEARCH_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveSessionSearchCollapsed(storage, collapsed) {
  const value = Boolean(collapsed);
  try {
    if (value) storage?.setItem(SESSION_SEARCH_COLLAPSED_STORAGE_KEY, '1');
    else storage?.removeItem(SESSION_SEARCH_COLLAPSED_STORAGE_KEY);
  } catch {
    // Ignore storage write denial in private browsing modes.
  }
  return value;
}

export function normalizeRecentSessions(entries, limit = MAX_RECENT_SESSIONS) {
  const bestByName = new Map();
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const name = String(entry.name || '').trim();
      const at = Number(entry.at);
      if (!name || !Number.isFinite(at) || at <= 0) continue;
      const prev = bestByName.get(name) || 0;
      if (at > prev) bestByName.set(name, Math.trunc(at));
    }
  }
  return [...bestByName.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([name, at]) => ({ name, at }));
}

export function recordRecentSession(entries, sessionName, now = Date.now(), limit = MAX_RECENT_SESSIONS) {
  const name = String(sessionName || '').trim();
  const at = Number(now);
  if (!name || !Number.isFinite(at) || at <= 0) return normalizeRecentSessions(entries, limit);
  return normalizeRecentSessions([{ name, at: Math.trunc(at) }, ...(Array.isArray(entries) ? entries : [])], limit);
}

export function renameRecentSession(entries, oldName, newName, limit = MAX_RECENT_SESSIONS) {
  const from = String(oldName || '').trim();
  const to = String(newName || '').trim();
  if (!from || !to || from === to) return normalizeRecentSessions(entries, limit);
  const mapped = (Array.isArray(entries) ? entries : []).map((entry) => (
    entry && String(entry.name || '').trim() === from
      ? { name: to, at: entry.at }
      : entry
  ));
  return normalizeRecentSessions(mapped, limit);
}

export function loadRecentSessions(storage) {
  try {
    const raw = storage?.getItem(SESSION_RECENT_INTERACTIONS_STORAGE_KEY);
    if (!raw) return [];
    return normalizeRecentSessions(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function saveRecentSessions(storage, entries) {
  const normalized = normalizeRecentSessions(entries);
  try {
    if (normalized.length) storage?.setItem(SESSION_RECENT_INTERACTIONS_STORAGE_KEY, JSON.stringify(normalized));
    else storage?.removeItem(SESSION_RECENT_INTERACTIONS_STORAGE_KEY);
  } catch {
    // Ignore storage write denial in private browsing modes.
  }
  return normalized;
}

export function loadRecentSectionCollapsed(storage) {
  try {
    return storage?.getItem(SESSION_RECENT_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveRecentSectionCollapsed(storage, collapsed) {
  const value = Boolean(collapsed);
  try {
    if (value) storage?.setItem(SESSION_RECENT_COLLAPSED_STORAGE_KEY, '1');
    else storage?.removeItem(SESSION_RECENT_COLLAPSED_STORAGE_KEY);
  } catch {
    // Ignore storage write denial in private browsing modes.
  }
  return value;
}

export function loadRecentSectionMinimized(storage) {
  try {
    return storage?.getItem(SESSION_RECENT_MINIMIZED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveRecentSectionMinimized(storage, minimized) {
  const value = Boolean(minimized);
  try {
    if (value) storage?.setItem(SESSION_RECENT_MINIMIZED_STORAGE_KEY, '1');
    else storage?.removeItem(SESSION_RECENT_MINIMIZED_STORAGE_KEY);
  } catch {
    // Ignore storage write denial in private browsing modes.
  }
  return value;
}

export function selectRecentSessions(
  items,
  recentRecords,
  {
    limit = DEFAULT_RECENT_SESSIONS_LIMIT,
    getName = (item) => item?.name ?? item?.tmux?.name,
    getInteractionAt = defaultSessionInteractionTime,
    getCreatedAt = defaultSessionCreatedTime,
  } = {},
) {
  const localByName = new Map(normalizeRecentSessions(recentRecords).map((entry) => [entry.name, entry.at]));
  const ranked = [];
  const seen = new Set();
  for (const [index, item] of (items || []).entries()) {
    const name = String(getName(item) || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const localAt = localByName.get(name) || 0;
    const serverAt = Number(getInteractionAt(item)) || 0;
    const createdAt = Number(getCreatedAt(item)) || 0;
    const effectiveAt = Math.max(localAt, serverAt);
    ranked.push({ item, name, at: effectiveAt, localAt, createdAt, index });
  }
  return ranked
    .sort((left, right) => (
      right.at - left.at
      || right.localAt - left.localAt
      || right.createdAt - left.createdAt
      || left.name.localeCompare(right.name)
      || left.index - right.index
    ))
    .slice(0, Math.max(0, Number(limit) || 0))
    .map(({ item, name, at }) => ({ item, name, at }));
}
