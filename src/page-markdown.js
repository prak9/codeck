import MarkdownIt from 'markdown-it';

const escape = (value) => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

const CALLOUT_MAP = {
  NOTE: { cls: 'callout-info', label: '说明' },
  TIP: { cls: 'callout-ok', label: '建议' },
  IMPORTANT: { cls: 'callout-info', label: '重要' },
  WARNING: { cls: 'callout-warn', label: '注意' },
  CAUTION: { cls: 'callout-err', label: '风险提示' },
};

const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/i;
const LOCAL_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg)$/i;
const MD_IMAGE_RE = /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/g;

export function extractLocalImageRefs(markdown) {
  const refs = new Set();
  const text = String(markdown || '');
  for (const match of text.matchAll(MD_IMAGE_RE)) {
    const raw = (match[1] || match[2] || '').trim();
    if (!raw || /^(?:https?:|data:|blob:|#|\/pages\/)/i.test(raw)) continue;
    if (!LOCAL_IMAGE_EXT_RE.test(raw.split(/[?#]/)[0])) continue;
    refs.add(raw);
  }
  return [...refs];
}

export function normalizePageImages(images) {
  if (images === undefined) return {};
  if (!images || typeof images !== 'object' || Array.isArray(images)) {
    throw Object.assign(new Error('图片映射格式无效'), { status: 400 });
  }
  const normalized = {};
  const entries = Object.entries(images);
  if (entries.length > 50) throw Object.assign(new Error('单页最多内联 50 张图片'), { status: 400 });
  for (const [key, value] of entries) {
    if (typeof key !== 'string' || !key.trim() || key.length > 1000) {
      throw Object.assign(new Error('图片路径标识无效'), { status: 400 });
    }
    if (typeof value !== 'string' || !DATA_IMAGE_RE.test(value)) {
      throw Object.assign(new Error(`图片内联数据格式无效：${key}`), { status: 400 });
    }
    normalized[key] = value;
  }
  return normalized;
}

function renderMetricsBlock(source) {
  const rows = String(source || '').split('\n').map((line) => line.trim()).filter(Boolean);
  const cards = [];
  for (const row of rows) {
    const colon = row.search(/[:：]/u);
    if (colon <= 0) continue;
    const label = row.slice(0, colon).trim();
    const rest = row.slice(colon + 1).trim();
    const [val, ...noteParts] = rest.split('|');
    const value = (val || '').trim();
    const note = noteParts.join('|').trim();
    if (!label || !value) continue;
    cards.push(`<div><dt>${escape(label)}</dt><dd>${escape(value)}${note ? `<small>${escape(note)}</small>` : ''}</dd></div>`);
  }
  if (!cards.length) return '';
  return `<dl class="metrics">${cards.join('')}</dl>\n`;
}

function transformCallouts(html) {
  return html.replace(
    /<blockquote>\s*<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:<br\s*\/?>|\s+)([\s\S]*?)<\/p>([\s\S]*?)<\/blockquote>/gi,
    (_m, rawType, firstBody, rest) => {
      const info = CALLOUT_MAP[rawType.toUpperCase()] || CALLOUT_MAP.NOTE;
      return `<blockquote class="callout ${info.cls}"><strong>${info.label}</strong><p>${firstBody.trim()}</p>${rest}</blockquote>`;
    },
  );
}

function transformFigures(html) {
  return html.replace(
    /<p>\s*(<img\s+[^>]*>)\s*<\/p>/gi,
    (_m, imgTag) => {
      const alt = /\balt="([^"]*)"/i.exec(imgTag)?.[1]?.trim() || '';
      const caption = alt ? `<figcaption>${alt}</figcaption>` : '';
      return `<figure class="md-figure">${imgTag}${caption}</figure>`;
    },
  );
}

export function renderMarkdownDocument({
  title,
  markdown,
  images = {},
  reportCss = '',
  revision = '',
  updatedAt = new Date().toISOString(),
  html = true,
  csp = '',
} = {}) {
  const safeImages = normalizePageImages(images);
  const headings = [];
  const md = new MarkdownIt({ html: Boolean(html), linkify: true, typographer: false });

  const defaultFence = md.renderer.rules.fence
    || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const info = (tokens[idx].info || '').trim().toLowerCase();
    if (info === 'metrics') {
      const rendered = renderMetricsBlock(tokens[idx].content);
      if (rendered) return rendered;
    }
    return defaultFence(tokens, idx, options, env, self);
  };

  const defaultTableOpen = md.renderer.rules.table_open
    || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  const defaultTableClose = md.renderer.rules.table_close
    || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.table_open = (tokens, idx, options, env, self) => `<div class="table-wrap">${defaultTableOpen(tokens, idx, options, env, self)}`;
  md.renderer.rules.table_close = (tokens, idx, options, env, self) => `${defaultTableClose(tokens, idx, options, env, self)}</div>`;

  const defaultImage = md.renderer.rules.image
    || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const src = token.attrGet('src') || '';
    let matched = Object.hasOwn(safeImages, src) ? safeImages[src] : null;
    if (!matched) {
      for (const decoder of [decodeURI, decodeURIComponent]) {
        try {
          const decoded = decoder(src);
          if (decoded !== src && Object.hasOwn(safeImages, decoded)) {
            matched = safeImages[decoded];
            break;
          }
        } catch {}
      }
    }
    if (matched) token.attrSet('src', matched);
    return defaultImage(tokens, idx, options, env, self);
  };

  const defaultLinkOpen = md.renderer.rules.link_open
    || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const href = token.attrGet('href') || '';
    if (/^https?:\/\//i.test(href)) {
      try {
        const parsed = new URL(href);
        if (/^\/(?:pages|blackboards)\/[a-zA-Z0-9._-]+(?:\/|$)/u.test(parsed.pathname)) {
          const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
          const localHost = host === 'localhost' || host === '::1'
            || /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[0-1])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/u.test(host)
            || /\.(?:local|lan|internal|home\.arpa)$/u.test(host)
            || /^\/pages\/source-[a-f0-9]{16,}(?:\/|$)/u.test(parsed.pathname);
          if (localHost) token.attrSet('href', `${parsed.pathname}${parsed.search}${parsed.hash}`);
        }
      } catch {}
    }
    return defaultLinkOpen(tokens, idx, options, env, self);
  };

  const usedSlugs = new Map();
  const slugifyHeading = (rawText) => {
    const base = String(rawText || '')
      .toLowerCase()
      .replace(/[`*_~[\]()]/gu, '')
      .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
      .trim()
      .replace(/[\s_]+/gu, '-')
      .replace(/-+/gu, '-')
      .replace(/^-|-$/gu, '');
    const key = base || `sec-${headings.length + 1}`;
    const prev = usedSlugs.get(key) || 0;
    usedSlugs.set(key, prev + 1);
    return prev === 0 ? key : `${key}-${prev}`;
  };

  const defaultHeadingOpen = md.renderer.rules.heading_open
    || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.heading_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    if (/^h[1-6]$/.test(token.tag)) {
      const inline = tokens[idx + 1];
      const text = inline?.type === 'inline' ? inline.content.trim() : '';
      if (text) {
        const slug = slugifyHeading(text);
        token.attrSet('id', slug);
        if (token.tag === 'h2') {
          const secId = `sec-${headings.length + 1}`;
          token.attrSet('data-sec', secId);
          headings.push({ id: slug, secId, text });
        }
      }
    }
    return defaultHeadingOpen(tokens, idx, options, env, self);
  };

  const rawBody = md.render(String(markdown || ''));
  const body = transformFigures(transformCallouts(rawBody));
  const toc = headings.length >= 3
    ? `<aside class="toc-rail" aria-label="目录"><nav class="toc-sticky"><div class="toc-title">目录</div>${headings.map((h) => `<a class="toc-link" href="#${h.id}">${escape(h.text)}</a>`).join('')}</nav></aside>`
    : '';
  const safeMarkdownPayload = String(markdown || '').replace(/<\/script/giu, '<\\/script');
  const stamp = String(updatedAt || '').slice(0, 19).replace('T', ' ');
  const colophon = `<footer class="colophon"><span>生成方式：Codeck Markdown → Agent-HTML</span><span>${revision ? `版本 ${escape(revision)} · ` : ''}${escape(stamp)}</span></footer>`;

  const cspMeta = csp ? `<meta http-equiv="Content-Security-Policy" content="${escape(csp)}">` : '';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${cspMeta}<title>${escape(title)}</title><script>(function(){try{if(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches)document.documentElement.setAttribute('data-theme','dark');}catch(_){}})();</script><style>${reportCss}</style></head><body><main><div class="report-toolbar"><button id="copyMarkdown" class="btn btn-sm" type="button" aria-label="复制 Markdown 原文">复制 Markdown</button><button id="themeToggle" class="btn btn-sm" type="button" aria-label="切换明暗主题">明/暗</button></div><div class="md-layout">${toc}<article class="md-article">${body}${colophon}</article></div></main><script type="text/plain" id="markdownSource">${safeMarkdownPayload}</script><script>(function(){var b=document.getElementById('themeToggle');if(b){b.addEventListener('click',function(){var r=document.documentElement;var dark=r.getAttribute('data-theme')==='dark';if(dark)r.removeAttribute('data-theme');else r.setAttribute('data-theme','dark');});}var c=document.getElementById('copyMarkdown');var s=document.getElementById('markdownSource');if(c&&s){c.addEventListener('click',function(){var text=s.textContent||'';if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text).then(function(){c.textContent='已复制';setTimeout(function(){c.textContent='复制 Markdown';},1600);}).catch(function(){c.textContent='复制失败';});}});}function findAnchor(raw){var dec=raw;try{dec=decodeURIComponent(raw);}catch(_){}var t=document.getElementById(dec)||document.getElementById(raw);if(!t&&document.getElementsByName){t=document.getElementsByName(dec)[0]||document.getElementsByName(raw)[0]||null;}if(!t&&/^sec-\\d+$/.test(dec)){t=document.querySelector('[data-sec="'+dec+'"]');}return t;}document.addEventListener('click',function(e){if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;var a=e.target&&e.target.closest?e.target.closest('a[href^="#"]'):null;if(!a)return;var hash=(a.getAttribute('href')||'').slice(1);e.preventDefault();if(!hash||hash==='top'){window.scrollTo({top:0,behavior:'smooth'});return;}var t=findAnchor(hash);if(t){var anc=t.parentElement;while(anc){if(anc.tagName==='DETAILS')anc.open=true;anc=anc.parentElement;}t.scrollIntoView({behavior:'smooth',block:'start'});}});})();</script></body></html>`;
}
