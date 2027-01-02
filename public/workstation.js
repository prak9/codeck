import { reconcileChildOrder } from './keyed-children.js?v=1';
import { renderAutomations, workstationRunLabel } from './workstation-automations.js?v=4';
import { renderInbox } from './workstation-inbox.js?v=21';
import { formatNightlyDisplay, inboxItemKey, parseProposalDisplay, safeInboxUrl, trimCleanTitle } from './inbox-format.js?v=5';
import { executionLabel, sessionExecutionState } from './execution-status.js?v=3';
import { clipboardFiles, readClipboardPayload } from './clipboard-files.js?v=1';
import {
  makeInboxItemTab,
  makePageTab,
  renderWorkspaceDropdownMenu,
  renderWorkspaceTabStrip,
  routeToWorkspaceTab,
} from './workspace-tabs.js?v=2';

const base = '/api/workstation';
const statuses = { planned: '待开始', active: '进行中', delivered: '已交付', stopped: '已停止' };

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, action, className) {
  const node = el('button', text, className);
  node.type = 'button';
  node.addEventListener('click', () => action(node));
  return node;
}

function field(label, input) {
  const node = el('label', label);
  input.setAttribute('aria-label', label);
  node.append(input);
  return node;
}

function option(text, value) {
  const node = el('option', text);
  node.value = value;
  return node;
}

export function workstationTarget(session) {
  if (!session?.name || !session.agent?.kind || !session.agent?.id || !Number.isSafeInteger(session.createdAt) || session.createdAt <= 0) return null;
  return { session: session.name, provider: session.agent.kind, threadId: session.agent.id, createdAt: session.createdAt };
}

export function sameWorkstationTarget(a, b) {
  return Boolean(a && b && a.session === b.session && a.provider === b.provider && a.threadId === b.threadId && a.createdAt === b.createdAt);
}

const BOT_ROLE_PRIORITY = { lead: 0, critic: 1, worker: 2 };
const BOT_ROLE_LABELS = { lead: '主管', critic: '审查' };

export function botExecutionPresence(session) {
  if (!session) return { state: 'offline', tone: 'offline', label: '离线' };
  const execState = typeof session.executionState === 'string' && session.executionState
    ? session.executionState
    : sessionExecutionState(session);
  const label = executionLabel(execState);
  if (execState === 'working') return { state: execState, tone: 'working', label };
  if (execState === 'background') return { state: execState, tone: 'background', label };
  if (execState === 'waitingForInput' || execState === 'failed') return { state: execState, tone: 'intervention', label };
  if (execState === 'idle') return { state: execState, tone: 'done', label };
  return { state: execState, tone: 'unknown', label };
}

export function sortWorkstationBots(bots, liveSessions = []) {
  const list = Array.isArray(bots) ? [...bots] : [];
  const liveEntries = (Array.isArray(liveSessions) ? liveSessions : [])
    .map(session => ({ session, target: workstationTarget(session) }))
    .filter(entry => entry.target);
  const findLive = (bot) => (bot?.target
    ? (liveEntries.find(entry => sameWorkstationTarget(entry.target, bot.target))?.session || null)
    : null);
  return list
    .map((bot, index) => {
      const session = findLive(bot);
      const live = Boolean(session);
      return {
        bot,
        index,
        roleRank: BOT_ROLE_PRIORITY[bot?.role] ?? 2,
        liveRank: live ? 0 : 1,
        live,
        session,
        presence: botExecutionPresence(session),
      };
    })
    .sort((a, b) => (a.roleRank - b.roleRank)
      || (a.liveRank - b.liveRank)
      || String(a.bot?.name || '').localeCompare(String(b.bot?.name || ''))
      || (a.index - b.index));
}

const INBOX_PREVIEW_TONE_PRIORITY = { danger: 0, warn: 1, accent: 2, success: 3, info: 4, neutral: 5 };

function compactPreviewDate(isoOrMs) {
  if (!isoOrMs) return '';
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const pad = n => String(n).padStart(2, '0');
  return sameDay ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const PAGE_SRCDOC_META_CSP = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob: https:; font-src data:; media-src data: blob:; connect-src \'none\'; frame-src \'none\'; form-action \'none\'; base-uri \'none\'">';

const PAGE_EMBED_STYLE = `<style id="codeck-embed-style">
@media (min-width:900px){
  html[data-codeck-embed="1"] main,
  html[data-codeck-embed="1"] .container,
  html[data-codeck-embed="1"] .page,
  html[data-codeck-embed="1"] .wrap{margin-left:0 !important;margin-right:auto !important;}
  html[data-codeck-embed="1"] main{width:auto !important;max-width:min(1360px,100%) !important;padding-inline:clamp(24px,3vw,44px) !important;}
}
@media (max-width:720px){
  html,body{max-width:100% !important;overflow-x:clip !important;-webkit-text-size-adjust:100%;}
  main,article,section,aside,header,footer,nav,.shell,.layout,.container,.page,.wrap,.content,.main,.sidebar,.md-layout,.md-article{min-width:0;max-width:100%;}
  .shell>*,.layout>*,.md-layout>*,.content>*,main>*{min-width:0;max-width:100%;}
  img,svg,canvas,video,pre,.table-wrap,.table-scroll,.tbl-scroll,.scroll{max-width:100%;}
  .table-wrap,.table-scroll,.tbl-scroll,.scroll{overflow-x:auto !important;-webkit-overflow-scrolling:touch;}
  .table-wrap th,.table-scroll th,.tbl-scroll th,.scroll th{white-space:nowrap;}
  .table-wrap td,.table-scroll td,.tbl-scroll td,.scroll td{overflow-wrap:break-word;word-break:normal;}
  .table-wrap table,.table-scroll table,.tbl-scroll table,.scroll table{font-size:12.5px;}
  .table-wrap :is(th,td),.table-scroll :is(th,td),.tbl-scroll :is(th,td),.scroll :is(th,td){padding:7px 9px;}
  .table-wrap td,.table-scroll td{min-width:68px;}
  body>table,main>table,article>table,section>table{display:block;max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;}
  pre{overflow-x:auto;-webkit-overflow-scrolling:touch;font-size:12.5px;}
}
html[data-codeck-annotating="1"] :is(p,li,h1,h2,h3,h4,blockquote,pre,td):hover{outline:1.5px dashed rgba(255,107,53,.55);outline-offset:2px;border-radius:4px;}
</style>`;

function safeRelativeDocPath(raw) {
  const s = String(raw || '').trim().replace(/^\/+/, '');
  if (!s || s.includes('\0') || s.includes('\\') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(s)) return '';
  const segs = s.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') return '';
  }
  return segs.join('/');
}

function safeAnchorHash(raw) {
  const s = String(raw || '').trim();
  if (!s || !s.startsWith('#') || /[\s\r\n\0]/.test(s)) return '';
  return s;
}

function parseExternalHttpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  return parsed;
}

function isCodeckDarkMode() {
  const ds = document.documentElement?.dataset || {};
  if (ds.themeMode === 'light') return false;
  if (ds.themeMode === 'dark') return true;
  if (ds.theme === 'light' || ds.terminalTheme === 'mac') return false;
  return true;
}

function appendSafeInlineMarkdown(parent, line, navHandlers = null) {
  const pattern = /(\*\*([^*\n]+)\*\*|`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\))/g;
  let last = 0;
  let m;
  while ((m = pattern.exec(line)) !== null) {
    if (m.index > last) parent.append(document.createTextNode(line.slice(last, m.index)));
    if (m[2] !== undefined) {
      const strong = document.createElement('strong');
      strong.textContent = m[2];
      parent.append(strong);
    } else if (m[3] !== undefined) {
      const code = document.createElement('code');
      code.textContent = m[3];
      parent.append(code);
    } else if (m[4] !== undefined && m[5] !== undefined) {
      const href = m[5].trim();
      if (/^(?:https?:\/\/|\/pages\/|\/blackboards\/)/i.test(href)) {
        const a = document.createElement('a');
        a.textContent = m[4];
        a.href = href;
        if (/^https?:\/\//i.test(href)) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        } else if (navHandlers) {
          const pMatch = /^\/pages\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?:(#[^\s]*)|(?:\?[^#]*)?(?:#[^\s]*)?)$/.exec(href);
          const bMatch = !pMatch && /^\/blackboards\/(bb-[a-zA-Z0-9-]+)(?:\/(?:doc\/([^?#]+))?)?(?:\?[^#]*)?(?:#(.*))?$/.exec(href);
          if (pMatch && typeof navHandlers.onOpenPage === 'function') {
            const hashIdx = href.indexOf('#');
            const pHash = hashIdx >= 0 ? href.slice(hashIdx) : '';
            a.addEventListener('click', (ev) => {
              if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
              ev.preventDefault();
              navHandlers.onOpenPage(pMatch[1], pHash);
            });
          } else if (bMatch && typeof navHandlers.onOpenBlackboard === 'function') {
            let bDoc = '';
            if (bMatch[2]) {
              try { bDoc = bMatch[2].split('/').map(decodeURIComponent).join('/'); } catch { bDoc = bMatch[2]; }
            }
            const bHash = bMatch[3] ? `#${bMatch[3]}` : '';
            a.addEventListener('click', (ev) => {
              if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
              ev.preventDefault();
              navHandlers.onOpenBlackboard(bMatch[1], bDoc, bHash);
            });
          } else {
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
          }
        }
        parent.append(a);
      } else {
        parent.append(document.createTextNode(m[4]));
      }
    }
    last = pattern.lastIndex;
  }
  if (last < line.length) parent.append(document.createTextNode(line.slice(last)));
}

function renderSafeMarkdownNodes(container, rawText, navHandlers = null) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(line.trim());
    if (fence) {
      const ch = fence[1][0];
      const len = fence[1].length;
      const buf = [];
      i += 1;
      while (i < lines.length) {
        const close = /^(`{3,}|~{3,})\s*$/.exec(lines[i].trim());
        if (close && close[1][0] === ch && close[1].length >= len) { i += 1; break; }
        buf.push(lines[i]);
        i += 1;
      }
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = buf.join('\n');
      pre.append(code);
      container.append(pre);
      continue;
    }
    if (/^---+$/.test(line.trim())) {
      container.append(document.createElement('hr'));
      i += 1;
      continue;
    }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (heading) {
      const h = document.createElement('div');
      h.className = 'ws-md-h';
      appendSafeInlineMarkdown(h, heading[2], navHandlers);
      container.append(h);
      i += 1;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const splitCells = row => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(s => s.trim());
      const headers = splitCells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitCells(lines[i]));
        i += 1;
      }
      const wrap = document.createElement('div');
      wrap.className = 'ws-md-table-wrap';
      const tbl = document.createElement('table');
      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      for (const hText of headers) {
        const th = document.createElement('th');
        appendSafeInlineMarkdown(th, hText, navHandlers);
        htr.append(th);
      }
      thead.append(htr);
      tbl.append(thead);
      const tbody = document.createElement('tbody');
      for (const r of rows) {
        const tr = document.createElement('tr');
        for (let cIdx = 0; cIdx < Math.max(headers.length, r.length); cIdx += 1) {
          const td = document.createElement('td');
          appendSafeInlineMarkdown(td, r[cIdx] || '', navHandlers);
          tr.append(td);
        }
        tbody.append(tr);
      }
      tbl.append(tbody);
      wrap.append(tbl);
      container.append(wrap);
      continue;
    }
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const ul = document.createElement(ordered ? 'ol' : 'ul');
      ul.className = 'ws-md-list';
      while (i < lines.length && (ordered ? /^\s*\d+[.)]\s+/.test(lines[i]) : /^\s*[-*+]\s+/.test(lines[i]))) {
        const li = document.createElement('li');
        appendSafeInlineMarkdown(li, lines[i].replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ''), navHandlers);
        ul.append(li);
        i += 1;
      }
      container.append(ul);
      continue;
    }
    const paraLines = [];
    while (i < lines.length && lines[i].trim()
      && !/^(`{3,}|~{3,})/.test(lines[i].trim())
      && !/^#{1,4}\s+/.test(lines[i].trim())
      && !/^---+$/.test(lines[i].trim())
      && !/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])
      && !(lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]))) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const p = document.createElement('p');
    p.className = 'ws-md-p';
    paraLines.forEach((pl, idx) => {
      if (idx > 0) p.append(document.createElement('br'));
      appendSafeInlineMarkdown(p, pl, navHandlers);
    });
    container.append(p);
  }
}

const PAGE_EMBED_NAV_SCRIPT = `<script data-codeck-embed-nav="1">(function(){function scrollToAnchor(rawHash){var hash=String(rawHash||'').replace(/^#/,'').trim();if(!hash||hash==='top'){window.scrollTo({top:0,behavior:'smooth'});return true;}var decoded=hash;try{decoded=decodeURIComponent(hash);}catch(_){}var target=document.getElementById(decoded)||document.getElementById(hash)||(document.getElementsByName?(document.getElementsByName(decoded)[0]||document.getElementsByName(hash)[0]):null);if(!target&&/^sec-\\d+$/.test(decoded)&&document.querySelector){target=document.querySelector('[data-sec="'+decoded+'"]');}if(target){var anc=target.parentElement;while(anc){if(anc.tagName==='DETAILS')anc.open=true;anc=anc.parentElement;}target.scrollIntoView({behavior:'smooth',block:'start'});return true;}return false;}document.addEventListener('click',function(e){if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;var link=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!link)return;var raw=(link.getAttribute('href')||'').trim();if(!raw)return;if(raw.charAt(0)==='#'||raw.indexOf('about:srcdoc#')===0){e.preventDefault();scrollToAnchor(raw.charAt(0)==='#'?raw.slice(1):raw.slice('about:srcdoc#'.length));return;}var pageMatch=/^\\/pages\\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?:[?#]|$)/.exec(raw);if(pageMatch){e.preventDefault();var hashIdx=raw.indexOf('#');var msg={type:'codeck:open-page',pageId:pageMatch[1]};if(hashIdx>=0&&raw.slice(hashIdx).length>1)msg.hash=raw.slice(hashIdx);try{window.parent.postMessage(msg,'*');}catch(_){}return;}var bbMatch=/^\\/blackboards\\/(bb-[a-zA-Z0-9-]+)(?:\\/(?:doc\\/([^?#]+))?)?(?:\\?[^#]*)?(?:#(.*))?$/.exec(raw);if(bbMatch){e.preventDefault();var bbDoc='';if(bbMatch[2]){try{bbDoc=bbMatch[2].split('/').map(decodeURIComponent).join('/');}catch(_){bbDoc=bbMatch[2];}}try{window.parent.postMessage({type:'codeck:open-blackboard',bbId:bbMatch[1],docPath:bbDoc,hash:bbMatch[3]?'#'+bbMatch[3]:''},'*');}catch(_){}return;}if(/^https?:\\/\\//i.test(raw)||raw.indexOf('//')===0){e.preventDefault();if(e.isTrusted){var extUrl=raw.indexOf('//')===0?'https:'+raw:raw;try{window.parent.postMessage({type:'codeck:open-external',url:extUrl},'*');}catch(_){}}}});if(window.addEventListener){window.addEventListener('message',function(e){if(e.source!==window.parent||!e.data)return;if(e.data.type==='codeck:scroll-hash'&&typeof e.data.hash==='string'){scrollToAnchor(e.data.hash);}});}})();</script>`;

const PAGE_EMBED_PICKER_SCRIPT = `<script>(function(){var a=false,ht=null,he=null;function ps(){return Array.prototype.slice.call(document.querySelectorAll('p,li,h1,h2,h3,h4,blockquote,pre,td'));}window.addEventListener('message',function(e){if(e.source!==window.parent||!e.data)return;if(e.data.type==='codeck:annotate'){a=e.data.enabled===true;document.documentElement.dataset.codeckAnnotating=a?'1':'0';if(document.body)document.body.style.cursor=a?'text':'';return;}if(e.data.type==='codeck:focus-paragraph'&&Number.isSafeInteger(e.data.paragraph)){var target=ps()[e.data.paragraph];if(!target)return;if(he&&he!==target){he.style.outline='';he.style.outlineOffset='';}he=target;target.scrollIntoView({behavior:'smooth',block:'center'});target.style.outline='2px solid #2563eb';target.style.outlineOffset='4px';clearTimeout(ht);ht=setTimeout(function(){if(he===target){target.style.outline='';target.style.outlineOffset='';he=null;}},2200);}});document.addEventListener('click',function(e){if(!a)return;var navLink=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(navLink)return;var el=e.target&&e.target.closest?e.target.closest('p,li,h1,h2,h3,h4,blockquote,pre,td'):null;if(!el)return;var sel=window.getSelection?String(window.getSelection()).trim():'';var text=(sel||el.textContent||'').trim().slice(0,8000);if(!text)return;window.parent.postMessage({type:'codeck:quote',quote:text,paragraph:ps().indexOf(el)},'*');});})();</script>`;

function injectEmbedHtmlAttrs(doc, { leftAlign = true } = {}) {
  if (!leftAlign) return doc;
  return doc.replace(/<html(\s[^>]*)?>/i, (_match, existing = '') => (
    existing.includes('data-codeck-embed') ? `<html${existing}>` : `<html${existing} data-codeck-embed="1">`
  ));
}

function appendBeforeBodyEnd(doc, snippet) {
  let lastIdx = -1;
  for (const m of doc.matchAll(/<\/body>/gi)) lastIdx = m.index;
  if (lastIdx >= 0) {
    return `${doc.slice(0, lastIdx)}${snippet}${doc.slice(lastIdx)}`;
  }
  return `${doc}${snippet}`;
}

export function buildSandboxedPageSrcdoc(html, { leftAlign = true, enablePicker = false } = {}) {
  const source = String(html || '');
  const trimmed = source.trimStart();
  let doc;
  const headMatch = /^((?:<!doctype[^>]*>\s*)?(?:<html(?:\s[^>]*)?>\s*)?<head(?:\s[^>]*)?>)/i.exec(trimmed);
  if (headMatch) {
    doc = `${headMatch[1]}${PAGE_SRCDOC_META_CSP}${trimmed.slice(headMatch[1].length)}`;
  } else {
    const htmlMatch = /^((?:<!doctype[^>]*>\s*)?<html(?:\s[^>]*)?>)/i.exec(trimmed);
    if (htmlMatch) {
      doc = `${htmlMatch[1]}<head><meta charset="utf-8">${PAGE_SRCDOC_META_CSP}</head>${trimmed.slice(htmlMatch[1].length)}`;
    } else {
      doc = `<!doctype html><html><head><meta charset="utf-8">${PAGE_SRCDOC_META_CSP}</head><body>${source}</body></html>`;
    }
  }
  doc = injectEmbedHtmlAttrs(doc, { leftAlign });
  const viewportMeta = /<meta\s+[^>]*name\s*=\s*["']?viewport["']?/i.test(doc)
    ? ''
    : '<meta name="viewport" content="width=device-width, initial-scale=1">';
  if (leftAlign || enablePicker || viewportMeta) {
    const closeHead = /<\/head>/i.exec(doc);
    if (closeHead) {
      doc = `${doc.slice(0, closeHead.index)}${viewportMeta}${PAGE_EMBED_STYLE}${doc.slice(closeHead.index)}`;
    } else {
      doc = doc.replace(/(<meta http-equiv="Content-Security-Policy"[^>]*>)/i, `$1${viewportMeta}${PAGE_EMBED_STYLE}`);
    }
  }
  doc = appendBeforeBodyEnd(doc, PAGE_EMBED_NAV_SCRIPT);
  if (enablePicker) {
    doc = appendBeforeBodyEnd(doc, PAGE_EMBED_PICKER_SCRIPT);
  }
  return doc;
}

const SIGNAL_PROPOSAL_SOURCES = new Set(['daily_report', 'invest_monitor', 'session_signal', 'quant_researcher', 'quant_weekly_reflection']);

function extractProposalPageId(proposal) {
  const direct = String(proposal?.dispatchConfig?.url || '').trim();
  const directMatch = /^\/pages\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?:[?#]|$)/.exec(direct);
  if (directMatch) return directMatch[1];
  const evMatch = String(proposal?.evidence || '').match(/\/pages\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})/);
  return evMatch ? evMatch[1] : '';
}

export function buildInboxPreviewItems(inboxData, limit = Infinity) {
  const todos = inboxData?.todos || {};
  const interactions = Array.isArray(todos.interactions) ? todos.interactions : [];
  const approvals = Array.isArray(todos.approvals) ? todos.approvals : [];
  const proposals = Array.isArray(todos.proposals) ? todos.proposals : [];
  const nightlyReviews = Array.isArray(todos.nightlyReviews) ? todos.nightlyReviews : [];
  const total = Number(inboxData?.counts?.todos) || (interactions.length + approvals.length + proposals.length + nightlyReviews.length);
  const items = [];
  for (const item of interactions) {
    const session = item?.target?.session || '';
    const raw = item?.title || item?.text || item?.prompt || item?.question || item?.summary || item?.label || '等待回复';
    items.push({
      itemKey: inboxItemKey('interaction', item),
      kind: 'interaction',
      groupLabel: '需决策',
      tone: 'danger',
      title: trimCleanTitle(raw, 42),
      meta: session || '待回答',
      fullTitle: `${session ? `[${session}] ` : ''}${raw}`,
      quickAction: { canAccept: false, canDismiss: false },
    });
  }
  for (const item of approvals) {
    const session = item?.sessionName || item?.target?.session || '';
    const raw = item?.title || item?.command || item?.summary || '待审批操作';
    items.push({
      itemKey: inboxItemKey('approval', item),
      kind: 'approval',
      groupLabel: '需决策',
      tone: 'danger',
      title: trimCleanTitle(raw, 42),
      meta: session || '待审批',
      fullTitle: `${session ? `[${session}] ` : ''}${raw}`,
      quickAction: { canAccept: false, canDismiss: false },
    });
  }
  const sortedProposals = proposals.map(proposal => ({
    proposal,
    display: parseProposalDisplay(proposal),
  })).sort((a, b) => (
    (INBOX_PREVIEW_TONE_PRIORITY[a.display.cardTone] ?? 5) - (INBOX_PREVIEW_TONE_PRIORITY[b.display.cardTone] ?? 5)
    || (Number(b.proposal?.createdAt) || 0) - (Number(a.proposal?.createdAt) || 0)
  ));
  for (const { proposal, display } of sortedProposals) {
    const tone = display.cardTone === 'danger' ? 'danger'
      : display.cardTone === 'warn' ? 'warn'
        : display.cardTone === 'accent' ? 'accent'
          : 'neutral';
    const isDispatching = proposal?.status === 'dispatching';
    const isNoDispatch = !proposal?.dispatchMode || proposal.dispatchMode === 'none';
    const isSignal = SIGNAL_PROPOSAL_SOURCES.has(proposal?.source);
    const groupLabel = display.category === 'decision'
      ? '需决策'
      : display.category === 'alert'
        ? '告警与信号'
        : display.category === 'digest'
          ? '日报与简报'
          : '其他消息';
    const linkedPageId = extractProposalPageId(proposal);
    items.push({
      itemKey: inboxItemKey('proposal', proposal),
      kind: 'proposal',
      groupLabel,
      tone,
      pageId: display.category === 'digest' && linkedPageId ? linkedPageId : '',
      title: trimCleanTitle(display.title || proposal?.title || '未命名消息', 42),
      meta: compactPreviewDate(proposal?.createdAt) || display.sourceLabel || '',
      fullTitle: [display.sourceLabel, display.title || proposal?.title].filter(Boolean).join(' · '),
      quickAction: {
        canAccept: !isDispatching && isNoDispatch,
        canDismiss: !isDispatching,
        acceptLabel: isSignal ? '标为已读' : (proposal?.kind === 'finding' ? '知道了' : '批准'),
        proposalId: String(proposal?.id || ''),
      },
    });
  }
  for (const review of nightlyReviews) {
    const display = formatNightlyDisplay(review);
    items.push({
      itemKey: inboxItemKey('nightly', review),
      kind: 'nightly',
      groupLabel: '夜间复盘',
      tone: 'neutral',
      title: trimCleanTitle(display.title || review?.title || '夜间复盘', 42),
      meta: '复盘',
      fullTitle: display.title || review?.title || '夜间复盘',
      quickAction: {
        canAccept: false,
        canDismiss: !display.hasSoulDiff && Boolean(review?.date && review?.id),
        nightlyDate: String(review?.date || ''),
        nightlyId: String(review?.id || ''),
      },
    });
  }
  const cap = Number.isFinite(limit) ? Math.max(0, limit) : items.length;
  const visible = items.slice(0, cap);
  return {
    items: visible,
    total,
    remaining: Math.max(0, total - visible.length),
  };
}

const INBOX_GROUP_ORDER = ['需决策', '告警与信号', '日报与简报', '夜间复盘', '其他消息'];
const INBOX_TONE_RANK = { danger: 0, warn: 1, accent: 2, neutral: 3 };

export function groupInboxPreviewItems(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const buckets = new Map();
  for (const item of list) {
    const label = item?.groupLabel
      || (item?.kind === 'nightly' ? '夜间复盘' : (item?.kind === 'interaction' || item?.kind === 'approval' ? '需决策' : '其他消息'));
    if (!buckets.has(label)) buckets.set(label, []);
    buckets.get(label).push(item);
  }
  const orderedLabels = [
    ...INBOX_GROUP_ORDER.filter(label => buckets.has(label)),
    ...[...buckets.keys()].filter(label => !INBOX_GROUP_ORDER.includes(label)),
  ];
  return orderedLabels.map(label => {
    const entries = buckets.get(label);
    let tone = 'neutral';
    for (const entry of entries) {
      const next = entry?.tone || 'neutral';
      if ((INBOX_TONE_RANK[next] ?? 3) < (INBOX_TONE_RANK[tone] ?? 3)) tone = next;
    }
    return { label, tone, items: entries };
  });
}

export function buildOutboxPreviewItems(pages, limit = Infinity) {
  const list = Array.isArray(pages) ? [...pages] : [];
  list.sort((a, b) => {
    const ta = Date.parse(a?.updatedAt || a?.createdAt || '') || 0;
    const tb = Date.parse(b?.updatedAt || b?.createdAt || '') || 0;
    return tb - ta;
  });
  const total = list.length;
  const cap = Number.isFinite(limit) ? Math.max(0, limit) : total;
  const visible = list.slice(0, cap).map(page => {
    const ts = Date.parse(page?.updatedAt || page?.createdAt || '') || 0;
    return {
      id: String(page?.id || ''),
      title: trimCleanTitle(page?.title || page?.id || '未命名页面', 42),
      fullTitle: [page?.folder, page?.title || page?.id].filter(Boolean).join(' · '),
      folder: page?.folder || '',
      url: '/pages/' + encodeURIComponent(String(page?.id || '')),
      meta: compactPreviewDate(page?.updatedAt || page?.createdAt),
      updatedAtMs: ts,
    };
  });
  return {
    items: visible,
    total,
    remaining: Math.max(0, total - visible.length),
  };
}

export function groupOutboxPreviewItems(items, nowMs = Date.now()) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const hasFolders = list.some(item => Boolean(item?.folder));
  if (hasFolders) {
    const byFolder = new Map();
    const ungrouped = [];
    for (const item of list) {
      if (item.folder) {
        if (!byFolder.has(item.folder)) byFolder.set(item.folder, []);
        byFolder.get(item.folder).push(item);
      } else {
        ungrouped.push(item);
      }
    }
    const groups = [...byFolder.entries()].map(([label, entries]) => ({ label, items: entries }));
    if (ungrouped.length) groups.push({ label: '未归档', items: ungrouped });
    return groups;
  }
  if (list.length < 4) return [{ label: '', items: list }];
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const weekCutoff = startOfToday - 6 * 86_400_000;
  const today = [], week = [], earlier = [];
  for (const item of list) {
    const ts = Number(item?.updatedAtMs) || 0;
    if (ts >= startOfToday) today.push(item);
    else if (ts >= weekCutoff) week.push(item);
    else earlier.push(item);
  }
  const groups = [
    today.length ? { label: '今天', items: today } : null,
    week.length ? { label: '本周', items: week } : null,
    earlier.length ? { label: '更早', items: earlier } : null,
  ].filter(Boolean);
  return groups.length > 1 ? groups : [{ label: '', items: list }];
}

export function filterQuickSwitchWorkstationItems(items, query = '') {
  const list = Array.isArray(items) ? items : [];
  const raw = String(query || '').trim().toLowerCase();
  let kindFilter = '';
  let text = raw;
  const prefix = /^(in|inbox|out|outbox|doc|docs)\s*[:：]\s*(.*)$/i.exec(raw);
  if (prefix) {
    const tag = prefix[1].toLowerCase();
    kindFilter = tag.startsWith('in') ? 'inbox' : (tag.startsWith('out') ? 'outbox' : 'docs');
    text = prefix[2].trim();
  }
  const terms = text ? text.split(/\s+/).filter(Boolean) : [];
  const matched = list.filter(item => {
    if (kindFilter && item.kind !== kindFilter) return false;
    if (!terms.length) return true;
    const hay = String(item.searchText || `${item.badge || ''} ${item.title || ''} ${item.subtitle || ''}`).toLowerCase();
    return terms.every(term => hay.includes(term));
  });
  if (raw) return matched;
  const caps = { inbox: 5, outbox: 5, docs: 4 };
  const seen = { inbox: 0, outbox: 0, docs: 0 };
  return matched.filter(item => {
    const k = item.kind;
    if (!(k in caps)) return true;
    if (seen[k] >= caps[k]) return false;
    seen[k] += 1;
    return true;
  });
}

export function liveBotSessionNames(bots, liveSessions = []) {
  const names = new Set();
  for (const { bot, live } of sortWorkstationBots(bots, liveSessions)) {
    if (live && bot?.target?.session) names.add(bot.target.session);
  }
  return names;
}

