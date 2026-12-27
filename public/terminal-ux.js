/**
 * Pure UX helpers for Codeck normal terminal mode (`/`):
 *   1. Dynamic terminal font size persistence & Cmd/Ctrl zoom shortcuts
 *   2. Quick switcher (`Cmd+K`) fuzzy search & ranking
 *   3. In-terminal search shortcut (`Cmd+F` / `Ctrl+Shift+F`, preserving bare `Ctrl+F`)
 *   4. History scroll-depth tracker for the floating "Back to Bottom" button
 *   5. Unicode 11 wide-character addon activation
 *   6. Zen focus mode persistence & `Alt+Shift+Z` toggle shortcut
 */

export const TERMINAL_FONT_SIZE_STORAGE_KEY = 'codeck-terminal-font-size';
export const TERMINAL_FONT_SIZE_MIN = 12;
export const TERMINAL_FONT_SIZE_MAX = 24;
export const TERMINAL_FONT_SIZE_DEFAULT = 16;

export const TERMINAL_ZEN_STORAGE_KEY = 'codeck-terminal-zen';
export const OFFLINE_VPN_URL_STORAGE_KEY = 'codeck-offline-vpn-url';

export function clampTerminalFontSize(
  value,
  { min = TERMINAL_FONT_SIZE_MIN, max = TERMINAL_FONT_SIZE_MAX, fallback = TERMINAL_FONT_SIZE_DEFAULT } = {},
) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

export function loadTerminalFontSize(storage, fallback = TERMINAL_FONT_SIZE_DEFAULT) {
  try {
    const raw = storage?.getItem?.(TERMINAL_FONT_SIZE_STORAGE_KEY);
    return clampTerminalFontSize(raw, { fallback });
  } catch {
    return fallback;
  }
}

export function saveTerminalFontSize(storage, size) {
  const clamped = clampTerminalFontSize(size);
  try {
    if (clamped === TERMINAL_FONT_SIZE_DEFAULT) {
      storage?.removeItem?.(TERMINAL_FONT_SIZE_STORAGE_KEY);
    } else {
      storage?.setItem?.(TERMINAL_FONT_SIZE_STORAGE_KEY, String(clamped));
    }
  } catch {
    // Ignore storage errors in private browsing or restricted contexts.
  }
  return clamped;
}

export function stepTerminalFontSize(current, delta) {
  const base = clampTerminalFontSize(current);
  return clampTerminalFontSize(base + (Number(delta) || 0));
}

export function resolveTerminalZoomShortcut(event) {
  if (!event || event.defaultPrevented || event.isComposing || event.altKey) return null;
  const primaryModifier = Boolean(event.metaKey) !== Boolean(event.ctrlKey);
  if (!primaryModifier) return null;
  const code = String(event.code || '');
  const key = String(event.key || '');
  if (code === 'Equal' || code === 'NumpadAdd' || key === '+' || key === '=') return 'in';
  if (!event.shiftKey && (code === 'Minus' || code === 'NumpadSubtract' || key === '-')) return 'out';
  if (!event.shiftKey && (code === 'Digit0' || code === 'Numpad0' || key === '0')) return 'reset';
  return null;
}

export function scoreFuzzyMatch(haystack, needle) {
  const text = String(haystack || '').toLowerCase();
  const query = String(needle || '').trim().toLowerCase();
  if (!query) return 1;
  if (!text) return 0;
  if (text === query) return 1000;
  if (text.startsWith(query)) return 800 - Math.min(180, text.length - query.length);

  const subIndex = text.indexOf(query);
  if (subIndex >= 0) {
    const prev = text[subIndex - 1] || '';
    const boundary = /[-_./:\s]/.test(prev);
    return (boundary ? 620 : 420) - Math.min(200, subIndex * 3);
  }

  let cursor = 0;
  let firstMatch = -1;
  let consecutiveBonus = 0;
  let prevMatch = -2;
  for (let i = 0; i < text.length && cursor < query.length; i += 1) {
    if (text[i] === query[cursor]) {
      if (firstMatch < 0) firstMatch = i;
      if (i === prevMatch + 1) consecutiveBonus += 12;
      prevMatch = i;
      cursor += 1;
    }
  }
  if (cursor < query.length) return 0;
  const spread = prevMatch - firstMatch - query.length + 1;
  return Math.max(10, 220 + consecutiveBonus - spread * 4 - firstMatch * 2);
}

