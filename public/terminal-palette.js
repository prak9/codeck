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
const palettes = { classic, mac, xcode, github };

export function bindTerminalPalette(terminal, root = document.documentElement, Observer = MutationObserver) {
  const update = () => {
    const theme = root.dataset.terminalTheme;
    const palette = palettes[theme] || classic;
    terminal.options.theme = { ...palette };
    terminal.options.minimumContrastRatio = theme === 'mac' ? 4.5 : 1;
  };
  update();
  const observer = new Observer(update);
  observer.observe(root, { attributes: true, attributeFilter: ['data-terminal-theme'] });
  return () => observer.disconnect();
}