export function bindWorkstation({
  host,
  token,
  enabled,
  active,
  sessions,
  openSession,
  openDrawer,
  closeDrawer,
  newSession,
  openLegacy,
  onBotsChange,
  onCollapsedChange,
  workspaceTabs = null,
  onActivateTab = null,
  onCloseTab = null,
  onCloseView = null,
  getSessionMeta = null,
}) {
  const nav = document.getElementById('workstationNav');
  const bottomNav = document.getElementById('workstationBottomNav');
  const navRoots = [nav, bottomNav].filter(Boolean);
  const queryNavItem = (selector) => {
    for (const root of navRoots) {
      const found = root.querySelector(selector);
      if (found) return found;
    }
    return null;
  };
  const queryNavAll = (selector) => navRoots.flatMap(root => [...root.querySelectorAll(selector)]);
  const botsSection = document.getElementById('botsSection');
  const botsCountBadge = document.getElementById('botsCountBadge');
  const botsToggle = document.getElementById('botsToggle'), botsList = document.getElementById('stationBots');
  const panel = el('section', null, 'station-panel'); panel.hidden = true;
  panel.setAttribute('aria-labelledby', 'stationTitle');
  panel.innerHTML = '<div class="station-inner"><header class="station-heading"><div class="ws-heading-main"><button class="ws-native-sidebar-toggle" type="button" aria-label="切换左边栏" title="切换左边栏" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><rect class="sidebar-toggle-pane" x="4.5" y="5.5" width="4.5" height="13" rx="1.2"/><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9.5 4.5v15"/></svg></button><button class="recent-title-trigger ws-title-trigger" data-ws-title-trigger type="button" aria-haspopup="menu" aria-expanded="false" aria-label="切换已打开标签" data-has-recent="0"><h2 id="stationTitle" tabindex="-1"></h2><span class="recent-title-caret" aria-hidden="true">▾</span></button><div class="ws-topbar-tabs" data-head-tabs hidden></div><span class="ws-native-head-meta" data-head-meta hidden></span></div><div class="recent-tabs ws-workspace-tabs" data-workspace-tabs role="tablist" aria-label="已打开标签" hidden></div><div class="station-actions" data-tools></div><div class="recent-dropdown ws-tabs-dropdown" data-ws-tabs-dropdown role="menu" aria-label="已打开标签" hidden></div></header><p class="station-error" role="status" hidden></p><div data-body></div></div>';
  host.append(panel);
  const headingMain = panel.querySelector('.ws-heading-main');
  const heading = panel.querySelector('h2');
  const wsTitleTrigger = panel.querySelector('[data-ws-title-trigger]');
  const wsTabsHost = panel.querySelector('[data-workspace-tabs]');
  const wsTabsDropdown = panel.querySelector('[data-ws-tabs-dropdown]');
  const headTabs = panel.querySelector('[data-head-tabs]'), headMeta = panel.querySelector('[data-head-meta]'), nativeSidebarBtn = panel.querySelector('.ws-native-sidebar-toggle'), tools = panel.querySelector('[data-tools]'), body = panel.querySelector('[data-body]'), error = panel.querySelector('[role=status]');
  let activeOverflow = null;
  function closeActiveOverflowMenu({ restoreFocus = false } = {}) {
    if (!activeOverflow) return false;
    const { menu, btn } = activeOverflow;
    activeOverflow = null;
    if (menu) menu.hidden = true;
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      if (restoreFocus) btn.focus({ preventScroll: true });
    }
    return true;
  }
  function closeWsTabsDropdown({ restoreFocus = false } = {}) {
    if (!wsTabsDropdown || wsTabsDropdown.hidden) return false;
    wsTabsDropdown.hidden = true;
    wsTitleTrigger?.setAttribute('aria-expanded', 'false');
    if (restoreFocus) wsTitleTrigger?.focus({ preventScroll: true });
    return true;
  }
  function currentWorkspaceTabId() {
    return routeToWorkspaceTab(route)?.id || '';
  }
  function syncWorkspaceTabs() {
    if (!workspaceTabs || !wsTabsHost) return;
    const tabs = workspaceTabs.getTabs();
    const activeTabId = currentWorkspaceTabId();
    const hasTabs = tabs.length > 0;
    headingMain?.classList.toggle('has-recent-tabs', hasTabs);
    panel.querySelector('.station-heading')?.classList.toggle('has-recent-tabs', hasTabs);
    if (wsTitleTrigger) {
      wsTitleTrigger.dataset.hasRecent = tabs.length > 0 ? '1' : '0';
      const caret = wsTitleTrigger.querySelector('.recent-title-caret');
      if (caret) caret.textContent = tabs.length > 0 ? `${tabs.length} ▾` : '▾';
    }
    renderWorkspaceTabStrip(wsTabsHost, tabs, {
      activeTabId,
      getSessionMeta,
      onSelect: (tab) => {
        closeWsTabsDropdown();
        closeActiveOverflowMenu();
        onActivateTab?.(tab);
      },
      onClose: (tab) => {
        closeActiveOverflowMenu();
        onCloseTab?.(tab);
      },
    });
    if (wsTabsDropdown && !wsTabsDropdown.hidden) {
      renderWorkspaceDropdownMenu(wsTabsDropdown, tabs, {
        activeTabId,
        getSessionMeta,
        onSelect: (tab) => {
          closeWsTabsDropdown();
          onActivateTab?.(tab);
        },
        onClose: (tab) => {
          onCloseTab?.(tab);
        },
      });
    }
  }
  function recordCurrentRouteTab(nextRoute = route, opts = {}) {
    if (!workspaceTabs || !nextRoute) return;
    const tab = routeToWorkspaceTab(nextRoute);
    if (!tab) return;
    if (nextRoute.view === 'docs' && nextRoute.bbId) {
      const bb = docsBlackboards.find(item => item.id === nextRoute.bbId);
      if (bb?.name) tab.title = `Docs · ${trimCleanTitle(bb.name, 26)}`;
    }
    workspaceTabs.open(tab, opts);
  }
  function createTopbarOverflowMenu(items = []) {
    const valid = items.filter(Boolean);
    const wrap = el('div', null, 'ws-topbar-more-wrap');
    const btn = el('button', '⋯', 'ws-topbar-btn ws-topbar-more');
    btn.type = 'button';
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', '更多操作');
    btn.title = '更多操作';
    const menu = el('div', null, 'ws-topbar-overflow-menu');
    menu.setAttribute('role', 'menu');
    menu.hidden = true;
    for (const item of valid) {
      if (item.href) {
        const link = el('a', item.label, `ws-topbar-menu-item${item.danger ? ' is-danger' : ''}`);
        link.setAttribute('role', 'menuitem');
        link.href = item.href;
        if (item.target) link.target = item.target;
        if (item.rel) link.rel = item.rel;
        if (item.title) link.title = item.title;
        link.addEventListener('click', () => closeActiveOverflowMenu());
        menu.append(link);
      } else {
        const actionBtn = el('button', item.label, `ws-topbar-menu-item${item.danger ? ' is-danger' : ''}`);
        actionBtn.type = 'button';
        actionBtn.setAttribute('role', 'menuitem');
        if (item.title) actionBtn.title = item.title;
        actionBtn.addEventListener('click', () => {
          closeActiveOverflowMenu();
          void item.action?.(actionBtn);
        });
        menu.append(actionBtn);
      }
    }
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      closeWsTabsDropdown();
      const willOpen = menu.hidden;
      closeActiveOverflowMenu();
      if (willOpen) {
        menu.hidden = false;
        btn.setAttribute('aria-expanded', 'true');
        activeOverflow = { menu, btn };
      }
    });
    wrap.append(btn, menu);
    return wrap;
  }
  wsTitleTrigger?.addEventListener('click', (event) => {
    if (!workspaceTabs || !wsTabsDropdown || wsTitleTrigger.dataset.hasRecent !== '1') return;
    event.stopPropagation();
    closeActiveOverflowMenu();
    if (!wsTabsDropdown.hidden) {
      closeWsTabsDropdown();
      return;
    }
    const tabs = workspaceTabs.getTabs();
    renderWorkspaceDropdownMenu(wsTabsDropdown, tabs, {
      activeTabId: currentWorkspaceTabId(),
      getSessionMeta,
      onSelect: (tab) => {
        closeWsTabsDropdown();
        onActivateTab?.(tab);
      },
      onClose: (tab) => {
        onCloseTab?.(tab);
      },
    });
    if (tabs.length) {
      wsTabsDropdown.hidden = false;
      wsTitleTrigger.setAttribute('aria-expanded', 'true');
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (wsTabsDropdown && !wsTabsDropdown.hidden) {
      if (!wsTabsDropdown.contains(event.target) && !wsTitleTrigger?.contains(event.target)) {
        closeWsTabsDropdown();
      }
    }
    if (activeOverflow) {
      const { menu, btn } = activeOverflow;
      if (!menu?.contains(event.target) && !btn?.contains(event.target)) {
        closeActiveOverflowMenu();
      }
    }
  });
  if (workspaceTabs) {
    workspaceTabs.subscribe(() => {
      if (route) syncWorkspaceTabs();
    });
  }
  nativeSidebarBtn?.addEventListener('click', () => {
    const drawerBtn = document.getElementById('drawerButton');
    if (drawerBtn) { drawerBtn.click(); return; }
    const isMobile = window.matchMedia('(max-width: 720px), (max-width: 932px) and (orientation: landscape)').matches;
    if (isMobile) {
      const menuBtn = document.getElementById('menuButton');
      if (menuBtn) { menuBtn.click(); return; }
      openDrawer?.();
      return;
    }
    const toggleBtn = document.getElementById('sidebarToggleButton');
    if (toggleBtn) { toggleBtn.click(); return; }
    openDrawer?.();
  });
  let tasks = [], bots = [], inboxPreviewData = null, outboxPreviewPages = null, docsBlackboards = [], driveFileCount = 0, driveClipboardCount = 0, sidebarSearchQuery = '', authenticated = '', timer, generation = 0, lastBotLiveSignature = '', lastBotSessionsKey = '', lastCollapsedSignature = '';
  let route = null, opener = null, revision = 0, inflight, loaded = false, pendingRead = 0, cleanupCurrentView = null, activeInboxHandle = null, activePageHandle = null, activePagesHandle = null;
  const pageDetailCache = new Map();
  const MAX_PAGE_CACHE = 30;
  function cachePageDetail(page) {
    if (!page?.id) return;
    pageDetailCache.delete(page.id);
    pageDetailCache.set(page.id, page);
    while (pageDetailCache.size > MAX_PAGE_CACHE) {
      const oldest = pageDetailCache.keys().next().value;
      pageDetailCache.delete(oldest);
    }
  }
  let sidebarToastNode = null, sidebarToastTimer = null;
  function showSidebarToast(message, { undoLabel = '', onUndo = null, actionLabel = '', onAction = null, linkLabel = '', linkHref = '', linkExternal = true, timeoutMs = 6000, isError = false } = {}) {
    if (!sidebarToastNode) {
      sidebarToastNode = el('div', null, 'ws-sidebar-toast');
      sidebarToastNode.setAttribute('role', 'status');
      sidebarToastNode.hidden = true;
      document.body.append(sidebarToastNode);
    }
    clearTimeout(sidebarToastTimer);
    sidebarToastNode.replaceChildren();
    if (!message) { sidebarToastNode.hidden = true; return; }
    sidebarToastNode.className = `ws-sidebar-toast${isError ? ' is-error' : ''}`;
    sidebarToastNode.append(el('span', message));
    if (actionLabel && typeof onAction === 'function') {
      const actBtn = el('button', actionLabel, 'ws-sidebar-toast-undo');
      actBtn.type = 'button';
      actBtn.onclick = () => {
        clearTimeout(sidebarToastTimer);
        if (sidebarToastNode) sidebarToastNode.hidden = true;
        onAction();
      };
      sidebarToastNode.append(actBtn);
    }
    if (linkLabel && linkHref) {
      const a = el('a', linkLabel, 'ws-sidebar-toast-undo');
      a.href = linkHref;
      if (linkExternal) {
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      }
      a.onclick = () => {
        clearTimeout(sidebarToastTimer);
        if (sidebarToastNode) sidebarToastNode.hidden = true;
      };
      sidebarToastNode.append(a);
    }
    if (undoLabel && typeof onUndo === 'function') {
      const undoBtn = el('button', undoLabel, 'ws-sidebar-toast-undo');
      undoBtn.type = 'button';
      undoBtn.onclick = async () => {
        if (undoBtn.disabled) return;
        undoBtn.disabled = true;
        clearTimeout(sidebarToastTimer);
        try {
          await onUndo();
          showSidebarToast(`已撤回`, {});
        } catch (err) {
          showSidebarToast(err?.message || '撤回失败', { isError: true });
        }
      };
      sidebarToastNode.append(undoBtn);
    }
    sidebarToastNode.hidden = false;
    sidebarToastTimer = setTimeout(() => {
      if (sidebarToastNode) sidebarToastNode.hidden = true;
    }, timeoutMs);
  }
  function promptExternalLink(rawUrl) {
    const parsed = parseExternalHttpUrl(rawUrl);
    if (!parsed) return false;
    const shortUrl = parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname.slice(0, 48));
    showSidebarToast(`打开外部链接：${shortUrl}`, {
      linkLabel: '新标签打开 ↗',
      linkHref: parsed.href,
      linkExternal: true,
      timeoutMs: 12000,
    });
    return true;
  }
  function disposeCurrentView() {
    activeInboxHandle = null;
    activePageHandle = null;
    activePagesHandle = null;
    const fn = cleanupCurrentView;
    cleanupCurrentView = null;
    if (typeof fn === 'function') {
      try { fn(); } catch { /* Ignore view cleanup errors. */ }
    }
  }
  const expanded = new Set(), inerted = new Set();
  const legacy = new URLSearchParams(location.search).get('workstation') === 'legacy';
  const collapsedDock = document.getElementById('stationCollapsedDock');
  const inboxButton = document.getElementById('inboxButton');
  const inboxCountBadge = document.getElementById('inboxCountBadge');
  const inboxPreviewToggle = document.getElementById('inboxPreviewToggle');
  const inboxPreviewList = document.getElementById('stationInboxPreview');
  const pagesButton = document.getElementById('pagesButton');
  const pagesCountBadge = document.getElementById('pagesCountBadge');
  const pagesPreviewToggle = document.getElementById('pagesPreviewToggle');
  const pagesPreviewList = document.getElementById('stationPagesPreview');
  const bindBotButton = document.getElementById('bindBotButton');
  const driveButton = document.getElementById('driveButton');
  const driveCountBadge = document.getElementById('driveCountBadge');
  const drivePreviewToggle = document.getElementById('drivePreviewToggle');
  const drivePreviewList = document.getElementById('stationDrivePreview');
  const stationInboxBadge = document.getElementById('stationInboxBadge');
  const workstationGroup = document.getElementById('workstationGroup') || nav.querySelector('.station-group');
  const showWorkstationToggle = document.getElementById('showWorkstationToggle');
  const automationButton = document.getElementById('alwaysOnButton');
  const showWorkstationStorageKey = 'codeck-show-workstation';
  const botsCollapsedStorageKey = 'codeck-bots-collapsed';
  const inboxPreviewOpenStorageKey = 'codeck-inbox-preview-open';
  const inboxExpandedGroupsStorageKey = 'codeck-inbox-expanded-groups-v1';
  const outboxPreviewOpenStorageKey = 'codeck-outbox-preview-open';
  const outboxExpandedGroupsStorageKey = 'codeck-outbox-expanded-groups-v1';
  const outboxCollapsedGroupsStorageKey = 'codeck-outbox-collapsed-groups-v1';
  const drivePreviewOpenStorageKey = 'codeck-drive-preview-open';
  function loadStringSet(storageKey) {
    try {
      const raw = JSON.parse(localStorage.getItem(storageKey) || '[]');
      if (!Array.isArray(raw)) return new Set();
      return new Set(raw.filter(k => typeof k === 'string' && k.trim()));
    } catch {
      return new Set();
    }
  }
  function saveStringSet(storageKey, set) {
    try {
      if (set.size) localStorage.setItem(storageKey, JSON.stringify([...set]));
      else localStorage.removeItem(storageKey);
    } catch {}
  }
  const expandedInboxGroups = loadStringSet(inboxExpandedGroupsStorageKey);
  const expandedOutboxGroups = loadStringSet(outboxExpandedGroupsStorageKey);
  const collapsedOutboxGroups = loadStringSet(outboxCollapsedGroupsStorageKey);
  const saveExpandedInboxGroups = () => saveStringSet(inboxExpandedGroupsStorageKey, expandedInboxGroups);
  const saveExpandedOutboxGroups = () => saveStringSet(outboxExpandedGroupsStorageKey, expandedOutboxGroups);
  const saveCollapsedOutboxGroups = () => saveStringSet(outboxCollapsedGroupsStorageKey, collapsedOutboxGroups);
  const collapsedBotsStorageKey = 'codeck-collapsed-bots';
  const collapsedNavItemsStorageKey = 'codeck-collapsed-nav-items';
  const NAV_ITEMS = [
    { key: 'bots', label: 'Bots', button: () => botsToggle, icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="7" width="16" height="12" rx="3"/><path d="M9 12h.01M15 12h.01M12 7V4M9 16h6"/></svg>' },
    { key: 'inbox', label: 'Inbox', button: () => inboxButton, icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 13V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7m-16 0h5l1.5 2h3L15 13h5m-16 0v5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5"/></svg>' },
    { key: 'pages', label: 'Outbox', button: () => pagesButton, icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 13v5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5m-16 0h5l1.5 2h3L15 13h5M12 11V4m0 0-3 3m3-3 3 3"/></svg>' },
    { key: 'drive', label: 'Drive', button: () => driveButton, icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3 13h18M7 16h.01M10.5 16h.01"/></svg>' },
  ];
  const VALID_NAV_KEYS = new Set(NAV_ITEMS.map(item => item.key));
  const navCounts = { inbox: 0, pages: 0, drive: 0, bots: 0 };
  function loadCollapsedNavItems() {
    try {
      const raw = JSON.parse(localStorage.getItem(collapsedNavItemsStorageKey) || '[]');
      if (!Array.isArray(raw)) return new Set();
      return new Set(raw.filter(key => VALID_NAV_KEYS.has(key)));
    } catch {
      return new Set();
    }
  }
  const collapsedNavItems = loadCollapsedNavItems();
  function saveCollapsedNavItems() {
    try {
      if (collapsedNavItems.size) localStorage.setItem(collapsedNavItemsStorageKey, JSON.stringify([...collapsedNavItems]));
      else localStorage.removeItem(collapsedNavItemsStorageKey);
    } catch {}
  }
  function syncEmptyNavState() {
    const activeOwner = Boolean(authenticated && !legacy);
    const hasTopNavRow = NAV_ITEMS.some(item => nav.querySelector(`[data-nav-item="${item.key}"]`) && !collapsedNavItems.has(item.key));
    const hasGroup = Boolean(workstationGroup && !workstationGroup.hidden);
    nav.classList.toggle('is-empty', activeOwner && !hasTopNavRow && !hasGroup);
    if (bottomNav) {
      const hasBottomRow = NAV_ITEMS.some(item => bottomNav.querySelector(`[data-nav-item="${item.key}"]`) && !collapsedNavItems.has(item.key));
      bottomNav.classList.toggle('is-empty', activeOwner && !hasBottomRow);
    }
  }
  function buildCollapsedState() {
    const activeOwner = Boolean(authenticated && !legacy);
    if (!activeOwner) return { signature: '', navItems: [], bots: [] };
    const currentTarget = typeof active === 'function' ? active()?.target : null;
    const liveSessions = typeof sessions === 'function' ? (sessions() || []) : [];
    const ordered = sortWorkstationBots(bots, liveSessions);
    const ownerBotId = route?.view === 'bot' ? route.id
      : (route?.view === 'detail' ? tasks.find(item => item.id === route.id)?.botId : '');
    const navItems = [];
    for (const item of NAV_ITEMS) {
      if (!collapsedNavItems.has(item.key)) continue;
      const count = navCounts[item.key] || 0;
      const isBotsActive = item.key === 'bots' && (
        Boolean(ownerBotId)
        || route?.view === 'bind'
        || Boolean(currentTarget && bots.some(bot => bot?.target && sameWorkstationTarget(bot.target, currentTarget)))
      );
      const isActive = item.key === 'bots'
        ? isBotsActive
        : (item.key === 'inbox'
          ? (route?.view === 'inbox' || route?.view === 'inbox-item')
          : (item.key === 'pages'
            ? (route?.view === 'pages' || route?.view === 'page-item')
            : (item.key === 'drive'
              ? (route?.view === 'drive' || route?.view === 'docs')
              : route?.view === item.key)));
      let alertStatus = '';
      if (item.key === 'inbox' && count > 0) alertStatus = 'problem';
      else if (item.key === 'bots') {
        for (const entry of ordered) {
          if (!entry.live) continue;
          if (entry.presence.tone === 'intervention' || entry.presence.tone === 'problem') { alertStatus = 'problem'; break; }
          if (entry.presence.tone === 'working' || entry.presence.tone === 'background') alertStatus = 'working';
        }
      }
      navItems.push({
        key: item.key,
        label: item.label,
        icon: item.icon,
        count,
        isAlert: item.key === 'inbox' && count > 0,
        alertStatus,
        active: Boolean(isActive),
      });
    }
    const collapsedBots = [];
    if (!collapsedNavItems.has('bots')) {
      for (const { bot, live, presence } of ordered) {
        if (!collapsedBotIds.has(bot.id)) continue;
        const isActive = Boolean(
          (currentTarget && bot?.target && sameWorkstationTarget(bot.target, currentTarget))
          || ownerBotId === bot.id,
        );
        collapsedBots.push({
          id: bot.id,
          name: bot.name,
          roleLabel: BOT_ROLE_LABELS[bot.role] || '',
          live,
          tone: presence.tone,
          status: presence.state,
          label: live ? presence.label : '离线',
          session: bot.target?.session || '',
          active: isActive,
        });
      }
    }
    const signature = [
      navItems.map(i => `${i.key}:${i.count}:${i.alertStatus}:${i.active ? 1 : 0}`).join(','),
      collapsedBots.map(b => `${b.id}:${b.name}:${b.live ? 1 : 0}:${b.tone}:${b.active ? 1 : 0}`).join(','),
    ].join('|');
    return { signature, navItems, bots: collapsedBots };
  }
  function notifyCollapsedChange() {
    const next = buildCollapsedState();
    if (next.signature === lastCollapsedSignature) return;
    lastCollapsedSignature = next.signature;
    if (typeof onCollapsedChange === 'function') queueMicrotask(() => onCollapsedChange(next));
  }
  function renderCollapsedDock() {
    if (collapsedDock) {
      collapsedDock.hidden = true;
      collapsedDock.replaceChildren();
    }
    syncEmptyNavState();
    syncNavigation();
    notifyCollapsedChange();
  }
  function syncCollapsedNav() {
    const activeOwner = Boolean(authenticated && !legacy);
    for (const item of NAV_ITEMS) {
      const container = queryNavItem(`[data-nav-item="${item.key}"]`);
      const hidden = !activeOwner || collapsedNavItems.has(item.key);
      if (container) container.hidden = hidden;
      const btn = item.button();
      if (btn && item.key !== 'bots') btn.hidden = !authenticated;
    }
    renderInboxPreview();
    renderOutboxPreview();
    renderDrivePreview();
    renderCollapsedDock();
  }
  function focusCollapsedRootOr(selector) {
    queueMicrotask(() => {
      const drawer = document.querySelector('[data-collapsed-drawer="root"]');
      if (drawer?.open && selector) {
        const target = drawer.querySelector(selector);
        if (target) { target.focus({ preventScroll: true }); return; }
      }
      drawer?.querySelector('.session-collapsed-summary')?.focus({ preventScroll: true });
    });
  }
  for (const collapseBtn of queryNavAll('[data-collapse-nav]')) {
    collapseBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const key = collapseBtn.dataset.collapseNav;
      if (!VALID_NAV_KEYS.has(key)) return;
      collapsedNavItems.add(key);
      saveCollapsedNavItems();
      syncCollapsedNav();
      focusCollapsedRootOr(`[data-open-collapsed-nav="${CSS.escape(key)}"]`);
    });
  }
  function isPreviewOpen(storageKey) {
    try { return localStorage.getItem(storageKey) === '1'; } catch { return false; }
  }
  function setPreviewOpen(storageKey, open) {
    try {
      if (open) localStorage.setItem(storageKey, '1');
      else localStorage.removeItem(storageKey);
    } catch {}
  }
  function openInboxItemDirect(itemKey, title, trigger = null) {
    if (route?.view === 'inbox-item' && route.itemKey === itemKey) {
      recordCurrentRouteTab(route);
      closeDrawer?.();
      return;
    }
    if (route?.view === 'inbox-item' && activeInboxHandle?.focusItem) {
      route = { view: 'inbox-item', itemKey, title: title || 'Inbox' };
      if (history.state?.stationKey === pageKey) {
        history.replaceState({ ...history.state, stationRoute: route }, '');
      }
      recordCurrentRouteTab(route);
      activeInboxHandle.focusItem(itemKey);
      syncNavigation();
      syncWorkspaceTabs();
      closeDrawer?.();
      return;
    }
    const replace = route?.view === 'inbox-item' || route?.view === 'page-item';
    navigate({ view: 'inbox-item', itemKey, title: title || 'Inbox' }, trigger, replace);
  }
  function openPageItemDirect(pageId, title, trigger = null, meta = {}) {
    const inboxProposalId = String(meta?.inboxProposalId || '');
    const inboxKey = String(meta?.inboxItemKey || '');
    const hash = String(meta?.hash || '');
    const nextRoute = {
      view: 'page-item',
      id: pageId,
      title: title || pageId,
      ...(inboxProposalId ? { inboxProposalId } : {}),
      ...(inboxKey ? { inboxItemKey: inboxKey } : {}),
      ...(hash ? { hash } : {}),
    };
    if (route?.view === 'page-item' && route.id === pageId) {
      if ((route.inboxProposalId || '') !== inboxProposalId || (route.inboxItemKey || '') !== inboxKey) {
        route = nextRoute;
        if (history.state?.stationKey === pageKey) {
          history.replaceState({ ...history.state, stationRoute: route }, '');
        }
        recordCurrentRouteTab(route);
        activePageHandle?.refreshTopbar?.();
        syncNavigation();
      } else {
        recordCurrentRouteTab(route);
      }
      if (hash) activePageHandle?.scrollToHash?.(hash);
      closeDrawer?.();
      return;
    }
    if (route?.view === 'page-item' && activePageHandle?.openPage) {
      const current = revision;
      route = nextRoute;
      if (history.state?.stationKey === pageKey) {
        history.replaceState({ ...history.state, stationRoute: route }, '');
      }
      recordCurrentRouteTab(route);
      syncNavigation();
      syncWorkspaceTabs();
      void activePageHandle.openPage(pageId, title, hash).catch(err => showPageLoadError(err, current));
      closeDrawer?.();
      return;
    }
    const replace = route?.view === 'inbox-item' || route?.view === 'page-item';
    navigate(nextRoute, trigger, replace);
  }
  async function runSidebarQuickTriage(item, mode, triggerBtn) {
    const qa = item?.quickAction;
    if (!qa) return;
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      if (item.kind === 'proposal' && qa.proposalId) {
        const endpoint = mode === 'accept'
          ? `/api/workstation/proposals/${encodeURIComponent(qa.proposalId)}/accept`
          : `/api/workstation/proposals/${encodeURIComponent(qa.proposalId)}/dismiss`;
        await request(endpoint, 'POST', {});
        await refreshInboxCounts();
        if (route?.view === 'inbox-item' && activeInboxHandle?.refresh) {
          void activeInboxHandle.refresh().catch(() => {});
        }
        showSidebarToast(`${mode === 'accept' ? '已处理' : '已忽略'}「${item.title}」`, {
          undoLabel: '撤回',
          onUndo: async () => {
            await request(`/api/workstation/proposals/${encodeURIComponent(qa.proposalId)}/reopen`, 'POST', {});
            await refreshInboxCounts();
            if (route?.view === 'inbox-item' && activeInboxHandle?.refresh) {
              void activeInboxHandle.refresh().catch(() => {});
            }
          },
        });
      } else if (item.kind === 'nightly' && mode === 'dismiss' && qa.nightlyDate && qa.nightlyId) {
        await request(`/api/nightly-reviews/${encodeURIComponent(qa.nightlyDate)}/decisions`, 'POST', {
          id: qa.nightlyId,
          status: 'rejected',
        });
        await refreshInboxCounts();
        if (route?.view === 'inbox-item' && activeInboxHandle?.refresh) {
          void activeInboxHandle.refresh().catch(() => {});
        }
        showSidebarToast(`已忽略复盘「${item.title}」`);
      }
    } catch (err) {
      showSidebarToast(err?.message || '操作失败', { isError: true });
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }
  async function runSidebarQuickDeletePage(item, triggerBtn) {
    if (!item?.id) return;
    if (!window.confirm(`确认永久删除页面「${item.title}」？此操作不可恢复。`)) return;
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      await request('/api/pages/' + encodeURIComponent(item.id), 'DELETE');
      pageDetailCache.delete(item.id);
      const currentList = Array.isArray(outboxPreviewPages) ? outboxPreviewPages : [];
      const oldIdx = currentList.findIndex(p => p.id === item.id);
      const remaining = currentList.filter(p => p.id !== item.id);
      updatePagesBadge(remaining.length, remaining);
      activePagesHandle?.removePage?.(item.id);
      const wasActivePage = route?.view === 'page-item' && route.id === item.id;
      const nextTab = workspaceTabs?.close(`page:${item.id}`, currentWorkspaceTabId()) || null;
      if (wasActivePage) {
        if (nextTab && onActivateTab) {
          onActivateTab(nextTab);
        } else if (remaining.length) {
          const next = remaining[Math.min(Math.max(oldIdx, 0), remaining.length - 1)];
          openPageItemDirect(next.id, next.title || next.id);
        } else {
          await close();
        }
      } else {
        syncWorkspaceTabs();
      }
      showSidebarToast(`已删除「${item.title}」`);
    } catch (err) {
      showSidebarToast(err?.message || '删除页面失败', { isError: true });
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }
  function matchesSidebarSearch(item) {
    if (!sidebarSearchQuery) return true;
    const hay = `${item.title || ''} ${item.fullTitle || ''} ${item.folder || ''} ${item.meta || ''}`.toLowerCase();
    return hay.includes(sidebarSearchQuery);
  }
  function renderInboxPreview() {
    if (!inboxPreviewList || !inboxPreviewToggle) return;
    const activeOwner = Boolean(authenticated && !legacy && !collapsedNavItems.has('inbox'));
    const allBuilt = buildInboxPreviewItems(inboxPreviewData);
    const searching = Boolean(sidebarSearchQuery);
    const items = searching ? allBuilt.items.filter(matchesSidebarSearch) : allBuilt.items;
    const open = activeOwner && (isPreviewOpen(inboxPreviewOpenStorageKey) || (searching && items.length > 0));
    inboxPreviewToggle.setAttribute('aria-expanded', String(open));
    const toggleLabel = open ? '收起 Inbox 预览' : '展开 Inbox 预览';
    inboxPreviewToggle.setAttribute('aria-label', toggleLabel);
    inboxPreviewToggle.title = toggleLabel;
    inboxPreviewList.hidden = !open;
    if (!open) {
      inboxPreviewList.replaceChildren();
      return;
    }
    const { total, remaining } = allBuilt;
    const nodes = [];
    if (!items.length) {
      nodes.push(el('p', searching ? '没有匹配的待处理' : (inboxPreviewData ? '暂无待处理' : '正在读取…'), 'station-preview-empty'));
    } else {
      const buildInboxRow = (item) => {
        const qa = item.quickAction || {};
        const hasQuick = Boolean(qa.canAccept || qa.canDismiss);
        const wrap = el('div', null, `station-preview-item${hasQuick ? ' has-quick' : ''}`);
        const row = el('button', null, 'station-preview-row');
        row.type = 'button';
        row.dataset.inboxItemKey = item.itemKey;
        row.title = item.fullTitle || item.title;
        if ((route?.view === 'inbox-item' && route.itemKey === item.itemKey)
          || (route?.view === 'page-item' && route.inboxItemKey === item.itemKey)) {
          row.setAttribute('aria-current', 'page');
        }
        const dot = el('span', '', `station-preview-dot is-${item.tone}`);
        dot.setAttribute('aria-hidden', 'true');
        row.append(dot, el('span', item.title, 'station-preview-title'));
        if (item.meta) row.append(el('span', item.meta, 'station-preview-meta'));
        row.onclick = (event) => {
          if (item.pageId) {
            if (event.metaKey || event.ctrlKey) {
              window.open('/pages/' + encodeURIComponent(item.pageId), '_blank', 'noopener');
              return;
            }
            openPageItemDirect(item.pageId, item.title, row, {
              inboxProposalId: qa.proposalId || '',
              inboxItemKey: item.itemKey,
            });
            return;
          }
          openInboxItemDirect(item.itemKey, item.title, row);
        };
        wrap.append(row);
        if (hasQuick) {
          const quick = el('div', null, 'station-preview-quick');
          if (qa.canAccept) {
            const okBtn = el('button', '✓', 'station-preview-quick-btn is-accept');
            okBtn.type = 'button';
            okBtn.title = qa.acceptLabel || '批准 / 标为已读';
            okBtn.setAttribute('aria-label', `${qa.acceptLabel || '批准'} ${item.title}`);
            okBtn.dataset.quickAccept = item.itemKey;
            okBtn.onclick = (event) => {
              event.stopPropagation();
              void runSidebarQuickTriage(item, 'accept', okBtn);
            };
            quick.append(okBtn);
          }
          if (qa.canDismiss) {
            const dismissBtn = el('button', '×', 'station-preview-quick-btn is-dismiss');
            dismissBtn.type = 'button';
            dismissBtn.title = '忽略';
            dismissBtn.setAttribute('aria-label', `忽略 ${item.title}`);
            dismissBtn.dataset.quickDismiss = item.itemKey;
            dismissBtn.onclick = (event) => {
              event.stopPropagation();
              void runSidebarQuickTriage(item, 'dismiss', dismissBtn);
            };
            quick.append(dismissBtn);
          }
          wrap.append(quick);
        }
        return wrap;
      };
      const groups = searching ? [{ label: '', tone: 'neutral', items }] : groupInboxPreviewItems(items);
      for (const group of groups) {
        if (!group.label) {
          for (const item of group.items) nodes.push(buildInboxRow(item));
          continue;
        }
        const details = el('details', null, 'station-preview-group');
        details.dataset.inboxGroup = group.label;
        const hasActive = (route?.view === 'inbox-item' && group.items.some(item => item.itemKey === route.itemKey))
          || (route?.view === 'page-item' && Boolean(route.inboxItemKey) && group.items.some(item => item.itemKey === route.inboxItemKey));
        if (hasActive) details.classList.add('contains-active');
        details.open = expandedInboxGroups.has(group.label);
        const summary = el('summary', null, 'station-preview-group-summary');
        const chev = el('span', '', 'station-chevron');
        chev.setAttribute('aria-hidden', 'true');
        summary.append(chev);
        if (group.tone === 'danger' || group.tone === 'warn') {
          const gdot = el('span', '', `station-preview-dot is-${group.tone}`);
          gdot.setAttribute('aria-hidden', 'true');
          summary.append(gdot);
        }
        summary.append(
          el('span', group.label, 'station-preview-group-title'),
          el('span', String(group.items.length), 'station-preview-group-count'),
        );
        const listWrap = el('div', null, 'station-preview-group-items');
        for (const item of group.items) listWrap.append(buildInboxRow(item));
        details.addEventListener('toggle', () => {
          if (details.open) expandedInboxGroups.add(group.label);
          else expandedInboxGroups.delete(group.label);
          saveExpandedInboxGroups();
        });
        details.append(summary, listWrap);
        nodes.push(details);
      }
      if (!searching && remaining > 0) {
        const more = el('button', `还有 ${remaining} 条 · 查看全部 ›`, 'station-preview-row station-preview-more');
        more.type = 'button';
        more.title = `打开 Inbox 查看全部 ${total} 条待办`;
        more.onclick = () => {
          if (route?.view !== 'inbox') navigate({ view: 'inbox' }, more);
          else closeDrawer?.();
        };
        nodes.push(more);
      }
    }
    inboxPreviewList.replaceChildren(...nodes);
  }
  function renderOutboxPreview() {
    if (!pagesPreviewList || !pagesPreviewToggle) return;
    const activeOwner = Boolean(authenticated && !legacy && !collapsedNavItems.has('pages'));
    const allBuilt = buildOutboxPreviewItems(outboxPreviewPages);
    const searching = Boolean(sidebarSearchQuery);
    const items = searching ? allBuilt.items.filter(matchesSidebarSearch) : allBuilt.items;
    const open = activeOwner && (isPreviewOpen(outboxPreviewOpenStorageKey) || (searching && items.length > 0));
    pagesPreviewToggle.setAttribute('aria-expanded', String(open));
    const toggleLabel = open ? '收起 Outbox 预览' : '展开 Outbox 预览';
    pagesPreviewToggle.setAttribute('aria-label', toggleLabel);
    pagesPreviewToggle.title = toggleLabel;
    pagesPreviewList.hidden = !open;
    if (!open) {
      pagesPreviewList.replaceChildren();
      return;
    }
    const { total, remaining } = allBuilt;
    const nodes = [];
    if (!items.length) {
      nodes.push(el('p', searching ? '没有匹配的页面' : (outboxPreviewPages ? '暂无已发布页面' : '正在读取…'), 'station-preview-empty'));
    } else {
      const buildOutboxRow = (item) => {
        const wrap = el('div', null, 'station-preview-item has-quick');
        const row = el('button', null, 'station-preview-row');
        row.type = 'button';
        row.dataset.pageItemId = item.id;
        row.title = item.fullTitle || item.title;
        if (route?.view === 'page-item' && route.id === item.id) {
          row.setAttribute('aria-current', 'page');
        }
        const dot = el('span', '', 'station-preview-dot is-neutral');
        dot.setAttribute('aria-hidden', 'true');
        row.append(dot, el('span', item.title, 'station-preview-title'));
        if (item.meta) row.append(el('span', item.meta, 'station-preview-meta'));
        row.onclick = (event) => {
          if (event.metaKey || event.ctrlKey) {
            window.open(item.url, '_blank', 'noopener');
            return;
          }
          openPageItemDirect(item.id, item.title, row);
        };
        const quick = el('div', null, 'station-preview-quick');
        const delBtn = el('button', '×', 'station-preview-quick-btn is-danger');
        delBtn.type = 'button';
        delBtn.title = '删除页面';
        delBtn.setAttribute('aria-label', `删除页面 ${item.title}`);
        delBtn.dataset.quickDeletePage = item.id;
        delBtn.onclick = (event) => {
          event.stopPropagation();
          void runSidebarQuickDeletePage(item, delBtn);
        };
        quick.append(delBtn);
        wrap.append(row, quick);
        return wrap;
      };
      const groups = searching ? [{ label: '', items }] : groupOutboxPreviewItems(items);
      for (const group of groups) {
        if (!group.label) {
          for (const item of group.items) nodes.push(buildOutboxRow(item));
          continue;
        }
        const details = el('details', null, 'station-preview-group');
        details.dataset.outboxGroup = group.label;
        const hasActive = route?.view === 'page-item' && group.items.some(item => item.id === route.id);
        if (hasActive) details.classList.add('contains-active');
        details.open = expandedOutboxGroups.has(group.label);
        const summary = el('summary', null, 'station-preview-group-summary');
        const chev = el('span', '', 'station-chevron');
        chev.setAttribute('aria-hidden', 'true');
        summary.append(
          chev,
          el('span', group.label, 'station-preview-group-title'),
          el('span', String(group.items.length), 'station-preview-group-count'),
        );
        const listWrap = el('div', null, 'station-preview-group-items');
        for (const item of group.items) listWrap.append(buildOutboxRow(item));
        details.addEventListener('toggle', () => {
          if (details.open) expandedOutboxGroups.add(group.label);
          else expandedOutboxGroups.delete(group.label);
          saveExpandedOutboxGroups();
        });
        details.append(summary, listWrap);
        nodes.push(details);
      }
      if (!searching && remaining > 0) {
        const more = el('button', `查看全部 ${total} 篇 ›`, 'station-preview-row station-preview-more');
        more.type = 'button';
        more.title = `打开 Outbox 查看全部 ${total} 篇页面`;
        more.onclick = () => {
          if (route?.view !== 'pages') navigate({ view: 'pages' }, more);
          else closeDrawer?.();
        };
        nodes.push(more);
      }
    }
    pagesPreviewList.replaceChildren(...nodes);
  }
  function renderDrivePreview() {
    if (!drivePreviewList || !drivePreviewToggle) return;
    const activeOwner = Boolean(authenticated && !legacy && !collapsedNavItems.has('drive'));
    const subEntries = [
      { key: 'files', title: '文件', fullTitle: 'Drive · 文件（可读写）', meta: driveFileCount > 0 ? String(driveFileCount) : '' },
      { key: 'clipboards', title: '剪贴板', fullTitle: 'Drive · 系统剪贴板（可读写）', meta: driveClipboardCount > 0 ? String(driveClipboardCount) : '' },
    ];
    const allDocs = (Array.isArray(docsBlackboards) ? docsBlackboards : []).map(bb => ({
      id: String(bb?.id || ''),
      title: trimCleanTitle(bb?.name || bb?.id || '项目黑板', 42),
      fullTitle: [bb?.name || bb?.id, bb?.rootPath || bb?.root, '只读挂载'].filter(Boolean).join(' · '),
      meta: Number(bb?.docCount) > 0 ? String(bb.docCount) : '',
    }));
    const searching = Boolean(sidebarSearchQuery);
    const matchedSubs = searching ? subEntries.filter(matchesSidebarSearch) : subEntries;
    const matchedDocs = searching ? allDocs.filter(matchesSidebarSearch) : allDocs;
    const open = activeOwner && (isPreviewOpen(drivePreviewOpenStorageKey) || (searching && (matchedSubs.length > 0 || matchedDocs.length > 0)));
    drivePreviewToggle.setAttribute('aria-expanded', String(open));
    const toggleLabel = open ? '收起 Drive 预览' : '展开 Drive 预览';
    drivePreviewToggle.setAttribute('aria-label', toggleLabel);
    drivePreviewToggle.title = toggleLabel;
    drivePreviewList.hidden = !open;
    if (!open) {
      drivePreviewList.replaceChildren();
      return;
    }
    const nodes = [];
    for (const sub of matchedSubs) {
      const row = el('button', null, 'station-preview-row');
      row.type = 'button';
      row.dataset.driveSub = sub.key;
      row.title = sub.fullTitle;
      const isActive = route?.view === 'drive' && (route.tab || 'files') === sub.key;
      if (isActive) row.setAttribute('aria-current', 'page');
      const dot = el('span', '', 'station-preview-dot is-muted');
      dot.setAttribute('aria-hidden', 'true');
      row.append(dot, el('span', sub.title, 'station-preview-title'));
      if (sub.meta) row.append(el('span', sub.meta, 'station-preview-meta'));
      row.onclick = () => {
        if (route?.view === 'drive' && (route.tab || 'files') === sub.key) {
          closeDrawer?.();
          return;
        }
        navigate({ view: 'drive', tab: sub.key }, row);
      };
      nodes.push(row);
    }
    if (!searching || matchedDocs.length > 0) {
      const divider = el('div', null, 'ws-drive-preview-divider');
      divider.append(el('span', '文档库 (Docs)'), el('span', '只读', 'ws-drive-readonly-tag'));
      nodes.push(divider);
      if (!matchedDocs.length) {
        const emptyRow = el('button', null, 'station-preview-row');
        emptyRow.type = 'button';
        emptyRow.dataset.driveSub = 'docs';
        emptyRow.title = '打开项目文档库（只读挂载）';
        if (route?.view === 'docs' && !route.bbId) emptyRow.setAttribute('aria-current', 'page');
        const dot = el('span', '', 'station-preview-dot is-accent');
        dot.setAttribute('aria-hidden', 'true');
        emptyRow.append(dot, el('span', '挂载项目文档…', 'station-preview-title'));
        emptyRow.onclick = () => {
          if (route?.view === 'docs') { closeDrawer?.(); return; }
          navigate({ view: 'docs' }, emptyRow);
        };
        nodes.push(emptyRow);
      } else {
        for (const item of matchedDocs) {
          const row = el('button', null, 'station-preview-row');
          row.type = 'button';
          row.dataset.docBbId = item.id;
          row.title = item.fullTitle || item.title;
          if (route?.view === 'docs' && route.bbId === item.id) {
            row.setAttribute('aria-current', 'page');
          }
          const dot = el('span', '', 'station-preview-dot is-accent');
          dot.setAttribute('aria-hidden', 'true');
          row.append(dot, el('span', item.title, 'station-preview-title'));
          if (item.meta) row.append(el('span', item.meta, 'station-preview-meta'));
          row.onclick = () => {
            if (route?.view === 'docs' && route.bbId === item.id) {
              closeDrawer?.();
              return;
            }
            navigate({ view: 'docs', bbId: item.id }, row);
          };
          nodes.push(row);
        }
      }
    } else if (!matchedSubs.length) {
      nodes.push(el('p', '没有匹配的 Drive 内容', 'station-preview-empty'));
    }
    drivePreviewList.replaceChildren(...nodes);
  }
  if (drivePreviewToggle) {
    drivePreviewToggle.onclick = (event) => {
      event.stopPropagation();
      const next = !isPreviewOpen(drivePreviewOpenStorageKey);
      setPreviewOpen(drivePreviewOpenStorageKey, next);
      renderDrivePreview();
      if (next) {
        void refreshDriveCount();
        void refreshDocsCount();
      }
    };
  }
  if (inboxPreviewToggle) {
    inboxPreviewToggle.onclick = (event) => {
      event.stopPropagation();
      const next = !isPreviewOpen(inboxPreviewOpenStorageKey);
      setPreviewOpen(inboxPreviewOpenStorageKey, next);
      renderInboxPreview();
      if (next) void refreshInboxCounts();
    };
  }
  if (pagesPreviewToggle) {
    pagesPreviewToggle.onclick = (event) => {
      event.stopPropagation();
      const next = !isPreviewOpen(outboxPreviewOpenStorageKey);
      setPreviewOpen(outboxPreviewOpenStorageKey, next);
      renderOutboxPreview();
      if (next) void refreshPagesCount();
    };
  }
  function isBotsCollapsed() {
    try { return localStorage.getItem(botsCollapsedStorageKey) === '1'; } catch { return false; }
  }
  function setBotsCollapsed(collapsed) {
    try {
      if (collapsed) localStorage.setItem(botsCollapsedStorageKey, '1');
      else localStorage.removeItem(botsCollapsedStorageKey);
    } catch {}
  }
  function loadCollapsedBots() {
    try {
      const raw = JSON.parse(localStorage.getItem(collapsedBotsStorageKey) || '[]');
      if (!Array.isArray(raw)) return new Set();
      return new Set(raw.filter(id => typeof id === 'string' && id.trim()));
    } catch {
      return new Set();
    }
  }
  const collapsedBotIds = loadCollapsedBots();
  function saveCollapsedBots() {
    try {
      if (collapsedBotIds.size) localStorage.setItem(collapsedBotsStorageKey, JSON.stringify([...collapsedBotIds]));
      else localStorage.removeItem(collapsedBotsStorageKey);
    } catch {}
  }
  function syncBotsDisclosure() {
    const visibleBotCount = bots.filter(bot => !collapsedBotIds.has(bot.id)).length;
    const showList = visibleBotCount > 0 && !isBotsCollapsed();
    botsList.hidden = !showList;
    botsToggle.setAttribute('aria-expanded', String(showList));
    if (bindBotButton) {
      bindBotButton.hidden = !(showList || visibleBotCount === 0);
    }
  }
  function isWorkstationGroupEnabled() {
    try { return localStorage.getItem(showWorkstationStorageKey) === '1'; } catch { return false; }
  }
  function applyWorkstationGroupVisibility(owner) {
    const visible = Boolean(owner && !legacy && isWorkstationGroupEnabled());
    if (workstationGroup) workstationGroup.hidden = !visible;
    if (automationButton) automationButton.hidden = !visible;
    if (showWorkstationToggle) showWorkstationToggle.checked = isWorkstationGroupEnabled();
    syncEmptyNavState();
  }
  if (showWorkstationToggle) {
    showWorkstationToggle.checked = isWorkstationGroupEnabled();
    showWorkstationToggle.addEventListener('change', () => {
      try {
        if (showWorkstationToggle.checked) localStorage.setItem(showWorkstationStorageKey, '1');
        else localStorage.removeItem(showWorkstationStorageKey);
      } catch {}
      applyWorkstationGroupVisibility(authenticated);
    });
  }
  const pageKey = Math.random().toString(36).slice(2);
  let depth = 0;
  const newSessionDialog = document.querySelector('#newSessionDialog, #newDialog');
  const available = () => Boolean(enabled() && token());

  async function request(url, method = 'GET', value) {
    const owner = token();
    const response = await fetch(url, { method, headers: { Authorization: `Bearer ${owner}`, ...(value ? { 'Content-Type': 'application/json' } : {}) }, ...(value ? { body: JSON.stringify(value) } : {}) });
    if (!available() || owner !== token()) throw new Error('登录状态已变化，请重新打开。');
    const result = response.status === 204 ? {} : await response.json();
    if (!response.ok) throw new Error(result.error || `请求失败（${response.status}）`);
    return result;
  }

  function showError(message) {
    error.hidden = !message;
    error.textContent = message || '';
  }

  function showPageLoadError(err, expectedRevision = revision) {
    if (expectedRevision !== revision) return;
    if (cleanupCurrentView) {
      const fn = cleanupCurrentView;
      cleanupCurrentView = null;
      try { fn(); } catch {}
    }
    activePageHandle = null;
    showError(err?.message || '页面加载失败');
    body.replaceChildren();
    const fallbackActions = el('div', null, 'station-actions');
    fallbackActions.append(button('重试', () => paint()));
    if (route?.inboxItemKey) {
      fallbackActions.append(button('查看原 Inbox 摘要', () => openInboxItemDirect(route.inboxItemKey, route.title || 'Inbox')));
    }
    body.append(fallbackActions);
  }

  function setTopbarTools(nodes = []) {
    const backBtn = button(depth < 2 ? '返回会话' : '返回', back, 'ws-topbar-btn ws-topbar-close');
    backBtn.title = '返回会话（Esc）';
    tools.replaceChildren(...nodes, backBtn);
  }

  function withAction(control, action) {
    const current = revision;
    control.disabled = true; showError('');
    return Promise.resolve().then(action).catch(e => {
      if (current === revision) showError(e.message);
    }).finally(() => { control.disabled = false; });
  }

  function action(text, fn, style) {
    return button(text, control => withAction(control, () => fn(control)), style);
  }

  function updateInboxBadges(counts, data = undefined) {
    if (data !== undefined) inboxPreviewData = data;
    else if (counts === null) inboxPreviewData = null;
    const total = Number(counts?.todos) || 0;
    navCounts.inbox = total;
    const label = total > 99 ? '99+' : String(total);
    if (inboxCountBadge) {
      inboxCountBadge.hidden = total <= 0;
      inboxCountBadge.textContent = total > 0 ? label : '';
    }
    if (stationInboxBadge) {
      stationInboxBadge.hidden = true;
      stationInboxBadge.textContent = '';
    }
    renderInboxPreview();
    if (collapsedNavItems.has('inbox')) renderCollapsedDock();
    if (route?.view === 'page-item' && route.inboxProposalId) {
      activePageHandle?.refreshTopbar?.();
    }
  }

  function updatePagesBadge(count, pages = undefined) {
    if (Array.isArray(pages)) {
      outboxPreviewPages = pages;
      const liveIds = new Set();
      for (const p of pages) {
        liveIds.add(p.id);
        const cached = pageDetailCache.get(p.id);
        if (cached && (cached.updatedAt !== p.updatedAt || cached.contentHash !== p.contentHash)) {
          pageDetailCache.delete(p.id);
        }
      }
      for (const id of [...pageDetailCache.keys()]) {
        if (!liveIds.has(id)) pageDetailCache.delete(id);
      }
    } else if (count === 0 && pages === null) {
      outboxPreviewPages = null;
      pageDetailCache.clear();
    }
    const total = Number(count) || 0;
    navCounts.pages = total;
    if (pagesCountBadge) {
      pagesCountBadge.hidden = total <= 0;
      pagesCountBadge.textContent = total > 99 ? '99+' : (total > 0 ? String(total) : '');
    }
    renderOutboxPreview();
    if (collapsedNavItems.has('pages')) renderCollapsedDock();
  }

  function syncDriveSummaryCounts() {
    const docsCount = Array.isArray(docsBlackboards) ? docsBlackboards.length : 0;
    const total = driveFileCount + driveClipboardCount + docsCount;
    navCounts.drive = total;
    if (driveCountBadge) {
      driveCountBadge.hidden = total <= 0;
      driveCountBadge.textContent = total > 99 ? '99+' : (total > 0 ? String(total) : '');
    }
    for (const node of panel.querySelectorAll('[data-drive-subtab-count]')) {
      const key = node.dataset.driveSubtabCount;
      if (key === 'files') node.textContent = String(driveFileCount);
      else if (key === 'clipboards') node.textContent = String(driveClipboardCount);
      else if (key === 'docs') node.textContent = String(docsCount);
    }
    renderDrivePreview();
    if (collapsedNavItems.has('drive')) renderCollapsedDock();
  }

  function updateDocsBadge(count, blackboards = undefined) {
    if (Array.isArray(blackboards)) docsBlackboards = blackboards;
    else if (count === 0 && blackboards === null) docsBlackboards = [];
    syncDriveSummaryCounts();
  }

  function updateDriveBadge(fileCount, clipCount = undefined) {
    driveFileCount = Math.max(0, Number(fileCount) || 0);
    if (clipCount !== undefined) {
      driveClipboardCount = Math.max(0, Number(clipCount) || 0);
    }
    syncDriveSummaryCounts();
  }

  let pagesCountInflight = null;
  function refreshPagesCount() {
    if (pagesCountInflight) return pagesCountInflight;
    const owner = generation;
    const job = request('/api/pages').then(data => {
      if (owner !== generation) return;
      const pages = Array.isArray(data?.pages) ? data.pages : [];
      updatePagesBadge(pages.length, pages);
    }).catch(() => {}).finally(() => { if (pagesCountInflight === job) pagesCountInflight = null; });
    pagesCountInflight = job;
    return job;
  }

  let docsCountInflight = null;
  function refreshDocsCount() {
    if (docsCountInflight) return docsCountInflight;
    const owner = generation;
    const job = request('/api/blackboards').then(data => {
      if (owner !== generation) return;
      const list = Array.isArray(data?.blackboards) ? data.blackboards : [];
      updateDocsBadge(list.length, list);
    }).catch(() => {}).finally(() => { if (docsCountInflight === job) docsCountInflight = null; });
    docsCountInflight = job;
    return job;
  }

  let driveCountInflight = null;
  function refreshDriveCount() {
    if (driveCountInflight) return driveCountInflight;
    const owner = generation;
    const job = Promise.all([
      request('/api/drive/list').catch(() => null),
      request('/api/clipboards').catch(() => null),
    ]).then(([driveData, clipData]) => {
      if (owner !== generation) return;
      const fileCount = Number(driveData?.stats?.totalFiles) || 0;
      const clipCount = Array.isArray(clipData?.clipboards) ? clipData.clipboards.length : 0;
      updateDriveBadge(fileCount, clipCount);
    }).finally(() => { if (driveCountInflight === job) driveCountInflight = null; });
    driveCountInflight = job;
    return job;
  }

  let inboxPollInflight = null;
  function refreshInboxCounts() {
    if (inboxPollInflight) return inboxPollInflight;
    const owner = generation;
    const job = request(base + '/inbox').then(data => {
      if (owner !== generation) return;
      updateInboxBadges(data.counts, data);
    }).catch(() => {}).finally(() => { if (inboxPollInflight === job) inboxPollInflight = null; });
    inboxPollInflight = job;
    return job;
  }

  function refresh() {
    if (inflight) return inflight;
    const owner = generation;
    const job = request(base).then(snapshot => {
      if (owner !== generation) return;
      tasks = snapshot.tasks; bots = snapshot.bots;
      loaded = true;
      renderBots();
    }).finally(() => { if (inflight === job) inflight = null; });
    inflight = job;
    return job;
  }

  async function mutation(path, method, value) {
    const result = await request(base + path, method, value);
    // A poll already in flight may have read the pre-mutation snapshot.
    if (inflight) await inflight.catch(() => {});
    await refresh();
    return result;
  }

  function stopView() {
    closeActiveOverflowMenu();
    closeWsTabsDropdown();
    revision++; route = null; depth = 0;
    panel.hidden = true;
    disposeCurrentView();
    body.replaceChildren();
    syncNavigation();
    for (const node of inerted) node.inert = false;
    inerted.clear();
    onCloseView?.();
    if (opener?.isConnected && opener.getBoundingClientRect().right > 0 && opener.getClientRects().length) opener.focus({ preventScroll: true });
    else document.querySelector('#drawerButton, #menuButton')?.focus({ preventScroll: true });
    opener = null;
  }

  let pendingClose = null;
  let navSeq = 0;

  function close() {
    navSeq++;
    if (!route) return pendingClose || Promise.resolve();
    const steps = depth;
    stopView();
    if (history.state?.stationKey !== pageKey || !steps) return Promise.resolve();
    let settled = false;
    let fallbackTimer = null;
    let onPop = null;
    const job = new Promise(resolve => {
      const finish = () => {
        if (settled) return;
        settled = true;
        if (onPop) window.removeEventListener('popstate', onPop);
        clearTimeout(fallbackTimer);
        if (pendingClose === job) pendingClose = null;
        resolve();
      };
      onPop = (event) => {
        if (event?.state?.stationKey === pageKey) return;
        finish();
      };
      fallbackTimer = setTimeout(finish, 1000);
      window.addEventListener('popstate', onPop);
      history.go(-steps);
    });
    pendingClose = job;
    return job;
  }

  function back() {
    if (depth > 1 && history.state?.stationKey === pageKey) history.back();
    else close();
  }

  function present(next, trigger) {
    if (!available()) return;
    if (!route) {
      opener = trigger || document.activeElement;
      for (const child of host.children) {
        if (child !== panel && child.tagName !== 'DIALOG' && !child.inert) { child.inert = true; inerted.add(child); }
      }
    }
    closeDrawer();
    route = next; revision++; panel.hidden = false;
    syncNavigation();
    paint();
    heading.focus({ preventScroll: true });
  }

  const TOP_LEVEL_VIEWS = new Set(['inbox', 'inbox-item', 'pages', 'page-item', 'docs', 'drive', 'automations']);

  function applyNavigate(next, trigger, replace = false) {
    if (!available()) return;
    const flatPeerSwitch = Boolean(route && TOP_LEVEL_VIEWS.has(route.view) && TOP_LEVEL_VIEWS.has(next?.view));
    const shouldReplace = replace || flatPeerSwitch;
    if ((shouldReplace && route) || (!route && history.state?.stationKey === pageKey)) {
      depth = flatPeerSwitch ? 1 : Math.max(1, Number(history.state?.stationDepth) || depth || 1);
      history.replaceState({ ...history.state, stationKey: pageKey, stationRoute: next, stationDepth: depth }, '');
    } else {
      depth++;
      history.pushState({ ...history.state, stationKey: pageKey, stationRoute: next, stationDepth: depth }, '');
    }
    present(next, trigger);
  }

  function navigate(next, trigger, replace = false) {
    if (!available()) return;
    const seq = ++navSeq;
    if (pendingClose) {
      void pendingClose.then(() => {
        if (seq !== navSeq || !available()) return;
        applyNavigate(next, trigger, replace);
      });
      return;
    }
    applyNavigate(next, trigger, replace);
  }

  window.addEventListener('popstate', event => {
    if (pendingClose) return;
    if (available() && event.state?.stationKey === pageKey) {
      depth = event.state.stationDepth; present(event.state.stationRoute);
    } else if (route) stopView();
  });
  panel.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    if (closeActiveOverflowMenu({ restoreFocus: true }) || closeWsTabsDropdown({ restoreFocus: true })) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    back();
  });

  async function freshSessions() {
    const result = await request('/api/sessions');
    return result.sessions;
  }

  async function jump(target, anchor = '') {
    const current = revision;
    const found = (await freshSessions()).find(session => sameWorkstationTarget(workstationTarget(session), target));
    if (current !== revision) return;
    if (!found) throw new Error('来源会话已结束或已更换。历史任务和已关联成果仍可查看。');
    const previous = route, trigger = opener;
    await close();
    try { await openSession(target, anchor); }
    catch (e) {
      if (!previous) throw e;
      navigate(previous, trigger); showError(e.message);
    }
  }

  async function jumpByName(sessionName) {
    const current = revision;
    const found = (await freshSessions()).find(session => session.name === sessionName);
    if (current !== revision) return;
    if (!found) throw new Error('会话尚未就绪或已结束，请刷新会话列表。');
    const fullTarget = workstationTarget(found);
    if (fullTarget) return jump(fullTarget);
    const previous = route, trigger = opener;
    await close();
    try {
      await openSession({ session: found.name, createdAt: found.createdAt, provider: found.agent?.kind || 'shell', threadId: '' }, '');
    } catch (e) {
      if (!previous) throw e;
      navigate(previous, trigger); showError(e.message);
    }
  }

  function syncNavigation() {
    for (const entry of queryNavAll('[aria-current]')) entry.removeAttribute('aria-current');
    for (const grp of queryNavAll('.station-preview-group.contains-active')) grp.classList.remove('contains-active');
    if (!route) {
      const currentTarget = typeof active === 'function' ? active()?.target : null;
      if (currentTarget) {
        const matched = bots.find(bot => bot?.target && sameWorkstationTarget(bot.target, currentTarget));
        if (matched) {
          botsList.querySelector(`[data-focus-key="bot:${CSS.escape(matched.id)}"]`)?.setAttribute('aria-current', 'page');
          if (collapsedBotIds.has(matched.id)) {
            botsList.querySelector(`[data-expand-bot="${CSS.escape(matched.id)}"]`)?.setAttribute('aria-current', 'page');
          }
          if (collapsedNavItems.has('bots')) {
            collapsedDock?.querySelector('[data-expand-nav="bots"]')?.setAttribute('aria-current', 'location');
          }
        }
      }
      notifyCollapsedChange();
      return;
    }
    if (route.view === 'inbox') inboxButton?.setAttribute('aria-current', 'page');
    else if (route.view === 'inbox-item') {
      const matched = route.itemKey
        ? inboxPreviewList?.querySelector(`[data-inbox-item-key="${CSS.escape(route.itemKey)}"]`)
        : null;
      if (matched) {
        matched.setAttribute('aria-current', 'page');
        matched.closest('.station-preview-group')?.classList.add('contains-active');
      } else inboxButton?.setAttribute('aria-current', 'location');
    } else if (route.view === 'pages') pagesButton?.setAttribute('aria-current', 'page');
    else if (route.view === 'page-item') {
      if (route.inboxItemKey) {
        const matchedInbox = inboxPreviewList?.querySelector(`[data-inbox-item-key="${CSS.escape(route.inboxItemKey)}"]`);
        if (matchedInbox) {
          matchedInbox.setAttribute('aria-current', 'page');
          matchedInbox.closest('.station-preview-group')?.classList.add('contains-active');
        } else inboxButton?.setAttribute('aria-current', 'location');
      } else {
        const matched = route.id
          ? pagesPreviewList?.querySelector(`[data-page-item-id="${CSS.escape(route.id)}"]`)
          : null;
        if (matched) {
          matched.setAttribute('aria-current', 'page');
          matched.closest('.station-preview-group')?.classList.add('contains-active');
        } else pagesButton?.setAttribute('aria-current', 'location');
      }
    } else if (route.view === 'docs') {
      const matched = route.bbId
        ? drivePreviewList?.querySelector(`[data-doc-bb-id="${CSS.escape(route.bbId)}"]`)
        : drivePreviewList?.querySelector('[data-drive-sub="docs"]');
      if (matched) {
        matched.setAttribute('aria-current', 'page');
        driveButton?.setAttribute('aria-current', 'location');
      } else {
        driveButton?.setAttribute('aria-current', 'page');
      }
    } else if (route.view === 'drive') {
      const subKey = route.tab === 'clipboards' ? 'clipboards' : 'files';
      const matched = drivePreviewList?.querySelector(`[data-drive-sub="${subKey}"]`);
      if (matched) matched.setAttribute('aria-current', 'page');
      driveButton?.setAttribute('aria-current', 'page');
    } else if (route.view === 'automations') automationButton.setAttribute('aria-current', 'page');
    else {
      botsToggle.setAttribute('aria-current', 'location');
      const control = route.view === 'bind' ? document.getElementById('bindBotButton')
        : botsList.querySelector(`[data-focus-key="${route.view === 'detail' ? 'task' : 'manage'}:${CSS.escape(route.id)}"]`);
      control?.setAttribute('aria-current', 'page');
      const ownerBotId = route.view === 'bot' ? route.id
        : (route.view === 'detail' ? tasks.find(item => item.id === route.id)?.botId : '');
      if (ownerBotId && collapsedBotIds.has(ownerBotId)) {
        botsList.querySelector(`[data-expand-bot="${CSS.escape(ownerBotId)}"]`)?.setAttribute('aria-current', 'location');
      }
      if (collapsedNavItems.has('bots')) {
        collapsedDock?.querySelector('[data-expand-nav="bots"]')?.setAttribute('aria-current', 'location');
      }
    }
    const navKey = route.view === 'inbox-item'
      ? 'inbox'
      : (route.view === 'page-item'
        ? 'pages'
        : (route.view === 'docs' ? 'drive' : route.view));
    if (['inbox', 'pages', 'drive'].includes(navKey) && collapsedNavItems.has(navKey)) {
      collapsedDock?.querySelector(`[data-expand-nav="${CSS.escape(navKey)}"]`)?.setAttribute('aria-current', 'page');
    }
    notifyCollapsedChange();
  }

  function botSessionNames() {
    if (!authenticated || legacy || !bots.length) return new Set();
    const liveSessions = typeof sessions === 'function' ? (sessions() || []) : [];
    return liveBotSessionNames(bots, liveSessions);
  }

  function notifyBotSessionsChange(liveSessions) {
    const names = authenticated && !legacy ? liveBotSessionNames(bots, liveSessions) : new Set();
    const nextKey = [...names].sort().join('\0');
    if (nextKey !== lastBotSessionsKey) {
      lastBotSessionsKey = nextKey;
      if (typeof onBotsChange === 'function') queueMicrotask(() => onBotsChange(names));
    }
  }

  function renderBots() {
    const focusKey = botsList.contains(document.activeElement) ? document.activeElement.dataset.focusKey : '';
    const liveSessions = typeof sessions === 'function' ? (sessions() || []) : [];
    const ordered = sortWorkstationBots(bots, liveSessions);
    lastBotLiveSignature = ordered.map(item => `${item.bot.id}:${item.bot.role || ''}:${item.live ? 1 : 0}:${item.presence.state}`).join('|');
    navCounts.bots = ordered.length;
    if (botsCountBadge) {
      botsCountBadge.hidden = ordered.length <= 0;
      botsCountBadge.textContent = ordered.length > 99 ? '99+' : (ordered.length > 0 ? String(ordered.length) : '');
    }
    if (collapsedNavItems.has('bots')) renderCollapsedDock();
    if (loaded) {
      const liveIds = new Set(ordered.map(item => item.bot.id));
      let pruned = false;
      for (const id of [...collapsedBotIds]) {
        if (!liveIds.has(id)) { collapsedBotIds.delete(id); pruned = true; }
      }
      if (pruned) saveCollapsedBots();
    }
    const nodes = [];
    const collapsedEntries = [];
    for (const entry of ordered) {
      const { bot, live, presence } = entry;
      if (collapsedBotIds.has(bot.id)) {
        collapsedEntries.push(entry);
        continue;
      }
      const row = el('div', null, `station-bot-row${live ? ' is-live' : ' is-offline'}`);
      const home = button('', async control => {
        const current = revision; control.disabled = true;
        try { await jump(bot.target); }
        catch (e) {
          if (current === revision) { if (!route) navigate({ view: 'bot', id: bot.id }, control); showError(e.message); }
        } finally { control.disabled = false; }
      }, 'station-bot');
      home.append(el('span', bot.name, 'station-bot-name'));
      const roleLabel = BOT_ROLE_LABELS[bot.role];
      if (roleLabel) {
        home.append(el('span', roleLabel, `station-bot-role${bot.role === 'lead' ? ' station-bot-role-lead' : ''}`));
      }
      if (live) {
        const dot = el('span', '', `station-bot-dot ${presence.tone}`);
        dot.title = presence.label;
        dot.dataset.state = presence.state;
        dot.setAttribute('aria-hidden', 'true');
        home.append(dot);
      }
      home.title = `打开 ${bot.name} 的主会话 · ${bot.target.session}（${live ? presence.label : '离线'}）`;
      home.dataset.focusKey = 'bot:' + bot.id;
      const opened = expanded.has(bot.id);
      const arrow = button('', () => { if (opened) expanded.delete(bot.id); else expanded.add(bot.id); renderBots(); }, 'station-twist');
      arrow.append(el('span', '', 'station-chevron'));
      arrow.dataset.focusKey = 'expand:' + bot.id;
      arrow.setAttribute('aria-expanded', String(opened)); arrow.setAttribute('aria-label', `${opened ? '收起' : '展开'} ${bot.name} 的任务`);
      const collapseBotBtn = el('button', '−', 'station-collapse-btn');
      collapseBotBtn.type = 'button';
      collapseBotBtn.dataset.collapseBot = bot.id;
      collapseBotBtn.setAttribute('aria-label', `收起 ${bot.name}`);
      collapseBotBtn.title = `收起 ${bot.name}`;
      collapseBotBtn.onclick = (event) => {
        event.stopPropagation();
        collapsedBotIds.add(bot.id);
        saveCollapsedBots();
        renderBots();
        focusCollapsedRootOr(`[data-open-collapsed-bot="${CSS.escape(bot.id)}"]`);
      };
      row.append(arrow, home, collapseBotBtn); nodes.push(row);
      if (opened) {
        const children = el('div', null, 'station-children');
        for (const task of tasks.filter(item => item.botId === bot.id && !['delivered', 'stopped'].includes(item.status))) {
          const entryBtn = button(task.title, control => navigate({ view: 'detail', id: task.id }, control), 'station-child');
          entryBtn.dataset.focusKey = 'task:' + task.id; entryBtn.title = task.title; children.append(entryBtn);
        }
        const manage = button('管理 Bot', control => navigate({ view: 'bot', id: bot.id }, control), 'station-child');
        manage.dataset.focusKey = 'manage:' + bot.id; children.append(manage); nodes.push(children);
      }
    }
    botsList.replaceChildren(...nodes);
    syncBotsDisclosure();
    syncNavigation();
    notifyBotSessionsChange(liveSessions);
    notifyCollapsedChange();
    if (focusKey) [...botsList.querySelectorAll('button')].find(node => node.dataset.focusKey === focusKey)?.focus({ preventScroll: true });
  }

  function taskRow(task) {
    const row = button('', control => navigate({ view: 'detail', id: task.id }, control), 'station-item');
    const bot = bots.find(b => b.id === task.botId);
    row.append(el('strong', task.title), el('span', [bot?.name || task.target.session, statuses[task.status], task.progress].filter(Boolean).join(' · '), 'station-meta'));
    return row;
  }

  function renderPending(item) {
    const card = el('article', null, 'station-card');
    card.append(el('small', `${item.target.session} · ${item.kind === 'approval' ? '待审批' : '待回答'}`, 'station-meta'), el('p', item.text));
    const actions = el('div', null, 'station-actions');
    const send = async value => {
      await request(base + '/pending/answer', 'POST', { key: item.key, target: item.target, ...value });
      await refreshPending();
    };
    if (!item.actionable) actions.append(action('回到来源会话', () => jump(item.target)));
    else if (item.kind === 'approval') {
      actions.append(action('允许', () => send({ decision: 'accept' })), action('拒绝', () => send({ decision: 'decline' })));
    } else if (item.options?.length) {
      for (const answer of item.options) actions.append(action(answer, () => send({ answer })));
    } else {
      const form = el('form'), input = el('input'); input.required = true;
      form.append(field('回答', input)); submit(form, '发送回答', () => send({ answer: input.value }));
      card.append(form);
    }
    card.append(actions);
    return card;
  }

  async function refreshPending() {
    if (route?.view !== 'detail') return;
    const group = body.querySelector('[data-pending]');
    const target = tasks.find(task => task.id === route.id)?.target;
    if (!group || !target) return;
    const ticket = ++pendingRead, current = revision;
    const status = group.querySelector('[role=status]');
    let items;
    try {
      const result = await request(base + '/pending');
      if (current !== revision || ticket !== pendingRead) return;
      items = result.items.filter(item => sameWorkstationTarget(item.target, target));
      const note = sessions().find(session => sameWorkstationTarget(workstationTarget(session), target))?.checkpoint;
      if (!items.length && !note?.stale && note?.progress?.needsUser) {
        items.push({ kind: 'note', target, text: note.progress.needsUser, actionable: false });
      }
      status.hidden = true;
    } catch (e) {
      if (current !== revision || ticket !== pendingRead) return;
      status.textContent = e.message; status.hidden = false;
      group.hidden = false; group.lastElementChild.replaceChildren();
      return;
    }
    const entries = group.lastElementChild;
    const existing = new Map([...entries.children].map(node => [node.pendingFingerprint, node]));
    const nodes = items.map(item => {
      const fingerprint = JSON.stringify(item);
      if (existing.has(fingerprint)) return existing.get(fingerprint);
      const card = renderPending(item); card.pendingFingerprint = fingerprint;
      return card;
    });
    reconcileChildOrder(entries, nodes);
    group.hidden = !items.length;
  }

  function submit(form, label, fn) {
    const save = el('button', label, 'station-primary'); save.type = 'submit'; form.append(save);
    form.addEventListener('submit', event => { event.preventDefault(); if (!save.disabled) void withAction(save, fn); });
  }

  async function bindBotForm() {
    const here = revision;
    const form = el('form'), title = el('input'), picker = el('select'), purpose = el('textarea');
    title.required = true; title.maxLength = 256; picker.required = true; purpose.maxLength = 2048;
    async function refreshChoices() {
      const result = await freshSessions();
      if (here !== revision) return;
      const before = picker.value, choices = [];
      for (const session of result) {
        const target = workstationTarget(session);
        if (target) choices.push(option(session.name, JSON.stringify(target)));
      }
      picker.replaceChildren(option('选择已就绪的 Agent 会话', ''), ...choices);
      if (before && choices.some(choice => choice.value === before)) picker.value = before;
    }
    await refreshChoices();
    if (here !== revision) return;
    form.append(field('Bot 名称', title), field('主会话', picker), button('新建会话…', () => {
      newSessionDialog.addEventListener('close', () => { if (here === revision) void withAction(picker, refreshChoices); }, { once: true });
      newSession();
    }), action('刷新会话', refreshChoices), field('职责', purpose));
    submit(form, '绑定 Bot', async () => {
      if (!picker.value || !title.value.trim()) throw new Error('请填写名称并选择现有会话。');
      const saved = await mutation('/bots', 'POST', { name: title.value.trim(), purpose: purpose.value.trim(), target: JSON.parse(picker.value) });
      if (here === revision) navigate({ view: 'bot', id: saved.id }, null, true);
    });
    body.append(form);
  }

  function filePath(name) { return `/api/sessions/${encodeURIComponent(name)}/workfiles`; }

  async function chooseOutput(task, card) {
    const current = revision;
    const sources = [{ target: task.target }, ...(task.runs || []).filter(run => !sameWorkstationTarget(run.target, task.target))];
    const catalog = await Promise.allSettled(sources.map(({ target }) => request(filePath(target.session) + '?' +
      new URLSearchParams({ workCreated: target.createdAt, workProvider: target.provider, workThread: target.threadId }))));
    if (current !== revision) return;
    const select = el('select');
    for (const [index, result] of catalog.entries()) {
      if (result.status !== 'fulfilled') continue;
      const source = sources[index];
      for (const item of result.value.items.filter(record => record.kind === 'result')) {
        for (const version of [...item.versions].reverse()) {
          if (task.outputs.some(out => out.itemId === item.id && out.versionId === version.id)) continue;
          const ref = { itemId: item.id, versionId: version.id, ...(source.id ? { runId: source.id } : {}) };
          select.append(option(`${item.title} · ${version.revision || version.at || version.id} · ${source.target.session}`, JSON.stringify(ref)));
        }
      }
    }
    const failures = catalog.flatMap((result, index) => result.status === 'rejected' ? [sources[index].target.session + '：' + result.reason.message] : []);
    if (failures.length) showError(failures.join('\n'));
    if (!select.options.length) { card.replaceChildren(el('p', '暂无可关联的成果版本。', 'station-empty'), action('重新读取', () => chooseOutput(task, card))); return; }
    const form = el('form'); form.append(field('选择成果版本', select));
    submit(form, '关联此版本', async () => { await mutation('/tasks/' + task.id, 'PATCH', { output: JSON.parse(select.value) }); if (current === revision) paint(); });
    card.replaceChildren(form); select.focus();
  }

  function outputCard(task, out) {
    const card = el('div', null, 'station-card');
    card.append(el('strong', out.title), el('p', [out.revision || out.versionId, out.evidence?.summary || '未附验证记录'].join(' · '), 'station-meta'));
    if (out.evidence?.checks?.length) {
      const checks = el('ul');
      for (const check of out.evidence.checks) checks.append(el('li', [check.method, ({ passed: '通过', failed: '失败', 'not-run': '未执行' })[check.result], check.reference].filter(Boolean).join(' · ')));
      card.append(checks);
    }
    if (out.evidence?.limitations?.length) card.append(el('p', '未验证：' + out.evidence.limitations.join('、')));
    const linkTo = (label, url) => {
      const normalized = safeInboxUrl(url);
      if (!normalized) throw new Error('链接格式无效。');
      const a = el('a', label); a.href = normalized; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a;
    };
    if (out.url) card.append(linkTo('打开来源链接', out.url));
    else card.append(action('下载此版本', async control => {
      const files = await request(filePath(out.session || task.target.session) + '?' + new URLSearchParams({ archive: out.identity }));
      const version = files.items.find(i => i.id === out.itemId)?.versions.find(v => v.id === out.versionId);
      if (!version?.downloadUrl) throw new Error('此版本文件暂不可用。');
      if (control.isConnected) {
        const a = linkTo('下载此版本', version.downloadUrl);
        a.download = out.fileName || ''; a.target = '_self';
        card.append(a); a.click(); a.remove();
      }
    }));
    return card;
  }

  function detail(task) {
    body.append(el('p', [task.target.session, bots.find(b => b.id === task.botId)?.name, statuses[task.status]].filter(Boolean).join(' · '), 'station-meta'));
    const actions = el('div', null, 'station-actions');
    actions.append(action('打开来源会话', () => jump(task.target, task.anchor)));
    body.append(actions);
    const pending = el('section'), statusMessage = el('p', null, 'station-error');
    pending.dataset.pending = ''; pending.hidden = true;
    statusMessage.setAttribute('role', 'status'); statusMessage.hidden = true;
    pending.append(el('h3', '来源会话待你处理'), statusMessage, el('div')); body.append(pending);
    void refreshPending();
    if (task.progress) body.append(el('h3', '进展'), el('p', task.progress));
    body.append(el('h3', '当次成果'));
    for (const out of task.outputs) body.append(outputCard(task, out));
    if (!task.outputs.length) body.append(el('p', '尚未关联成果。', 'station-empty'));
    const pick = el('div'); pick.append(action('关联成果版本', () => chooseOutput(task, pick))); body.append(pick);
    const runs = task.runs || [];
    if (runs.length) {
      body.append(el('h3', '执行记录'));
      for (const run of runs) {
        const row = el('div', null, 'station-card');
        row.append(el('p', [run.target?.session, workstationRunLabel(run.status), run.summary].filter(Boolean).join(' · '), 'station-meta'));
        row.append(action('打开执行会话', () => jump(run.target))); body.append(row);
      }
    }
    const edit = el('details'); edit.append(el('summary', '更新任务'));
    const form = el('form'), status = el('select'), progress = el('textarea');
    for (const [value, label] of Object.entries(statuses)) status.append(option(label, value));
    status.value = task.status; progress.value = task.progress || '';
    form.append(field('任务状态', status), field('进展', progress));
    const current = revision;
    submit(form, '保存', async () => {
      const changes = {};
      if (status.value !== task.status) changes.status = status.value;
      if (progress.value.trim() !== task.progress) changes.progress = progress.value.trim();
      if (Object.keys(changes).length) await mutation('/tasks/' + task.id, 'PATCH', changes);
      if (current === revision) paint();
    });
    edit.append(form); body.append(edit);
  }

  function botDetails(bot) {
    const current = revision;
    if (bot.purpose) body.append(el('p', bot.purpose, 'station-description'));
    const rows = el('div', null, 'station-settings');
    const home = action('', () => jump(bot.target), 'station-setting');
    home.setAttribute('aria-label', '打开主会话 · ' + bot.target.session);
    home.append(el('span', '主会话'), el('span', bot.target.session, 'station-value'));
    const rebind = el('details');
    rebind.append(el('summary', '更换主会话', 'station-setting'));
    const rebindBody = el('div', null, 'station-setting-body');
    const rebindForm = el('form'), rebindPicker = el('select');
    rebindPicker.required = true;
    let rebindLoaded = false;
    async function loadRebindChoices() {
      const list = await freshSessions();
      if (current !== revision || !rows.isConnected) return;
      const previous = rebindPicker.value;
      const choices = [];
      for (const session of list) {
        const target = workstationTarget(session);
        if (!target) continue;
        const value = JSON.stringify(target);
        const label = `${session.name} · ${target.provider}${sameWorkstationTarget(target, bot.target) ? '（当前）' : ''}`;
        choices.push(option(label, value));
      }
      rebindPicker.replaceChildren(option('选择已就绪的 Agent 会话', ''), ...choices);
      if (previous && choices.some(c => c.value === previous)) rebindPicker.value = previous;
      rebindLoaded = true;
    }
    rebindForm.append(
      field('新主会话', rebindPicker),
      action('刷新会话', loadRebindChoices),
    );
    submit(rebindForm, '更新主会话', async () => {
      if (!rebindPicker.value) throw new Error('请选择一个在线 Agent 会话');
      await mutation('/bots/' + bot.id, 'PATCH', { target: JSON.parse(rebindPicker.value) });
      if (current === revision) paint();
    });
    rebindBody.append(
      el('p', '更换主会话会保留 Bot ID、SOUL.md 与已绑定的 Telegram 通道，并自动同步 Telegram 目标。', 'station-meta'),
      rebindForm,
    );
    rebind.append(rebindBody);
    rebind.addEventListener('toggle', () => {
      if (rebind.open && !rebindLoaded) void withAction(rebindPicker, loadRebindChoices);
    });

    const telegram = el('details'), channel = el('div', null, 'station-setting-body');
    const summary = el('summary', 'Telegram', 'station-setting'), handle = el('span', '', 'station-value');
    summary.append(handle); telegram.append(summary, channel);

    const soulSection = el('details');
    soulSection.append(el('summary', 'SOUL.md 准则', 'station-setting'));
    const soulBody = el('div', null, 'station-setting-body');
    const soulForm = el('form'), soulInput = el('textarea'), soulMeta = el('p', '展开后加载 SOUL.md…', 'station-meta');
    soulInput.rows = 12;
    soulInput.disabled = true;
    let soulLoaded = false;
    let soulLoading = false;
    const soulRetry = button('重新读取', () => void loadSoul());
    soulRetry.hidden = true;
    soulForm.append(field('SOUL.md 内容', soulInput));
    submit(soulForm, '保存 SOUL.md', async () => {
      if (!soulLoaded || soulLoading) throw new Error('SOUL.md 尚未加载完成，请稍候再试');
      await request(base + '/bots/' + bot.id + '/soul', 'PUT', { content: soulInput.value, syncDb: true });
      if (inflight) await inflight.catch(() => {});
      await refresh();
      if (current === revision) paint();
    });
    const soulSubmitButton = soulForm.querySelector('button[type="submit"]');
    if (soulSubmitButton) soulSubmitButton.disabled = true;
    async function loadSoul() {
      if (soulLoading) return;
      soulLoading = true;
      soulRetry.hidden = true;
      soulInput.disabled = true;
      if (soulSubmitButton) soulSubmitButton.disabled = true;
      soulMeta.textContent = '正在读取 SOUL.md…';
      try {
        const data = await request(base + '/bots/' + bot.id + '/soul');
        if (current !== revision || !rows.isConnected) return;
        soulInput.value = data.content || '';
        soulInput.disabled = false;
        if (soulSubmitButton) soulSubmitButton.disabled = false;
        soulMeta.textContent = data.exists ? '保存时会自动备份历史版本，并同步更新职责与偏好。' : '尚未创建 SOUL.md，保存后自动生成。';
        soulLoaded = true;
      } catch (error) {
        if (current === revision && rows.isConnected) {
          soulMeta.textContent = error.message || '读取 SOUL.md 失败';
          soulRetry.hidden = false;
        }
      } finally {
        soulLoading = false;
      }
    }
    soulBody.append(soulMeta, soulRetry, soulForm);
    soulSection.append(soulBody);
    soulSection.addEventListener('toggle', () => {
      if (soulSection.open && !soulLoaded) void loadSoul();
    });

    const settings = el('details'); settings.append(el('summary', '职责与偏好', 'station-setting'));
    rows.append(home, rebind, telegram, soulSection, settings); body.append(rows);
    const form = el('form'), purpose = el('textarea'), instructions = el('textarea');
    purpose.value = bot.purpose || ''; instructions.value = bot.instructions || '';
    form.append(field('职责', purpose), field('专属偏好（可选）', instructions));
    submit(form, '保存设置', async () => {
      const changes = {};
      if (purpose.value.trim() !== (bot.purpose || '')) changes.purpose = purpose.value.trim();
      if (instructions.value.trim() !== (bot.instructions || '')) changes.instructions = instructions.value.trim();
      if (Object.keys(changes).length) await mutation('/bots/' + bot.id, 'PATCH', changes);
      if (current === revision) paint();
    });
    const edit = el('div', null, 'station-setting-body');
    edit.append(form, action('解除主会话绑定', async () => {
      await mutation('/bots/' + bot.id, 'DELETE');
      if (current === revision) await close();
    }, 'station-secondary'));
    settings.append(edit);
    const owned = tasks.filter(t => t.botId === bot.id);
    if (owned.length) {
      body.append(el('h3', '关联任务'));
      for (const task of owned) body.append(taskRow(task));
    }
    const endpoint = base + '/bots/' + bot.id + '/telegram';
    let read = 0;
    async function loadTelegram() {
      const ticket = ++read;
      let result;
      try { result = await request(endpoint); }
      catch (error) {
        if (ticket === read && rows.isConnected) {
          handle.textContent = '读取失败';
          channel.replaceChildren(el('p', error.message), action('重试', loadTelegram));
        }
        return;
      }
      if (ticket !== read || !rows.isConnected) return;
      const { bound, available } = result;
      handle.textContent = bound ? '@' + bound.username + ' · ' + (bound.status === 'connected' ? '已连接' : '离线') : '未绑定';
      channel.replaceChildren();
      if (bound) {
        channel.append(action('解除 Telegram 绑定', async () => {
          await request(endpoint, 'DELETE', { channelId: bound.id, key: bound.key });
          await loadTelegram();
          if (rows.isConnected) summary.focus();
        }, 'station-secondary'));
      } else if (available.length) {
        const select = el('select');
        for (const item of available) select.add(new Option('@' + item.username, item.id));
        channel.append(field('Telegram 机器人', select), action('绑定 Telegram', async () => {
          await request(endpoint, 'PUT', { channelId: select.value });
          await loadTelegram();
          if (rows.isConnected) summary.focus();
        }, 'station-primary'));
      } else channel.append(el('p', '暂无可绑定的机器人。请检查 Telegram 后台服务或已有关联。', 'station-meta'));
    }
    channel.textContent = '正在读取机器人…';
    void loadTelegram();
    telegram.addEventListener('toggle', () => {
      if (telegram.open && handle.textContent) void loadTelegram();
    });
  }

  function formatPageTime(iso) {
    if (!iso) return '';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return '';
    return new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function formatByteSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  async function copyTextToDevice(text) {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {}
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch {}
    ta.remove();
    return copied;
  }

  async function renderPagesView(hostNode, currentRevision) {
    const view = el('section', null, 'ws-pages');
    const pagesPane = el('div', null, 'ws-pages-pane');

    const controls = el('div', null, 'ws-pages-controls');
    const searchInput = el('input');
    searchInput.type = 'search';
    searchInput.placeholder = '搜索页面标题或目录…';
    searchInput.setAttribute('aria-label', '搜索页面');
    const filterBar = el('div', null, 'ws-inbox-filters ws-pages-filters');
    controls.append(searchInput, filterBar);

    const listHost = el('div', null, 'ws-pages-groups');
    const batchBar = el('div', null, 'ws-pages-batch-bar');
    batchBar.hidden = true;
    const cleanupPanel = el('div', null, 'ws-pages-cleanup-panel');
    cleanupPanel.hidden = true;
    pagesPane.append(controls, batchBar, cleanupPanel, listHost);

    view.append(pagesPane);
    hostNode.replaceChildren(view);

    let allPages = [];
    let selectedFolder = '__all__';
    let query = '';
    let selectMode = false;
    let showCleanup = false;
    const selectedIds = new Set();

    function getFilteredPages() {
      const q = query.trim().toLowerCase();
      return allPages.filter(p => {
        if (selectedFolder === '__none__' && p.folder) return false;
        if (selectedFolder !== '__all__' && selectedFolder !== '__none__' && (p.folder || '') !== selectedFolder) return false;
        if (q && !`${p.title || ''} ${p.folder || ''}`.toLowerCase().includes(q)) return false;
        return true;
      });
    }

    async function deleteSinglePage(page, triggerBtn) {
      if (!window.confirm(`确认永久删除页面「${page.title}」？此操作不可恢复。`)) return;
      if (triggerBtn) { triggerBtn.disabled = true; triggerBtn.textContent = '…'; }
      try {
        await request('/api/pages/' + encodeURIComponent(page.id), 'DELETE');
        pageDetailCache.delete(page.id);
        selectedIds.delete(page.id);
        allPages = allPages.filter(item => item.id !== page.id);
        updatePagesBadge(allPages.length, allPages);
        workspaceTabs?.close(`page:${page.id}`, currentWorkspaceTabId());
        syncWorkspaceTabs();
        paintList();
      } catch (err) {
        if (triggerBtn) {
          triggerBtn.disabled = false;
          triggerBtn.textContent = '删除';
        }
        alert(err.message || '删除页面失败');
      }
    }

    function buildPageCard(page, { showFolderPill = true } = {}) {
      const card = el('article', null, 'station-card ws-page-card' + (selectedIds.has(page.id) ? ' ws-page-selected' : ''));
      if (selectMode) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'ws-page-checkbox';
        cb.checked = selectedIds.has(page.id);
        cb.setAttribute('aria-label', `选择页面 ${page.title}`);
        cb.onchange = () => {
          if (cb.checked) selectedIds.add(page.id);
          else selectedIds.delete(page.id);
          card.classList.toggle('ws-page-selected', cb.checked);
          paintBatchBar();
        };
        card.append(cb);
      }

      const main = el('div', null, 'ws-page-main');
      const titleLink = el('a', page.title, 'ws-page-title-link');
      titleLink.href = '/pages/' + encodeURIComponent(page.id);
      titleLink.target = '_blank';
      titleLink.rel = 'noopener';
      titleLink.addEventListener('click', (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        navigate({ view: 'page-item', id: page.id, title: page.title }, titleLink);
      });

      const meta = el('div', null, 'ws-page-meta');
      if (showFolderPill && page.folder) meta.append(el('span', page.folder, 'ws-pill ws-pill-info'));
      const timeLabel = formatPageTime(page.updatedAt || page.createdAt);
      if (timeLabel) meta.append(el('span', `更新于 ${timeLabel}`, 'station-meta'));
      main.append(titleLink, meta);

      const actions = el('div', null, 'station-actions ws-page-actions ws-row-actions');
      const openLink = el('a', '↗', 'ws-row-btn ws-page-open');
      openLink.href = '/pages/' + encodeURIComponent(page.id);
      openLink.target = '_blank';
      openLink.rel = 'noopener';
      openLink.title = '在新标签页打开';
      openLink.setAttribute('aria-label', `在新标签页打开 ${page.title}`);

      const shareBtn = el('button', '分享', 'ws-row-btn station-page-share ws-page-share-btn');
      shareBtn.type = 'button';
      shareBtn.title = '生成 7 天安全分享链接并复制';
      shareBtn.setAttribute('aria-label', `分享页面 ${page.title}`);
      shareBtn.onclick = async (event) => {
        event.stopPropagation();
        if (shareBtn.disabled) return;
        shareBtn.disabled = true;
        shareBtn.dataset.active = '1';
        shareBtn.textContent = '…';
        try {
          const data = await request('/api/pages/' + encodeURIComponent(page.id) + '/share', 'POST', { ttl: '7d' });
          const url = new URL(data.url, location.origin).href;
          const until = data.expiresAt ? new Date(data.expiresAt).toLocaleString('zh-CN', { hour12: false }) : '';
          shareBtn.title = until ? `安全分享链接（有效至 ${until}）` : '安全分享链接';
          try {
            await navigator.clipboard.writeText(url);
            shareBtn.textContent = '已复制';
          } catch {
            window.prompt('安全分享链接（7 天有效）', url);
            shareBtn.textContent = '已生成';
          }
          setTimeout(() => { shareBtn.textContent = '分享'; delete shareBtn.dataset.active; }, 2000);
        } catch (err) {
          shareBtn.textContent = '失败';
          shareBtn.title = err.message || '分享失败';
          setTimeout(() => { shareBtn.textContent = '分享'; delete shareBtn.dataset.active; }, 2000);
        } finally {
          shareBtn.disabled = false;
        }
      };

      const deleteBtn = el('button', '删除', 'ws-row-btn ws-page-delete-btn');
      deleteBtn.type = 'button';
      deleteBtn.title = '永久删除此页面';
      deleteBtn.setAttribute('aria-label', `删除页面 ${page.title}`);
      deleteBtn.onclick = (event) => {
        event.stopPropagation();
        deleteSinglePage(page, deleteBtn);
      };

      actions.append(openLink, shareBtn, deleteBtn);
      card.append(main, actions);
      card.addEventListener('click', (event) => {
        if (event.target?.closest?.('a, button, input, label')) return;
        if (selectMode) {
          const cb = card.querySelector('.ws-page-checkbox');
          if (cb) {
            cb.checked = !cb.checked;
            cb.onchange();
          }
          return;
        }
        navigate({ view: 'page-item', id: page.id, title: page.title }, card);
      });
      return card;
    }

    function paintBatchBar() {
      batchBar.hidden = !selectMode;
      if (!selectMode) return;
      const filtered = getFilteredPages();
      const filteredIds = filtered.map(p => p.id);
      const count = selectedIds.size;
      const statusText = el('span', `已选 ${count} / ${filtered.length} 个页面`, 'station-meta');
      const barActions = el('div', null, 'station-actions');
      barActions.append(
        button('全选当前', () => { for (const id of filteredIds) selectedIds.add(id); paintList(); }),
        button('取消全选', () => { selectedIds.clear(); paintList(); }),
        action(`删除已选（${count}）`, async () => {
          if (!selectedIds.size) return;
          const ids = [...selectedIds];
          if (!window.confirm(`确认永久删除已选中的 ${ids.length} 个页面？此操作不可恢复。`)) return;
          await request('/api/pages/cleanup', 'POST', { ids });
          selectedIds.clear();
          await loadPages();
        }, 'station-danger'),
      );
      const delBtn = barActions.lastElementChild;
      if (delBtn && count === 0) delBtn.disabled = true;
      batchBar.replaceChildren(statusText, barActions);
    }

    function paintCleanupPanel() {
      cleanupPanel.hidden = !showCleanup;
      if (!showCleanup) return;
      const scopeLabel = selectedFolder === '__all__' ? '全部目录' : selectedFolder === '__none__' ? '未归档' : `目录「${selectedFolder}」`;
      const desc = el('p', `按条件清理（当前范围：${scopeLabel}）`, 'station-meta');
      const row = el('div', null, 'ws-pages-cleanup-row');
      const modeSelect = document.createElement('select');
      modeSelect.setAttribute('aria-label', '清理规则');
      for (const [val, text] of [
        ['older:30', '清理 30 天前页面'],
        ['older:7', '清理 7 天前页面'],
        ['keep:20', '仅保留最新 20 篇'],
        ['keep:5', '仅保留最新 5 篇'],
        ['all', '清空当前范围内全部页面'],
      ]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        modeSelect.append(opt);
      }
      const feedback = el('p', '', 'station-meta');

      function buildCleanupPayload(dryRun) {
        const payload = { dryRun };
        if (selectedFolder === '__none__') payload.folder = '';
        else if (selectedFolder !== '__all__') payload.folder = selectedFolder;
        const val = modeSelect.value;
        if (val.startsWith('older:')) payload.olderThanDays = Number(val.slice(6));
        else if (val.startsWith('keep:')) payload.keepLatest = Number(val.slice(5));
        else if (val === 'all') payload.keepLatest = 0;
        return payload;
      }

      const previewBtn = action('预览命中', async () => {
        const res = await request('/api/pages/cleanup', 'POST', buildCleanupPayload(true));
        feedback.textContent = res.matchedCount
          ? `预计清理 ${res.matchedCount} 个页面（示例：${(res.matched || []).slice(0, 3).map(p => p.title).join('、')}）`
          : '当前条件下没有需要清理的页面。';
      });
      const runBtn = action('执行清理', async () => {
        const preview = await request('/api/pages/cleanup', 'POST', buildCleanupPayload(true));
        if (!preview.matchedCount) {
          feedback.textContent = '当前条件下没有需要清理的页面。';
          return;
        }
        if (!window.confirm(`确认永久清理 ${preview.matchedCount} 个页面（范围：${scopeLabel}）？此操作不可恢复。`)) return;
        const res = await request('/api/pages/cleanup', 'POST', buildCleanupPayload(false));
        feedback.textContent = `已清理 ${res.deletedCount} 个页面。`;
        selectedIds.clear();
        await loadPages();
      }, 'station-danger');

      row.append(modeSelect, previewBtn, runBtn);
      cleanupPanel.replaceChildren(desc, row, feedback);
    }

    function paintToolbar() {
      if (currentRevision !== revision) return;
      const barNodes = [];
      if (selectMode) {
        barNodes.push(button('退出批量', () => {
          selectMode = false;
          selectedIds.clear();
          paintToolbar();
          paintList();
        }, 'ws-topbar-btn is-active'));
      }
      if (showCleanup) {
        barNodes.push(button('收起清理', () => {
          showCleanup = false;
          paintToolbar();
          paintCleanupPanel();
        }, 'ws-topbar-btn is-active'));
      }
      barNodes.push(action('刷新', loadPages, 'ws-topbar-btn'));
      barNodes.push(createTopbarOverflowMenu([
        {
          label: selectMode ? '退出批量删除' : '批量删除',
          action: () => {
            selectMode = !selectMode;
            if (!selectMode) selectedIds.clear();
            paintToolbar();
            paintList();
          },
        },
        {
          label: showCleanup ? '收起清理旧页' : '清理旧页',
          action: () => {
            showCleanup = !showCleanup;
            paintToolbar();
            paintCleanupPanel();
          },
        },
        {
          label: depth < 2 ? '返回会话' : '返回',
          title: '返回会话（Esc）',
          action: back,
        },
      ]));
      tools.replaceChildren(...barNodes);
    }

    function paintList() {
      const folderNames = [];
      let hasUngrouped = false;
      for (const p of allPages) {
        if (p.folder) {
          if (!folderNames.includes(p.folder)) folderNames.push(p.folder);
        } else {
          hasUngrouped = true;
        }
      }
      if (selectedFolder !== '__all__' && selectedFolder !== '__none__' && !folderNames.includes(selectedFolder)) {
        selectedFolder = '__all__';
      }

      const filters = [['__all__', `全部（${allPages.length}）`], ...folderNames.map(f => [f, f])];
      if (hasUngrouped && folderNames.length) filters.push(['__none__', '未归档']);
      filterBar.replaceChildren();
      for (const [key, label] of filters) {
        const btn = el('button', label, 'ws-filter-btn' + (selectedFolder === key ? ' active' : ''));
        btn.type = 'button';
        btn.setAttribute('aria-pressed', String(selectedFolder === key));
        btn.addEventListener('click', () => { selectedFolder = key; paintList(); paintCleanupPanel(); });
        filterBar.append(btn);
      }

      const filtered = getFilteredPages();

      if (currentRevision === revision && headMeta) {
        const summary = allPages.length
          ? (filtered.length === allPages.length ? `共 ${allPages.length} 篇` : `${filtered.length} / ${allPages.length} 篇`)
          : '暂无已发布页面';
        headMeta.textContent = summary;
        headMeta.hidden = false;
      }

      paintBatchBar();
      paintCleanupPanel();

      listHost.replaceChildren();
      if (!filtered.length) {
        listHost.append(el('p', allPages.length ? '没有匹配的页面。' : '暂无已发布的页面。', 'station-empty'));
        return;
      }

      let groupedEntries = null;
      if (selectedFolder === '__all__') {
        if (folderNames.length > 0) {
          const grouped = new Map();
          for (const p of filtered) {
            const key = p.folder || '未归档';
            if (!grouped.has(key)) grouped.set(key, []);
            grouped.get(key).push(p);
          }
          groupedEntries = [...grouped.entries()].map(([label, items]) => ({ label, items }));
        } else {
          const enriched = filtered.map(p => ({ ...p, updatedAtMs: Date.parse(p.updatedAt || p.createdAt || '') || 0 }));
          const timeBuckets = groupOutboxPreviewItems(enriched);
          if (timeBuckets.length > 1 && timeBuckets[0].label) {
            groupedEntries = timeBuckets;
          }
        }
      }

      if (groupedEntries && groupedEntries.length > 0) {
        if (groupedEntries.length >= 2) {
          const allCollapsed = groupedEntries.every(g => collapsedOutboxGroups.has(g.label));
          const toggleAllBtn = el('button', allCollapsed ? '全部展开' : '全部折叠', 'ws-filter-btn ws-filter-toggle-all');
          toggleAllBtn.type = 'button';
          toggleAllBtn.onclick = () => {
            if (allCollapsed) {
              for (const g of groupedEntries) collapsedOutboxGroups.delete(g.label);
            } else {
              for (const g of groupedEntries) collapsedOutboxGroups.add(g.label);
            }
            saveCollapsedOutboxGroups();
            renderOutboxPreview();
            paintList();
          };
          filterBar.append(toggleAllBtn);
        }
        const searchingOverview = Boolean(query.trim());
        for (const { label, items } of groupedEntries) {
          const group = el('details', null, 'ws-inbox-section ws-inbox-collapsible');
          group.dataset.outboxGroup = label;
          group.open = searchingOverview || !collapsedOutboxGroups.has(label);
          group.addEventListener('toggle', () => {
            if (searchingOverview) return;
            if (group.open) collapsedOutboxGroups.delete(label);
            else collapsedOutboxGroups.add(label);
            saveCollapsedOutboxGroups();
            renderOutboxPreview();
          });
          const head = el('summary', null, 'ws-inbox-section-head');
          head.append(el('h3', `${label}（${items.length}）`));
          const bodyList = el('div', null, 'ws-pages-list');
          const hideRedundantFolder = folderNames.length > 0;
          for (const page of items) bodyList.append(buildPageCard(page, { showFolderPill: !hideRedundantFolder }));
          group.append(head, bodyList);
          listHost.append(group);
        }
      } else {
        const bodyList = el('div', null, 'ws-pages-list');
        for (const page of filtered) bodyList.append(buildPageCard(page));
        listHost.append(bodyList);
      }
    }

    async function loadPages() {
      const data = await request('/api/pages');
      if (currentRevision !== revision || !view.isConnected) return;
      allPages = data.pages || [];
      const liveSet = new Set(allPages.map(p => p.id));
      for (const id of [...selectedIds]) {
        if (!liveSet.has(id)) selectedIds.delete(id);
      }
      updatePagesBadge(allPages.length, allPages);
      paintList();
    }

    searchInput.addEventListener('input', () => {
      query = searchInput.value;
      paintList();
    });

    paintToolbar();
    await loadPages();
    return {
      removePage(pageId) {
        if (currentRevision !== revision || !view.isConnected) return;
        selectedIds.delete(pageId);
        allPages = allPages.filter(item => item.id !== pageId);
        paintList();
      },
    };
  }

  async function renderSinglePageView(hostNode, initialPageId, currentRevision) {
    const view = el('section', null, 'ws-native-page-reader');
    const shell = el('div', null, 'ws-native-page-shell');
    const stage = el('div', null, 'ws-native-page-stage');
    const drawer = el('aside', null, 'ws-page-annotate-drawer');
    drawer.hidden = true;
    drawer.setAttribute('aria-label', '页面批注');
    shell.append(stage, drawer);
    view.append(shell);
    hostNode.replaceChildren(view);

    let activeFrame = null;
    let currentPage = null;
    let loadSeq = 0;
    let frameSeq = 0;
    let annotateOpen = false;
    let selectedParagraph = null;
    let busyActionSeq = null;
    let disposed = false;
    let feedbackPollTimer = null;
    let feedbackPolling = false;
    let pendingPageHash = safeAnchorHash(route?.hash || '');
    let lastRenderedCommentsSig = '';
    let deferredCommentsRender = false;
    let composingFollowUp = false;
    const expandedReplies = new Set();
    const followUpDrafts = new Map();

    const isCommentBusy = () => busyActionSeq !== null && busyActionSeq === loadSeq;

    const isEntryAwaitingReply = (entry, resolved = false) => Boolean(
      entry && !resolved && entry.delivery?.commandId
      && ['accepted', 'unknown', 'dispatching'].includes(entry.delivery.status)
      && (!entry.reply || entry.reply.status === 'running')
    );

    const hasUnsettledCommentEntry = (c) => Boolean(
      c && (
        isEntryAwaitingReply(c, false)
        || (Array.isArray(c.followUps) && c.followUps.some(fu => isEntryAwaitingReply(fu, false)))
      )
    );

    const isCommentAwaitingReply = (c) => Boolean(c && !c.resolved && hasUnsettledCommentEntry(c));

    const replyNavHandlers = {
      onOpenPage: (targetPageId, pHash) => openPageItemDirect(targetPageId, '', null, { hash: pHash }),
      onOpenBlackboard: (bbId, docPath, bHash) => navigate({
        view: 'docs',
        bbId,
        ...(docPath ? { docPath } : {}),
        ...(bHash ? { hash: bHash } : {}),
      }),
    };

    function stopFeedbackPoll() {
      if (feedbackPollTimer) {
        clearTimeout(feedbackPollTimer);
        feedbackPollTimer = null;
      }
    }

    function scheduleFeedbackPoll(delayMs = 2500) {
      stopFeedbackPoll();
      if (disposed || !currentPage?.id) return;
      if (!(currentPage.comments || []).some(isCommentAwaitingReply)) return;
      feedbackPollTimer = setTimeout(() => {
        feedbackPollTimer = null;
        void pollFeedbackUpdates();
      }, delayMs);
    }

    function collectAwaitingKeys(comments) {
      const keys = new Set();
      for (const c of comments || []) {
        if (!c || c.resolved) continue;
        if (isEntryAwaitingReply(c, false)) keys.add(c.id);
        for (const fu of c.followUps || []) {
          if (isEntryAwaitingReply(fu, false)) keys.add(`${c.id}:${fu.id}`);
        }
      }
      return keys;
    }

    function hasNewlyCompletedReply(prevAwaiting, comments) {
      if (!prevAwaiting.size) return false;
      for (const c of comments || []) {
        if (!c) continue;
        if (prevAwaiting.has(c.id) && c.reply?.status === 'completed') return true;
        for (const fu of c.followUps || []) {
          if (prevAwaiting.has(`${c.id}:${fu.id}`) && fu.reply?.status === 'completed') return true;
        }
      }
      return false;
    }

    function applyFreshPage(fresh, { autoReloadFrame = true, forceRender = false } = {}) {
      if (disposed || currentRevision !== revision || !fresh || fresh.id !== currentPage?.id) return;
      const prevHash = currentPage?.contentHash || '';
      const prevAwaiting = collectAwaitingKeys(currentPage?.comments);
      currentPage = fresh;
      cachePageDetail(fresh);
      const pageChanged = Boolean(prevHash && fresh.contentHash && fresh.contentHash !== prevHash);
      const newlyReplied = hasNewlyCompletedReply(prevAwaiting, fresh.comments);
      if (pageChanged && autoReloadFrame) {
        mountFrame(fresh);
        paintPageTopbar(fresh);
        drawerStatus.textContent = '页面已由 Agent 自动更新，批注结果已同步。';
        showSidebarToast('页面已由 Agent 自动更新');
      } else if (newlyReplied) {
        drawerStatus.textContent = 'Agent 回复已自动返回到批注下方。';
        if (!annotateOpen) showSidebarToast('批注回复已返回，点击右上角「批注」查看');
      }
      const nextSig = JSON.stringify({ h: fresh.contentHash || '', s: fresh.source?.session || '', c: fresh.comments || [] });
      const activeEl = document.activeElement;
      const typingFollowUp = Boolean(
        composingFollowUp
        || (activeEl && activeEl.tagName === 'TEXTAREA' && activeEl.dataset?.followupFor && commentList.contains(activeEl)),
      );
      if (forceRender || nextSig !== lastRenderedCommentsSig || !commentList.childElementCount) {
        if (typingFollowUp && !forceRender) {
          deferredCommentsRender = true;
        } else {
          deferredCommentsRender = false;
          lastRenderedCommentsSig = nextSig;
          renderCommentsList();
        }
      } else {
        syncAnnotateMode();
      }
      if ((fresh.comments || []).some(isCommentAwaitingReply)) scheduleFeedbackPoll();
      else stopFeedbackPoll();
      return { pageChanged, newlyReplied };
    }

    async function pollFeedbackUpdates({ revalidateOnly = false } = {}) {
      if (disposed || !currentPage?.id || isCommentBusy() || feedbackPolling) {
        if (!disposed && revalidateOnly && feedbackPolling) {
          const seq = loadSeq;
          setTimeout(() => { if (!disposed && seq === loadSeq) void pollFeedbackUpdates({ revalidateOnly: true }); }, 400);
          return;
        }
        if (!disposed && (currentPage?.comments || []).some(isCommentAwaitingReply)) scheduleFeedbackPoll(3000);
        return;
      }
      if (document.hidden) {
        scheduleFeedbackPoll(3500);
        return;
      }
      const expectedSeq = loadSeq;
      const targetPageId = currentPage.id;
      feedbackPolling = true;
      try {
        const fresh = await request('/api/pages/' + encodeURIComponent(targetPageId));
        if (disposed || currentRevision !== revision || expectedSeq !== loadSeq || isCommentBusy() || currentPage?.id !== targetPageId) return;
        applyFreshPage(fresh, { autoReloadFrame: true });
      } catch {
        if (!disposed && expectedSeq === loadSeq && currentPage?.id === targetPageId && (currentPage.comments || []).some(isCommentAwaitingReply)) {
          scheduleFeedbackPoll(4000);
        }
      } finally {
        feedbackPolling = false;
      }
    }

    function onVisibilityChange() {
      if (!document.hidden && !disposed && (currentPage?.comments || []).some(isCommentAwaitingReply)) {
        scheduleFeedbackPoll(400);
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange);

    const drawerHead = el('div', null, 'ws-annotate-head');
    const drawerTitle = el('strong', '页面批注');
    const drawerClose = el('button', '×', 'ws-topbar-btn ws-topbar-icon');
    drawerClose.type = 'button';
    drawerClose.setAttribute('aria-label', '关闭批注面板');
    drawerHead.append(drawerTitle, drawerClose);

    const drawerHint = el('p', '点击正文段落或选中文字即可自动引用，也可以直接填写全文反馈。', 'station-meta ws-annotate-hint');
    const quoteInput = document.createElement('textarea');
    quoteInput.rows = 2;
    quoteInput.maxLength = 8000;
    quoteInput.placeholder = '点击正文自动引用，或手动粘贴片段（可选）';
    const noteInput = document.createElement('textarea');
    noteInput.rows = 3;
    noteInput.maxLength = 4000;
    noteInput.placeholder = '填写修改意见或反馈…';
    const saveCommentBtn = el('button', '保存批注', 'station-primary');
    saveCommentBtn.type = 'button';
    const sendCommentsBtn = el('button', '发送待处理批注', 'station-secondary');
    sendCommentsBtn.type = 'button';
    const drawerActions = el('div', null, 'station-actions ws-annotate-actions');
    drawerActions.append(saveCommentBtn, sendCommentsBtn);
    const drawerStatus = el('p', '', 'station-meta ws-annotate-status');
    drawerStatus.setAttribute('role', 'status');
    const commentList = el('ul', null, 'ws-annotate-list');
    const drawerForm = el('div', null, 'ws-annotate-form');
    drawerForm.append(
      drawerHint,
      field('引用段落', quoteInput),
      field('批注内容', noteInput),
      drawerActions,
      drawerStatus,
    );
    drawer.append(drawerHead, drawerForm, commentList);

    let annotateToggleBtn = null;

    function syncAnnotateMode() {
      if (annotateToggleBtn) {
        const list = Array.isArray(currentPage?.comments) ? currentPage.comments : [];
        const count = list.length;
        const awaitingCount = list.filter(isCommentAwaitingReply).length;
        if (awaitingCount > 0) annotateToggleBtn.textContent = `批注 (${count} · 处理中)`;
        else annotateToggleBtn.textContent = count > 0 ? `批注 (${count})` : '批注';
        annotateToggleBtn.setAttribute('aria-expanded', String(annotateOpen));
        annotateToggleBtn.classList.toggle('is-active', annotateOpen);
      }
      drawer.hidden = !annotateOpen;
      try {
        activeFrame?.contentWindow?.postMessage({ type: 'codeck:annotate', enabled: annotateOpen }, '*');
      } catch {}
    }

    function buildEntryReplyNode(entry, { resolved = false, expandKey = '', fallbackTitle = 'Agent 回复' } = {}) {
      const awaiting = isEntryAwaitingReply(entry, resolved);
      if (!awaiting && !entry.reply) return null;
      const rStatus = awaiting ? 'running' : (entry.reply?.status || 'completed');
      const box = el('div', null, `ws-annotate-reply is-${rStatus}`);
      const head = el('div', null, 'ws-annotate-reply-head');
      const titleText = awaiting
        ? (entry.reply?.text ? 'Agent 回复中…' : '等待 Agent 处理，结果将自动返回…')
        : ({ completed: fallbackTitle, error: '处理异常', timeout: '等待回复超时', session_gone: '来源会话不可用' }[rStatus] || fallbackTitle);
      head.append(el('strong', titleText));
      if (entry.reply?.pageUpdated) head.append(el('span', '页面已更新', 'ws-annotate-reply-badge'));
      if (entry.reply?.sharedBatch) head.append(el('span', '批量回复', 'ws-annotate-reply-badge is-muted'));
      const timeLabel = entry.reply?.at ? formatPageTime(entry.reply.at) : '';
      if (timeLabel) head.append(el('span', timeLabel, 'ws-annotate-reply-time'));
      box.append(head);

      const text = String(entry.reply?.text || '').trim();
      const errText = String(entry.reply?.error || '').trim();
      if (text) {
        const isLong = text.length > 420 || text.split('\n').length > 8;
        const expanded = expandedReplies.has(expandKey);
        const body = el('div', null, `ws-annotate-reply-body${isLong && !expanded ? ' is-clamped' : ''}`);
        renderSafeMarkdownNodes(body, text, replyNavHandlers);
        box.append(body);
        if (isLong) {
          const toggleBtn = el('button', expanded ? '收起' : '展开全部', 'ws-topbar-btn ws-annotate-reply-more');
          toggleBtn.type = 'button';
          toggleBtn.onclick = () => {
            if (expanded) expandedReplies.delete(expandKey);
            else expandedReplies.add(expandKey);
            renderCommentsList();
          };
          box.append(toggleBtn);
        }
      }
      if (errText) {
        box.append(el('p', errText, 'ws-annotate-reply-error'));
      }
      return box;
    }

    function commentStatusText(c) {
      if (c.resolved) return '已解决';
      const followUps = Array.isArray(c.followUps) ? c.followUps : [];
      const latestFu = followUps.length ? followUps[followUps.length - 1] : null;
      if (isCommentAwaitingReply(c)) {
        const activeEntry = (latestFu && isEntryAwaitingReply(latestFu, false)) ? latestFu : c;
        return activeEntry.delivery?.status === 'unknown' ? '投递待核实 · 等待回复…' : '已发送 · 等待回复…';
      }
      const primary = latestFu || c;
      if (primary.reply?.status === 'completed') {
        const suffix = followUps.length ? `（共 ${followUps.length} 轮追问）` : '';
        return `${primary.reply.pageUpdated ? '已回复 · 页面已更新' : '已回复'}${suffix}`;
      }
      if (primary.reply?.status === 'error') return '回复异常';
      if (primary.reply?.status === 'timeout') return '等待回复超时';
      if (primary.reply?.status === 'session_gone') return '来源会话已变更';
      if (primary.delivery) {
        return ({ accepted: '已尝试发送', unknown: '发送未确认，勿重复提交', dispatching: '投递结果待核实' }[primary.delivery.status] || primary.delivery.status);
      }
      return '待发送';
    }

    function renderCommentsList() {
      commentList.replaceChildren();
      const comments = Array.isArray(currentPage?.comments) ? currentPage.comments : [];
      const hash = currentPage?.contentHash || '';
      const hasSource = Boolean(currentPage?.source?.session);
      const pendingSendCount = comments.filter(c => !c.resolved && !c.delivery).length;
      const busyNow = isCommentBusy();
      saveCommentBtn.disabled = busyNow || !hasSource;
      sendCommentsBtn.disabled = busyNow || !hasSource || pendingSendCount === 0;
      sendCommentsBtn.textContent = pendingSendCount > 0 ? `发送待处理 (${pendingSendCount})` : '发送待处理批注';
      if (!hasSource && !drawerStatus.textContent) {
        drawerStatus.textContent = '页面未关联来源会话，无法回传批注。';
      }
      if (!comments.length) {
        commentList.append(el('li', '暂无批注', 'station-meta ws-annotate-empty'));
      } else {
        for (const c of comments) {
          const li = el('li', null, `ws-annotate-item${c.resolved ? ' is-resolved' : ''}`);
          if (c.quote) {
            const quoteEl = el('blockquote', c.quote.length > 160 ? `${c.quote.slice(0, 159)}…` : c.quote, 'ws-annotate-quote');
            if (Number.isSafeInteger(c.paragraph) && (!c.contentHash || c.contentHash === hash)) {
              quoteEl.classList.add('is-clickable');
              quoteEl.title = '点击定位到正文段落';
              quoteEl.onclick = () => {
                try { activeFrame?.contentWindow?.postMessage({ type: 'codeck:focus-paragraph', paragraph: c.paragraph }, '*'); } catch {}
              };
            }
            li.append(quoteEl);
          }
          li.append(el('p', c.text, 'ws-annotate-text'));
          const replyNode = buildEntryReplyNode(c, { resolved: c.resolved, expandKey: c.id });
          if (replyNode) li.append(replyNode);

          const followUps = Array.isArray(c.followUps) ? c.followUps : [];
          if (followUps.length) {
            const thread = el('div', null, 'ws-annotate-followup-thread');
            for (const fu of followUps) {
              const fuBox = el('div', null, 'ws-annotate-followup-item');
              const fuTime = (fu.at || fu.createdAt) ? formatPageTime(fu.at || fu.createdAt) : '';
              const fuHead = el('div', null, 'ws-annotate-followup-head');
              fuHead.append(el('span', '追问', 'ws-annotate-followup-tag'));
              if (fuTime) fuHead.append(el('span', fuTime, 'ws-annotate-reply-time'));
              fuBox.append(fuHead, el('p', fu.text, 'ws-annotate-followup-q'));
              const fuReplyNode = buildEntryReplyNode(fu, {
                resolved: c.resolved,
                expandKey: `${c.id}:${fu.id}`,
                fallbackTitle: 'Agent 回复',
              });
              if (fuReplyNode) {
                fuBox.append(fuReplyNode);
              } else if (fu.delivery) {
                const stText = ({ accepted: '已发送', unknown: '发送未确认，勿重复提交', dispatching: '投递结果待核实' }[fu.delivery.status] || fu.delivery.status);
                fuBox.append(el('small', stText, 'station-meta'));
              }
              thread.append(fuBox);
            }
            li.append(thread);
          }

          const draft = followUpDrafts.get(c.id);
          if (draft?.open) {
            const composer = el('div', null, 'ws-annotate-followup-composer');
            const ta = document.createElement('textarea');
            ta.rows = 2;
            ta.maxLength = 4000;
            ta.dataset.followupFor = c.id;
            ta.placeholder = '输入追问内容（将携带原引用与前序问答发给来源会话，Ctrl/Cmd+Enter 发送）…';
            ta.value = draft.text || '';
            ta.disabled = busyNow;
            ta.oninput = () => {
              const cur = followUpDrafts.get(c.id);
              if (cur) cur.text = ta.value;
            };
            ta.addEventListener('compositionstart', () => { composingFollowUp = true; });
            ta.addEventListener('compositionend', () => { composingFollowUp = false; });
            ta.addEventListener('blur', () => {
              setTimeout(() => {
                if (disposed || currentRevision !== revision) return;
                const ae = document.activeElement;
                const stillTyping = Boolean(
                  composingFollowUp
                  || (ae && ae.tagName === 'TEXTAREA' && ae.dataset?.followupFor && commentList.contains(ae)),
                );
                if (deferredCommentsRender && !stillTyping && !isCommentBusy()) {
                  deferredCommentsRender = false;
                  lastRenderedCommentsSig = JSON.stringify({
                    h: currentPage?.contentHash || '',
                    s: currentPage?.source?.session || '',
                    c: currentPage?.comments || [],
                  });
                  renderCommentsList();
                }
              }, 120);
            });
            const submitFollowUp = () => runCommentAction(async ({ targetPageId, targetSession, actionSeq, isStale }) => {
              const text = (followUpDrafts.get(c.id)?.text || '').trim();
              if (!text) {
                ta.focus();
                throw new Error('请先输入追问内容');
              }
              const result = await request(
                `/api/pages/${encodeURIComponent(targetPageId)}/comments/${encodeURIComponent(c.id)}/followup`,
                'POST',
                { text },
              );
              if (isStale()) return;
              followUpDrafts.delete(c.id);
              composingFollowUp = false;
              deferredCommentsRender = false;
              await reloadComments({ expectedSeq: actionSeq, expectedPageId: targetPageId, forceRender: true });
              if (isStale()) return;
              drawerStatus.textContent = result?.status === 'accepted'
                ? `追问已发送到会话 ${targetSession}，回复将自动返回到追问下方…`
                : '追问投递结果待核实，不会自动重发；如会话已收到回复会自动同步。';
              scheduleFeedbackPoll(2000);
            });
            ta.addEventListener('keydown', (ev) => {
              if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
                ev.preventDefault();
                void submitFollowUp();
              }
            });
            const compActs = el('div', null, 'station-actions');
            const sendFuBtn = el('button', '发送追问', 'station-primary');
            sendFuBtn.type = 'button';
            sendFuBtn.disabled = busyNow;
            sendFuBtn.onclick = () => void submitFollowUp();
            const cancelFuBtn = el('button', '取消', 'ws-topbar-btn');
            cancelFuBtn.type = 'button';
            cancelFuBtn.disabled = busyNow;
            cancelFuBtn.onclick = () => {
              followUpDrafts.delete(c.id);
              composingFollowUp = false;
              deferredCommentsRender = false;
              renderCommentsList();
            };
            compActs.append(sendFuBtn, cancelFuBtn);
            composer.append(ta, compActs);
            li.append(composer);
          }

          const statusParts = [
            c.contentHash && hash && c.contentHash !== hash ? '旧版批注' : '',
            commentStatusText(c),
          ].filter(Boolean);
          const metaRow = el('div', null, 'ws-annotate-item-foot');
          metaRow.append(el('small', statusParts.join(' · '), 'station-meta'));
          const itemBtns = el('div', null, 'ws-annotate-item-actions');
          const hasRecoverableFailure = ['timeout', 'error', 'session_gone'].includes(c.reply?.status)
            || followUps.some(fu => ['timeout', 'error', 'session_gone'].includes(fu.reply?.status));
          if (hasSource && c.delivery?.commandId && !hasUnsettledCommentEntry(c)) {
            const fuToggleBtn = el('button', draft?.open ? '收起追问' : '追问', 'ws-topbar-btn');
            fuToggleBtn.type = 'button';
            fuToggleBtn.disabled = busyNow;
            fuToggleBtn.onclick = () => {
              const opening = !draft?.open;
              if (!opening) followUpDrafts.delete(c.id);
              else followUpDrafts.set(c.id, { open: true, text: draft?.text || '' });
              renderCommentsList();
              if (opening) {
                const box = commentList.querySelector(`textarea[data-followup-for="${CSS.escape(c.id)}"]`);
                if (box) box.focus();
              }
            };
            itemBtns.append(fuToggleBtn);
          }
          if (isCommentAwaitingReply(c) || hasRecoverableFailure) {
            const syncBtn = el('button', '刷新回复', 'ws-topbar-btn');
            syncBtn.type = 'button';
            syncBtn.disabled = busyNow;
            syncBtn.onclick = () => runCommentAction(async ({ targetPageId, isStale }) => {
              const syncRes = await request(`/api/pages/${encodeURIComponent(targetPageId)}/feedback/sync`, 'POST', {});
              if (isStale()) return;
              const reloadRes = await reloadComments({ autoReloadFrame: true, expectedSeq: loadSeq, expectedPageId: targetPageId });
              if (!isStale() && !reloadRes?.pageChanged && !syncRes.synced && syncRes.pending > 0) {
                drawerStatus.textContent = 'Agent 仍在处理中，完成后会自动回填。';
              }
            });
            itemBtns.append(syncBtn);
          }
          if ((c.reply || followUps.some(fu => fu.reply)) && currentPage?.source?.session) {
            const jumpBtn = el('button', '原会话', 'ws-topbar-btn');
            jumpBtn.type = 'button';
            jumpBtn.title = `跳转到来源会话 ${currentPage.source.session}`;
            jumpBtn.onclick = () => jumpByName(currentPage.source.session);
            itemBtns.append(jumpBtn);
          }
          const resolveBtn = el('button', c.resolved ? '重新打开' : '标记解决', 'ws-topbar-btn');
          resolveBtn.type = 'button';
          resolveBtn.disabled = busyNow;
          resolveBtn.onclick = () => runCommentAction(async ({ targetPageId, isStale }) => {
            await request(`/api/pages/${encodeURIComponent(targetPageId)}/comments/${encodeURIComponent(c.id)}`, 'PATCH', {
              resolved: !c.resolved,
            });
            if (isStale()) return;
            await reloadComments({ expectedSeq: loadSeq, expectedPageId: targetPageId });
          });
          itemBtns.append(resolveBtn);
          metaRow.append(itemBtns);
          li.append(metaRow);
          commentList.append(li);
        }
      }
      syncAnnotateMode();
    }

    async function reloadComments({ autoReloadFrame = true, expectedSeq = loadSeq, expectedPageId = currentPage?.id, forceRender = false } = {}) {
      if (!expectedPageId || disposed) return null;
      const fresh = await request('/api/pages/' + encodeURIComponent(expectedPageId));
      if (disposed || currentRevision !== revision || expectedSeq !== loadSeq || currentPage?.id !== expectedPageId) return null;
      return applyFreshPage(fresh, { autoReloadFrame, forceRender });
    }

    async function runCommentAction(fn) {
      if (isCommentBusy() || !currentPage?.id) return;
      const actionSeq = loadSeq;
      const targetPageId = currentPage.id;
      const targetSession = currentPage.source?.session || '';
      const targetHash = currentPage.contentHash || '';
      const isStale = () => disposed || actionSeq !== loadSeq || currentPage?.id !== targetPageId;
      busyActionSeq = actionSeq;
      drawerStatus.textContent = '';
      renderCommentsList();
      try {
        await fn({ targetPageId, targetSession, targetHash, actionSeq, isStale });
      } catch (err) {
        if (!isStale()) drawerStatus.textContent = err?.message || '批注操作失败';
      } finally {
        if (busyActionSeq === actionSeq) busyActionSeq = null;
        if (!disposed) renderCommentsList();
      }
    }

    drawerClose.onclick = () => {
      annotateOpen = false;
      syncAnnotateMode();
    };
    saveCommentBtn.onclick = () => runCommentAction(async ({ targetPageId, targetHash, actionSeq, isStale }) => {
      const text = noteInput.value.trim();
      if (!text) {
        noteInput.focus();
        throw new Error('请先填写批注内容');
      }
      await request(`/api/pages/${encodeURIComponent(targetPageId)}/comments`, 'POST', {
        text,
        quote: quoteInput.value,
        paragraph: selectedParagraph,
        contentHash: targetHash,
      });
      if (isStale()) return;
      noteInput.value = '';
      quoteInput.value = '';
      selectedParagraph = null;
      await reloadComments({ expectedSeq: actionSeq, expectedPageId: targetPageId });
      if (!isStale()) drawerStatus.textContent = '批注已保存。';
    });
    sendCommentsBtn.onclick = () => runCommentAction(async ({ targetPageId, targetSession, actionSeq, isStale }) => {
      const ids = (currentPage?.comments || []).filter(c => !c.resolved && !c.delivery).map(c => c.id);
      if (!ids.length) throw new Error('没有待发送的批注');
      const result = await request(`/api/pages/${encodeURIComponent(targetPageId)}/feedback`, 'POST', { ids });
      if (isStale()) return;
      await reloadComments({ expectedSeq: actionSeq, expectedPageId: targetPageId });
      if (isStale()) return;
      drawerStatus.textContent = result?.status === 'accepted'
        ? `已发送到会话 ${targetSession}，结果将自动返回到页面和批注下方…`
        : '投递结果待核实，不会自动重发；如会话已收到回复会自动同步。';
      scheduleFeedbackPoll(2000);
    });

    function scrollToHash(hash) {
      if (!hash) return;
      try {
        activeFrame?.contentWindow?.postMessage({ type: 'codeck:scroll-hash', hash: String(hash) }, '*');
      } catch {}
    }

    function onWindowMessage(event) {
      if (disposed || !activeFrame || event.source !== activeFrame.contentWindow) return;
      if (event.data?.type === 'codeck:open-page' && typeof event.data.pageId === 'string') {
        const nextId = event.data.pageId.trim();
        const nextHash = safeAnchorHash(event.data.hash);
        if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(nextId)) {
          if (nextId === currentPage?.id) {
            if (nextHash) scrollToHash(nextHash);
          } else {
            showSidebarToast(`前往关联页面 /pages/${nextId}${nextHash}`, {
              actionLabel: '打开页面',
              onAction: () => openPageItemDirect(nextId, '', null, { hash: nextHash }),
              timeoutMs: 12000,
            });
          }
        }
        return;
      }
      if (event.data?.type === 'codeck:open-blackboard' && typeof event.data.bbId === 'string') {
        const bbId = event.data.bbId.trim();
        if (/^bb-[a-zA-Z0-9-]+$/.test(bbId)) {
          const rawDoc = typeof event.data.docPath === 'string' ? event.data.docPath.trim() : '';
          const docPath = rawDoc ? safeRelativeDocPath(rawDoc) : '';
          if (rawDoc && !docPath) return;
          const bHash = safeAnchorHash(event.data.hash);
          showSidebarToast(`前往黑板 ${bbId}${docPath ? ` · ${docPath}` : ''}`, {
            actionLabel: '打开黑板',
            onAction: () => navigate({
              view: 'docs',
              bbId,
              ...(docPath ? { docPath } : {}),
              ...(bHash ? { hash: bHash } : {}),
            }),
            timeoutMs: 12000,
          });
        }
        return;
      }
      if (event.data?.type === 'codeck:open-external' && typeof event.data.url === 'string') {
        promptExternalLink(event.data.url);
        return;
      }
      if (!annotateOpen || event.data?.type !== 'codeck:quote' || typeof event.data.quote !== 'string') return;
      quoteInput.value = event.data.quote.slice(0, 8000);
      selectedParagraph = Number.isSafeInteger(event.data.paragraph) ? event.data.paragraph : null;
      noteInput.focus();
    }
    window.addEventListener('message', onWindowMessage);

    function mountFrame(page) {
      const myFrameSeq = ++frameSeq;
      const nextFrame = document.createElement('iframe');
      nextFrame.className = 'ws-native-frame ws-native-frame-pending';
      nextFrame.title = page.title || page.id || 'Outbox';
      nextFrame.setAttribute('sandbox', 'allow-scripts');
      nextFrame.setAttribute('referrerpolicy', 'no-referrer');
      let revealed = false;
      const reveal = () => {
        if (revealed || disposed || !nextFrame.isConnected) return;
        if (myFrameSeq !== frameSeq) {
          nextFrame.remove();
          return;
        }
        revealed = true;
        const previous = activeFrame;
        activeFrame = nextFrame;
        nextFrame.classList.remove('ws-native-frame-pending');
        try {
          nextFrame.contentWindow?.postMessage({ type: 'codeck:annotate', enabled: annotateOpen }, '*');
        } catch {}
        if (previous && previous !== nextFrame) {
          setTimeout(() => {
            if (previous !== activeFrame) previous.remove();
          }, 140);
        }
      };
      nextFrame.addEventListener('load', () => {
        requestAnimationFrame(reveal);
        if (disposed || myFrameSeq !== frameSeq || !nextFrame.isConnected) return;
        try {
          nextFrame.contentWindow?.postMessage({ type: 'codeck:annotate', enabled: annotateOpen }, '*');
          if (pendingPageHash) {
            const hashToScroll = pendingPageHash;
            pendingPageHash = '';
            nextFrame.contentWindow?.postMessage({ type: 'codeck:scroll-hash', hash: hashToScroll }, '*');
          }
        } catch {}
      }, { once: true });
      setTimeout(reveal, 450);
      nextFrame.srcdoc = buildSandboxedPageSrcdoc(page.html, {
        leftAlign: true,
        enablePicker: true,
      });
      stage.append(nextFrame);
    }

    function paintPageTopbar(page) {
      const title = page.title || page.id || 'Outbox';
      heading.textContent = title;
      heading.title = title;
      if (route?.view === 'page-item' && route.id === page.id) {
        route = { ...route, title };
        if (history.state?.stationKey === pageKey) {
          history.replaceState({ ...history.state, stationRoute: route }, '');
        }
        workspaceTabs?.open(makePageTab(page.id, title, {
          inboxProposalId: route.inboxProposalId || '',
          inboxItemKey: route.inboxItemKey || '',
        }), { preserveOrder: true });
      }
      const timeLabel = formatPageTime(page.updatedAt || page.createdAt);
      const metaParts = [page.folder || '', timeLabel ? `更新于 ${timeLabel}` : ''].filter(Boolean);
      if (headMeta) {
        headMeta.textContent = metaParts.join(' · ');
        headMeta.hidden = !metaParts.length;
      }

      const barNodes = [];
      const linkedPropId = route?.view === 'page-item' && route.id === page.id ? (route.inboxProposalId || '') : '';
      const stillPendingProposal = linkedPropId && (!inboxPreviewData?.todos?.proposals
        || inboxPreviewData.todos.proposals.some(p => p.id === linkedPropId));
      if (stillPendingProposal) {
        const markReadBtn = el('button', '标为已读', 'ws-topbar-btn ws-topbar-primary');
        markReadBtn.type = 'button';
        markReadBtn.title = '在 Inbox 中标为已读';
        const dismissPropBtn = el('button', '忽略', 'ws-topbar-btn');
        dismissPropBtn.type = 'button';
        dismissPropBtn.title = '在 Inbox 中忽略该条消息';
        const runInboxAction = async (mode, btn) => {
          if (btn.disabled) return;
          const prevInboxItemKey = route?.inboxItemKey || '';
          markReadBtn.disabled = true;
          dismissPropBtn.disabled = true;
          btn.textContent = '…';
          try {
            await request(`/api/workstation/proposals/${encodeURIComponent(linkedPropId)}/${mode}`, 'POST', {});
            if (route?.view === 'page-item' && route.id === page.id && route.inboxProposalId === linkedPropId) {
              route = { view: 'page-item', id: route.id, title: route.title };
              if (history.state?.stationKey === pageKey) {
                history.replaceState({ ...history.state, stationRoute: route }, '');
              }
            }
            workspaceTabs?.updatePageMeta(page.id, { title, inboxProposalId: '', inboxItemKey: '' });
            void refreshInboxCounts();
            paintPageTopbar(page);
            syncNavigation();
            showSidebarToast(`${mode === 'accept' ? '已标为已读' : '已忽略'}「${title}」`, {
              undoLabel: '撤回',
              onUndo: async () => {
                await request(`/api/workstation/proposals/${encodeURIComponent(linkedPropId)}/reopen`, 'POST', {});
                if (route?.view === 'page-item' && route.id === page.id) {
                  route = {
                    view: 'page-item',
                    id: route.id,
                    title: route.title,
                    inboxProposalId: linkedPropId,
                    ...(prevInboxItemKey ? { inboxItemKey: prevInboxItemKey } : {}),
                  };
                  if (history.state?.stationKey === pageKey) {
                    history.replaceState({ ...history.state, stationRoute: route }, '');
                  }
                }
                workspaceTabs?.updatePageMeta(page.id, { title, inboxProposalId: linkedPropId, inboxItemKey: prevInboxItemKey });
                await refreshInboxCounts();
                activePageHandle?.refreshTopbar?.();
                syncNavigation();
              },
            });
          } catch (err) {
            markReadBtn.disabled = false;
            dismissPropBtn.disabled = false;
            markReadBtn.textContent = '标为已读';
            dismissPropBtn.textContent = '忽略';
            showError(err.message || '操作失败');
          }
        };
        markReadBtn.onclick = () => void runInboxAction('accept', markReadBtn);
        dismissPropBtn.onclick = () => void runInboxAction('dismiss', dismissPropBtn);
        barNodes.push(markReadBtn, dismissPropBtn);
      }

      annotateToggleBtn = el('button', '批注', 'ws-topbar-btn');
      annotateToggleBtn.type = 'button';
      annotateToggleBtn.title = '原地段落批注并回传给来源会话';
      annotateToggleBtn.setAttribute('aria-expanded', String(annotateOpen));
      annotateToggleBtn.onclick = () => {
        annotateOpen = !annotateOpen;
        drawerStatus.textContent = '';
        renderCommentsList();
        if (annotateOpen) void reloadComments().catch(() => {});
      };
      barNodes.push(annotateToggleBtn);

      const overflowItems = [];
      if (page.source?.session) {
        overflowItems.push({
          label: `打开来源会话 · ${page.source.session}`,
          title: `打开来源会话 ${page.source.session}`,
          action: () => jumpByName(page.source.session),
        });
      }
      overflowItems.push({
        label: '分享 7 天安全链接',
        title: '生成 7 天安全分享链接并复制',
        action: async () => {
          try {
            const data = await request('/api/pages/' + encodeURIComponent(page.id) + '/share', 'POST', { ttl: '7d' });
            const url = new URL(data.url, location.origin).href;
            const copied = await copyTextToDevice(url);
            if (copied) showSidebarToast('已复制 7 天安全分享链接');
            else window.prompt('安全分享链接（7 天有效）', url);
          } catch (err) {
            showError(err.message || '分享失败');
          }
        },
      });
      overflowItems.push({
        label: '新标签打开 ↗',
        href: '/pages/' + encodeURIComponent(page.id),
        target: '_blank',
        rel: 'noopener',
        title: '在新标签页打开完整页面',
      });
      overflowItems.push({
        label: 'Outbox 全部页面',
        title: '打开 Outbox 全部页面列表',
        action: () => navigate({ view: 'pages' }, null, true),
      });
      overflowItems.push({
        label: '删除页面',
        title: '永久删除此页面',
        danger: true,
        action: async () => {
          if (!window.confirm(`确认永久删除页面「${title}」？此操作不可恢复。`)) return;
          try {
            await request('/api/pages/' + encodeURIComponent(page.id), 'DELETE');
            pageDetailCache.delete(page.id);
            const currentList = Array.isArray(outboxPreviewPages) ? outboxPreviewPages : [];
            const oldIdx = currentList.findIndex(item => item.id === page.id);
            const remaining = currentList.filter(item => item.id !== page.id);
            updatePagesBadge(remaining.length, remaining);
            const nextTab = workspaceTabs?.close(`page:${page.id}`, currentWorkspaceTabId()) || null;
            if (nextTab && onActivateTab) {
              onActivateTab(nextTab);
            } else if (remaining.length) {
              const next = remaining[Math.min(Math.max(oldIdx, 0), remaining.length - 1)];
              openPageItemDirect(next.id, next.title || next.id);
            } else {
              await close();
            }
          } catch (err) {
            showError(err.message || '删除页面失败');
          }
        },
      });
      overflowItems.push({
        label: depth < 2 ? '返回会话' : '返回',
        title: '返回会话（Esc）',
        action: () => back(),
      });
      barNodes.push(createTopbarOverflowMenu(overflowItems));
      closeActiveOverflowMenu();
      tools.replaceChildren(...barNodes);
    }

    async function openPage(pageId, fallbackTitle = '', initialHash = '') {
      const seq = ++loadSeq;
      stopFeedbackPoll();
      expandedReplies.clear();
      followUpDrafts.clear();
      lastRenderedCommentsSig = '';
      deferredCommentsRender = false;
      composingFollowUp = false;
      pendingPageHash = safeAnchorHash(initialHash);
      showError('');
      if (fallbackTitle) {
        heading.textContent = fallbackTitle;
        heading.title = fallbackTitle;
      }
      const cached = pageDetailCache.get(pageId);
      let page = cached;
      if (!page) {
        page = await request('/api/pages/' + encodeURIComponent(pageId));
        if (disposed || currentRevision !== revision || seq !== loadSeq) return;
        cachePageDetail(page);
      }
      currentPage = page;
      selectedParagraph = null;
      quoteInput.value = '';
      drawerStatus.textContent = '';
      paintPageTopbar(page);
      renderCommentsList();
      mountFrame(page);
      if ((page.comments || []).some(isCommentAwaitingReply)) {
        scheduleFeedbackPoll(cached ? 300 : 2500);
      } else if (cached) {
        // Silently revalidate cached page detail so replies or page edits made while away appear promptly.
        void pollFeedbackUpdates({ revalidateOnly: true });
      }
    }

    function dispose() {
      disposed = true;
      stopFeedbackPoll();
      window.removeEventListener('message', onWindowMessage);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }

    function refreshTopbar() {
      if (!disposed && currentPage) {
        paintPageTopbar(currentPage);
        renderCommentsList();
      }
    }

    await openPage(initialPageId, route?.title || '', route?.hash || '');
    return { openPage, scrollToHash, refreshTopbar, dispose };
  }

  function buildDriveSubnav(activeSub, { onSelect } = {}) {
    const bar = el('div', null, 'ws-drive-subnav');
    const tabsEl = el('div', null, 'ws-drive-subnav-tabs');
    tabsEl.setAttribute('role', 'tablist');
    tabsEl.setAttribute('aria-label', 'Drive 分区');
    const docsCount = Array.isArray(docsBlackboards) ? docsBlackboards.length : 0;
    const defs = [
      { key: 'files', label: '文件', count: driveFileCount },
      { key: 'clipboards', label: '剪贴板', count: driveClipboardCount },
      { key: 'docs', label: '文档库 (Docs)', count: docsCount, readonly: true },
    ];
    for (const def of defs) {
      const btn = el('button', null, 'ws-drive-subnav-btn' + (activeSub === def.key ? ' active' : ''));
      btn.type = 'button';
      btn.dataset.driveSubtab = def.key;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(activeSub === def.key));
      const countNode = el('span', String(def.count), 'ws-drive-subnav-count');
      countNode.dataset.driveSubtabCount = def.key;
      btn.append(el('span', def.label), countNode);
      if (def.readonly) {
        btn.append(el('span', '只读', 'ws-drive-readonly-tag'));
      }
      btn.onclick = () => {
        if (def.key === 'docs') {
          if (activeSub === 'docs') return;
          navigate({ view: 'docs' }, btn);
          return;
        }
        if (typeof onSelect === 'function') {
          onSelect(def.key);
          return;
        }
        navigate({ view: 'drive', tab: def.key }, btn);
      };
      tabsEl.append(btn);
    }
    bar.append(tabsEl);
    if (activeSub === 'docs') {
      bar.append(el('span', '只读挂载 · 不改动业务仓库', 'ws-drive-readonly-note'));
    }
    return bar;
  }

  async function renderDocsView(hostNode, currentRevision, initialBbId = '', initialDocPath = '', initialHash = '') {
    const view = el('section', null, 'ws-pages ws-docs');
    const driveSubnav = buildDriveSubnav('docs');
    const bbPane = el('div', null, 'ws-pages-pane');

    // Project Blackboard pane (zero-copy local doc mounting + llms.txt + adversarial review + sidecar notes)
    const bbMountHost = el('div', null, 'ws-clip-editor-host');
    bbMountHost.hidden = true;
    const bbPickerBar = el('div', null, 'ws-inbox-filters ws-pages-filters');
    const bbHeaderHost = el('div', null, 'ws-bb-header-host');
    const bbReviewHost = el('div', null, 'ws-clip-editor-host');
    bbReviewHost.hidden = true;
    const bbDispatchHost = el('div', null, 'ws-clip-editor-host');
    bbDispatchHost.hidden = true;
    const bbWorkspace = el('div', null, 'ws-bb-workspace');
    bbPane.append(bbMountHost, bbPickerBar, bbHeaderHost, bbReviewHost, bbDispatchHost, bbWorkspace);

    view.append(driveSubnav, bbPane);
    hostNode.replaceChildren(view);

    let allBlackboards = [];
    let showBbMount = false;
    let showBbReview = false;
    let bbDispatchTarget = null; // null | { docPath?: string, noteId?: string, label?: string }
    let selectedBbId = initialBbId || '';
    let pendingInitialDocPath = String(initialDocPath || '');
    let pendingBbScrollHash = String(initialHash || '');
    let activeBbFrame = null;
    let activeBbTree = null;
    let activeBbDocPath = '';
    let activeBbFile = null;
    let bbFileQuery = '';
    let bbContentHits = null; // null | { query, results }
    let bbSearchTimer = null;
    let bbTreeLoading = false;
    let bbFileLoading = false;
    let bbNotesSyncing = false;

    function syncBbFrameTheme() {
      if (!activeBbFrame?.contentWindow) return;
      try {
        activeBbFrame.contentWindow.postMessage({
          type: 'codeck-bb-theme',
          theme: isCodeckDarkMode() ? 'dark' : 'light',
        }, '*');
      } catch {}
    }

    const themeObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(() => syncBbFrameTheme())
      : null;
    if (themeObserver && document.documentElement) {
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-theme-mode', 'data-terminal-theme'],
      });
    }

    function openBbTarget(bbId, rawDocPath = '', rawHash = '') {
      if (!/^bb-[a-zA-Z0-9-]+$/.test(bbId)) return;
      const docPath = rawDocPath ? safeRelativeDocPath(rawDocPath) : '';
      if (rawDocPath && !docPath) return;
      const hash = safeAnchorHash(rawHash);
      if (bbId === selectedBbId) {
        const targetDoc = docPath || activeBbDocPath;
        if (targetDoc && targetDoc === activeBbDocPath) {
          if (hash && activeBbFrame?.contentWindow) {
            try { activeBbFrame.contentWindow.postMessage({ type: 'codeck-bb-scroll', hash }, '*'); } catch {}
          }
          return;
        }
        if (targetDoc) {
          const exists = (activeBbTree?.files || []).some(f => f.path === targetDoc);
          if (!exists) {
            showSidebarToast(`该链接指向非预览文档：${targetDoc}`);
            return;
          }
          void loadBlackboardFile(bbId, targetDoc, { hash });
        }
        return;
      }
      if (!allBlackboards.some(b => b.id === bbId)) {
        const targetHref = `/blackboards/${encodeURIComponent(bbId)}/${docPath ? `doc/${docPath.split('/').map(encodeURIComponent).join('/')}` : ''}${hash}`;
        showSidebarToast(`打开黑板 ${bbId}${docPath ? ` · ${docPath}` : ''}`, {
          linkLabel: '新标签打开 ↗',
          linkHref: targetHref,
          linkExternal: true,
          timeoutMs: 12000,
        });
        return;
      }
      selectedBbId = bbId;
      pendingInitialDocPath = docPath || '';
      pendingBbScrollHash = hash || '';
      activeBbTree = null;
      activeBbDocPath = '';
      activeBbFile = null;
      bbFileQuery = '';
      bbContentHits = null;
      showBbReview = false;
      bbDispatchTarget = null;
      if (route?.view === 'docs') {
        route = { view: 'docs', bbId };
        if (history.state?.stationKey === pageKey) {
          history.replaceState({ ...history.state, stationRoute: route }, '');
        }
        syncNavigation();
      }
      paintBbReviewPanel();
      void paintBbDispatchPanel();
      void loadBlackboardTree(bbId);
    }

    function onBbFrameMessage(event) {
      if (currentRevision !== revision || !view.isConnected || !activeBbFrame || event.source !== activeBbFrame.contentWindow || !event.data) return;
      if (event.data.type === 'codeck-bb-nav' && typeof event.data.path === 'string') {
        const targetPath = safeRelativeDocPath(event.data.path);
        if (!targetPath) return;
        const hash = safeAnchorHash(event.data.hash);
        if (targetPath === activeBbDocPath) {
          if (hash) {
            try { activeBbFrame.contentWindow.postMessage({ type: 'codeck-bb-scroll', hash }, '*'); } catch {}
          }
          return;
        }
        const exists = (activeBbTree?.files || []).some(f => f.path === targetPath);
        if (!exists) {
          showSidebarToast(`该链接指向非预览文档：${targetPath}`);
          return;
        }
        void loadBlackboardFile(selectedBbId, targetPath, { hash });
        return;
      }
      if (event.data.type === 'codeck:open-page' && typeof event.data.pageId === 'string') {
        const pageId = event.data.pageId.trim();
        if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(pageId)) {
          const pHash = safeAnchorHash(event.data.hash);
          showSidebarToast(`前往关联页面 /pages/${pageId}${pHash}`, {
            actionLabel: '打开页面',
            onAction: () => openPageItemDirect(pageId, '', null, { hash: pHash }),
            timeoutMs: 12000,
          });
        }
        return;
      }
      if (event.data.type === 'codeck:open-blackboard' && typeof event.data.bbId === 'string') {
        const targetBb = event.data.bbId.trim();
        if (!/^bb-[a-zA-Z0-9-]+$/.test(targetBb)) return;
        const rawDoc = typeof event.data.docPath === 'string' ? event.data.docPath.trim() : '';
        const docPath = rawDoc ? safeRelativeDocPath(rawDoc) : '';
        if (rawDoc && !docPath) return;
        const hash = safeAnchorHash(event.data.hash);
        if (targetBb === selectedBbId) {
          openBbTarget(targetBb, docPath, hash);
        } else {
          showSidebarToast(`前往黑板 ${targetBb}${docPath ? ` · ${docPath}` : ''}`, {
            actionLabel: '打开黑板',
            onAction: () => openBbTarget(targetBb, docPath, hash),
            timeoutMs: 12000,
          });
        }
        return;
      }
      if (event.data.type === 'codeck:open-external' && typeof event.data.url === 'string') {
        promptExternalLink(event.data.url);
      }
    }
    window.addEventListener('message', onBbFrameMessage);

    function paintBbMountForm() {
      bbMountHost.hidden = !showBbMount;
      if (!showBbMount) {
        bbMountHost.replaceChildren();
        return;
      }
      const form = el('form', null, 'station-card ws-clip-editor');
      form.append(el('h3', '挂载本地项目公共黑板（零拷贝只读，绝不改动你的 Git 仓库）'));

      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.maxLength = 80;
      nameInput.placeholder = '项目名称（可选，留空自动取目录名，如 Codeck / py）';

      const rootInput = document.createElement('input');
      rootInput.type = 'text';
      rootInput.required = true;
      rootInput.placeholder = '项目根目录绝对路径（如 /data/code/codeck 或 /home/x/py）';

      const docsInput = document.createElement('input');
      docsInput.type = 'text';
      docsInput.placeholder = '文档路径（可选，逗号分隔，如 AGENTS.md,docs,spec,journal；留空自动发现）';

      const descInput = document.createElement('input');
      descInput.type = 'text';
      descInput.maxLength = 400;
      descInput.placeholder = '一句话说明（可选）';

      const btns = el('div', null, 'station-actions');
      const submitBtn = el('button', '挂载黑板', 'station-primary');
      submitBtn.type = 'submit';
      btns.append(submitBtn, button('取消', () => { showBbMount = false; paintBbMountForm(); }));

      form.onsubmit = async (event) => {
        event.preventDefault();
        const rootPath = rootInput.value.trim();
        if (!rootPath) { rootInput.focus(); return; }
        submitBtn.disabled = true;
        submitBtn.textContent = '挂载中…';
        try {
          const docPaths = docsInput.value.split(',').map(s => s.trim()).filter(Boolean);
          const created = await request('/api/blackboards', 'POST', {
            ...(nameInput.value.trim() ? { name: nameInput.value.trim() } : {}),
            rootPath,
            ...(docPaths.length ? { docPaths } : {}),
            ...(descInput.value.trim() ? { description: descInput.value.trim() } : {}),
          });
          showBbMount = false;
          selectedBbId = created.id;
          activeBbTree = null;
          activeBbDocPath = '';
          activeBbFile = null;
          paintBbMountForm();
          await loadBlackboards();
        } catch (err) {
          alert(err.message || '挂载项目黑板失败');
          submitBtn.disabled = false;
          submitBtn.textContent = '挂载黑板';
        }
      };

      form.append(nameInput, rootInput, docsInput, descInput, btns);
      bbMountHost.replaceChildren(form);
      rootInput.focus();
    }

    function paintBbReviewPanel() {
      bbReviewHost.hidden = !showBbReview || !selectedBbId;
      if (!showBbReview || !selectedBbId) {
        bbReviewHost.replaceChildren();
        return;
      }
      const form = el('form', null, 'station-card ws-clip-editor');
      const targetDesc = activeBbDocPath ? `当前文档：${activeBbDocPath}` : '当前黑板总览（llms.txt）';
      form.append(el('h3', `冷启动异构对抗 Review（${targetDesc}）`));

      const row = el('div', null, 'ws-pages-cleanup-row');
      const providerSelect = document.createElement('select');
      providerSelect.setAttribute('aria-label', '选择审稿引擎');
      for (const [val, label] of [
        ['codex', 'Codex (gpt-6-luna)'],
        ['claude', 'Claude Code'],
        ['agy', 'Antigravity (AGY)'],
        ['qodercli', 'QoderCLI'],
      ]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        providerSelect.append(opt);
      }
      const diffLabel = el('label', null, 'ws-deck-toggle');
      const diffCheck = document.createElement('input');
      diffCheck.type = 'checkbox';
      diffLabel.append(diffCheck, '附带 git diff');

      const pubLabel = el('label', null, 'ws-deck-toggle');
      const pubCheck = document.createElement('input');
      pubCheck.type = 'checkbox';
      pubCheck.checked = true;
      pubLabel.append(pubCheck, '同步发布为 Page');

      row.append(providerSelect, diffLabel, pubLabel);

      const focusInput = document.createElement('input');
      focusInput.type = 'text';
      focusInput.placeholder = '可选：指定审查重点（如「找出过度抽象、安全漏洞与缺少证伪条件的地方」）';

      const statusLine = el('p', '', 'station-meta');
      const btns = el('div', null, 'station-actions');
      const runBtn = el('button', '发起对抗 Review', 'station-primary');
      runBtn.type = 'submit';
      btns.append(runBtn, button('收起', () => { showBbReview = false; paintBbReviewPanel(); }));

      form.onsubmit = async (event) => {
        event.preventDefault();
        runBtn.disabled = true;
        runBtn.textContent = '审稿中（冷启动只读）…';
        statusLine.textContent = '正在调用异构引擎独立挑刺，请稍候…';
        try {
          const res = await request('/api/blackboards/' + encodeURIComponent(selectedBbId) + '/review', 'POST', {
            docPath: activeBbDocPath || '',
            provider: providerSelect.value,
            focus: focusInput.value.trim(),
            includeDiff: diffCheck.checked,
            publishPage: pubCheck.checked,
          });
          statusLine.textContent = res.page?.url
            ? '对抗 Review 已完成并写入黑板批注，同时发布为 Page。'
            : '对抗 Review 已完成并写入黑板批注。';
          await loadBlackboardTree(selectedBbId, { keepDoc: true });
          if (res.page?.url) void refreshPagesCount().catch(() => {});
          showBbReview = false;
          paintBbReviewPanel();
        } catch (err) {
          statusLine.textContent = err.message || '对抗 Review 失败';
          runBtn.disabled = false;
          runBtn.textContent = '发起对抗 Review';
        }
      };

      form.append(row, focusInput, statusLine, btns);
      bbReviewHost.replaceChildren(form);
    }

    async function paintBbDispatchPanel() {
      bbDispatchHost.hidden = !bbDispatchTarget || !selectedBbId;
      if (!bbDispatchTarget || !selectedBbId) {
        bbDispatchHost.replaceChildren();
        return;
      }
      const ctx = bbDispatchTarget;
      const currentBb = allBlackboards.find(b => b.id === selectedBbId);
      const form = el('form', null, 'station-card ws-clip-editor');
      form.append(el('h3', `派发黑板任务到活会话（${ctx.label || ctx.docPath || currentBb?.name || selectedBbId}）`));

      const row = el('div', null, 'ws-pages-cleanup-row');
      const sessionSelect = document.createElement('select');
      sessionSelect.setAttribute('aria-label', '选择目标活会话');
      const loadingOpt = document.createElement('option');
      loadingOpt.value = '';
      loadingOpt.textContent = '正在加载活会话…';
      sessionSelect.append(loadingOpt);
      row.append(sessionSelect);

      const instrInput = document.createElement('input');
      instrInput.type = 'text';
      instrInput.placeholder = '可选：补充一句具体指示（如「按这条 Review 意见补齐边界测试」）';

      const statusLine = el('p', '', 'station-meta');
      const btns = el('div', null, 'station-actions');
      const sendBtn = el('button', '立即派发', 'station-primary');
      sendBtn.type = 'submit';
      sendBtn.disabled = true;
      btns.append(sendBtn, button('取消', () => {
        bbDispatchTarget = null;
        void paintBbDispatchPanel();
      }));

      form.onsubmit = async (event) => {
        event.preventDefault();
        const session = sessionSelect.value;
        if (!session) return;
        sendBtn.disabled = true;
        sendBtn.textContent = '派发中…';
        statusLine.textContent = '';
        try {
          const res = await request('/api/blackboards/' + encodeURIComponent(selectedBbId) + '/dispatch', 'POST', {
            session,
            docPath: ctx.docPath || '',
            noteId: ctx.noteId || '',
            instruction: instrInput.value.trim(),
          });
          const unconfirmed = res.deliveryStatus === 'unknown';
          statusLine.textContent = unconfirmed
            ? `投递结果待核实（会话「${res.session}」，commandId: ${res.commandId}），请勿重复派发，可先前往会话确认。`
            : `已派发到会话「${res.session}」（commandId: ${res.commandId}）。`;
          sendBtn.textContent = unconfirmed ? '待核实' : '已派发';
          if (res.session && !btns.querySelector('[data-jump-session]')) {
            const jumpBtn = el('button', '前往会话', 'ws-topbar-btn');
            jumpBtn.type = 'button';
            jumpBtn.dataset.jumpSession = '1';
            jumpBtn.onclick = () => jumpByName(res.session);
            btns.insertBefore(jumpBtn, btns.lastChild);
          }
          if (ctx.noteId && selectedBbId) {
            void loadBlackboardTree(selectedBbId, { keepDoc: true });
          }
        } catch (err) {
          statusLine.textContent = err.message || '派发失败';
          sendBtn.disabled = false;
          sendBtn.textContent = '立即派发';
        }
      };

      form.append(row, instrInput, statusLine, btns);
      bbDispatchHost.replaceChildren(form);

      try {
        const res = await request('/api/sessions');
        if (bbDispatchTarget !== ctx || !sessionSelect.isConnected) return;
        const liveAgents = (res.sessions || []).filter(s => s.agent?.id && s.agent?.kind);
        sessionSelect.replaceChildren();
        if (!liveAgents.length) {
          const emptyOpt = document.createElement('option');
          emptyOpt.value = '';
          emptyOpt.textContent = '暂无可用 Agent 活会话';
          sessionSelect.append(emptyOpt);
          return;
        }
        let defaultName = liveAgents[0].name;
        const root = currentBb?.rootPath || '';
        for (const s of liveAgents) {
          const cwd = s.agent?.cwd || s.cwd || '';
          const match = Boolean(root && cwd && (cwd === root || cwd.startsWith(`${root}/`)));
          if (match) defaultName = s.name;
          const opt = document.createElement('option');
          opt.value = s.name;
          opt.textContent = `${s.name} (${s.agent.kind})${match ? ' · 同目录' : ''}`;
          sessionSelect.append(opt);
        }
        sessionSelect.value = defaultName;
        sendBtn.disabled = false;
      } catch (err) {
        statusLine.textContent = err.message || '读取会话列表失败';
      }
    }

    function paintBbToolbar() {
      if (currentRevision !== revision) return;
      const addBtn = el('button', '＋ 挂载黑板', 'ws-topbar-btn ws-topbar-primary' + (showBbMount ? ' is-active' : ''));
      addBtn.type = 'button';
      addBtn.onclick = () => {
        showBbMount = !showBbMount;
        paintBbToolbar();
        paintBbMountForm();
      };
      setTopbarTools([addBtn, action('刷新', async () => {
        await loadBlackboards();
        if (selectedBbId) await loadBlackboardTree(selectedBbId, { keepDoc: true });
      }, 'ws-topbar-btn')]);
    }

    let bbFileSeq = 0;
    let bbTreeSeq = 0;

    async function loadBlackboardFile(bbId, docPath, { hash = '' } = {}) {
      if (!bbId || !docPath) return;
      const seq = ++bbFileSeq;
      activeBbDocPath = docPath;
      pendingBbScrollHash = hash || '';
      bbFileLoading = true;
      paintBbWorkspace();
      try {
        const data = await request('/api/blackboards/' + encodeURIComponent(bbId) + '/file?path=' + encodeURIComponent(docPath) + '&forSite=1');
        if (seq !== bbFileSeq || currentRevision !== revision || !view.isConnected || selectedBbId !== bbId || activeBbDocPath !== docPath) return;
        activeBbFile = data;
      } catch (err) {
        if (seq !== bbFileSeq) return;
        if (selectedBbId === bbId && activeBbDocPath === docPath) {
          activeBbFile = { error: err.message || '读取文档失败', path: docPath };
        }
      } finally {
        if (seq !== bbFileSeq) return;
        bbFileLoading = false;
        if (currentRevision === revision && view.isConnected) {
          paintBbReviewPanel();
          paintBbWorkspace();
        }
      }
    }

    async function loadBlackboardTree(bbId, { keepDoc = false } = {}) {
      if (!bbId) return;
      const seq = ++bbTreeSeq;
      bbTreeLoading = true;
      paintBlackboards();
      try {
        const data = await request('/api/blackboards/' + encodeURIComponent(bbId));
        if (seq !== bbTreeSeq || currentRevision !== revision || !view.isConnected || selectedBbId !== bbId) return;
        activeBbTree = data;
        const files = data.files || [];
        let targetDoc = '';
        if (pendingInitialDocPath && files.some(f => f.path === pendingInitialDocPath)) {
          targetDoc = pendingInitialDocPath;
          pendingInitialDocPath = '';
        } else {
          pendingInitialDocPath = '';
          const hasCurrent = keepDoc && activeBbDocPath && files.some(f => f.path === activeBbDocPath);
          targetDoc = hasCurrent ? activeBbDocPath : (data.constitution?.[0]?.path || files[0]?.path || '');
        }
        const initialHashToUse = pendingBbScrollHash;
        bbTreeLoading = false;
        paintBlackboards();
        if (targetDoc) {
          await loadBlackboardFile(bbId, targetDoc, { hash: initialHashToUse });
        } else {
          activeBbDocPath = '';
          activeBbFile = null;
          paintBbWorkspace();
        }
      } catch (err) {
        if (seq !== bbTreeSeq) return;
        bbTreeLoading = false;
        if (selectedBbId === bbId && currentRevision === revision && view.isConnected) {
          activeBbTree = { error: err.message || '读取项目黑板失败' };
          paintBlackboards();
        }
      }
    }

    function paintBbWorkspace() {
      bbWorkspace.replaceChildren();
      if (!selectedBbId) {
        if (!showBbMount) {
          bbWorkspace.append(el('p', '尚未挂载项目黑板。点击右上角「＋ 挂载黑板」即可零拷贝直读本地项目的 AGENTS.md / docs / spec 并生成 llms.txt。', 'station-empty'));
        }
        return;
      }
      if (bbTreeLoading && !activeBbTree) {
        bbWorkspace.append(el('p', '正在扫描项目黑板文档…', 'station-empty'));
        return;
      }
      if (!activeBbTree) return;
      if (activeBbTree.error) {
        bbWorkspace.append(el('p', activeBbTree.error, 'station-empty'));
        return;
      }

      const sidebar = el('aside', null, 'ws-bb-sidebar');
      const fileSearch = document.createElement('input');
      fileSearch.type = 'search';
      fileSearch.placeholder = '搜索文档标题、路径或正文内容…';
      fileSearch.setAttribute('aria-label', '搜索黑板文档与正文');
      fileSearch.value = bbFileQuery;
      const contentHitsHost = el('div', null, 'ws-bb-file-list');
      const fileListHost = el('div', null, 'ws-bb-file-list');
      sidebar.append(fileSearch, contentHitsHost, fileListHost);

      function paintBbContentHits() {
        contentHitsHost.replaceChildren();
        const q = bbFileQuery.trim();
        if (q.length < 2 || !bbContentHits || bbContentHits.query !== q) return;
        const hits = bbContentHits.results || [];
        if (!hits.length) return;
        const details = el('details', null, 'ws-bb-group');
        details.open = true;
        details.append(el('summary', `正文与批注全文命中（${hits.length}）`));
        const ul = el('div', null, 'ws-bb-group-items');
        for (const h of hits.slice(0, 12)) {
          const btn = el('button', null, 'ws-bb-file-btn' + (h.docPath && activeBbDocPath === h.docPath ? ' active' : ''));
          btn.type = 'button';
          btn.append(el('span', `${h.subKind === 'note' ? '[批注] ' : ''}${h.title}${h.line ? ` :L${h.line}` : ''}`, 'ws-bb-file-title'));
          btn.append(el('span', h.excerpt || h.docPath || '', 'ws-bb-file-sub'));
          btn.onclick = () => {
            if (h.docPath) void loadBlackboardFile(selectedBbId, h.docPath);
          };
          ul.append(btn);
        }
        details.append(ul);
        contentHitsHost.append(details);
      }

      fileSearch.oninput = () => {
        bbFileQuery = fileSearch.value;
        paintBbFileList(fileListHost);
        clearTimeout(bbSearchTimer);
        const q = bbFileQuery.trim();
        if (q.length < 2) {
          bbContentHits = null;
          paintBbContentHits();
          return;
        }
        const curBbId = selectedBbId;
        bbSearchTimer = setTimeout(async () => {
          try {
            const res = await request(`/api/blackboards/${encodeURIComponent(curBbId)}/search?q=${encodeURIComponent(q)}&limit=12`);
            if (selectedBbId !== curBbId || bbFileQuery.trim() !== q || !fileSearch.isConnected) return;
            bbContentHits = { query: q, results: res.results || [] };
            paintBbContentHits();
          } catch {}
        }, 260);
      };
      paintBbContentHits();

      function paintBbFileList(host) {
        host.replaceChildren();
        const q = bbFileQuery.trim().toLowerCase();
        const sections = [];
        if (activeBbTree.constitution?.length) sections.push({ group: '项目宪法', files: activeBbTree.constitution });
        for (const grp of (activeBbTree.groups || [])) sections.push(grp);

        let renderedCount = 0;
        for (const sec of sections) {
          const matched = sec.files.filter(f => !q || `${f.title || ''} ${f.path || ''}`.toLowerCase().includes(q));
          if (!matched.length) continue;
          renderedCount += matched.length;
          const details = el('details', null, 'ws-bb-group');
          details.open = true;
          const sum = el('summary', `${sec.group}（${matched.length}）`);
          const ul = el('div', null, 'ws-bb-group-items');
          for (const f of matched) {
            const itemBtn = el('button', null, 'ws-bb-file-btn' + (activeBbDocPath === f.path ? ' active' : ''));
            itemBtn.type = 'button';
            itemBtn.title = f.path;
            itemBtn.append(el('span', f.title || f.name, 'ws-bb-file-title'));
            const sub = el('span', f.path + (f.status ? ` · [${f.status}]` : '') + (f.noteCount ? ` · ${f.noteCount}注` : ''), 'ws-bb-file-sub');
            itemBtn.append(sub);
            itemBtn.onclick = () => void loadBlackboardFile(selectedBbId, f.path);
            ul.append(itemBtn);
          }
          details.append(sum, ul);
          host.append(details);
        }
        if (!renderedCount) {
          host.append(el('p', activeBbTree.files?.length ? '没有匹配的文档。' : '未在该黑板路径下发现可读文档。', 'station-empty'));
        }
      }
      paintBbFileList(fileListHost);

      const reader = el('section', null, 'ws-bb-reader');
      if (bbFileLoading) {
        reader.append(el('p', `正在读取 ${activeBbDocPath}…`, 'station-empty'));
      } else if (activeBbFile?.error) {
        reader.append(el('p', activeBbFile.error, 'station-empty'));
      } else if (activeBbFile) {
        const docHead = el('div', null, 'ws-bb-doc-head');
        const docTitleBox = el('div', null, 'ws-page-main');
        docTitleBox.append(el('strong', activeBbFile.title || activeBbFile.path, 'ws-clip-title'));
        const docMeta = el('div', null, 'ws-page-meta');
        docMeta.append(el('span', activeBbFile.path, 'ws-pill ws-pill-info'));
        docMeta.append(el('span', `${Math.max(1, Math.round((activeBbFile.bytes || 0) / 1024))} KB`, 'station-meta'));
        const t = formatPageTime(activeBbFile.updatedAt);
        if (t) docMeta.append(el('span', `修改于 ${t}`, 'station-meta'));
        docTitleBox.append(docMeta);

        const docBtns = el('div', null, 'station-actions');
        const fullLink = el('a', '文档站阅读 ↗', 'ws-page-open');
        fullLink.href = `/blackboards/${encodeURIComponent(selectedBbId)}/doc/${activeBbFile.path.split('/').map(encodeURIComponent).join('/')}`;
        fullLink.target = '_blank';
        fullLink.rel = 'noopener';

        const copyPathBtn = button('复制路径', async () => {
          const ok = await copyTextToDevice(activeBbFile.absPath || activeBbFile.path);
          copyPathBtn.textContent = ok ? '已复制' : '失败';
          setTimeout(() => { copyPathBtn.textContent = '复制路径'; }, 1500);
        });
        const copyRawBtn = button('复制原文', async () => {
          const ok = await copyTextToDevice(activeBbFile.raw || '');
          copyRawBtn.textContent = ok ? '已复制' : '失败';
          setTimeout(() => { copyRawBtn.textContent = '复制原文'; }, 1500);
        });
        const dispatchDocBtn = button('派发到会话', () => {
          bbDispatchTarget = { docPath: activeBbFile.path, label: activeBbFile.path };
          void paintBbDispatchPanel();
        });
        docBtns.append(fullLink, dispatchDocBtn, copyPathBtn, copyRawBtn);
        docHead.append(docTitleBox, docBtns);

        const frame = document.createElement('iframe');
        frame.className = 'ws-bb-frame';
        frame.title = activeBbFile.title || activeBbFile.path;
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        activeBbFrame = frame;
        frame.addEventListener('load', () => {
          if (activeBbFrame !== frame) return;
          syncBbFrameTheme();
          if (pendingBbScrollHash) {
            const hashToScroll = pendingBbScrollHash;
            pendingBbScrollHash = '';
            try { frame.contentWindow?.postMessage({ type: 'codeck-bb-scroll', hash: hashToScroll }, '*'); } catch {}
          }
        }, { once: true });
        frame.srcdoc = activeBbFile.html || '';

        reader.append(docHead, frame);
      } else {
        activeBbFrame = null;
        reader.append(el('p', '从左侧选择一份文档开始阅读。', 'station-empty'));
      }

      // Sidecar human notes & adversarial review strip (stored in ~/.codeck/blackboards.json, zero git pollution)
      const notesBox = el('div', null, 'station-card ws-bb-notes');
      const notesHead = el('div', null, 'ws-clip-card-head');
      notesHead.append(el('h3', `黑板批注与对抗 Review（${(activeBbTree.notes || []).length}）`));
      const syncBbNotes = async () => {
        if (bbNotesSyncing || !selectedBbId) return;
        bbNotesSyncing = true;
        paintBbWorkspace();
        try {
          const res = await request(`/api/blackboards/${encodeURIComponent(selectedBbId)}/notes/sync`, 'POST', {});
          if (res.synced > 0) showSidebarToast(`已同步 ${res.synced} 条黑板批注回复`);
          else if (res.pending > 0) showSidebarToast('Agent 仍在处理中，请稍后再拉取');
          await loadBlackboardTree(selectedBbId, { keepDoc: true });
        } catch (err) {
          showSidebarToast(err?.message || '同步批注回复失败', { isError: true });
        } finally {
          bbNotesSyncing = false;
          if (currentRevision === revision && view.isConnected) paintBbWorkspace();
        }
      };
      if ((activeBbTree.notes || []).some(n => n.dispatch && n.reply?.status !== 'completed')) {
        const syncAllBtn = el('button', bbNotesSyncing ? '同步中…' : '同步回复', 'ws-topbar-btn');
        syncAllBtn.type = 'button';
        syncAllBtn.disabled = bbNotesSyncing;
        syncAllBtn.onclick = () => void syncBbNotes();
        notesHead.append(syncAllBtn);
      }
      notesBox.append(notesHead);
      const noteForm = el('form', null, 'ws-quick-note-row');
      const noteInput = document.createElement('input');
      noteInput.type = 'text';
      noteInput.className = 'ws-quick-note-input';
      noteInput.placeholder = activeBbDocPath
        ? `给 ${activeBbDocPath} 记一条批注或纠偏（存于 Codeck 侧栏，不改 git）…`
        : '给本项目黑板记一条全局批注或架构指示…';
      const noteBtn = el('button', '记批注', 'station-primary');
      noteBtn.type = 'submit';
      noteForm.onsubmit = async (event) => {
        event.preventDefault();
        const text = noteInput.value.trim();
        if (!text) return;
        noteBtn.disabled = true;
        try {
          await request('/api/blackboards/' + encodeURIComponent(selectedBbId) + '/notes', 'POST', {
            docPath: activeBbDocPath || '',
            text,
          });
          noteInput.value = '';
          await loadBlackboardTree(selectedBbId, { keepDoc: true });
        } catch (err) {
          alert(err.message || '保存批注失败');
          noteBtn.disabled = false;
        }
      };
      noteForm.append(noteInput, noteBtn);
      notesBox.append(noteForm);

      const bbMdNavHandlers = {
        onOpenPage: (targetPageId, pHash) => openPageItemDirect(targetPageId, '', null, { hash: pHash }),
        onOpenBlackboard: (targetBbId, docPath, bHash) => openBbTarget(targetBbId, docPath, bHash),
      };

      const notes = (activeBbTree.notes || []).filter(n => !activeBbDocPath || !n.docPath || n.docPath === activeBbDocPath);
      if (!notes.length) {
        notesBox.append(el('p', '暂无批注或 Review 记录。', 'station-meta'));
      } else {
        const noteList = el('div', null, 'ws-bb-note-list');
        for (const n of notes.slice(0, 12)) {
          const card = el('article', null, 'ws-bb-note-item');
          const head = el('div', null, 'ws-clip-card-head');
          const badges = el('div', null, 'ws-page-meta');
          badges.append(el('span', n.docPath || '全局', 'ws-pill ws-pill-info'));
          if (n.kind === 'review') {
            badges.append(el('span', `对抗Review${n.provider ? ` · ${n.provider}` : ''}`, 'ws-pill ws-pill-recommend'));
          }
          if (n.dispatch?.session) {
            const unknown = n.dispatch.status === 'unknown';
            badges.append(el('span', `${unknown ? '投递待核实' : '已派发'} · ${n.dispatch.session}`, `ws-pill ${unknown ? 'ws-pill-warn' : 'ws-pill-success'}`));
          }
          const nt = formatPageTime(n.createdAt);
          if (nt) badges.append(el('span', nt, 'station-meta'));
          const noteActs = el('div', null, 'station-actions');
          if (n.dispatch?.session) {
            const jumpNoteBtn = button('前往会话', () => jumpByName(n.dispatch.session));
            noteActs.append(jumpNoteBtn);
            if (n.reply?.status !== 'completed') {
              const pullBtn = el('button', bbNotesSyncing ? '同步中…' : '拉取回复', 'ws-topbar-btn');
              pullBtn.type = 'button';
              pullBtn.disabled = bbNotesSyncing;
              pullBtn.onclick = () => void syncBbNotes();
              noteActs.append(pullBtn);
            }
          }
          const dispatchNoteBtn = button('派发到会话', () => {
            bbDispatchTarget = {
              docPath: n.docPath || activeBbDocPath || '',
              noteId: n.id,
              label: `${n.kind === 'review' ? '对抗Review' : '批注'} · ${n.docPath || '全局'}`,
            };
            void paintBbDispatchPanel();
          });
          const delNote = el('button', '删除', 'ws-page-delete-btn');
          delNote.type = 'button';
          delNote.onclick = async () => {
            const bbId = selectedBbId;
            if (!bbId || delNote.disabled || !window.confirm('确认删除此条黑板批注？')) return;
            delNote.disabled = true;
            try {
              await request(`/api/blackboards/${encodeURIComponent(bbId)}/notes/${encodeURIComponent(n.id)}`, 'DELETE');
              if (selectedBbId === bbId) await loadBlackboardTree(bbId, { keepDoc: true });
            } catch (err) {
              alert(err.message || '删除批注失败');
            } finally {
              delNote.disabled = false;
            }
          };
          noteActs.append(dispatchNoteBtn, delNote);
          head.append(badges, noteActs);
          const body = el('pre', n.text || '', 'ws-clip-preview');
          body.title = '点击展开/收起';
          body.onclick = () => body.classList.toggle('expanded');
          card.append(head, body);
          if (n.reply && (n.reply.text || n.reply.error)) {
            const isErr = n.reply.status === 'error';
            const repBox = el('div', null, `ws-annotate-reply is-${isErr ? 'error' : 'completed'}`);
            const repHead = el('div', null, 'ws-annotate-reply-head');
            const repSess = n.reply.session || n.dispatch?.session || '';
            repHead.append(el('strong', `${isErr ? '回复异常' : '会话回复'}${repSess ? ` · ${repSess}` : ''}`));
            const rt = formatPageTime(n.reply.at);
            if (rt) repHead.append(el('span', rt, 'ws-annotate-reply-time'));
            repBox.append(repHead);
            if (n.reply.text) {
              const repBody = el('div', null, 'ws-annotate-reply-body');
              renderSafeMarkdownNodes(repBody, n.reply.text, bbMdNavHandlers);
              repBox.append(repBody);
            }
            if (n.reply.error) {
              repBox.append(el('p', n.reply.error, 'ws-annotate-reply-error'));
            }
            card.append(repBox);
          }
          noteList.append(card);
        }
        notesBox.append(noteList);
      }

      reader.append(notesBox);
      bbWorkspace.append(sidebar, reader);
    }

    function paintBlackboards() {
      if (currentRevision === revision && headMeta) {
        headMeta.textContent = allBlackboards.length
          ? `${allBlackboards.length} 个项目黑板`
          : '尚未挂载项目黑板';
        headMeta.hidden = false;
      }

      bbPickerBar.replaceChildren();
      bbPickerBar.hidden = allBlackboards.length <= 1;
      for (const bb of allBlackboards) {
        const btn = el('button', `${bb.name}${bb.noteCount ? ` (${bb.noteCount})` : ''}`, 'ws-filter-btn' + (selectedBbId === bb.id ? ' active' : ''));
        btn.type = 'button';
        btn.setAttribute('aria-pressed', String(selectedBbId === bb.id));
        btn.onclick = () => {
          if (selectedBbId === bb.id) return;
          selectedBbId = bb.id;
          if (route?.view === 'docs') {
            route = { ...route, bbId: bb.id };
            recordCurrentRouteTab(route);
          }
          if (route?.view === 'docs') {
            route = { view: 'docs', bbId: bb.id };
            if (history.state?.stationKey === pageKey) {
              history.replaceState({ ...history.state, stationRoute: route }, '');
            }
            syncNavigation();
          }
          activeBbTree = null;
          activeBbDocPath = '';
          activeBbFile = null;
          bbFileQuery = '';
          bbContentHits = null;
          showBbReview = false;
          bbDispatchTarget = null;
          paintBbReviewPanel();
          void paintBbDispatchPanel();
          void loadBlackboardTree(bb.id);
        };
        bbPickerBar.append(btn);
      }

      bbHeaderHost.replaceChildren();
      const currentBb = allBlackboards.find(b => b.id === selectedBbId);
      if (currentBb) {
        const bar = el('div', null, 'ws-bb-active-bar');
        const info = el('div', null, 'ws-page-main');
        const titleRow = el('div', null, 'ws-page-meta');
        titleRow.append(el('strong', currentBb.name, 'ws-clip-title'));
        titleRow.append(el('span', currentBb.id, 'ws-pill ws-pill-info'));
        if (activeBbTree?.stats) {
          titleRow.append(el('span', `${activeBbTree.stats.totalFiles} 份文档 · ${activeBbTree.stats.constitutionCount} 份宪法`, 'station-meta'));
        }
        const rootLabel = currentBb.rootPath || currentBb.root || '';
        const descLine = [rootLabel, currentBb.description].filter(Boolean).join(' · ');
        if (descLine) info.append(titleRow, el('span', descLine, 'station-meta'));
        else info.append(titleRow);

        const acts = el('div', null, 'station-actions');
        const siteLink = el('a', '打开文档站 ↗', 'ws-page-open');
        siteLink.href = `/blackboards/${encodeURIComponent(currentBb.id)}/`;
        siteLink.target = '_blank';
        siteLink.rel = 'noopener';
        const copyLlmsBtn = button('复制 llms.txt', async () => {
          copyLlmsBtn.disabled = true;
          try {
            const res = await request('/api/blackboards/' + encodeURIComponent(currentBb.id) + '/llms.txt?format=json');
            const ok = await copyTextToDevice(res.llmsTxt || '');
            copyLlmsBtn.textContent = ok ? '已复制 llms.txt' : '复制失败';
            setTimeout(() => { copyLlmsBtn.textContent = '复制 llms.txt'; }, 1800);
          } catch (err) {
            alert(err.message || '生成 llms.txt 失败');
          } finally {
            copyLlmsBtn.disabled = false;
          }
        });
        const copyAnchorBtn = button('复制交接锚点', async () => {
          copyAnchorBtn.disabled = true;
          try {
            const q = activeBbDocPath ? `?path=${encodeURIComponent(activeBbDocPath)}` : '';
            const res = await request('/api/blackboards/' + encodeURIComponent(currentBb.id) + '/anchor' + q);
            const ok = await copyTextToDevice(res.prompt || '');
            copyAnchorBtn.textContent = ok ? '已复制锚点' : '复制失败';
            setTimeout(() => { copyAnchorBtn.textContent = '复制交接锚点'; }, 1800);
          } catch (err) {
            alert(err.message || '生成交接锚点失败');
          } finally {
            copyAnchorBtn.disabled = false;
          }
        });
        const reviewBtn = button(showBbReview ? '收起 Review' : '对抗 Review', () => {
          showBbReview = !showBbReview;
          paintBbReviewPanel();
        });
        const removeBtn = el('button', '移除挂载', 'ws-page-delete-btn');
        removeBtn.type = 'button';
        removeBtn.onclick = async () => {
          if (removeBtn.disabled || !window.confirm(`确认从 Codeck 移除项目黑板「${currentBb.name}」？（仅移除挂载配置，绝不会删除你本地目录里的任何文件）`)) return;
          removeBtn.disabled = true;
          try {
            await request('/api/blackboards/' + encodeURIComponent(currentBb.id), 'DELETE');
            selectedBbId = '';
            activeBbTree = null;
            activeBbDocPath = '';
            activeBbFile = null;
            showBbReview = false;
            paintBbReviewPanel();
            await loadBlackboards();
          } catch (err) {
            alert(err.message || '移除黑板失败');
          } finally {
            removeBtn.disabled = false;
          }
        };
        acts.append(siteLink, copyLlmsBtn, copyAnchorBtn, reviewBtn, removeBtn);
        bar.append(info, acts);
        bbHeaderHost.append(bar);
      }
      paintBbWorkspace();
    }

    async function loadBlackboards() {
      const data = await request('/api/blackboards');
      if (currentRevision !== revision || !view.isConnected) return;
      allBlackboards = data.blackboards || [];
      updateDocsBadge(allBlackboards.length, allBlackboards);
      if (!allBlackboards.some(b => b.id === selectedBbId)) {
        selectedBbId = allBlackboards[0]?.id || '';
        activeBbTree = null;
        activeBbDocPath = '';
        activeBbFile = null;
      }
      if (selectedBbId && route?.view === 'docs' && route.bbId !== selectedBbId) {
        route = { view: 'docs', bbId: selectedBbId };
        if (history.state?.stationKey === pageKey) {
          history.replaceState({ ...history.state, stationRoute: route }, '');
        }
        recordCurrentRouteTab(route, { preserveOrder: true });
        syncNavigation();
      }
      paintBlackboards();
      if (selectedBbId && !activeBbTree && !bbTreeLoading) {
        void loadBlackboardTree(selectedBbId);
      }
    }

    const disposeDocsView = () => {
      clearTimeout(bbSearchTimer);
      window.removeEventListener('message', onBbFrameMessage);
      themeObserver?.disconnect();
      activeBbFrame = null;
    };
    if (currentRevision === revision) cleanupCurrentView = disposeDocsView;

    paintBbToolbar();
    await loadBlackboards();
  }

  async function renderDriveView(hostNode, currentRevision, initialTab = 'files') {
    const view = el('section', null, 'ws-pages ws-drive');
    let activeTab = initialTab === 'clipboards' ? 'clipboards' : 'files';
    const subnavHost = el('div', null, 'ws-drive-subnav-host');

    // Tab 1: Personal Drive files
    const filesPane = el('div', null, 'ws-drive-pane');
    filesPane.hidden = activeTab !== 'files';
    const driveSummary = el('p', '正在加载 Drive…', 'station-meta ws-sub-summary');
    const driveFileInput = document.createElement('input');
    driveFileInput.type = 'file';
    driveFileInput.multiple = true;
    driveFileInput.hidden = true;

    const driveControls = el('div', null, 'ws-drive-controls');
    const breadcrumbBar = el('nav', null, 'ws-drive-breadcrumbs');
    breadcrumbBar.setAttribute('aria-label', '当前目录路径');
    const driveSearch = document.createElement('input');
    driveSearch.type = 'search';
    driveSearch.placeholder = '筛选当前目录文件或文件夹…';
    driveSearch.setAttribute('aria-label', '筛选当前目录');
    driveControls.append(breadcrumbBar, driveSearch);

    const driveFormHost = el('div', null, 'ws-clip-editor-host');
    driveFormHost.hidden = true;
    const driveListHost = el('div', null, 'ws-drive-list');
    filesPane.append(driveFileInput, driveSummary, driveControls, driveFormHost, driveListHost);

    // Tab 2: System Clipboard (moved under Drive)
    const clipPane = el('div', null, 'ws-clip-pane');
    clipPane.hidden = activeTab !== 'clipboards';
    const clipSummary = el('p', '正在加载剪贴板…', 'station-meta ws-sub-summary');
    const clipQuickFileInput = document.createElement('input');
    clipQuickFileInput.type = 'file';
    clipQuickFileInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
    clipQuickFileInput.multiple = true;
    clipQuickFileInput.hidden = true;

    const clipSearch = document.createElement('input');
    clipSearch.type = 'search';
    clipSearch.placeholder = '搜索剪贴板标题或内容…';
    clipSearch.setAttribute('aria-label', '搜索剪贴板');
    const clipEditorHost = el('div', null, 'ws-clip-editor-host');
    clipEditorHost.hidden = true;
    const clipListHost = el('div', null, 'ws-clip-list');
    clipPane.append(clipQuickFileInput, clipSummary, clipSearch, clipEditorHost, clipListHost);

    view.append(subnavHost, filesPane, clipPane);
    hostNode.replaceChildren(view);

    let driveState = { rootPath: '', dir: '', breadcrumbs: [{ name: 'Drive', path: '' }], entries: [], stats: { totalFiles: 0, totalDirs: 0, totalBytes: 0 } };
    let driveQuery = '';
    let driveUploadCount = 0;
    let driveLoadSeq = 0;
    let driveFormMode = null; // null | { kind: 'mkdir' } | { kind: 'rename', entry }
    const driveImageCache = new Map(); // cacheKey -> { blob?: Blob, url?: string, promise?: Promise<Blob> }

    let allClipboards = [];
    let clipQuery = '';
    let editingClip = null; // null | { mode: 'create' | 'edit', item?: object, draftImageFile?: Blob, draftImageUrl?: string, removeImage?: boolean }
    let clipUploadCount = 0;
    const clipImageCache = new Map(); // imageId -> { blob?: Blob, url?: string, promise?: Promise<Blob> }

    let activeLightbox = null;
    let activeTextPreview = null;

    function syncDriveBadge() {
      const filesTotal = Number(driveState?.stats?.totalFiles) || 0;
      updateDriveBadge(filesTotal, allClipboards.length);
    }

    function clearDraftImage(target) {
      if (target?.draftImageUrl) {
        URL.revokeObjectURL(target.draftImageUrl);
        target.draftImageUrl = '';
      }
      if (target) target.draftImageFile = null;
    }

    function pruneImageCache(cache, liveKeys) {
      for (const [key, entry] of cache.entries()) {
        if (!liveKeys.has(key)) {
          if (entry.url) URL.revokeObjectURL(entry.url);
          cache.delete(key);
        }
      }
    }

    function driveEntryCacheKey(entry) {
      return `${entry.path}@${entry.updatedAt || ''}@${entry.size || 0}`;
    }

    async function fetchAuthedBlob(url, errorPrefix) {
      const owner = token();
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${owner}` },
        cache: 'no-store',
      });
      if (!available() || owner !== token()) throw new Error('登录状态已变化，请重新打开。');
      if (!response.ok) {
        let errMsg = `${errorPrefix}（${response.status}）`;
        try { errMsg = (await response.json()).error || errMsg; } catch {}
        throw new Error(errMsg);
      }
      return response.blob();
    }

    async function fetchCachedBlob(cache, key, url, errorPrefix) {
      const cached = cache.get(key);
      if (cached?.blob) return cached.blob;
      if (cached?.promise) return cached.promise;
      const promise = fetchAuthedBlob(url, errorPrefix).then((blob) => {
        if (currentRevision !== revision || !view.isConnected) return blob;
        const current = cache.get(key);
        if (!current || current.promise !== promise) return blob;
        current.blob = blob;
        delete current.promise;
        return blob;
      }).catch((err) => {
        const current = cache.get(key);
        if (current && current.promise === promise && !current.blob) cache.delete(key);
        throw err;
      });
      cache.set(key, { ...(cached || {}), promise });
      return promise;
    }

    async function ensureCachedObjectUrl(cache, key, url, errorPrefix) {
      const cached = cache.get(key);
      if (cached?.url) return cached.url;
      const blob = await fetchCachedBlob(cache, key, url, errorPrefix);
      if (currentRevision !== revision || !view.isConnected) return '';
      const entry = cache.get(key);
      if (!entry) return '';
      if (!entry.url) entry.url = URL.createObjectURL(blob);
      return entry.url;
    }

    async function blobToPngBlob(blob) {
      if (blob.type === 'image/png') return blob;
      const tempUrl = URL.createObjectURL(blob);
      try {
        const image = await new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error('无法解码图片'));
          img.src = tempUrl;
        });
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth || image.width;
        canvas.height = image.naturalHeight || image.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('浏览器不支持 Canvas 转换');
        ctx.drawImage(image, 0, 0);
        return await new Promise((resolve, reject) => {
          canvas.toBlob((out) => (out ? resolve(out) : reject(new Error('图片转换 PNG 失败'))), 'image/png');
        });
      } finally {
        URL.revokeObjectURL(tempUrl);
      }
    }

    function triggerBlobDownload(blob, fileName) {
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName || 'download';
        document.body.append(a);
        a.click();
        a.remove();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
    }

    async function copyImageBlobToDevice(getBlob, onFallbackDownload) {
      if (navigator.clipboard?.write && typeof window.ClipboardItem === 'function') {
        try {
          const pngPromise = getBlob().then(blobToPngBlob);
          await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': pngPromise })]);
          return 'copied';
        } catch {
          try {
            const pngBlob = await blobToPngBlob(await getBlob());
            await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': pngBlob })]);
            return 'copied';
          } catch {}
        }
      }
      await onFallbackDownload();
      return 'downloaded';
    }

    function closeActiveDialogs() {
      if (activeLightbox) {
        try { activeLightbox.close(); } catch {}
        activeLightbox.remove();
        activeLightbox = null;
      }
      if (activeTextPreview) {
        try { activeTextPreview.close(); } catch {}
        activeTextPreview.remove();
        activeTextPreview = null;
      }
    }

    function openImageLightbox({ title, size, objectUrl, getBlob, onDownload }) {
      if (activeLightbox) {
        try { activeLightbox.close(); } catch {}
        activeLightbox.remove();
        activeLightbox = null;
      }
      const dialog = document.createElement('dialog');
      dialog.className = 'ws-clip-lightbox';
      dialog.setAttribute('aria-label', `预览图片：${title}`);
      const head = el('div', null, 'ws-clip-lightbox-head');
      const titleNode = el('strong', `${title}（${formatByteSize(size)}）`, 'ws-clip-title');
      const headActions = el('div', null, 'station-actions');
      const copyImgBtn = el('button', '复制图片', 'station-primary');
      copyImgBtn.type = 'button';
      copyImgBtn.onclick = async () => {
        copyImgBtn.disabled = true;
        try {
          const status = await copyImageBlobToDevice(getBlob, onDownload);
          copyImgBtn.textContent = status === 'copied' ? '已复制图片' : '已下载原图';
        } catch (err) {
          alert(err.message || '复制图片失败');
        } finally {
          copyImgBtn.disabled = false;
          setTimeout(() => { if (copyImgBtn.isConnected) copyImgBtn.textContent = '复制图片'; }, 1800);
        }
      };
      const downloadBtn = button('下载', () => {
        void onDownload().catch((err) => alert(err.message || '下载图片失败'));
      });
      const closeBtn = button('关闭', () => dialog.close());
      headActions.append(copyImgBtn, downloadBtn, closeBtn);
      head.append(titleNode, headActions);

      const img = document.createElement('img');
      img.className = 'ws-clip-lightbox-img';
      img.src = objectUrl;
      img.alt = title;

      dialog.append(head, img);
      dialog.addEventListener('click', (event) => {
        if (event.target === dialog) dialog.close();
      });
      dialog.addEventListener('close', () => {
        dialog.remove();
        if (activeLightbox === dialog) activeLightbox = null;
      });
      panel.append(dialog);
      activeLightbox = dialog;
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }

    async function downloadDriveFile(entry, triggerBtn) {
      if (triggerBtn) { triggerBtn.disabled = true; triggerBtn.textContent = '下载中…'; }
      try {
        const blob = await fetchAuthedBlob('/api/drive/download?path=' + encodeURIComponent(entry.path), '下载文件失败');
        triggerBlobDownload(blob, entry.name);
      } finally {
        if (triggerBtn && triggerBtn.isConnected) {
          triggerBtn.disabled = false;
          triggerBtn.textContent = '下载';
        }
      }
    }

    async function openDriveTextPreview(entry) {
      const data = await request('/api/drive/preview?path=' + encodeURIComponent(entry.path));
      if (currentRevision !== revision || !view.isConnected) return;
      if (activeTextPreview) {
        try { activeTextPreview.close(); } catch {}
        activeTextPreview.remove();
        activeTextPreview = null;
      }
      const dialog = document.createElement('dialog');
      dialog.className = 'ws-drive-preview-dialog';
      dialog.setAttribute('aria-label', `预览文件：${data.name}`);
      const head = el('div', null, 'ws-clip-lightbox-head');
      const titleNode = el('strong', `${data.name}（${formatByteSize(data.size)}）`, 'ws-clip-title');
      const headActions = el('div', null, 'station-actions');
      const copyBtn = el('button', '复制全文', 'station-primary');
      copyBtn.type = 'button';
      copyBtn.onclick = async () => {
        const ok = await copyTextToDevice(data.text || '');
        copyBtn.textContent = ok ? '已复制' : '失败';
        setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = '复制全文'; }, 1600);
      };
      const copyPathBtn = button('复制路径', async (btn) => {
        const ok = await copyTextToDevice(data.absPath || entry.absPath || entry.path);
        btn.textContent = ok ? '已复制' : '失败';
        setTimeout(() => { if (btn.isConnected) btn.textContent = '复制路径'; }, 1600);
      });
      const downloadBtn = button('下载', (btn) => {
        void downloadDriveFile(entry, btn).catch((err) => alert(err.message || '下载失败'));
      });
      const closeBtn = button('关闭', () => dialog.close());
      headActions.append(copyBtn, copyPathBtn, downloadBtn, closeBtn);
      head.append(titleNode, headActions);

      const metaLine = el('p', data.truncated
        ? `${data.absPath} · 文件较大，仅预览前 256 KB，完整内容请下载。`
        : data.absPath, 'station-meta');
      const pre = el('pre', data.text || '', 'ws-drive-preview-code');
      dialog.append(head, metaLine, pre);
      dialog.addEventListener('click', (event) => {
        if (event.target === dialog) dialog.close();
      });
      dialog.addEventListener('close', () => {
        dialog.remove();
        if (activeTextPreview === dialog) activeTextPreview = null;
      });
      panel.append(dialog);
      activeTextPreview = dialog;
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }

    function driveImageUrlFor(entry) {
      return `/api/drive/raw?path=${encodeURIComponent(entry.path)}&v=${encodeURIComponent(entry.updatedAt || String(entry.size || 0))}`;
    }

    function fetchDriveImageBlob(entry) {
      return fetchCachedBlob(driveImageCache, driveEntryCacheKey(entry), driveImageUrlFor(entry), '读取图片失败');
    }

    function ensureDriveImageUrl(entry) {
      return ensureCachedObjectUrl(driveImageCache, driveEntryCacheKey(entry), driveImageUrlFor(entry), '读取图片失败');
    }

    function fetchClipboardImageBlob(item) {
      const img = item?.image;
      if (!img?.url || !img?.id) return Promise.reject(new Error('剪贴板不包含图片'));
      return fetchCachedBlob(clipImageCache, img.id, img.url, '读取图片失败');
    }

    function ensureClipboardImageUrl(item) {
      const img = item?.image;
      if (!img?.id || !img?.url) return Promise.resolve('');
      return ensureCachedObjectUrl(clipImageCache, img.id, img.url, '读取图片失败');
    }

    async function downloadClipboardImage(item) {
      const blob = await fetchClipboardImageBlob(item);
      const ext = ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' })[blob.type || item.image?.mimeType] || '.png';
      triggerBlobDownload(blob, `${item.id || 'clipboard-image'}${ext}`);
    }

    function synthesizePastedFileName(file) {
      const rawName = String(file?.name || '').trim();
      if (rawName && !/^image\.(?:png|jpe?g|webp|gif)$/iu.test(rawName)) return rawName;
      const ext = ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' })[file?.type] || '.png';
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      return `paste-${stamp}${ext}`;
    }

    async function uploadDriveFiles(files, { isPaste = false } = {}) {
      const list = Array.from(files || []).filter(Boolean);
      if (!list.length) return false;
      const targetDir = driveState.dir;
      driveUploadCount += 1;
      let uploaded = 0;
      const errors = [];
      try {
        for (let i = 0; i < list.length; i += 1) {
          if (currentRevision !== revision || !view.isConnected) break;
          const file = list[i];
          const fileName = isPaste ? synthesizePastedFileName(file) : (file.name || 'upload');
          driveSummary.textContent = list.length > 1
            ? `正在上传（${i + 1}/${list.length}）：${fileName}…`
            : `正在上传：${fileName}…`;
          const owner = token();
          const params = new URLSearchParams();
          if (targetDir) params.set('dir', targetDir);
          params.set('name', fileName);
          try {
            const response = await fetch(`/api/drive/upload?${params.toString()}`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${owner}`,
                'Content-Type': file.type || 'application/octet-stream',
              },
              body: file,
            });
            if (!available() || owner !== token()) {
              errors.push('登录状态已变化，请重新打开。');
              break;
            }
            const result = await response.json().catch(() => ({}));
            if (!response.ok) {
              errors.push(`${fileName}：${result.error || `上传失败（${response.status}）`}`);
            } else {
              uploaded += 1;
            }
          } catch (err) {
            errors.push(`${fileName}：${err?.message || '网络中断或上传失败'}`);
          }
        }
        if (errors.length && currentRevision === revision && view.isConnected) {
          alert(errors.join('\n'));
        }
        return uploaded > 0;
      } finally {
        driveUploadCount = Math.max(0, driveUploadCount - 1);
        if (currentRevision === revision && view.isConnected) {
          await loadDrive(driveState.dir).catch(() => { if (activeTab === 'files') paintDrive(); });
        }
      }
    }

    function openDriveDir(nextDir) {
      driveFormMode = null;
      paintDriveForm();
      if (driveQuery) {
        driveQuery = '';
        driveSearch.value = '';
      }
      return loadDrive(nextDir).catch((err) => {
        if (currentRevision === revision && view.isConnected) {
          alert(err?.message || '加载目录失败');
        }
      });
    }

    function paintDriveForm() {
      driveFormHost.hidden = !driveFormMode;
      if (!driveFormMode) {
        driveFormHost.replaceChildren();
        return;
      }
      const form = el('form', null, 'station-card ws-clip-editor');
      if (driveFormMode.kind === 'mkdir') {
        form.append(el('h3', driveState.dir ? `在「${driveState.dir}」中新建文件夹` : '在 Drive 根目录新建文件夹'));
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.maxLength = 180;
        nameInput.required = true;
        nameInput.placeholder = '输入文件夹名称（如 reports、screenshots）';
        const btns = el('div', null, 'station-actions');
        const saveBtn = el('button', '创建文件夹', 'station-primary');
        saveBtn.type = 'submit';
        btns.append(saveBtn, button('取消', () => { driveFormMode = null; paintDriveForm(); }));
        form.onsubmit = async (event) => {
          event.preventDefault();
          const name = nameInput.value.trim();
          if (!name) { nameInput.focus(); return; }
          saveBtn.disabled = true;
          saveBtn.textContent = '创建中…';
          try {
            await request('/api/drive/mkdir', 'POST', { dir: driveState.dir, name });
            driveFormMode = null;
            paintDriveForm();
            await loadDrive(driveState.dir);
          } catch (err) {
            alert(err.message || '创建文件夹失败');
            saveBtn.disabled = false;
            saveBtn.textContent = '创建文件夹';
          }
        };
        form.append(nameInput, btns);
        driveFormHost.replaceChildren(form);
        nameInput.focus();
      } else if (driveFormMode.kind === 'rename') {
        const entry = driveFormMode.entry;
        form.append(el('h3', `重命名 / 移动：${entry.name}`));
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.maxLength = 180;
        nameInput.required = true;
        nameInput.value = entry.name;
        nameInput.placeholder = '新名称';

        const dirInput = document.createElement('input');
        dirInput.type = 'text';
        dirInput.placeholder = '移动到目标目录（可选，留空保持当前目录；输入 / 移到根目录）';

        const btns = el('div', null, 'station-actions');
        const saveBtn = el('button', '保存', 'station-primary');
        saveBtn.type = 'submit';
        btns.append(saveBtn, button('取消', () => { driveFormMode = null; paintDriveForm(); }));
        form.onsubmit = async (event) => {
          event.preventDefault();
          const newName = nameInput.value.trim();
          if (!newName) { nameInput.focus(); return; }
          const rawDir = dirInput.value.trim();
          const payload = { path: entry.path, newName };
          if (rawDir === '/') payload.targetDir = '';
          else if (rawDir) payload.targetDir = rawDir;
          saveBtn.disabled = true;
          saveBtn.textContent = '保存中…';
          try {
            await request('/api/drive/rename', 'POST', payload);
            driveFormMode = null;
            paintDriveForm();
            await loadDrive(driveState.dir);
          } catch (err) {
            alert(err.message || '重命名或移动失败');
            saveBtn.disabled = false;
            saveBtn.textContent = '保存';
          }
        };
        form.append(nameInput, dirInput, btns);
        driveFormHost.replaceChildren(form);
        nameInput.focus();
        nameInput.select();
      }
    }

    function fileExtBadge(name) {
      const idx = String(name || '').lastIndexOf('.');
      if (idx <= 0 || idx === name.length - 1) return 'FILE';
      return name.slice(idx + 1).toUpperCase().slice(0, 4);
    }

    function buildDriveRow(entry) {
      const row = el('article', null, 'station-card ws-drive-row' + (entry.kind === 'dir' ? ' ws-drive-dir' : ' ws-drive-file'));
      const main = el('div', null, 'ws-drive-row-main');

      if (entry.kind === 'dir') {
        const icon = el('span', null, 'ws-drive-icon is-dir');
        icon.setAttribute('aria-hidden', 'true');
        icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="M3 7h7l2-3h9v15H3z"/></svg>';
        main.append(icon);
      } else if (entry.previewKind === 'image' && entry.size > 0 && entry.size <= 20 * 1024 * 1024) {
        const thumbBtn = document.createElement('button');
        thumbBtn.type = 'button';
        thumbBtn.className = 'ws-drive-thumb-btn';
        thumbBtn.setAttribute('aria-label', `预览图片：${entry.name}`);
        const imgNode = document.createElement('img');
        imgNode.className = 'ws-drive-thumb-img';
        imgNode.alt = entry.name;
        const fallbackBadge = el('span', 'IMG', 'station-meta');
        thumbBtn.append(fallbackBadge);
        thumbBtn.onclick = () => {
          if (imgNode.src) {
            openImageLightbox({
              title: entry.name,
              size: entry.size,
              objectUrl: imgNode.src,
              getBlob: () => fetchDriveImageBlob(entry),
              onDownload: () => downloadDriveFile(entry),
            });
          }
        };
        void ensureDriveImageUrl(entry).then((url) => {
          if (!url || !thumbBtn.isConnected) return;
          imgNode.src = url;
          thumbBtn.replaceChildren(imgNode);
        }).catch(() => {});
        main.append(thumbBtn);
      } else {
        const badge = el('span', fileExtBadge(entry.name), 'ws-drive-icon');
        badge.setAttribute('aria-hidden', 'true');
        main.append(badge);
      }

      const info = el('div', null, 'ws-drive-info');
      const nameBtn = el('button', entry.name, 'ws-drive-name-btn');
      nameBtn.type = 'button';
      nameBtn.onclick = async () => {
        if (entry.kind === 'dir') {
          await openDriveDir(entry.path);
          return;
        }
        if (entry.previewKind === 'image' && entry.size > 0 && entry.size <= 20 * 1024 * 1024) {
          try {
            const url = await ensureDriveImageUrl(entry);
            if (url) {
              openImageLightbox({
                title: entry.name,
                size: entry.size,
                objectUrl: url,
                getBlob: () => fetchDriveImageBlob(entry),
                onDownload: () => downloadDriveFile(entry),
              });
            }
          } catch (err) {
            alert(err.message || '无法预览图片，请直接下载');
          }
          return;
        }
        if (entry.previewKind === 'text') {
          try {
            await openDriveTextPreview(entry);
          } catch (err) {
            alert(err.message || '预览失败');
          }
          return;
        }
        try {
          await downloadDriveFile(entry);
        } catch (err) {
          alert(err.message || '下载失败');
        }
      };

      const meta = el('div', null, 'ws-page-meta');
      if (entry.kind === 'dir') meta.append(el('span', '文件夹', 'ws-pill ws-pill-info'));
      else meta.append(el('span', formatByteSize(entry.size), 'station-meta'));
      const t = formatPageTime(entry.updatedAt);
      if (t) meta.append(el('span', `更新于 ${t}`, 'station-meta'));
      info.append(nameBtn, meta);
      main.append(info);

      const actions = el('div', null, 'station-actions ws-drive-actions ws-row-actions');
      if (entry.kind !== 'dir') {
        const dlBtn = el('button', '下载', 'ws-row-btn');
        dlBtn.type = 'button';
        dlBtn.onclick = (event) => {
          event.stopPropagation();
          void downloadDriveFile(entry, dlBtn).catch((err) => alert(err.message || '下载失败'));
        };
        actions.append(dlBtn);
      }

      const copyPathBtn = el('button', '复制路径', 'ws-row-btn');
      copyPathBtn.type = 'button';
      copyPathBtn.title = entry.absPath || entry.path;
      copyPathBtn.onclick = async (event) => {
        event.stopPropagation();
        const ok = await copyTextToDevice(entry.absPath || entry.path);
        copyPathBtn.textContent = ok ? '已复制' : '失败';
        setTimeout(() => { if (copyPathBtn.isConnected) copyPathBtn.textContent = '复制路径'; }, 1600);
      };

      const renameBtn = el('button', '重命名', 'ws-row-btn');
      renameBtn.type = 'button';
      renameBtn.onclick = (event) => {
        event.stopPropagation();
        driveFormMode = { kind: 'rename', entry };
        paintDriveForm();
      };

      const delBtn = el('button', '删除', 'ws-row-btn ws-page-delete-btn');
      delBtn.type = 'button';
      delBtn.onclick = async (event) => {
        event.stopPropagation();
        const promptMsg = entry.kind === 'dir'
          ? `确认永久删除文件夹「${entry.name}」及其中的全部文件？此操作不可恢复。`
          : `确认永久删除文件「${entry.name}」？此操作不可恢复。`;
        if (!window.confirm(promptMsg)) return;
        delBtn.disabled = true;
        try {
          await request('/api/drive/item?path=' + encodeURIComponent(entry.path), 'DELETE');
          if (driveFormMode?.entry?.path === entry.path) {
            driveFormMode = null;
            paintDriveForm();
          }
          await loadDrive(driveState.dir);
        } catch (err) {
          alert(err.message || '删除失败');
          delBtn.disabled = false;
        }
      };

      actions.append(copyPathBtn, renameBtn, delBtn);
      row.append(main, actions);
      row.addEventListener('click', (event) => {
        if (event.target?.closest?.('button, a, input')) return;
        nameBtn.click();
      });
      return row;
    }

    driveFileInput.addEventListener('change', () => {
      const picked = Array.from(driveFileInput.files || []);
      driveFileInput.value = '';
      if (picked.length) void uploadDriveFiles(picked).catch((err) => alert(err?.message || '上传失败'));
    });

    function paintDriveToolbar() {
      if (currentRevision !== revision || activeTab !== 'files') return;
      const uploadBtn = el('button', '＋ 上传文件', 'ws-topbar-btn ws-topbar-primary');
      uploadBtn.type = 'button';
      uploadBtn.onclick = () => driveFileInput.click();

      const mkdirBtn = button('新建文件夹', () => {
        driveFormMode = driveFormMode?.kind === 'mkdir' ? null : { kind: 'mkdir' };
        paintDriveForm();
      }, 'ws-topbar-btn');

      const copyDirBtn = button('复制路径', async (btn) => {
        const currentAbs = driveState.rootPath
          ? (driveState.dir ? `${driveState.rootPath}/${driveState.dir}` : driveState.rootPath)
          : '';
        if (!currentAbs) return;
        const ok = await copyTextToDevice(currentAbs);
        btn.textContent = ok ? '已复制' : '失败';
        setTimeout(() => { if (btn.isConnected) btn.textContent = '复制路径'; }, 1600);
      }, 'ws-topbar-btn');
      copyDirBtn.title = '复制当前目录绝对路径';

      setTopbarTools([uploadBtn, mkdirBtn, copyDirBtn, action('刷新', () => loadDrive(driveState.dir), 'ws-topbar-btn')]);
    }

    function paintDrive() {
      const crumbs = driveState.breadcrumbs || [{ name: 'Drive', path: '' }];
      breadcrumbBar.replaceChildren();
      if (driveState.dir) {
        const parentPath = crumbs.length >= 2 ? crumbs[crumbs.length - 2].path : '';
        const upBtn = button('↑ 上一级', () => {
          void openDriveDir(parentPath);
        }, 'ws-drive-crumb');
        breadcrumbBar.append(upBtn, el('span', '|', 'ws-drive-crumb-sep'));
      }
      crumbs.forEach((crumb, index) => {
        if (index > 0) breadcrumbBar.append(el('span', '/', 'ws-drive-crumb-sep'));
        const isCurrent = index === crumbs.length - 1;
        const btn = el('button', crumb.name, 'ws-drive-crumb' + (isCurrent ? ' active' : ''));
        btn.type = 'button';
        if (isCurrent) btn.setAttribute('aria-current', 'location');
        btn.onclick = () => {
          if (isCurrent) return;
          void openDriveDir(crumb.path);
        };
        breadcrumbBar.append(btn);
      });

      const allEntries = driveState.entries || [];
      const q = driveQuery.trim().toLowerCase();
      const filtered = allEntries.filter(entry => !q || entry.name.toLowerCase().includes(q));
      const stats = driveState.stats || { totalFiles: 0, totalDirs: 0, totalBytes: 0 };
      const totalFiles = Number(stats.totalFiles) || 0;
      const totalDirs = Number(stats.totalDirs) || 0;
      if (driveUploadCount === 0) {
        const countSummary = `共 ${totalFiles} 个文件 · ${totalDirs} 个目录 · ${formatByteSize(stats.totalBytes)}${stats.truncated ? '+' : ''}`;
        driveSummary.textContent = allEntries.length
          ? `当前目录 ${filtered.length}${filtered.length !== allEntries.length ? `/${allEntries.length}` : ''} 项 · ${countSummary}`
          : `当前目录为空 · ${countSummary}（支持拖入任意文件或 Ctrl+V 粘贴图片）`;
      }

      driveListHost.replaceChildren();
      if (!filtered.length) {
        driveListHost.append(el('p', allEntries.length
          ? '当前目录下没有匹配的文件或文件夹。'
          : '硬盘当前目录为空。可点击「＋ 上传文件」、把文件直接拖进这里，或按 Ctrl+V 粘贴图片保存。', 'station-empty'));
        return;
      }
      for (const entry of filtered) driveListHost.append(buildDriveRow(entry));
    }

    async function loadDrive(dir = driveState.dir) {
      const seq = ++driveLoadSeq;
      const qs = dir ? `?dir=${encodeURIComponent(dir)}` : '';
      const data = await request('/api/drive/list' + qs);
      if (seq !== driveLoadSeq || currentRevision !== revision || !view.isConnected) return;
      driveState = data;
      const liveKeys = new Set((data.entries || []).filter(e => e.kind === 'file').map(driveEntryCacheKey));
      pruneImageCache(driveImageCache, liveKeys);
      syncDriveBadge();
      paintTabs();
      if (activeTab === 'files') paintDrive();
    }

    // ---- System Clipboard section (inside Drive) ----
    async function uploadClipboardImageFile(file, { id = null, title = '', pinned = false, replaceContent = false } = {}) {
      if (!file) throw new Error('请选择有效的图片文件');
      const owner = token();
      const params = new URLSearchParams();
      if (title) params.set('title', title);
      if (pinned) params.set('pinned', '1');
      if (file.name) params.set('name', file.name);
      if (replaceContent) params.set('replaceContent', '1');
      const qs = params.toString();
      const url = id
        ? `/api/clipboards/${encodeURIComponent(id)}/image${qs ? `?${qs}` : ''}`
        : `/api/clipboards/image${qs ? `?${qs}` : ''}`;
      const response = await fetch(url, {
        method: id ? 'PUT' : 'POST',
        headers: {
          Authorization: `Bearer ${owner}`,
          'Content-Type': file.type || 'application/octet-stream',
        },
        body: file,
      });
      if (!available() || owner !== token()) throw new Error('登录状态已变化，请重新打开。');
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || `上传图片失败（${response.status}）`);
      return result;
    }

    async function uploadNewClipboardImages(files) {
      const images = Array.from(files || []).filter(file => file && (!file.type || file.type.startsWith('image/')));
      if (!images.length) return false;
      clipUploadCount += 1;
      clipSummary.textContent = images.length > 1 ? `正在上传 ${images.length} 张图片…` : '正在上传图片…';
      let uploaded = 0;
      const errors = [];
      try {
        for (const file of images) {
          try {
            await uploadClipboardImageFile(file);
            uploaded += 1;
          } catch (err) {
            errors.push(`${file.name || '图片'}：${err.message || '上传失败'}`);
          }
        }
        if (errors.length) throw new Error(errors.join('\n'));
        return uploaded > 0;
      } finally {
        clipUploadCount = Math.max(0, clipUploadCount - 1);
        if (currentRevision === revision && view.isConnected) {
          if (uploaded > 0) await loadClipboards().catch(() => {});
          if (activeTab === 'clipboards') paintClipboards();
        }
      }
    }

    function paintClipEditor() {
      clipEditorHost.hidden = !editingClip;
      if (!editingClip) {
        clipEditorHost.replaceChildren();
        return;
      }
      const isEdit = editingClip.mode === 'edit' && editingClip.item;
      const form = el('form', null, 'station-card ws-clip-editor');
      const headingText = el('h3', isEdit ? `编辑剪贴板：${editingClip.item.title}` : '新建系统剪贴板');
      const titleInput = document.createElement('input');
      titleInput.type = 'text';
      titleInput.maxLength = 120;
      titleInput.placeholder = '标题（可选，留空自动取内容首行或图片名）';
      titleInput.value = editingClip.draftTitle !== undefined
        ? editingClip.draftTitle
        : (isEdit ? (editingClip.item.title || '') : '');
      titleInput.addEventListener('input', () => { if (editingClip) editingClip.draftTitle = titleInput.value; });

      const contentInput = document.createElement('textarea');
      contentInput.rows = 5;
      contentInput.placeholder = '输入或粘贴文本内容 / 图片备注（支持直接 Ctrl+V 粘贴截图）';
      contentInput.value = editingClip.draftContent !== undefined
        ? editingClip.draftContent
        : (isEdit ? (editingClip.item.content || '') : '');
      contentInput.addEventListener('input', () => { if (editingClip) editingClip.draftContent = contentInput.value; });

      const imageZone = el('div', null, 'ws-clip-image-dropzone');
      const fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
      fileInput.hidden = true;

      const attachDraftImage = (file) => {
        if (!editingClip || !file) return;
        clearDraftImage(editingClip);
        editingClip.draftImageFile = file;
        editingClip.draftImageUrl = URL.createObjectURL(file);
        editingClip.removeImage = false;
        paintClipEditor();
      };

      fileInput.addEventListener('change', () => {
        const picked = fileInput.files?.[0];
        fileInput.value = '';
        if (picked) attachDraftImage(picked);
      });

      const hasNewImage = Boolean(editingClip.draftImageFile && editingClip.draftImageUrl);
      const hasExistingImage = Boolean(isEdit && editingClip.item.image && !editingClip.removeImage);
      const hasAnyImage = hasNewImage || hasExistingImage;

      if (hasNewImage) {
        const previewImg = document.createElement('img');
        previewImg.className = 'ws-clip-editor-thumb';
        previewImg.src = editingClip.draftImageUrl;
        previewImg.alt = editingClip.draftImageFile.name || '待上传图片';
        const info = el('span', `${editingClip.draftImageFile.name || '粘贴的图片'} · ${formatByteSize(editingClip.draftImageFile.size)}`, 'station-meta');
        imageZone.append(previewImg, info);
      } else if (hasExistingImage) {
        const previewImg = document.createElement('img');
        previewImg.className = 'ws-clip-editor-thumb';
        previewImg.alt = editingClip.item.title || '已有图片';
        const info = el('span', `当前图片 · ${formatByteSize(editingClip.item.image.size)}`, 'station-meta');
        imageZone.append(previewImg, info);
        void ensureClipboardImageUrl(editingClip.item).then((url) => {
          if (url && previewImg.isConnected) previewImg.src = url;
        }).catch(() => {});
      } else {
        imageZone.append(el('span', '支持直接 Ctrl+V 粘贴截图、拖入图片或点击选择（PNG / JPG / WebP / GIF，最大 20 MB）', 'station-meta'));
      }

      const imageControls = el('div', null, 'station-actions');
      imageControls.append(button(hasAnyImage ? '更换图片' : '选择图片', () => fileInput.click()));
      if (hasAnyImage) {
        imageControls.append(button('移除图片', () => {
          clearDraftImage(editingClip);
          if (isEdit && editingClip.item.image) editingClip.removeImage = true;
          paintClipEditor();
        }));
      }
      imageZone.append(fileInput, imageControls);

      form.addEventListener('paste', (event) => {
        const imgs = clipboardFiles(event.clipboardData).filter(file => file.type?.startsWith('image/'));
        if (!imgs.length) return;
        const targetTag = event.target?.tagName;
        if ((targetTag === 'INPUT' || targetTag === 'TEXTAREA') && event.clipboardData?.getData('text/plain')) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        attachDraftImage(imgs[0]);
      });
      imageZone.addEventListener('dragover', (event) => {
        event.preventDefault();
        imageZone.classList.add('drag-over');
      });
      imageZone.addEventListener('dragleave', () => imageZone.classList.remove('drag-over'));
      imageZone.addEventListener('drop', (event) => {
        event.preventDefault();
        imageZone.classList.remove('drag-over');
        const img = Array.from(event.dataTransfer?.files || []).find(file => file.type?.startsWith('image/'));
        if (img) attachDraftImage(img);
      });

      const footer = el('div', null, 'ws-clip-editor-footer');
      const pinLabel = el('label', null, 'ws-deck-toggle');
      const pinCheck = document.createElement('input');
      pinCheck.type = 'checkbox';
      pinCheck.checked = editingClip.draftPinned !== undefined
        ? Boolean(editingClip.draftPinned)
        : (isEdit ? Boolean(editingClip.item.pinned) : false);
      pinCheck.addEventListener('change', () => { if (editingClip) editingClip.draftPinned = pinCheck.checked; });
      pinLabel.append(pinCheck, '置顶');

      const btns = el('div', null, 'station-actions');
      const saveBtn = el('button', isEdit ? '保存修改' : '创建剪贴板', 'station-primary');
      saveBtn.type = 'submit';
      const cancelBtn = button('取消', () => {
        clearDraftImage(editingClip);
        editingClip = null;
        paintClipEditor();
      });
      btns.append(saveBtn, cancelBtn);
      footer.append(pinLabel, btns);

      form.onsubmit = async (event) => {
        event.preventDefault();
        const submitted = editingClip;
        if (!submitted) return;
        const content = contentInput.value;
        const willHaveImage = Boolean(submitted.draftImageFile) || Boolean(isEdit && submitted.item.image && !submitted.removeImage);
        if (!content.length && !willHaveImage) {
          alert('请输入文字内容或粘贴/选择一张图片');
          contentInput.focus();
          return;
        }
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        try {
          if (isEdit) {
            const targetId = submitted.item.id;
            if (submitted.draftImageFile) {
              const updatedImgItem = await uploadClipboardImageFile(submitted.draftImageFile, { id: targetId });
              submitted.item = updatedImgItem;
              clearDraftImage(submitted);
            }
            await request('/api/clipboards/' + encodeURIComponent(targetId), 'PATCH', {
              title: titleInput.value,
              content,
              pinned: pinCheck.checked,
              ...(submitted.removeImage && !submitted.draftImageFile ? { removeImage: true } : {}),
            });
          } else if (submitted.draftImageFile) {
            const created = await uploadClipboardImageFile(submitted.draftImageFile, {
              title: titleInput.value,
              pinned: pinCheck.checked,
            });
            submitted.mode = 'edit';
            submitted.item = created;
            clearDraftImage(submitted);
            if (content.length) {
              await request('/api/clipboards/' + encodeURIComponent(created.id), 'PATCH', {
                title: titleInput.value,
                content,
                pinned: pinCheck.checked,
              });
            }
          } else {
            await request('/api/clipboards', 'POST', {
              title: titleInput.value,
              content,
              pinned: pinCheck.checked,
            });
          }
          clearDraftImage(submitted);
          if (editingClip === submitted) {
            editingClip = null;
            paintClipEditor();
          }
          await loadClipboards();
        } catch (err) {
          alert(err.message || '保存剪贴板失败');
          if (editingClip === submitted) {
            paintClipEditor();
          }
          void loadClipboards().catch(() => {});
        }
      };

      form.append(headingText, titleInput, contentInput, imageZone, footer);
      clipEditorHost.replaceChildren(form);
      contentInput.focus();
    }

    function buildClipboardCard(item) {
      const card = el('article', null, 'station-card ws-clip-card' + (item.pinned ? ' ws-clip-pinned' : ''));
      const header = el('div', null, 'ws-clip-card-head');
      const titleWrap = el('div', null, 'ws-clip-title-wrap');
      if (item.pinned) titleWrap.append(el('span', '★ 置顶', 'ws-pill ws-pill-recommend'));
      if (item.image) titleWrap.append(el('span', '图片', 'ws-pill ws-pill-info'));
      titleWrap.append(el('strong', item.title || '未命名剪贴板', 'ws-clip-title'));
      const meta = el('div', null, 'ws-page-meta');
      if (item.image) meta.append(el('span', formatByteSize(item.image.size), 'station-meta'));
      if ((item.content || '').length || !item.image) {
        meta.append(el('span', `${(item.content || '').length} 字`, 'station-meta'));
      }
      const t = formatPageTime(item.updatedAt || item.createdAt);
      if (t) meta.append(el('span', `更新于 ${t}`, 'station-meta'));
      header.append(titleWrap, meta);

      const bodyParts = [];
      if (item.image) {
        const imgWrap = el('div', null, 'ws-clip-image-wrap');
        const imgBtn = document.createElement('button');
        imgBtn.type = 'button';
        imgBtn.className = 'ws-clip-image-button';
        imgBtn.setAttribute('aria-label', `查看大图：${item.title || '图片剪贴板'}`);
        const imgNode = document.createElement('img');
        imgNode.className = 'ws-clip-image-thumb';
        imgNode.alt = item.title || '剪贴板图片';
        const placeholder = el('span', '正在加载图片…', 'station-meta');
        imgBtn.append(placeholder);
        imgBtn.onclick = () => {
          if (imgNode.src) {
            openImageLightbox({
              title: item.title || '图片剪贴板',
              size: item.image?.size,
              objectUrl: imgNode.src,
              getBlob: () => fetchClipboardImageBlob(item),
              onDownload: () => downloadClipboardImage(item),
            });
          }
        };
        imgWrap.append(imgBtn);
        void ensureClipboardImageUrl(item).then((url) => {
          if (!url || !imgBtn.isConnected) return;
          imgNode.src = url;
          imgBtn.replaceChildren(imgNode);
        }).catch(() => {
          if (imgBtn.isConnected) placeholder.textContent = '图片加载失败';
        });
        bodyParts.push(imgWrap);
      }

      if ((item.content || '').length) {
        const preview = el('pre', item.content || '', 'ws-clip-preview');
        preview.title = '点击展开/收起完整内容';
        preview.onclick = () => preview.classList.toggle('expanded');
        bodyParts.push(preview);
      }

      const actions = el('div', null, 'station-actions ws-clip-actions');
      if (item.image) {
        const copyImgBtn = el('button', '复制图片', 'station-primary');
        copyImgBtn.type = 'button';
        copyImgBtn.onclick = async () => {
          copyImgBtn.disabled = true;
          try {
            const status = await copyImageBlobToDevice(() => fetchClipboardImageBlob(item), () => downloadClipboardImage(item));
            copyImgBtn.textContent = status === 'copied' ? '已复制图片' : '已下载原图';
          } catch (err) {
            alert(err.message || '复制图片失败');
            copyImgBtn.textContent = '复制失败';
          } finally {
            copyImgBtn.disabled = false;
            setTimeout(() => { if (copyImgBtn.isConnected) copyImgBtn.textContent = '复制图片'; }, 1800);
          }
        };
        const downloadBtn = button('下载图片', () => {
          void downloadClipboardImage(item).catch((err) => alert(err.message || '下载图片失败'));
        });
        actions.append(copyImgBtn, downloadBtn);
        if ((item.content || '').length) {
          const copyTextBtn = button('复制文字', async (btn) => {
            const ok = await copyTextToDevice(item.content || '');
            btn.textContent = ok ? '已复制' : '复制失败';
            setTimeout(() => { if (btn.isConnected) btn.textContent = '复制文字'; }, 1800);
          });
          actions.append(copyTextBtn);
        }
      } else {
        const copyBtn = el('button', '复制', 'station-primary');
        copyBtn.type = 'button';
        copyBtn.onclick = async () => {
          const ok = await copyTextToDevice(item.content || '');
          copyBtn.textContent = ok ? '已复制' : '复制失败';
          setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = '复制'; }, 1800);
        };
        actions.append(copyBtn);
      }

      const pasteOverwriteBtn = button('用剪贴板覆盖', async () => {
        if (!navigator.clipboard?.read && !navigator.clipboard?.readText) {
          clearDraftImage(editingClip);
          editingClip = { mode: 'edit', item };
          paintClipEditor();
          return;
        }
        try {
          const payload = await readClipboardPayload();
          if (payload.images.length) {
            await uploadClipboardImageFile(payload.images[0], { id: item.id, replaceContent: true });
            await loadClipboards();
            return;
          }
          if (!payload.text) { alert('当前设备剪贴板为空'); return; }
          await request('/api/clipboards/' + encodeURIComponent(item.id), 'PATCH', {
            content: payload.text,
            ...(item.image ? { removeImage: true } : {}),
          });
          await loadClipboards();
        } catch (err) {
          alert(err.message || '读取系统剪贴板失败，请点「编辑」手动粘贴');
        }
      });

      const editBtn = button('编辑', () => {
        clearDraftImage(editingClip);
        editingClip = { mode: 'edit', item };
        paintClipEditor();
      });

      const pinBtn = button(item.pinned ? '取消置顶' : '置顶', async () => {
        try {
          await request('/api/clipboards/' + encodeURIComponent(item.id), 'PATCH', { pinned: !item.pinned });
          await loadClipboards();
        } catch (err) {
          alert(err.message || '更新置顶状态失败');
        }
      });

      const delBtn = el('button', '删除', 'ws-page-delete-btn');
      delBtn.type = 'button';
      delBtn.onclick = async () => {
        if (!window.confirm(`确认删除剪贴板「${item.title}」？`)) return;
        delBtn.disabled = true;
        try {
          await request('/api/clipboards/' + encodeURIComponent(item.id), 'DELETE');
          if (editingClip?.item?.id === item.id) {
            clearDraftImage(editingClip);
            editingClip = null;
            paintClipEditor();
          }
          await loadClipboards();
        } catch (err) {
          alert(err.message || '删除失败');
          delBtn.disabled = false;
        }
      };

      actions.append(pasteOverwriteBtn, editBtn, pinBtn, delBtn);
      card.append(header, ...bodyParts, actions);
      return card;
    }

    clipQuickFileInput.addEventListener('change', async () => {
      const picked = Array.from(clipQuickFileInput.files || []);
      clipQuickFileInput.value = '';
      if (!picked.length) return;
      try {
        await uploadNewClipboardImages(picked);
      } catch (err) {
        alert(err.message || '上传图片失败');
      }
    });

    function paintClipToolbar() {
      if (currentRevision !== revision || activeTab !== 'clipboards') return;
      const createBtn = el('button', '＋ 新建', 'ws-topbar-btn ws-topbar-primary');
      createBtn.type = 'button';
      createBtn.onclick = () => {
        clearDraftImage(editingClip);
        editingClip = { mode: 'create' };
        paintClipEditor();
      };
      const pasteNewBtn = action('粘贴新建', async () => {
        if (!navigator.clipboard?.read && !navigator.clipboard?.readText) {
          clearDraftImage(editingClip);
          editingClip = { mode: 'create' };
          paintClipEditor();
          return;
        }
        let payload;
        try {
          payload = await readClipboardPayload();
        } catch {
          clearDraftImage(editingClip);
          editingClip = { mode: 'create' };
          paintClipEditor();
          return;
        }
        if (payload.images.length) {
          await uploadNewClipboardImages(payload.images);
          return;
        }
        if (!payload.text) {
          clearDraftImage(editingClip);
          editingClip = { mode: 'create' };
          paintClipEditor();
          return;
        }
        await request('/api/clipboards', 'POST', { content: payload.text });
        await loadClipboards();
      }, 'ws-topbar-btn');
      const uploadImgBtn = button('上传图片', () => clipQuickFileInput.click(), 'ws-topbar-btn');
      const clearUnpinnedBtn = action('清理非置顶', async () => {
        const unpinnedCount = allClipboards.filter(c => !c.pinned).length;
        if (!unpinnedCount) {
          alert('当前没有可清理的非置顶剪贴板条目。');
          return;
        }
        if (!window.confirm(`确认清空 ${unpinnedCount} 条未置顶剪贴板？置顶条目会保留。`)) return;
        await request('/api/clipboards/clear', 'POST', { keepPinned: true });
        await loadClipboards();
      }, 'ws-topbar-btn');
      setTopbarTools([createBtn, pasteNewBtn, uploadImgBtn, clearUnpinnedBtn, action('刷新', loadClipboards, 'ws-topbar-btn')]);
    }

    function paintClipboards() {
      const q = clipQuery.trim().toLowerCase();
      const filtered = allClipboards.filter(c => !q || `${c.title || ''} ${c.content || ''} ${c.image ? '图片 image' : ''}`.toLowerCase().includes(q));
      if (clipUploadCount === 0) {
        clipSummary.textContent = allClipboards.length
          ? (filtered.length === allClipboards.length
            ? `共 ${allClipboards.length} 个系统剪贴板（支持直接 Ctrl+V 粘贴或拖入图片）`
            : `显示 ${filtered.length} / ${allClipboards.length} 个剪贴板`)
          : '暂无系统剪贴板（支持文本与图片：可点「粘贴新建 / 上传图片」或直接 Ctrl+V 粘贴截图）';
      }
      clipListHost.replaceChildren();
      if (!filtered.length) {
        clipListHost.append(el('p', allClipboards.length ? '没有匹配的剪贴板条目。' : '还没有剪贴板条目，点击上方「＋ 新建剪贴板」「粘贴新建」「上传图片」，或直接 Ctrl+V 粘贴截图。', 'station-empty'));
        return;
      }
      for (const item of filtered) clipListHost.append(buildClipboardCard(item));
    }

    async function loadClipboards() {
      const data = await request('/api/clipboards');
      if (currentRevision !== revision || !view.isConnected) return;
      allClipboards = data.clipboards || [];
      if (editingClip?.mode === 'edit' && editingClip.item?.id && !allClipboards.some(c => c.id === editingClip.item.id)) {
        clearDraftImage(editingClip);
        editingClip = null;
        paintClipEditor();
      }
      pruneImageCache(clipImageCache, new Set(allClipboards.map(item => item.image?.id).filter(Boolean)));
      syncDriveBadge();
      paintTabs();
      if (activeTab === 'clipboards') paintClipboards();
    }

    function switchTab(next) {
      activeTab = next === 'clipboards' ? 'clipboards' : 'files';
      filesPane.hidden = activeTab !== 'files';
      clipPane.hidden = activeTab !== 'clipboards';
      if (route?.view === 'drive' && route.tab !== activeTab) {
        route = { view: 'drive', tab: activeTab };
        if (history.state?.stationKey === pageKey) {
          history.replaceState({ ...history.state, stationRoute: route }, '');
        }
        syncNavigation();
      }
      paintTabs();
      if (activeTab === 'files') {
        paintDriveToolbar();
        paintDrive();
      }
      if (activeTab === 'clipboards') {
        paintClipToolbar();
        paintClipboards();
      }
    }

    function paintTabs() {
      if (currentRevision !== revision || !subnavHost.isConnected) return;
      if (headTabs) { headTabs.hidden = true; headTabs.replaceChildren(); }
      subnavHost.replaceChildren(buildDriveSubnav(activeTab, { onSelect: switchTab }));
    }

    driveSearch.addEventListener('input', () => {
      driveQuery = driveSearch.value;
      paintDrive();
    });
    clipSearch.addEventListener('input', () => {
      clipQuery = clipSearch.value;
      paintClipboards();
    });

    const handleGlobalDrivePaste = (event) => {
      if (currentRevision !== revision || !view.isConnected || panel.hidden) return;
      if (document.querySelector('dialog[open]')) return;
      const imgs = clipboardFiles(event.clipboardData).filter(file => file.type?.startsWith('image/'));
      if (!imgs.length) return;
      const activeEl = document.activeElement;
      const tag = activeEl?.tagName;
      const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(activeEl?.isContentEditable);
      if (activeTab === 'clipboards') {
        if (event.target === clipSearch || (isEditable && !clipEditorHost.contains(activeEl))) return;
        if (isEditable && event.clipboardData?.getData('text/plain')) return;
        event.preventDefault();
        if (editingClip) {
          clearDraftImage(editingClip);
          editingClip.draftImageFile = imgs[0];
          editingClip.draftImageUrl = URL.createObjectURL(imgs[0]);
          editingClip.removeImage = false;
          paintClipEditor();
          return;
        }
        void uploadNewClipboardImages(imgs).catch((err) => alert(err.message || '粘贴上传图片失败'));
        return;
      }
      if (activeTab === 'files') {
        if (isEditable) return;
        event.preventDefault();
        void uploadDriveFiles(imgs, { isPaste: true }).catch((err) => alert(err.message || '粘贴上传到 Drive 失败'));
      }
    };
    document.addEventListener('paste', handleGlobalDrivePaste);

    filesPane.addEventListener('dragover', (event) => {
      if (activeTab !== 'files') return;
      if (Array.from(event.dataTransfer?.types || []).includes('Files')) {
        event.preventDefault();
        filesPane.classList.add('drag-over');
      }
    });
    filesPane.addEventListener('dragleave', (event) => {
      if (event.target === filesPane) filesPane.classList.remove('drag-over');
    });
    filesPane.addEventListener('drop', (event) => {
      filesPane.classList.remove('drag-over');
      if (activeTab !== 'files') return;
      const files = Array.from(event.dataTransfer?.files || []);
      if (!files.length) return;
      event.preventDefault();
      void uploadDriveFiles(files).catch((err) => alert(err.message || '拖入上传失败'));
    });

    clipPane.addEventListener('dragover', (event) => {
      if (activeTab !== 'clipboards' || editingClip) return;
      if (Array.from(event.dataTransfer?.types || []).includes('Files')) {
        event.preventDefault();
        clipPane.classList.add('drag-over');
      }
    });
    clipPane.addEventListener('dragleave', (event) => {
      if (event.target === clipPane) clipPane.classList.remove('drag-over');
    });
    clipPane.addEventListener('drop', (event) => {
      clipPane.classList.remove('drag-over');
      if (activeTab !== 'clipboards' || editingClip) return;
      const imgs = Array.from(event.dataTransfer?.files || []).filter(file => file.type?.startsWith('image/'));
      if (!imgs.length) return;
      event.preventDefault();
      void uploadNewClipboardImages(imgs).catch((err) => alert(err.message || '拖入上传图片失败'));
    });

    const disposeDriveView = () => {
      document.removeEventListener('paste', handleGlobalDrivePaste);
      clearDraftImage(editingClip);
      for (const entry of driveImageCache.values()) {
        if (entry.url) URL.revokeObjectURL(entry.url);
      }
      driveImageCache.clear();
      for (const entry of clipImageCache.values()) {
        if (entry.url) URL.revokeObjectURL(entry.url);
      }
      clipImageCache.clear();
      closeActiveDialogs();
    };
    if (currentRevision === revision) cleanupCurrentView = disposeDriveView;

    paintTabs();
    paintDriveToolbar();
    paintClipToolbar();
    await Promise.all([loadDrive(''), loadClipboards().catch(() => {})]);
  }

  function paint() {
    if (!route) return;
    closeActiveOverflowMenu();
    closeWsTabsDropdown();
    const current = revision, view = route.view;
    const isFixedFrameView = view === 'inbox-item' || view === 'page-item';
    panel.classList.add('is-native-workspace');
    body.classList.toggle('ws-body-scroll', !isFixedFrameView);
    body.classList.toggle('ws-body-full-width', view === 'docs');
    if (nativeSidebarBtn) nativeSidebarBtn.hidden = false;
    if (headTabs) { headTabs.hidden = true; headTabs.replaceChildren(); }
    if (headMeta) { headMeta.hidden = true; headMeta.textContent = ''; }
    const task = tasks.find(t => t.id === route.id), bot = bots.find(b => b.id === route.id);
    heading.textContent = ({
      inbox: 'Inbox',
      pages: 'Outbox',
      docs: 'Docs',
      drive: 'Drive',
      'inbox-item': route.title || 'Inbox',
      'page-item': route.title || 'Outbox',
      automations: 'Automations',
      bind: '绑定 Bot',
      detail: task?.title || '任务详情',
      bot: bot?.name || 'Bot',
    })[view];
    heading.title = heading.textContent;
    recordCurrentRouteTab(route);
    syncWorkspaceTabs();
    setTopbarTools([]);
    showError(''); disposeCurrentView(); body.replaceChildren();
    if (view === 'inbox' || view === 'inbox-item') {
      const content = el('div', null, isFixedFrameView ? 'ws-native-body-fill' : '');
      body.append(content);
      const isSingle = view === 'inbox-item';
      void renderInbox(content, {
        token,
        jump,
        jumpByName,
        openTask: id => navigate({ view: 'detail', id }),
        openPage: (id, trigger, meta) => openPageItemDirect(id, meta?.title || '', trigger || null, meta || {}),
        openAllInbox: () => navigate({ view: 'inbox' }, null, true),
        onClose: () => close(),
        onCountsChange: updateInboxBadges,
        headerMeta: headMeta,
        headerTools: tools,
        renderOverflowMenu: createTopbarOverflowMenu,
        backLabel: depth < 2 ? '返回会话' : '返回',
        onBack: back,
        ...(isSingle ? {
          focusItemKey: route.itemKey || '',
          initialData: inboxPreviewData,
          onSelectItem: (itemKey, title) => {
            if (current !== revision || route?.view !== 'inbox-item') return;
            const changed = route.itemKey !== itemKey || route.title !== title;
            route = { view: 'inbox-item', itemKey, title: title || 'Inbox' };
            heading.textContent = route.title;
            heading.title = route.title;
            if (changed && history.state?.stationKey === pageKey) {
              history.replaceState({ ...history.state, stationRoute: route }, '');
            }
            if (changed) {
              workspaceTabs?.open(makeInboxItemTab(itemKey, route.title), { preserveOrder: true });
            }
            syncNavigation();
            syncWorkspaceTabs();
          },
        } : {}),
      }).then(handle => {
        if (!handle) return;
        if (current !== revision) {
          handle.dispose?.();
          return;
        }
        if (isSingle) activeInboxHandle = handle;
        if (handle.dispose) cleanupCurrentView = handle.dispose;
      }).catch(e => {
        if (current === revision) { showError(e.message); body.append(button('重试', () => paint())); }
      });
    } else if (view === 'pages') {
      const content = el('div'); body.append(content);
      void renderPagesView(content, current).then(handle => {
        if (handle && current === revision) activePagesHandle = handle;
      }).catch(e => {
        if (current === revision) { showError(e.message); body.append(button('重试', () => paint())); }
      });
    } else if (view === 'page-item') {
      const content = el('div', null, 'ws-native-body-fill'); body.append(content);
      void renderSinglePageView(content, route.id, current).then(handle => {
        if (!handle) return;
        if (current !== revision) {
          handle.dispose?.();
          return;
        }
        activePageHandle = handle;
        cleanupCurrentView = handle.dispose;
      }).catch(e => showPageLoadError(e, current));
    } else if (view === 'docs') {
      const content = el('div'); body.append(content);
      void renderDocsView(content, current, route.bbId || '', route.docPath || '', route.hash || '').catch(e => {
        if (current === revision) { showError(e.message); body.append(button('重试', () => paint())); }
      });
    } else if (view === 'drive') {
      const content = el('div'); body.append(content);
      void renderDriveView(content, current, route.tab || 'files').catch(e => {
        if (current === revision) { showError(e.message); body.append(button('重试', () => paint())); }
      });
    } else if (view === 'automations') {
      const content = el('div'); body.append(content);
      void renderAutomations(content, { token, activeSession: () => active()?.target?.session || '', openLegacy: control => openLegacy('timers', control) }).catch(e => {
        if (current === revision) { showError(e.message); body.append(button('重试', () => paint())); }
      });
    } else if (!loaded) {
      body.append(el('p', '正在读取工作台…', 'station-empty'));
      refresh().then(() => { if (current === revision) paint(); }).catch(e => {
        if (current === revision) { showError(e.message); body.replaceChildren(button('重试', () => paint())); }
      });
    } else if (view === 'bind') bindBotForm().catch(e => { if (current === revision) { showError(e.message); body.append(button('重试', () => paint())); } });
    else if (view === 'detail' && task) detail(task);
    else if (view === 'bot' && bot) botDetails(bot);
    else body.append(el('p', '记录已移除。', 'station-empty'));
    body.scrollTop = 0;
  }

  if (inboxButton) inboxButton.onclick = () => { if (route?.view !== 'inbox') navigate({ view: 'inbox' }, inboxButton); else closeDrawer(); };
  if (pagesButton) pagesButton.onclick = () => { if (route?.view !== 'pages') navigate({ view: 'pages' }, pagesButton); else closeDrawer(); };
  if (driveButton) driveButton.onclick = () => { if (route?.view !== 'drive') navigate({ view: 'drive', tab: 'files' }, driveButton); else closeDrawer(); };
  automationButton.onclick = () => { if (route?.view !== 'automations') navigate({ view: 'automations' }, automationButton); else closeDrawer(); };

  botsToggle.onclick = () => {
    const nextHidden = !botsList.hidden;
    setBotsCollapsed(nextHidden);
    syncBotsDisclosure();
  };
  if (bindBotButton) bindBotButton.onclick = event => navigate({ view: 'bind' }, event.currentTarget);

  function sync() {
    const owner = available() ? token() : '';
    if (owner === authenticated) {
      if (owner && loaded && bots.length) {
        const liveSessions = typeof sessions === 'function' ? (sessions() || []) : [];
        const sig = sortWorkstationBots(bots, liveSessions).map(item => `${item.bot.id}:${item.bot.role || ''}:${item.live ? 1 : 0}:${item.presence.state}`).join('|');
        if (sig !== lastBotLiveSignature) renderBots();
        else syncNavigation();
      }
      return;
    }
    if (workstationGroup) workstationGroup.open = false;
    expanded.clear();
    lastBotLiveSignature = '';
    botsList.hidden = true;
    botsToggle.setAttribute('aria-expanded', 'false');
    generation++; authenticated = owner; loaded = false; inflight = null; inboxPollInflight = null; pagesCountInflight = null; docsCountInflight = null; driveCountInflight = null; tasks = []; bots = []; pendingRead++;
    updateInboxBadges(null, null);
    updatePagesBadge(0, null);
    updateDocsBadge(0, null);
    updateDriveBadge(0, 0);
    renderBots(); clearInterval(timer);
    nav.hidden = !owner || legacy;
    if (bottomNav) bottomNav.hidden = !owner || legacy;
    applyWorkstationGroupVisibility(owner);
    syncCollapsedNav();
    document.getElementById('legacyStationEntry').hidden = !owner || !legacy;
    if (!owner || legacy) { if (route) close(); return; }
    const poll = () => {
      if (document.hidden) return;
      void refresh().catch(() => {});
      void refreshPending();
      void refreshInboxCounts();
      void refreshPagesCount();
      void refreshDocsCount();
      void refreshDriveCount();
    };
    poll(); timer = setInterval(poll, 30_000);
  }

  function restoreCollapsedNav(key) {
    if (!VALID_NAV_KEYS.has(key) || !collapsedNavItems.has(key)) return;
    collapsedNavItems.delete(key);
    saveCollapsedNavItems();
    syncCollapsedNav();
    const item = NAV_ITEMS.find(entry => entry.key === key);
    item?.button()?.focus({ preventScroll: true });
  }

  function openCollapsedNav(key, trigger) {
    if (!VALID_NAV_KEYS.has(key)) return;
    if (key === 'bots') {
      collapsedNavItems.delete('bots');
      saveCollapsedNavItems();
      setBotsCollapsed(false);
      syncCollapsedNav();
      syncBotsDisclosure();
      botsToggle?.focus({ preventScroll: true });
      return;
    }
    if (route?.view !== key) navigate({ view: key }, trigger || null);
    else closeDrawer?.();
  }

  async function openCollapsedBot(botId, trigger) {
    const bot = bots.find(item => item.id === botId);
    if (!bot) return;
    const current = revision;
    try {
      await jump(bot.target);
    } catch (e) {
      if (current === revision) {
        if (!route) navigate({ view: 'bot', id: bot.id }, trigger || null);
        showError(e.message);
      }
    }
  }

  function restoreCollapsedBot(botId) {
    if (!collapsedBotIds.has(botId)) return;
    collapsedBotIds.delete(botId);
    saveCollapsedBots();
    renderBots();
    botsList.querySelector(`[data-focus-key="bot:${CSS.escape(botId)}"]`)?.focus({ preventScroll: true });
  }

  function restoreAllCollapsedStation() {
    let changed = false;
    if (collapsedNavItems.size) {
      collapsedNavItems.clear();
      saveCollapsedNavItems();
      changed = true;
    }
    if (collapsedBotIds.size) {
      collapsedBotIds.clear();
      saveCollapsedBots();
      changed = true;
    }
    if (!changed) return;
    syncCollapsedNav();
    renderBots();
  }

  window.addEventListener('storage', (event) => {
    if (event.key === inboxPreviewOpenStorageKey) { renderInboxPreview(); return; }
    if (event.key === inboxExpandedGroupsStorageKey) {
      expandedInboxGroups.clear();
      for (const key of loadStringSet(inboxExpandedGroupsStorageKey)) expandedInboxGroups.add(key);
      renderInboxPreview();
      return;
    }
    if (event.key === outboxPreviewOpenStorageKey) { renderOutboxPreview(); return; }
    if (event.key === outboxExpandedGroupsStorageKey) {
      expandedOutboxGroups.clear();
      for (const key of loadStringSet(outboxExpandedGroupsStorageKey)) expandedOutboxGroups.add(key);
      renderOutboxPreview();
      return;
    }
    if (event.key === outboxCollapsedGroupsStorageKey) {
      collapsedOutboxGroups.clear();
      for (const key of loadStringSet(outboxCollapsedGroupsStorageKey)) collapsedOutboxGroups.add(key);
      return;
    }
    if (event.key === drivePreviewOpenStorageKey) { renderDrivePreview(); return; }
    if (event.key !== null && event.key !== collapsedNavItemsStorageKey && event.key !== collapsedBotsStorageKey) return;
    collapsedNavItems.clear();
    for (const key of loadCollapsedNavItems()) collapsedNavItems.add(key);
    collapsedBotIds.clear();
    for (const id of loadCollapsedBots()) collapsedBotIds.add(id);
    syncCollapsedNav();
    renderBots();
  });

  function setSearchQuery(query) {
    const next = String(query || '').trim().toLowerCase();
    if (next === sidebarSearchQuery) return;
    sidebarSearchQuery = next;
    renderInboxPreview();
    renderOutboxPreview();
    renderDrivePreview();
  }

  function quickSwitchItems() {
    if (!authenticated || legacy) return [];
    const entries = [];
    for (const item of buildInboxPreviewItems(inboxPreviewData).items) {
      entries.push({
        kind: 'inbox',
        badge: 'Inbox',
        title: item.title,
        subtitle: item.meta || '待处理',
        searchText: `inbox 待办 ${item.title} ${item.fullTitle || ''} ${item.meta || ''}`,
        open: () => (item.pageId
          ? openPageItemDirect(item.pageId, item.title, null, {
            inboxProposalId: item.quickAction?.proposalId || '',
            inboxItemKey: item.itemKey,
          })
          : openInboxItemDirect(item.itemKey, item.title)),
      });
    }
    for (const item of buildOutboxPreviewItems(outboxPreviewPages).items) {
      entries.push({
        kind: 'outbox',
        badge: 'Outbox',
        title: item.title,
        subtitle: [item.folder, item.meta].filter(Boolean).join(' · ') || '已发布页面',
        searchText: `outbox 页面 报告 ${item.title} ${item.fullTitle || ''} ${item.folder || ''} ${item.meta || ''}`,
        open: () => openPageItemDirect(item.id, item.title),
      });
    }
    for (const bb of docsBlackboards) {
      const name = bb?.name || bb?.id || '项目黑板';
      const rootLabel = bb?.rootPath || bb?.root || '项目黑板';
      entries.push({
        kind: 'docs',
        badge: 'Drive · Docs',
        title: name,
        subtitle: rootLabel,
        searchText: `drive docs 黑板 文档 ${name} ${rootLabel}`,
        open: () => navigate({ view: 'docs', bbId: bb.id }),
      });
    }
    return entries;
  }

  function openWorkspaceTab(tab) {
    if (!tab || !available()) return false;
    if (tab.kind === 'page' && tab.pageId) {
      openPageItemDirect(tab.pageId, tab.title || tab.pageId, null, {
        inboxProposalId: tab.inboxProposalId || '',
        inboxItemKey: tab.inboxItemKey || '',
      });
      return true;
    }
    if (tab.kind === 'inbox-item' && tab.inboxItemKey) {
      openInboxItemDirect(tab.inboxItemKey, tab.title || 'Inbox');
      return true;
    }
    if (tab.kind === 'view' && tab.view) {
      const nextRoute = { view: tab.view, ...(tab.bbId ? { bbId: tab.bbId } : {}) };
      if (route?.view === tab.view && (route.bbId || '') === (tab.bbId || '')) {
        recordCurrentRouteTab(route);
        closeDrawer?.();
        return true;
      }
      const replace = Boolean(route);
      navigate(nextRoute, null, replace);
      return true;
    }
    return false;
  }

  return {
    sync,
    close,
    visible: () => Boolean(route),
    closing: () => Boolean(pendingClose),
    activeTabId: currentWorkspaceTabId,
    openWorkspaceTab,
    syncWorkspaceTabs,
    botSessionNames,
    collapsedState: buildCollapsedState,
    openCollapsedNav,
    restoreCollapsedNav,
    openCollapsedBot,
    restoreCollapsedBot,
    restoreAllCollapsedStation,
    setSearchQuery,
    quickSwitchItems,
  };
}
