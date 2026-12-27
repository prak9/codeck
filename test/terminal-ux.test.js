import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_FONT_SIZE_STORAGE_KEY,
  TERMINAL_ZEN_STORAGE_KEY,
  activateTerminalUnicode11,
  applyZenMode,
  clampTerminalFontSize,
  createScrollDepthTracker,
  filterQuickSwitchSessions,
  formatSearchMatchCount,
  isTerminalSearchShortcut,
  isZenToggleShortcut,
  loadTerminalFontSize,
  loadZenMode,
  resolveTerminalZoomShortcut,
  saveTerminalFontSize,
  saveZenMode,
  scoreFuzzyMatch,
  stepTerminalFontSize,
} from '../public/terminal-ux.js';

const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const stylesCss = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const themeCss = fs.readFileSync(new URL('../public/terminal-theme.css', import.meta.url), 'utf8');
const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const serverJs = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function memoryStorage(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
  };
}

function blockedStorage() {
  return {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
    removeItem() { throw new Error('blocked'); },
  };
}

test('terminal font size clamps, persists, resets to default cleanly, and tolerates blocked storage', () => {
  assert.equal(clampTerminalFontSize(null), TERMINAL_FONT_SIZE_DEFAULT);
  assert.equal(clampTerminalFontSize(''), TERMINAL_FONT_SIZE_DEFAULT);
  assert.equal(clampTerminalFontSize('abc'), TERMINAL_FONT_SIZE_DEFAULT);
  assert.equal(clampTerminalFontSize(6), TERMINAL_FONT_SIZE_MIN);
  assert.equal(clampTerminalFontSize(40), TERMINAL_FONT_SIZE_MAX);
  assert.equal(clampTerminalFontSize(17.6), 18);

  const storage = memoryStorage();
  assert.equal(loadTerminalFontSize(storage), 16);
  assert.equal(saveTerminalFontSize(storage, 20), 20);
  assert.equal(storage.getItem(TERMINAL_FONT_SIZE_STORAGE_KEY), '20');
  assert.equal(loadTerminalFontSize(storage), 20);

  assert.equal(saveTerminalFontSize(storage, 16), 16);
  assert.equal(storage.getItem(TERMINAL_FONT_SIZE_STORAGE_KEY), null);
  assert.equal(stepTerminalFontSize(24, 1), 24);
  assert.equal(stepTerminalFontSize(12, -1), 12);
  assert.equal(stepTerminalFontSize(16, 2), 18);

  assert.equal(loadTerminalFontSize(blockedStorage()), 16);
  assert.equal(saveTerminalFontSize(blockedStorage(), 19), 19);
});

test('terminal zoom shortcuts match Cmd/Ctrl +/-/0 without colliding with Alt or dual modifiers', () => {
  assert.equal(resolveTerminalZoomShortcut({ metaKey: true, code: 'Equal', key: '=' }), 'in');
  assert.equal(resolveTerminalZoomShortcut({ ctrlKey: true, code: 'Equal', key: '+' }), 'in');
  assert.equal(resolveTerminalZoomShortcut({ metaKey: true, code: 'NumpadAdd', key: '+' }), 'in');
  assert.equal(resolveTerminalZoomShortcut({ metaKey: true, code: 'Minus', key: '-' }), 'out');
  assert.equal(resolveTerminalZoomShortcut({ ctrlKey: true, code: 'NumpadSubtract', key: '-' }), 'out');
  assert.equal(resolveTerminalZoomShortcut({ ctrlKey: true, shiftKey: true, code: 'Minus', key: '_' }), null);
  assert.equal(resolveTerminalZoomShortcut({ metaKey: true, shiftKey: true, code: 'Minus', key: '_' }), null);
  assert.equal(resolveTerminalZoomShortcut({ metaKey: true, code: 'Digit0', key: '0' }), 'reset');
  assert.equal(resolveTerminalZoomShortcut({ ctrlKey: true, code: 'Numpad0', key: '0' }), 'reset');
  assert.equal(resolveTerminalZoomShortcut({ metaKey: true, shiftKey: true, code: 'Digit0', key: ')' }), null);
  assert.equal(resolveTerminalZoomShortcut({ altKey: true, metaKey: true, code: 'Equal', key: '=' }), null);
  assert.equal(resolveTerminalZoomShortcut({ ctrlKey: true, metaKey: true, code: 'Equal', key: '=' }), null);
  assert.equal(resolveTerminalZoomShortcut({ code: 'Equal', key: '=' }), null);
  assert.equal(resolveTerminalZoomShortcut({ metaKey: true, code: 'Equal', key: '=', isComposing: true }), null);
});

