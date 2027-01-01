const classic = {
  background: '#2e3436', foreground: '#d3d7cf', cursor: '#eeeeec', cursorAccent: '#2e3436',
  selectionBackground: '#e9542066', selectionForeground: '#ffffff',
  black: '#2e3436', red: '#cc0000', green: '#4e9a06', yellow: '#c4a000',
  blue: '#3465a4', magenta: '#75507b', cyan: '#06989a', white: '#d3d7cf',
  brightBlack: '#555753', brightRed: '#ef2929', brightGreen: '#8ae234', brightYellow: '#fce94f',
  brightBlue: '#729fcf', brightMagenta: '#ad7fa8', brightCyan: '#34e2e2', brightWhite: '#eeeeec',
};
const mac = {
  background: '#ffffff', foreground: '#24292f', cursor: '#0066cc', cursorAccent: '#ffffff',
  selectionBackground: '#b6d7ff', selectionForeground: '#182c49',
  black: '#24292f', red: '#b42318', green: '#176b32', yellow: '#806000',
  blue: '#005cc5', magenta: '#8250a0', cyan: '#006b75', white: '#626a73',
  brightBlack: '#57606a', brightRed: '#a32020', brightGreen: '#116329', brightYellow: '#735500',
  brightBlue: '#0550ae', brightMagenta: '#6639a6', brightCyan: '#005b66', brightWhite: '#414854',
};
const xcode = {
  background: '#1f1f24', foreground: '#ffffff', cursor: '#ffffff', cursorAccent: '#1f1f24',
  selectionBackground: '#41a1c055', selectionForeground: '#ffffff',
  black: '#2c2c33', red: '#fc6a5d', green: '#67b7a4', yellow: '#fd8f3f',
  blue: '#41a1c0', magenta: '#fc5fa3', cyan: '#5dd8ff', white: '#dfdfe0',
  brightBlack: '#6c7986', brightRed: '#ff8170', brightGreen: '#78c2b3', brightYellow: '#d9c97c',
  brightBlue: '#6bdfff', brightMagenta: '#ff7ab2', brightCyan: '#88e2ff', brightWhite: '#ffffff',
};
const github = {
  background: '#0d1117', foreground: '#e6edf3', cursor: '#58a6ff', cursorAccent: '#0d1117',
  selectionBackground: '#388bfd44', selectionForeground: '#f0f6fc',
  black: '#484f58', red: '#ff7b72', green: '#3fb950', yellow: '#d29922',
  blue: '#58a6ff', magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4',
  brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364', brightYellow: '#e3b341',
  brightBlue: '#79c0ff', brightMagenta: '#d2a8ff', brightCyan: '#56d4dd', brightWhite: '#f0f6fc',
};
const gruvboxMaterial = {
  background: '#282828', foreground: '#d4be98', cursor: '#d4be98', cursorAccent: '#282828',
  selectionBackground: '#504945aa', selectionForeground: '#d4be98',
  black: '#32302f', red: '#ea6962', green: '#a9b665', yellow: '#d8a657',
  blue: '#7daea3', magenta: '#d3869b', cyan: '#89b482', white: '#d4be98',
  brightBlack: '#665c54', brightRed: '#ea6962', brightGreen: '#a9b665', brightYellow: '#d8a657',
  brightBlue: '#7daea3', brightMagenta: '#d3869b', brightCyan: '#89b482', brightWhite: '#ddc7a1',
};
const catppuccinLatte = {
  background: '#eff1f5', foreground: '#4c4f69', cursor: '#dc8a78', cursorAccent: '#eff1f5',
  selectionBackground: '#acb0be66', selectionForeground: '#4c4f69',
  black: '#5c5f77', red: '#d20f39', green: '#40a02b', yellow: '#df8e1d',
  blue: '#1e66f5', magenta: '#ea76cb', cyan: '#179299', white: '#acb0be',
  brightBlack: '#6c6f85', brightRed: '#d20f39', brightGreen: '#40a02b', brightYellow: '#df8e1d',
  brightBlue: '#1e66f5', brightMagenta: '#ea76cb', brightCyan: '#179299', brightWhite: '#bcc0cc',
};
const catppuccinFrappe = {
  background: '#303446', foreground: '#c6d0f5', cursor: '#f2d5cf', cursorAccent: '#303446',
  selectionBackground: '#62688066', selectionForeground: '#c6d0f5',
  black: '#51576d', red: '#e78284', green: '#a6d189', yellow: '#e5c890',
  blue: '#8caaee', magenta: '#f4b8e4', cyan: '#81c8be', white: '#b5bfe2',
  brightBlack: '#626880', brightRed: '#e78284', brightGreen: '#a6d189', brightYellow: '#e5c890',
  brightBlue: '#8caaee', brightMagenta: '#f4b8e4', brightCyan: '#81c8be', brightWhite: '#a5adce',
};
const catppuccinMacchiato = {
  background: '#24273a', foreground: '#cad3f5', cursor: '#f4dbd6', cursorAccent: '#24273a',
  selectionBackground: '#5b607866', selectionForeground: '#cad3f5',
  black: '#494d64', red: '#ed8796', green: '#a6da95', yellow: '#eed49f',
  blue: '#8aadf4', magenta: '#f5bde6', cyan: '#8bd5ca', white: '#b8c0e0',
  brightBlack: '#5b6078', brightRed: '#ed8796', brightGreen: '#a6da95', brightYellow: '#eed49f',
  brightBlue: '#8aadf4', brightMagenta: '#f5bde6', brightCyan: '#8bd5ca', brightWhite: '#a5adcb',
};
const catppuccinMocha = {
  background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#f5e0dc', cursorAccent: '#1e1e2e',
  selectionBackground: '#585b7066', selectionForeground: '#cdd6f4',
  black: '#45475a', red: '#f38ba8', green: '#a6e3a1', yellow: '#f9e2af',
  blue: '#89b4fa', magenta: '#f5c2e7', cyan: '#94e2d5', white: '#bac2de',
  brightBlack: '#585b70', brightRed: '#f38ba8', brightGreen: '#a6e3a1', brightYellow: '#f9e2af',
  brightBlue: '#89b4fa', brightMagenta: '#f5c2e7', brightCyan: '#94e2d5', brightWhite: '#a6adc8',
};
// Perceptual Oklab lightness adjustment for 16-color ANSI bright variants
// (+9% lighter in dark themes, -9% darker in light themes to avoid neon washout).
function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
function linearToSrgb(c) {
  const clamped = Math.min(1, Math.max(0, c));
  return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * (clamped ** (1 / 2.4)) - 0.055;
}
export function shiftOklabLightness(hex, deltaL) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const r = srgbToLinear(((n >> 16) & 255) / 255);
  const g = srgbToLinear(((n >> 8) & 255) / 255);
  const b = srgbToLinear((n & 255) / 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const mm = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = Math.min(0.98, Math.max(0.05, 0.2104542553 * l + 0.7936177850 * mm - 0.0040720468 * s + deltaL));
  const a = 1.9779984951 * l - 2.4285922050 * mm + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * mm - 0.8086757660 * s;
  const l2 = (L + 0.3963377774 * a + 0.2158037573 * bb) ** 3;
  const m2 = (L - 0.1055613458 * a - 0.0638541728 * bb) ** 3;
  const s2 = (L - 0.0894841775 * a - 1.2914855480 * bb) ** 3;
  const rOut = Math.round(linearToSrgb(+4.0767416621 * l2 - 3.3077115913 * m2 + 0.2309699292 * s2) * 255);
  const gOut = Math.round(linearToSrgb(-1.2684380046 * l2 + 2.6097574011 * m2 - 0.3413193965 * s2) * 255);
  const bOut = Math.round(linearToSrgb(-0.0041960863 * l2 - 0.7034186147 * m2 + 1.7076147010 * s2) * 255);
  return `#${[rOut, gOut, bOut].map(v => Math.min(255, Math.max(0, v)).toString(16).padStart(2, '0')).join('')}`;
}

