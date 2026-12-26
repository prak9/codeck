import { matchTerminalHistoryLinks } from './terminal-history-links.js?v=1';

const LINK_URL_PATTERN = /https?:\/\//i;
const BURST_WINDOW_MS = 80;
const BURST_WRITES_THRESHOLD = 4;

// Let xterm own hover/click hit testing so dragging still selects terminal text.
export function enableTerminalLinks(terminal, {
  getContext = () => null,
  readHistoryLinks,
  previewImage,
  now = () => Date.now(),
} = {}) {
  let revision = 0;
  let cache;
  let scannedKey = null;
  let scannedHasHttp = false;
  let burstStartAt = 0;
  let burstWrites = 0;
  let burstCooldownUntil = 0;
  const key = () => `${revision}:${terminal.buffer?.active.viewportY || 0}:${JSON.stringify(getContext())}`;
  const visibleHasHttp = (requestKey) => {
    if (scannedKey === requestKey) return scannedHasHttp;
    const buffer = terminal.buffer.active;
    let found = false;
    for (let y = 0; y < terminal.rows; y += 1) {
      const line = buffer.getLine(buffer.viewportY + y)?.translateToString(true);
      if (line && LINK_URL_PATTERN.test(line)) {
        found = true;
        break;
      }
    }
    scannedKey = requestKey;
    scannedHasHttp = found;
    return found;
  };
  const open = (event, uri) => {
    // xterm 5.5 also activates on mouseup after dragging within the same link.
    if (event.button !== 0 || terminal.hasSelection()) return;
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && previewImage?.(uri)) return;
    window.open(uri, '_blank', 'noopener,noreferrer');
  };
  if (readHistoryLinks) {
    terminal.onWriteParsed(() => {
      revision += 1;
      cache = null;
      scannedKey = null;
      const t = now();
      if (t - burstStartAt <= BURST_WINDOW_MS) {
        burstWrites += 1;
        if (burstWrites >= BURST_WRITES_THRESHOLD) burstCooldownUntil = t + BURST_WINDOW_MS;
      } else {
        burstStartAt = t;
        burstWrites = 1;
      }
    });
    terminal.onResize(() => { revision += 1; cache = null; scannedKey = null; });
    terminal.registerLinkProvider({
      provideLinks(row, callback) {
        const context = getContext(), requestKey = key();
        if (!context?.session) return callback([]);
        const currentNow = now();
        if (currentNow < burstCooldownUntil) return callback([]);
        if (!visibleHasHttp(requestKey)) return callback([]);
        // One bounded read for a stable viewport, shared by all hovered rows.
        if (!cache || cache.key !== requestKey || cache.retryAt < currentNow) {
          const entry = { key: requestKey, urls: [], retryAt: Infinity };
          cache = entry;
          entry.promise = Promise.resolve().then(() => readHistoryLinks(context)).then(result => {
            entry.urls = Array.isArray(result?.urls) ? result.urls : [];
            return entry.urls;
          }).catch(() => { entry.retryAt = now() + 1000; return []; });
        }
        const entry = cache;
        entry.promise.then(urls => {
          if (key() !== requestKey) return callback([]);
          entry.links ||= matchTerminalHistoryLinks(terminal, urls, (event, uri) => {
            if (key() === requestKey) open(event, uri);
          });
          callback(entry.links.filter(link => link.range.start.y <= row && link.range.end.y >= row));
        });
      },
    });
  }
  terminal.loadAddon(new globalThis.WebLinksAddon.WebLinksAddon((event, uri) => {
    // If tmux proved this is just the first visual row, never open that prefix.
    if (cache?.key === key() && cache.urls.some(url => url !== uri && url.startsWith(uri))) return;
    open(event, uri);
  }));
}
