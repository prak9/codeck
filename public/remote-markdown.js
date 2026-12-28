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

function imageRefKey(ref) {
  return JSON.stringify([ref?.url || '', ref?.alt || '', ref?.path || '']);
}

function blockSignature(node) {
  return node.nodeType === 1 ? node.outerHTML : `#text:${node.nodeValue || ''}`;
}

function hydrateImageMarkers(root, images, makeFigure) {
  if (!images?.length) return root;
  if (root.nodeType === 1 && root.hasAttribute('data-codeck-image-idx')) {
    const ref = images[Number(root.getAttribute('data-codeck-image-idx'))];
    return ref ? makeFigure(ref) : root;
  }
  if (root.nodeType === 1) {
    for (const marker of [...root.querySelectorAll('[data-codeck-image-idx]')]) {
      const ref = images[Number(marker.getAttribute('data-codeck-image-idx'))];
      if (ref) marker.replaceWith(makeFigure(ref));
    }
  }
  return root;
}

function codeBlockLanguage(codeEl) {
  const match = /\blanguage-([a-zA-Z0-9_+#.-]+)/u.exec(codeEl?.className || '');
  return match ? match[1].toLowerCase() : 'code';
}

function wrapCodeBlocks(root) {
  for (const pre of [...root.querySelectorAll('pre')]) {
    if (pre.closest('.reply-code-block')) continue;
    const code = pre.firstElementChild?.tagName === 'CODE' ? pre.firstElementChild : null;
    const lang = codeBlockLanguage(code);
    const wrapper = document.createElement('div');
    wrapper.className = 'reply-code-block';
    const bar = document.createElement('div');
    bar.className = 'reply-code-bar';
    const badge = document.createElement('span');
    badge.className = 'reply-code-lang';
    badge.textContent = lang;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'reply-code-copy';
    button.textContent = '复制';
    button.setAttribute('aria-label', `复制 ${lang} 代码`);
    bar.append(badge, button);
    pre.replaceWith(wrapper);
    wrapper.append(bar, pre);
  }
}

function isPlainCodeBlock(el) {
  if (el?.nodeType !== 1 || !el.classList?.contains('reply-code-block')) return false;
  const pre = el.querySelector(':scope > pre');
  return Boolean(
    pre
    && pre.childNodes.length === 1
    && pre.firstChild?.nodeType === 1
    && pre.firstChild.tagName === 'CODE'
    && pre.firstChild.childElementCount === 0,
  );
}

export function renderReplyMarkdown(node, text, images, makeFigure) {
  const staging = document.createElement('div');
  staging.innerHTML = markdown.render(text);
  const links = [...staging.querySelectorAll('a, [data-image-src]')];
  if (images?.length) {
    const byTarget = new Map();
    for (const link of links) {
      const target = link.dataset.imageSrc ?? link.getAttribute('href');
      if (!byTarget.has(target)) byTarget.set(target, link);
    }
    images.forEach((ref, index) => {
      // The source may use a relative spelling (e.g. ~/plot.png), while ref.path is canonical.
      // Guard only the inline slice lookup so shortened display text still falls back to path/url or staging append.
      const inline = Number.isInteger(ref.start) && Number.isInteger(ref.end) && ref.start >= 0 && ref.end <= text.length
        ? markdown.parseInline(text.slice(ref.start, ref.end), {})[0]?.children?.[0]
        : null;
      const target = inline && (inline.attrGet('src') || inline.attrGet('href'));
      const placeholder = (target && byTarget.get(target))
        || (ref.path && byTarget.get(ref.path))
        || (ref.url && byTarget.get(ref.url))
        || null;
      const marker = document.createElement('span');
      marker.setAttribute('data-codeck-image-idx', String(index));
      marker.setAttribute('data-codeck-image-key', imageRefKey(ref));
      if (placeholder) placeholder.replaceWith(marker);
      else staging.append(marker);
    });
  }
  for (const link of links) {
    if (!staging.contains(link)) continue;
    const safeHref = link.tagName === 'A' ? normalizeReplyHref(link.getAttribute('href') || '') : '';
    if (safeHref) {
      link.setAttribute('href', safeHref);
      link.target = '_blank'; link.rel = 'noopener noreferrer';
    } else link.replaceWith(...link.childNodes);
  }
  for (const table of staging.querySelectorAll('table')) {
    const scroller = document.createElement('div');
    scroller.className = 'reply-table-scroll'; scroller.tabIndex = 0;
    scroller.setAttribute('role', 'region'); scroller.setAttribute('aria-label', '表格');
    table.replaceWith(scroller); scroller.append(table);
  }
  wrapCodeBlocks(staging);

  // Reconcile top-level blocks in place so streaming deltas never detach completed
  // paragraphs, code blocks, tables, or loaded images above the active tail block.
  const incoming = [...staging.childNodes];
  const existing = [...node.childNodes];
  let prefix = 0;
  while (prefix < existing.length && prefix < incoming.length) {
    if (existing[prefix]._codeckBlockHtml !== blockSignature(incoming[prefix])) break;
    prefix += 1;
  }

  if (prefix < existing.length && prefix < incoming.length
    && isPlainCodeBlock(existing[prefix]) && isPlainCodeBlock(incoming[prefix])) {
    const existingCode = existing[prefix].querySelector(':scope > pre > code');
    const incomingCode = incoming[prefix].querySelector(':scope > pre > code');
    if (existingCode.className === incomingCode.className) {
      const nextSig = blockSignature(incoming[prefix]);
      if (existingCode.textContent !== incomingCode.textContent) {
        existingCode.textContent = incomingCode.textContent;
      }
      existing[prefix]._codeckBlockHtml = nextSig;
      prefix += 1;
    }
  }

  let prevTableScroll = null;
  if (prefix < existing.length && prefix < incoming.length
    && existing[prefix]?.nodeType === 1 && existing[prefix].classList?.contains('reply-table-scroll')
    && incoming[prefix]?.nodeType === 1 && incoming[prefix].classList?.contains('reply-table-scroll')) {
    prevTableScroll = { left: existing[prefix].scrollLeft, top: existing[prefix].scrollTop };
  }

  while (node.childNodes.length > prefix) node.lastChild.remove();
  for (let i = prefix; i < incoming.length; i += 1) {
    const rawSig = blockSignature(incoming[i]);
    const hydrated = hydrateImageMarkers(incoming[i], images, makeFigure);
    hydrated._codeckBlockHtml = rawSig;
    node.append(hydrated);
    if (i === prefix && prevTableScroll && hydrated.classList?.contains('reply-table-scroll')) {
      hydrated.scrollLeft = prevTableScroll.left;
      hydrated.scrollTop = prevTableScroll.top;
    }
  }
}
