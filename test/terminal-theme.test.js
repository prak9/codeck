import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../public/terminal-theme.js', import.meta.url), 'utf8');
function fixture(saved, blocked = false, { prefersDark = true, remoteSaved = null } = {}) {
  const listeners = {};
  const windowListeners = {};
  const mediaListeners = {};
  const select = { value: '', addEventListener: (type, fn) => { listeners[type] = fn; } };
  const root = { dataset: {} };
  const store = new Map();
  if (saved !== undefined && saved !== null) store.set('codeck-terminal-theme', saved);
  if (remoteSaved !== undefined && remoteSaved !== null) store.set('codeck-remote-theme', remoteSaved);
  const writes = [];
  const media = {
    matches: prefersDark,
    addEventListener: (type, fn) => { mediaListeners[type] = fn; },
  };
  vm.runInNewContext(source, {
    window: {
      matchMedia: () => media,
      addEventListener: (type, fn) => { windowListeners[type] = fn; },
    },
    document: { documentElement: root, getElementById: () => select, addEventListener: (type, fn) => { listeners[type] = fn; } },
    localStorage: {
      getItem(k) {
        if (blocked) throw Error('blocked');
        return store.has(k) ? store.get(k) : null;
      },
      setItem(k, v) {
        if (blocked) throw Error('blocked');
        store.set(k, v);
        writes.push([k, v]);
      },
    },
  });
  return { root, select, listeners, windowListeners, media, mediaListeners, store, writes };
}
test('theme defaults to classic and recognizes all supported terminal themes', () => {
  for (const value of [null, 'dark', '<script>']) assert.equal(fixture(value).root.dataset.terminalTheme, 'classic');
  for (const theme of [
    'mac',
    'xcode',
    'github',
    'gruvbox-material',
    'catppuccin-latte',
    'catppuccin-frappe',
    'catppuccin-macchiato',
    'catppuccin-mocha',
    'kanagawa-dragon',
    'vesper',
    'flexoki-dark',
    'rose-pine-moon',
    'melange-dark',
    'everforest-dark',
    'alabaster-light',
    'flexoki-light',
    'rose-pine-dawn',
    'zenbones-light',
    'melange-light',
    'selenized-light',
  ]) {
    assert.equal(fixture(theme).root.dataset.terminalTheme, theme);
  }
});
test('day/night theme pairs follow prefers-color-scheme on boot and live changes', () => {
  const f = fixture('pair-flexoki', false, { prefersDark: true });
  assert.equal(f.root.dataset.terminalTheme, 'flexoki-dark');
  assert.equal(f.root.dataset.themeMode, 'dark');
  assert.equal(f.root.dataset.themePalette, 'custom');
  f.listeners.DOMContentLoaded();
  assert.equal(f.select.value, 'pair-flexoki');
  f.media.matches = false;
  f.mediaListeners.change();
  assert.equal(f.root.dataset.terminalTheme, 'flexoki-light');
  assert.equal(f.root.dataset.themeMode, 'light');
  f.select.value = 'pair-oriental'; f.listeners.change();
  assert.equal(f.root.dataset.terminalTheme, 'zenbones-light');
  f.media.matches = true;
  f.mediaListeners.change();
  assert.equal(f.root.dataset.terminalTheme, 'kanagawa-dragon');
  assert.equal(f.root.dataset.themeMode, 'dark');
});
test('settings restore, apply and sync theme bidirectionally with Remote mode', () => {
  const f = fixture('mac');
  f.listeners.DOMContentLoaded();
  assert.equal(f.select.value, 'mac');
  f.select.value = 'gruvbox-material'; f.listeners.change();
  assert.equal(f.root.dataset.terminalTheme, 'gruvbox-material');
  f.select.value = 'catppuccin-macchiato'; f.listeners.change();
  assert.equal(f.root.dataset.terminalTheme, 'catppuccin-macchiato');
  f.select.value = 'catppuccin-latte'; f.listeners.change();
  assert.equal(f.root.dataset.terminalTheme, 'catppuccin-latte');
  f.select.value = 'github'; f.listeners.change();
  assert.equal(f.root.dataset.terminalTheme, 'github');
  f.select.value = 'xcode'; f.listeners.change();
  assert.equal(f.root.dataset.terminalTheme, 'xcode');
  f.select.value = 'classic'; f.listeners.change();
  assert.equal(f.root.dataset.terminalTheme, 'classic');
  assert.deepEqual(f.writes, [
    ['codeck-terminal-theme', 'gruvbox-material'],
    ['codeck-remote-theme', 'gruvbox-material'],
    ['codeck-terminal-theme', 'catppuccin-macchiato'],
    ['codeck-remote-theme', 'catppuccin-macchiato'],
    ['codeck-terminal-theme', 'catppuccin-latte'],
    ['codeck-remote-theme', 'catppuccin-latte'],
    ['codeck-terminal-theme', 'github'],
    ['codeck-remote-theme', 'github'],
    ['codeck-terminal-theme', 'xcode'],
    ['codeck-remote-theme', 'xcode'],
    ['codeck-terminal-theme', 'classic'],
    ['codeck-remote-theme', 'dark'],
  ]);

  // Boot fallback from Remote theme + live storage event sync
  const inherited = fixture(null, false, { remoteSaved: 'flexoki-light' });
  assert.equal(inherited.root.dataset.terminalTheme, 'flexoki-light');
  assert.equal(inherited.root.dataset.themeMode, 'light');
  inherited.store.set('codeck-remote-theme', 'light');
  inherited.windowListeners.storage({ key: 'codeck-remote-theme' });
  assert.equal(inherited.root.dataset.terminalTheme, 'mac');
  assert.equal(inherited.root.dataset.themeMode, 'light');
});
test('blocked storage still permits changing appearance for this page', () => {
  const f = fixture(null, true); f.listeners.DOMContentLoaded();
  f.select.value = 'mac'; f.listeners.change();
  assert.equal(f.root.dataset.terminalTheme, 'mac');
});