export const CURATED_THEMES = Object.freeze([
  {
    id: 'kanagawa-dragon',
    name: 'Kanagawa Dragon',
    mode: 'dark',
    colors: {
      bg: '#181616', bg_alt: '#282727', fg: '#c5c9c5', muted: '#737c73',
      selection: '#2d4f67', cursor: '#c8c093',
      red: '#c4746e', green: '#87a987', yellow: '#c4b28a', blue: '#8ba4b0', magenta: '#a292a3', cyan: '#8ea4a2',
    },
  },
  {
    id: 'vesper',
    name: 'Vesper',
    mode: 'dark',
    colors: {
      bg: '#101010', bg_alt: '#1c1c1c', fg: '#d4d4d4', muted: '#7e7e7e',
      selection: '#2a2a2a', cursor: '#ffc799',
      red: '#ff8080', green: '#99ffe4', yellow: '#ffc799', blue: '#99ffe4', magenta: '#ffc799', cyan: '#99ffe4',
    },
  },
  {
    id: 'flexoki-dark',
    name: 'Flexoki Dark',
    mode: 'dark',
    colors: {
      bg: '#100f0f', bg_alt: '#1c1b1a', fg: '#cecdc3', muted: '#878580',
      selection: '#282726', cursor: '#cecdc3',
      red: '#d14d41', green: '#879a39', yellow: '#d0a215', blue: '#4385be', magenta: '#ce5d97', cyan: '#3aa99f',
    },
  },
  {
    id: 'rose-pine-moon',
    name: 'Rosé Pine Moon',
    mode: 'dark',
    colors: {
      bg: '#232136', bg_alt: '#2a273f', fg: '#e0def4', muted: '#6e6a86',
      selection: '#44415a', cursor: '#ea9a97',
      red: '#eb6f92', green: '#3e8fb0', yellow: '#f6c177', blue: '#9ccfd8', magenta: '#c4a7e7', cyan: '#ea9a97',
    },
  },
  {
    id: 'melange-dark',
    name: 'Melange Dark',
    mode: 'dark',
    colors: {
      bg: '#292522', bg_alt: '#34302c', fg: '#ece1d7', muted: '#867462',
      selection: '#403a36', cursor: '#ebc06d',
      red: '#d47766', green: '#85b695', yellow: '#ebc06d', blue: '#a3a9ce', magenta: '#cf9bc2', cyan: '#89b3b6',
    },
  },
  {
    id: 'everforest-dark',
    name: 'Everforest Dark',
    mode: 'dark',
    colors: {
      bg: '#2d353b', bg_alt: '#343f44', fg: '#d3c6aa', muted: '#859289',
      selection: '#543a48', cursor: '#d3c6aa',
      red: '#e67e80', green: '#a7c080', yellow: '#dbbc7f', blue: '#7fbbb3', magenta: '#d699b6', cyan: '#83c092',
    },
  },
  {
    id: 'alabaster-light',
    name: 'Alabaster Light',
    mode: 'light',
    colors: {
      bg: '#f7f7f7', bg_alt: '#ebebeb', fg: '#000000', muted: '#777777',
      selection: '#bfdbfe', cursor: '#007acc',
      red: '#aa3731', green: '#448c27', yellow: '#cb9000', blue: '#325cc0', magenta: '#7a3e9d', cyan: '#0083b2',
    },
  },
  {
    id: 'flexoki-light',
    name: 'Flexoki Light',
    mode: 'light',
    colors: {
      bg: '#fffcf0', bg_alt: '#f2f0e5', fg: '#100f0f', muted: '#6f6e69',
      selection: '#e6e4d9', cursor: '#100f0f',
      red: '#af3029', green: '#66800b', yellow: '#ad8301', blue: '#205ea6', magenta: '#a02f6f', cyan: '#24837b',
    },
  },
  {
    id: 'rose-pine-dawn',
    name: 'Rosé Pine Dawn',
    mode: 'light',
    colors: {
      bg: '#faf4ed', bg_alt: '#f2e9e1', fg: '#575279', muted: '#9893a5',
      selection: '#dfdad9', cursor: '#d7827e',
      red: '#b4637a', green: '#286983', yellow: '#ea9d34', blue: '#56949f', magenta: '#907aa9', cyan: '#d7827e',
    },
  },
  {
    id: 'zenbones-light',
    name: 'Zenbones Light',
    mode: 'light',
    colors: {
      bg: '#f0edec', bg_alt: '#e6e1df', fg: '#2c363c', muted: '#867c79',
      selection: '#cbd9e3', cursor: '#2c363c',
      red: '#a8334c', green: '#4f6c31', yellow: '#944927', blue: '#286486', magenta: '#88507d', cyan: '#3b8992',
    },
  },
  {
    id: 'melange-light',
    name: 'Melange Light',
    mode: 'light',
    colors: {
      bg: '#f1f1f1', bg_alt: '#e9e1db', fg: '#54433a', muted: '#7d6658',
      selection: '#d9d3ce', cursor: '#a06d00',
      red: '#bf0021', green: '#3a684a', yellow: '#a06d00', blue: '#465aa4', magenta: '#904180', cyan: '#3d6568',
    },
  },
  {
    id: 'selenized-light',
    name: 'Selenized Light',
    mode: 'light',
    colors: {
      bg: '#fbf3db', bg_alt: '#ece3cc', fg: '#53676d', muted: '#909995',
      selection: '#d5cdb6', cursor: '#53676d',
      red: '#d2212d', green: '#489100', yellow: '#ad8900', blue: '#0072d4', magenta: '#ca4898', cyan: '#009c8f',
    },
  },
]);