test('quick switcher fuzzy search ranks exact, prefix, boundary, substring, and subsequence across name/agent/provider', () => {
  const sessions = [
    { name: 'alpha-web', agent: { kind: 'codex', name: 'Frontend Codex' } },
    { name: 'invest-lead', agent: { kind: 'agy', name: 'Invest Director' } },
    { name: 'quant-lead', agent: { kind: 'claude', name: 'Quant Lead' } },
    { name: 'codeck', agent: { kind: 'agy', name: 'Codeck Main' } },
    { name: 'shell-ops', agent: null },
  ];

  assert.deepEqual(filterQuickSwitchSessions(sessions, '').map((s) => s.name), sessions.map((s) => s.name));
  assert.deepEqual(filterQuickSwitchSessions(sessions, 'codeck').map((s) => s.name), ['codeck']);
  assert.deepEqual(filterQuickSwitchSessions(sessions, 'ql').map((s) => s.name), ['quant-lead']);
  assert.deepEqual(filterQuickSwitchSessions(sessions, 'agy').map((s) => s.name), ['invest-lead', 'codeck']);
  assert.deepEqual(filterQuickSwitchSessions(sessions, 'lead').map((s) => s.name), ['quant-lead', 'invest-lead']);
  assert.deepEqual(filterQuickSwitchSessions(sessions, 'nonexistent'), []);

  assert.ok(scoreFuzzyMatch('codeck', 'codeck') > scoreFuzzyMatch('codeck-api', 'codeck'));
  assert.ok(scoreFuzzyMatch('codeck-api', 'api') > scoreFuzzyMatch('myapi', 'api'));
  assert.ok(scoreFuzzyMatch('quant-lead', 'ql') > 0);
});

test('terminal search shortcut matches Cmd+F and Ctrl+Shift+F while leaving bare Ctrl+F for CLI/vim', () => {
  assert.equal(isTerminalSearchShortcut({ metaKey: true, code: 'KeyF', key: 'f' }), true);
  assert.equal(isTerminalSearchShortcut({ ctrlKey: true, shiftKey: true, code: 'KeyF', key: 'F' }), true);
  // Bare Ctrl+F must remain available for bash/emacs/vim!
  assert.equal(isTerminalSearchShortcut({ ctrlKey: true, code: 'KeyF', key: 'f' }), false);
  assert.equal(isTerminalSearchShortcut({ altKey: true, code: 'KeyF', key: 'f' }), false);
  assert.equal(isTerminalSearchShortcut({ metaKey: true, shiftKey: true, code: 'KeyF', key: 'F' }), false);
  assert.equal(isTerminalSearchShortcut({ metaKey: true, code: 'KeyF', key: 'f', isComposing: true }), false);

  assert.equal(formatSearchMatchCount({ resultIndex: 0, resultCount: 0, hasQuery: false }), '');
  assert.equal(formatSearchMatchCount({ resultIndex: -1, resultCount: 0, hasQuery: true }), '0 / 0');
  assert.equal(formatSearchMatchCount({ resultIndex: 2, resultCount: 9, hasQuery: true }), '3 / 9');
  assert.equal(formatSearchMatchCount({ resultIndex: -1, resultCount: 4, hasQuery: true }), '4 处');
});

test('scroll depth tracker shows back-to-bottom after scrolling up and resets cleanly', () => {
  const tracker = createScrollDepthTracker({ threshold: 4 });
  assert.equal(tracker.isScrolledUp(), false);
  assert.deepEqual(tracker.recordScroll(2), { depth: 2, scrolledUp: false });
  assert.deepEqual(tracker.recordScroll(3), { depth: 5, scrolledUp: true });
  assert.deepEqual(tracker.recordScroll(-2), { depth: 3, scrolledUp: false });
  assert.deepEqual(tracker.recordScroll(-50), { depth: 0, scrolledUp: false });
  tracker.recordScroll(20);
  assert.equal(tracker.isScrolledUp(), true);
  assert.deepEqual(tracker.reset(), { depth: 0, scrolledUp: false });
  assert.equal(tracker.depth(), 0);
});

test('Unicode 11 addon activates version 11 safely and never throws on unavailable addon', () => {
  const loaded = [];
  const fakeTerminal = {
    unicode: { activeVersion: '6' },
    loadAddon(addon) { loaded.push(addon); },
  };
  class FakeUnicode11Addon {}
  assert.equal(activateTerminalUnicode11(fakeTerminal, FakeUnicode11Addon), true);
  assert.equal(loaded.length, 1);
  assert.equal(fakeTerminal.unicode.activeVersion, '11');

  assert.equal(activateTerminalUnicode11(fakeTerminal, null), false);
  assert.equal(activateTerminalUnicode11(null, FakeUnicode11Addon), false);
});

