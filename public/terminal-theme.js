// Run before styles paint; synchronizes theme preference between Terminal and Remote.
(() => {
  const key = 'codeck-terminal-theme';
  const remoteKey = 'codeck-remote-theme';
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
  const toRemoteTheme = pref => (pref === 'classic' ? 'dark' : pref === 'mac' ? 'light' : pref);
  const fromRemoteTheme = value => (value === 'dark' ? 'classic' : value === 'light' ? 'mac' : value);
  const isValidPref = value => BUILTIN.has(value) || CUSTOM.has(value) || Object.prototype.hasOwnProperty.call(PAIRS, value);
  const normalizePref = value => (isValidPref(value) ? value : 'classic');
  const resolveTheme = pref => {
    const pair = PAIRS[pref];
    return pair ? (prefersDark() ? pair.dark : pair.light) : pref;
  };
  let saved;
  try {
    saved = localStorage.getItem(key);
    if (!saved) {
      const remoteSaved = localStorage.getItem(remoteKey);
      if (remoteSaved) saved = fromRemoteTheme(remoteSaved);
    }
  } catch { /* Storage may be disabled. */ }
  let currentPref = normalizePref(saved);

  function applyPreference(pref) {
    currentPref = normalizePref(pref);
    const resolved = resolveTheme(currentPref);
    root.dataset.terminalTheme = resolved;
    root.dataset.themeMode = LIGHT.has(resolved) ? 'light' : 'dark';
    if (CUSTOM.has(resolved)) root.dataset.themePalette = 'custom';
    else delete root.dataset.themePalette;
    const select = document.getElementById('terminalThemeSelect');
    if (select && select.value !== currentPref) select.value = currentPref;
  }

  applyPreference(currentPref);
  if (media && typeof media.addEventListener === 'function') {
    media.addEventListener('change', () => {
      if (Object.prototype.hasOwnProperty.call(PAIRS, currentPref)) applyPreference(currentPref);
    });
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', (event) => {
      if (event.key !== key && event.key !== remoteKey && event.key !== null) return;
      let next;
      try {
        next = event.key === remoteKey
          ? fromRemoteTheme(localStorage.getItem(remoteKey))
          : (localStorage.getItem(key) || fromRemoteTheme(localStorage.getItem(remoteKey)));
      } catch { return; }
      applyPreference(next);
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    const select = document.getElementById('terminalThemeSelect');
    if (!select) return;
    select.value = currentPref;
    select.addEventListener('change', () => {
      applyPreference(select.value);
      try {
        localStorage.setItem(key, currentPref);
        localStorage.setItem(remoteKey, toRemoteTheme(currentPref));
      } catch { /* Page-only preference. */ }
    });
  });
})();
