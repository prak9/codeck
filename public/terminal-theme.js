// Run before styles paint; this preference is deliberately separate from Remote.
(() => {
  const key = 'codeck-terminal-theme';
  const root = document.documentElement;
  const PAIRS = {
    'pair-flexoki': { light: 'flexoki-light', dark: 'flexoki-dark' },
    'pair-minimal': { light: 'alabaster-light', dark: 'vesper' },
    'pair-oriental': { light: 'zenbones-light', dark: 'kanagawa-dragon' },
    'pair-rose-pine': { light: 'rose-pine-dawn', dark: 'rose-pine-moon' },
    'pair-melange': { light: 'melange-light', dark: 'melange-dark' },
    'pair-classic': { light: 'selenized-light', dark: 'everforest-dark' },
  };
  const BUILTIN = new Set(['classic', 'github', 'xcode', 'mac']);
  const CUSTOM = new Set([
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
  ]);
  const LIGHT = new Set([
    'mac',
    'catppuccin-latte',
    'alabaster-light',
    'flexoki-light',
    'rose-pine-dawn',
    'zenbones-light',
    'melange-light',
    'selenized-light',
  ]);
  const media = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;
  const prefersDark = () => (media ? Boolean(media.matches) : true);
  const normalizePref = value => (BUILTIN.has(value) || CUSTOM.has(value) || Object.prototype.hasOwnProperty.call(PAIRS, value) ? value : 'classic');
  const resolveTheme = pref => {
    const pair = PAIRS[pref];
    return pair ? (prefersDark() ? pair.dark : pair.light) : pref;
  };
  let saved;
  try { saved = localStorage.getItem(key); } catch { /* Storage may be disabled. */ }
  let currentPref = normalizePref(saved);

  function applyPreference(pref) {
    currentPref = normalizePref(pref);
    const resolved = resolveTheme(currentPref);
    root.dataset.terminalTheme = resolved;
    root.dataset.themeMode = LIGHT.has(resolved) ? 'light' : 'dark';
    if (CUSTOM.has(resolved)) root.dataset.themePalette = 'custom';
    else delete root.dataset.themePalette;
  }

  applyPreference(currentPref);
  if (media && typeof media.addEventListener === 'function') {
    media.addEventListener('change', () => {
      if (Object.prototype.hasOwnProperty.call(PAIRS, currentPref)) applyPreference(currentPref);
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    const select = document.getElementById('terminalThemeSelect');
    if (!select) return;
    select.value = currentPref;
    select.addEventListener('change', () => {
      applyPreference(select.value);
      try { localStorage.setItem(key, currentPref); } catch { /* Page-only preference. */ }
    });
  });
})();
