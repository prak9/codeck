export const SESSION_VISIBILITY_STORAGE_KEY = 'codeck-hidden-session-prefixes-v1';
export const SESSION_FOLDER_PREFIXES_STORAGE_KEY = 'codeck-session-folder-prefixes-v1';
export const SESSION_FOLDER_EXPANSION_STORAGE_KEY = 'codeck-expanded-session-folders-v1';

const MAX_PREFIX_RULES = 100;

export function normalizeSessionPrefixes(prefixes) {
  const normalized = [];
  const seen = new Set();
  if (!Array.isArray(prefixes)) return normalized;
  for (const value of prefixes) {
    if (value == null) continue;
    const prefix = String(value).trim();
    if (!prefix || seen.has(prefix)) continue;
    seen.add(prefix);
    normalized.push(prefix);
    if (normalized.length >= MAX_PREFIX_RULES) break;
  }
  return normalized;
}

export function parseSessionPrefixInput(value) {
  return normalizeSessionPrefixes(String(value || '').split(/\r?\n/));
}

export function isSessionVisible(sessionName, hiddenPrefixes) {
  const name = String(sessionName || '');
  return !hiddenPrefixes.some((prefix) => name.startsWith(prefix));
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
  const prefixes = normalizeSessionPrefixes(folderPrefixes)
    .sort((left, right) => right.length - left.length);
  const dynamicSort = typeof getTime === 'function';
  const folders = new Map();
  const sessions = [];
  for (const [index, item] of (items || []).entries()) {
    const name = String(getName(item) || '');
    const prefix = prefixes.find((candidate) => name.startsWith(candidate));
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

function loadSessionPrefixes(storage, key) {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return [];
    return normalizeSessionPrefixes(JSON.parse(raw));
  } catch {
    return [];
  }
}

function saveSessionPrefixes(storage, key, prefixes) {
  const normalized = normalizeSessionPrefixes(prefixes);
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
  return loadSessionPrefixes(storage, SESSION_VISIBILITY_STORAGE_KEY);
}

export function saveHiddenSessionPrefixes(storage, prefixes) {
  return saveSessionPrefixes(storage, SESSION_VISIBILITY_STORAGE_KEY, prefixes);
}

export function loadSessionFolderPrefixes(storage) {
  return loadSessionPrefixes(storage, SESSION_FOLDER_PREFIXES_STORAGE_KEY);
}

export function saveSessionFolderPrefixes(storage, prefixes) {
  return saveSessionPrefixes(storage, SESSION_FOLDER_PREFIXES_STORAGE_KEY, prefixes);
}

export function loadExpandedSessionFolders(storage) {
  return loadSessionPrefixes(storage, SESSION_FOLDER_EXPANSION_STORAGE_KEY);
}

export function saveExpandedSessionFolders(storage, prefixes) {
  return saveSessionPrefixes(storage, SESSION_FOLDER_EXPANSION_STORAGE_KEY, prefixes);
}