function buildCuratedPalette(spec) {
  const c = spec.colors;
  const isLight = spec.mode === 'light';
  const delta = isLight ? -0.09 : 0.09;
  return {
    background: c.bg,
    foreground: c.fg,
    cursor: c.cursor,
    cursorAccent: c.bg,
    selectionBackground: c.selection,
    selectionForeground: c.fg,
    black: isLight ? c.fg : c.bg_alt,
    red: c.red,
    green: c.green,
    yellow: c.yellow,
    blue: c.blue,
    magenta: c.magenta,
    cyan: c.cyan,
    white: isLight ? c.bg_alt : c.fg,
    brightBlack: c.muted,
    brightRed: shiftOklabLightness(c.red, delta),
    brightGreen: shiftOklabLightness(c.green, delta),
    brightYellow: shiftOklabLightness(c.yellow, delta),
    brightBlue: shiftOklabLightness(c.blue, delta),
    brightMagenta: shiftOklabLightness(c.magenta, delta),
    brightCyan: shiftOklabLightness(c.cyan, delta),
    brightWhite: shiftOklabLightness(c.fg, isLight ? -0.06 : 0.08),
  };
}

const curatedPalettes = Object.fromEntries(CURATED_THEMES.map(spec => [spec.id, buildCuratedPalette(spec)]));

const palettes = {
  classic,
  mac,
  xcode,
  github,
  'gruvbox-material': gruvboxMaterial,
  'catppuccin-latte': catppuccinLatte,
  'catppuccin-frappe': catppuccinFrappe,
  'catppuccin-macchiato': catppuccinMacchiato,
  'catppuccin-mocha': catppuccinMocha,
  ...curatedPalettes,
};
const LIGHT_THEMES = new Set([
  'mac',
  'catppuccin-latte',
  ...CURATED_THEMES.filter(t => t.mode === 'light').map(t => t.id),
]);

export function bindTerminalPalette(terminal, root = document.documentElement, Observer = MutationObserver) {
  const update = () => {
    const theme = root.dataset.terminalTheme;
    const palette = palettes[theme] || classic;
    const isLight = LIGHT_THEMES.has(theme);
    terminal.options.theme = { ...palette };
    terminal.options.minimumContrastRatio = isLight ? 4.5 : 1;
    terminal.options.fontWeight = isLight ? '500' : '400';
    terminal.options.fontWeightBold = '700';
  };
  update();
  const observer = new Observer(update);
  observer.observe(root, { attributes: true, attributeFilter: ['data-terminal-theme'] });
  return () => observer.disconnect();
}