test('Zen focus mode persists, toggles root dataset, and uses Alt+Shift+Z without hijacking Ctrl+Z/Ctrl+B', () => {
  const storage = memoryStorage();
  assert.equal(loadZenMode(storage), false);
  assert.equal(saveZenMode(storage, true), true);
  assert.equal(storage.getItem(TERMINAL_ZEN_STORAGE_KEY), '1');
  assert.equal(loadZenMode(storage), true);
  assert.equal(saveZenMode(storage, false), false);
  assert.equal(storage.getItem(TERMINAL_ZEN_STORAGE_KEY), null);
  assert.equal(loadZenMode(blockedStorage()), false);

  const root = { dataset: {} };
  assert.equal(applyZenMode(root, true), true);
  assert.equal(root.dataset.zen, '1');
  assert.equal(applyZenMode(root, false), false);
  assert.equal('zen' in root.dataset, false);

  assert.equal(isZenToggleShortcut({ altKey: true, shiftKey: true, code: 'KeyZ', key: 'Z' }), true);
  assert.equal(isZenToggleShortcut({ ctrlKey: true, code: 'KeyZ', key: 'z' }), false);
  assert.equal(isZenToggleShortcut({ metaKey: true, code: 'KeyZ', key: 'z' }), false);
  assert.equal(isZenToggleShortcut({ altKey: true, code: 'KeyZ', key: 'z' }), false);
  assert.equal(isZenToggleShortcut({ ctrlKey: true, code: 'KeyB', key: 'b' }), false);
});

test('server mounts xterm search & unicode11 vendor bundles and index.html wires all 6 normal-mode UX upgrades', () => {
  assert.match(serverJs, /app\.use\('\/vendor\/search', express\.static\([^\n]+@xterm\/addon-search\/lib/);
  assert.match(serverJs, /app\.use\('\/vendor\/unicode11', express\.static\([^\n]+@xterm\/addon-unicode11\/lib/);

  const xtermPos = indexHtml.indexOf('/vendor/xterm/xterm.js');
  const searchPos = indexHtml.indexOf('/vendor/search/addon-search.js');
  const unicodePos = indexHtml.indexOf('/vendor/unicode11/addon-unicode11.js');
  const appPos = indexHtml.indexOf('/app.js?v=');
  assert.ok(xtermPos >= 0 && searchPos > xtermPos && unicodePos > xtermPos && appPos > unicodePos);

  assert.match(indexHtml, /interactive-widget=resizes-content/);
  assert.ok(
    indexHtml.indexOf("localStorage.getItem('codeck-terminal-zen')") > 0
      && indexHtml.indexOf("localStorage.getItem('codeck-terminal-zen')") < indexHtml.indexOf('/styles.css'),
    'zen mode restores before styles.css paints',
  );
  for (const id of [
    'zenModeButton',
    'exitZenButton',
    'sidebarScrim',
    'terminalSearchButton',
    'terminalSearchBar',
    'terminalSearchInput',
    'terminalSearchCount',
    'terminalScrollBottomButton',
    'mobileTerminalMoreButton',
    'terminalActionsDialog',
    'terminalFontSlider',
    'terminalFontValue',
    'offlineVpnUrlInput',
    'switchSearchInput',
  ]) {
    assert.match(indexHtml, new RegExp(`id="${id}"`), `index.html missing #${id}`);
  }

  assert.match(appJs, /allowProposedApi:\s*true/);
  assert.match(appJs, /activateTerminalUnicode11\(terminal, globalThis\.Unicode11Addon\?\.Unicode11Addon\)/);
  assert.match(appJs, /globalThis\.SearchAddon\?\.SearchAddon/);
  assert.match(appJs, /navigator\.serviceWorker\.register\('\/sw\.js', \{ updateViaCache: 'none' \}\)/);
  assert.match(appJs, /bindMobileDrawerGestures\(/);
  assert.match(appJs, /bindBottomSheetGestures\(/);
  assert.match(appJs, /resolveViewportGeometry\(window\.visualViewport, window\.innerHeight\)/);
  assert.match(appJs, /filterQuickSwitchSessions\(/);

  assert.match(stylesCss, /--app-height:\s*100dvh/);
  assert.match(stylesCss, /--app-top:\s*0px/);
  assert.match(stylesCss, /:root\[data-zen="1"\] \.topbar/);
  assert.match(stylesCss, /\.sidebar-scrim\.open/);
  assert.match(stylesCss, /\.terminal-search-bar/);
  assert.match(stylesCss, /\.terminal-scroll-bottom/);
  assert.match(stylesCss, /@media \(max-width: 430px\)[\s\S]*?\.mobile-terminal-more \{ display: grid/);
  assert.match(themeCss, /:root\[data-terminal-theme="mac"\] \.terminal-search-bar/);
});