export function filterQuickSwitchSessions(sessions, query) {
  const list = Array.isArray(sessions) ? sessions : [];
  const trimmed = String(query || '').trim();
  if (!trimmed) return [...list];

  const scored = [];
  for (let index = 0; index < list.length; index += 1) {
    const session = list[index];
    const candidates = [
      session?.name,
      session?.agent?.name,
      session?.agent?.kind,
    ];
    let best = 0;
    for (const candidate of candidates) {
      const score = scoreFuzzyMatch(candidate, trimmed);
      if (score > best) best = score;
    }
    if (best > 0) scored.push({ session, score: best, index });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return scored.map((entry) => entry.session);
}

export function isTerminalSearchShortcut(event) {
  if (!event || event.defaultPrevented || event.isComposing || event.altKey) return false;
  const isF = event.code === 'KeyF' || String(event.key || '').toLowerCase() === 'f';
  if (!isF) return false;
  // Cmd+F on macOS or Ctrl+Shift+F on Linux/Windows; never hijack bare Ctrl+F from shell/vim/emacs.
  if (event.metaKey && !event.ctrlKey && !event.shiftKey) return true;
  if (event.ctrlKey && event.shiftKey && !event.metaKey) return true;
  return false;
}

export function formatSearchMatchCount({ resultIndex = -1, resultCount = 0, hasQuery = false } = {}) {
  if (!hasQuery) return '';
  if (!resultCount || resultCount < 0) return '0 / 0';
  if (resultIndex >= 0 && resultIndex < resultCount) return `${resultIndex + 1} / ${resultCount}`;
  return `${resultCount} 处`;
}

export function createScrollDepthTracker({ threshold = 4, maxDepth = 5000 } = {}) {
  let currentDepth = 0;
  const minThreshold = Math.max(1, Number(threshold) || 4);
  const cap = Math.max(minThreshold, Number(maxDepth) || 5000);

  return {
    recordScroll(lines) {
      const delta = Number(lines);
      if (Number.isFinite(delta) && delta !== 0) {
        currentDepth = Math.max(0, Math.min(cap, currentDepth + delta));
      }
      return { depth: currentDepth, scrolledUp: currentDepth >= minThreshold };
    },
    reset() {
      currentDepth = 0;
      return { depth: 0, scrolledUp: false };
    },
    depth() {
      return currentDepth;
    },
    isScrolledUp() {
      return currentDepth >= minThreshold;
    },
  };
}

export function activateTerminalUnicode11(terminal, Unicode11Addon) {
  if (!terminal || typeof Unicode11Addon !== 'function') return false;
  try {
    const addon = new Unicode11Addon();
    terminal.loadAddon(addon);
    if (terminal.unicode) {
      terminal.unicode.activeVersion = '11';
    }
    return true;
  } catch {
    return false;
  }
}

export function loadZenMode(storage) {
  try {
    return storage?.getItem?.(TERMINAL_ZEN_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveZenMode(storage, enabled) {
  const next = Boolean(enabled);
  try {
    if (next) storage?.setItem?.(TERMINAL_ZEN_STORAGE_KEY, '1');
    else storage?.removeItem?.(TERMINAL_ZEN_STORAGE_KEY);
  } catch {
    // Ignore storage errors in private browsing or restricted contexts.
  }
  return next;
}

export function applyZenMode(root, enabled) {
  const next = Boolean(enabled);
  if (!root?.dataset) return next;
  if (next) root.dataset.zen = '1';
  else delete root.dataset.zen;
  return next;
}

export function isZenToggleShortcut(event) {
  if (!event || event.defaultPrevented || event.isComposing) return false;
  if (!event.altKey || !event.shiftKey || event.metaKey || event.ctrlKey) return false;
  return event.code === 'KeyZ' || String(event.key || '').toLowerCase() === 'z';
}
