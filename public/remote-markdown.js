import MarkdownIt from './vendor/markdown-it.js?v=15.0.3';

const markdown = new MarkdownIt({ html: false, breaks: true });
// Only Codeck's existing image loader may fetch previews, including signed local images.
markdown.renderer.rules.image = (tokens, index) => {
  const token = tokens[index];
  const escape = markdown.utils.escapeHtml;
  return `<span data-image-src="${escape(token.attrGet('src'))}">${escape(token.content)}</span>`;
};

export function normalizeReplyHref(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /[\s\\]/u.test(trimmed)) return '';
  if (/^\/(?:pages|blackboards)\/[a-zA-Z0-9._-]+(?:\/|[?#]|$)/u.test(trimmed)) return trimmed;
  if (/^mailto:/i.test(trimmed)) return trimmed;
  if (!/^https?:\/\//i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    if (/^\/(?:pages|blackboards)\/[a-zA-Z0-9._-]+(?:\/|$)/u.test(parsed.pathname)) {
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
      const localHost = host === 'localhost' || host === '::1'
        || /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[0-1])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/u.test(host)
        || /\.(?:local|lan|internal|home\.arpa)$/u.test(host)
        || (typeof globalThis.location?.origin === 'string' && parsed.origin === globalThis.location.origin)
        || /^\/pages\/source-[a-f0-9]{16,}(?:\/|$)/u.test(parsed.pathname);
      if (localHost) return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return parsed.href;
  } catch {
    return '';
  }
}

export function renderReplyMarkdown(node, text, images, makeFigure) {
  node.innerHTML = markdown.render(text);
  const links = [...node.querySelectorAll('a, [data-image-src]')];
  if (images?.length) {
    const byTarget = new Map();
    for (const link of links) {
      const target = link.dataset.imageSrc ?? link.getAttribute('href');
      if (!byTarget.has(target)) byTarget.set(target, link);
    }
    for (const ref of images) {
      if (ref.end > text.length) continue;
      // The source may use a relative spelling (e.g. ~/plot.png), while ref.path is canonical.
      const inline = Number.isInteger(ref.start) && markdown.parseInline(text.slice(ref.start, ref.end), {})[0]?.children?.[0];
      const target = inline && (inline.attrGet('src') || inline.attrGet('href'));
      const placeholder = target && byTarget.get(target);
      if (placeholder) placeholder.replaceWith(makeFigure(ref));
      else node.append(makeFigure(ref));
    }
  }
  for (const link of links) {
    if (!node.contains(link)) continue;
    const safeHref = link.tagName === 'A' ? normalizeReplyHref(link.getAttribute('href') || '') : '';
    if (safeHref) {
      link.setAttribute('href', safeHref);
      link.target = '_blank'; link.rel = 'noopener noreferrer';
    } else link.replaceWith(...link.childNodes);
  }
  for (const table of node.querySelectorAll('table')) {
    const scroller = document.createElement('div');
    scroller.className = 'reply-table-scroll'; scroller.tabIndex = 0;
    scroller.setAttribute('role', 'region'); scroller.setAttribute('aria-label', '表格');
    table.replaceWith(scroller); scroller.append(table);
  }
}
