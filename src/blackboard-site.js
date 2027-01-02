const escapeHtml = (value) => String(value ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

const safeJsonForScript = (value) => JSON.stringify(value)
  .replaceAll('<', '\\u003c')
  .replaceAll('>', '\\u003e')
  .replaceAll('&', '\\u0026')
  .replaceAll('\u2028', '\\u2028')
  .replaceAll('\u2029', '\\u2029');

export function buildSiteFrameBridgeScript(currentRelPath) {
  const safePath = safeJsonForScript(String(currentRelPath || ''));
  return `<script data-codeck-bb-bridge="1">(function(){
var CUR=${safePath};
function normPosix(baseDir, rel){
  var raw=String(rel||'').split('#')[0].split('?')[0].trim();
  if(!raw)return '';
  var isAbs=raw.startsWith('/');
  var out=isAbs?[]:(baseDir?baseDir.split('/').filter(Boolean):[]);
  var parts=(isAbs?raw.slice(1):raw).split('/');
  for(var i=0;i<parts.length;i++){
    var p=parts[i];
    try{p=decodeURIComponent(p);}catch(_){}
    if(!p||p==='.')continue;
    if(p==='..'){if(!out.length)return '';out.pop();}
    else if(p.indexOf('/')>=0||p.indexOf('\\\\')>=0)return '';
    else out.push(p);
  }
  return out.join('/');
}
function scrollToAnchor(rawHash){
  var hash=String(rawHash||'').replace(/^#/,'').trim();
  if(!hash||hash==='top'){window.scrollTo({top:0,behavior:'smooth'});return true;}
  var dec=hash;try{dec=decodeURIComponent(hash);}catch(_){}
  var t=document.getElementById(dec)||document.getElementById(hash);
  if(!t&&document.getElementsByName){t=document.getElementsByName(dec)[0]||document.getElementsByName(hash)[0]||null;}
  if(!t&&/^sec-\\d+$/.test(dec)){t=document.querySelector('[data-sec="'+dec+'"]');}
  if(!t)return false;
  var anc=t.parentElement;
  while(anc){if(anc.tagName==='DETAILS')anc.open=true;anc=anc.parentElement;}
  t.scrollIntoView({behavior:'smooth',block:'start'});
  return true;
}
var baseDir=CUR.indexOf('/')>=0?CUR.slice(0,CUR.lastIndexOf('/')):'';
document.addEventListener('click',function(e){
  if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
  var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;
  if(!a)return;
  var href=(a.getAttribute('href')||'').trim();
  if(!href)return;
  if(href.startsWith('#')||href.startsWith('about:srcdoc#')){
    e.preventDefault();
    scrollToAnchor(href.startsWith('#')?href:href.slice('about:srcdoc'.length));
    return;
  }
  var pageMatch=/^\\/pages\\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?:(#[^\\s]*)|(?:\\?[^#]*)?(?:#[^\\s]*)?)$/.exec(href);
  if(pageMatch){
    e.preventDefault();
    var pHashIdx=href.indexOf('#');
    try{window.parent.postMessage({type:'codeck:open-page',pageId:pageMatch[1],hash:pHashIdx>=0?href.slice(pHashIdx):''},'*');}catch(_){}
    return;
  }
  var bbMatch=/^\\/blackboards\\/(bb-[a-zA-Z0-9-]+)(?:\\/(?:doc\\/([^?#]+))?)?(?:\\?[^#]*)?(?:#(.*))?$/.exec(href);
  if(bbMatch){
    e.preventDefault();
    var bbDoc='';
    if(bbMatch[2]){try{bbDoc=bbMatch[2].split('/').map(decodeURIComponent).join('/');}catch(_){bbDoc=bbMatch[2];}}
    try{window.parent.postMessage({type:'codeck:open-blackboard',bbId:bbMatch[1],docPath:bbDoc,hash:bbMatch[3]?'#'+bbMatch[3]:''},'*');}catch(_){}
    return;
  }
  if(/^https?:\\/\\//i.test(href)||href.startsWith('//')){
    e.preventDefault();
    if(e.isTrusted){
      var extUrl=href.startsWith('//')?'https:'+href:href;
      try{window.parent.postMessage({type:'codeck:open-external',url:extUrl},'*');}catch(_){}
    }
    return;
  }
  if(/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(href))return;
  var target=normPosix(baseDir, href);
  if(!target)return;
  e.preventDefault();
  var hashIdx=href.indexOf('#');
  var hash=hashIdx>=0?href.slice(hashIdx):'';
  try{window.parent.postMessage({type:'codeck-bb-nav',path:target,hash:hash},'*');}catch(_){}
},true);
window.addEventListener('message',function(e){
  if(e.source!==window.parent||!e.data)return;
  if(e.data.type==='codeck-bb-theme'){
    var r=document.documentElement;
    if(e.data.theme==='dark')r.setAttribute('data-theme','dark');
    else r.removeAttribute('data-theme');
  } else if(e.data.type==='codeck-bb-scroll'&&typeof e.data.hash==='string'){
    scrollToAnchor(e.data.hash);
  }
});
})();</script>`;
}

const SITE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --panel: #f7f8fa;
  --raised: #ffffff;
  --ink: #111827;
  --muted: #6b7280;
  --line: #e5e7eb;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.10);
  --ok: #15803d;
  --ok-soft: rgba(21, 128, 61, 0.12);
  --warn: #b45309;
  --warn-soft: rgba(180, 83, 9, 0.12);
  --danger: #dc2626;
}
:root[data-theme="dark"] {
  --bg: #0f1115;
  --panel: #15181e;
  --raised: #1b1f27;
  --ink: #e5e7eb;
  --muted: #9ca3af;
  --line: #272c36;
  --accent: #60a5fa;
  --accent-soft: rgba(96, 165, 250, 0.14);
  --ok: #4ade80;
  --ok-soft: rgba(74, 222, 128, 0.14);
  --warn: #fbbf24;
  --warn-soft: rgba(251, 191, 36, 0.14);
  --danger: #f87171;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--ink); font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", sans-serif; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
button, select, input, textarea { font: inherit; color: inherit; }
.site-app { display: grid; grid-template-rows: 52px minmax(0, 1fr); height: 100dvh; overflow: hidden; }
.site-topbar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 0 14px; border-bottom: 1px solid var(--line); background: var(--panel); z-index: 10;
}
.site-brand { display: flex; align-items: center; gap: 8px; min-width: 0; }
.site-brand select {
  max-width: 220px; padding: 5px 10px; border: 1px solid var(--line); border-radius: 8px;
  background: var(--raised); font-weight: 600;
}
.site-top-actions { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; overflow-x: auto; }
.btn {
  display: inline-flex; align-items: center; gap: 5px; height: 32px; padding: 0 10px;
  border: 1px solid var(--line); border-radius: 8px; background: var(--raised);
  cursor: pointer; white-space: nowrap; font-size: 12.5px; text-decoration: none; color: var(--ink);
}
.btn:hover { border-color: var(--accent); text-decoration: none; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.btn.danger:hover { border-color: var(--danger); color: var(--danger); }
.btn.mobile-only { display: none; }
.live-pill {
  display: inline-flex; align-items: center; gap: 5px; padding: 0 9px; height: 28px;
  border-radius: 999px; border: 1px solid var(--line); background: var(--raised);
  font-size: 11.5px; color: var(--muted); cursor: pointer; white-space: nowrap;
}
.live-pill.on { border-color: var(--ok); color: var(--ok); background: var(--ok-soft); }
.live-pill .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
.site-body { display: grid; grid-template-columns: 280px minmax(0, 1fr) 0px; min-height: 0; overflow: hidden; }
.site-body.drawer-open { grid-template-columns: 280px minmax(0, 1fr) 340px; }
.site-sidebar {
  display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--line);
  background: var(--panel); padding: 10px; gap: 8px; overflow: hidden;
}
.site-search-box {
  width: 100%; height: 34px; padding: 0 10px; border: 1px solid var(--line); border-radius: 8px;
  background: var(--raised);
}
.section-pills {
  display: flex; align-items: center; gap: 4px; flex-wrap: wrap;
}
.sec-pill {
  padding: 2px 8px; border-radius: 999px; border: 1px solid var(--line); background: var(--raised);
  font-size: 11px; font-weight: 600; color: var(--muted); cursor: pointer;
}
.sec-pill:hover { border-color: var(--accent); color: var(--ink); }
.sec-pill.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.site-tree { flex: 1; overflow: auto; display: flex; flex-direction: column; gap: 8px; padding-right: 2px; }
.tree-group > summary {
  cursor: pointer; font-size: 11.5px; font-weight: 700; color: var(--muted);
  text-transform: uppercase; letter-spacing: 0.03em; padding: 4px;
}
.tree-items { display: flex; flex-direction: column; gap: 3px; margin-top: 3px; }
.tree-item {
  display: flex; flex-direction: column; gap: 2px; width: 100%; text-align: left;
  padding: 7px 9px; border: 1px solid transparent; border-radius: 8px; background: transparent; cursor: pointer;
}
.tree-item:hover { background: var(--raised); border-color: var(--line); }
.tree-item.active { background: var(--accent-soft); border-color: var(--accent); }
.tree-item-title { font-size: 13px; font-weight: 600; word-break: break-word; }
.tree-item-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11px; color: var(--muted); word-break: break-all; }
.pill {
  display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; font-weight: 600;
  border: 1px solid var(--line); background: var(--raised); color: var(--muted);
}
.pill.ok { border-color: var(--ok); color: var(--ok); background: var(--ok-soft); }
.pill.warn { border-color: var(--warn); color: var(--warn); background: var(--warn-soft); }
.pill.accent { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.site-main { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; min-width: 0; min-height: 0; overflow: hidden; }
.doc-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  padding: 8px 16px; border-bottom: 1px solid var(--line); background: var(--bg);
}
.doc-crumbs { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12.5px; color: var(--muted); min-width: 0; }
.doc-crumbs strong { color: var(--ink); font-size: 13.5px; }
.doc-frame-wrap { position: relative; min-height: 0; overflow: hidden; background: var(--bg); }
.doc-frame { width: 100%; height: 100%; border: 0; display: block; background: var(--bg); }
.doc-empty { padding: 48px 24px; text-align: center; color: var(--muted); }
.doc-pager {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 8px 16px; border-top: 1px solid var(--line); background: var(--panel); font-size: 12.5px;
}
.site-drawer {
  display: flex; flex-direction: column; min-height: 0; border-left: 1px solid var(--line);
  background: var(--panel); overflow: hidden;
}
.site-body:not(.drawer-open) .site-drawer { display: none; }
.drawer-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 10px 12px; border-bottom: 1px solid var(--line);
}
.drawer-tabs { display: flex; gap: 6px; }
.drawer-body { flex: 1; overflow: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
.panel-card {
  display: flex; flex-direction: column; gap: 8px; padding: 10px; border: 1px solid var(--line);
  border-radius: 10px; background: var(--raised);
}
.panel-card textarea, .panel-card input, .panel-card select {
  width: 100%; padding: 7px 9px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg);
}
.panel-card pre {
  margin: 0; padding: 8px; border-radius: 8px; background: var(--panel); border: 1px solid var(--line);
  white-space: pre-wrap; word-break: break-word; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
  max-height: 220px; overflow: auto; cursor: pointer;
}
.panel-card pre.expanded { max-height: none; }
.row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: space-between; }
.muted { font-size: 12px; color: var(--muted); }
.index-wrap { max-width: 820px; margin: 40px auto; padding: 0 20px; display: grid; gap: 14px; }
.index-card {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  padding: 16px; border: 1px solid var(--line); border-radius: 12px; background: var(--panel);
}
.bb-nav-confirm {
  position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 60;
  max-width: min(640px, calc(100vw - 24px)); display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  padding: 9px 12px; border: 1px solid var(--line); border-radius: 10px;
  background: var(--panel); color: var(--ink); box-shadow: 0 10px 28px rgba(0,0,0,0.28); font-size: 13px;
}
.bb-nav-confirm span { flex: 1; min-width: 140px; overflow-wrap: anywhere; }
.bb-reply-error { margin: 4px 0 0; font-size: 12px; color: var(--danger); }
@media (max-width: 960px) {
  .btn.mobile-only { display: inline-flex; }
  .site-body, .site-body.drawer-open { grid-template-columns: minmax(0, 1fr); position: relative; }
  .site-sidebar {
    position: fixed; inset: 52px auto 0 0; width: min(300px, 86vw); z-index: 30;
    transform: translateX(-100%); transition: transform 0.18s ease; box-shadow: 0 12px 30px rgba(0,0,0,0.3);
  }
  .site-sidebar.open { transform: translateX(0); }
  .site-drawer {
    position: fixed; inset: 52px 0 0 auto; width: min(360px, 92vw); z-index: 35;
    box-shadow: 0 12px 30px rgba(0,0,0,0.3);
  }
}
`;

export function renderBlackboardIndexHtml(blackboards = []) {
  const cards = blackboards.length
    ? blackboards.map((bb) => `
      <div class="index-card">
        <div>
          <strong><a href="/blackboards/${encodeURIComponent(bb.id)}/">${escapeHtml(bb.name)}</a></strong>
          <div class="muted">${escapeHtml(bb.rootPath)}${bb.description ? ` · ${escapeHtml(bb.description)}` : ''}</div>
        </div>
        <div class="row">
          <a class="btn" href="/blackboards/${encodeURIComponent(bb.id)}/llms.txt" target="_blank" rel="noopener">llms.txt</a>
          <a class="btn primary" href="/blackboards/${encodeURIComponent(bb.id)}/">进入文档站</a>
        </div>
      </div>`).join('')
    : '<p class="muted">尚未挂载项目黑板。请在 Codeck Pages → 项目黑板 或运行 <code>codeck blackboard add</code> 挂载本地项目目录。</p>';

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Codeck 项目公共黑板</title><style>${SITE_CSS}</style></head><body><main class="index-wrap"><div class="row"><h1>项目公共黑板</h1><a class="btn" href="/">返回 Codeck</a></div>${cards}</main></body></html>`;
}

export function renderBlackboardSiteHtml({ blackboard, initialDocPath = '', nonce }) {
  const boot = safeJsonForScript({
    id: blackboard.id,
    name: blackboard.name,
    rootPath: blackboard.rootPath,
    description: blackboard.description || '',
    initialDocPath: String(initialDocPath || ''),
  });

  const clientScript = `(function(){
const BOOT = ${boot};
const ACTION_HEADER = { 'X-Codeck-Blackboard-Action': 'site' };
const els = {
  body: document.getElementById('siteBody'),
  sidebar: document.getElementById('siteSidebar'),
  menuBtn: document.getElementById('menuBtn'),
  bbSelect: document.getElementById('bbSelect'),
  searchInput: document.getElementById('searchInput'),
  sectionPills: document.getElementById('sectionPills'),
  treeHost: document.getElementById('treeHost'),
  crumbs: document.getElementById('docCrumbs'),
  metaTags: document.getElementById('docMetaTags'),
  frame: document.getElementById('bbContentFrame'),
  empty: document.getElementById('docEmpty'),
  prevBtn: document.getElementById('prevDocBtn'),
  nextBtn: document.getElementById('nextDocBtn'),
  rawLink: document.getElementById('rawLink'),
  llmsLink: document.getElementById('llmsLink'),
  copyAnchorBtn: document.getElementById('copyAnchorBtn'),
  livePill: document.getElementById('livePill'),
  liveLabel: document.getElementById('liveLabel'),
  themeBtn: document.getElementById('themeBtn'),
  drawerBtn: document.getElementById('drawerBtn'),
  drawerCloseBtn: document.getElementById('drawerCloseBtn'),
  drawerBody: document.getElementById('drawerBody'),
  drawerTabs: Array.from(document.querySelectorAll('[data-drawer-tab]')),
};

let bbId = BOOT.id;
let treeData = null;
let orderedFiles = [];
let currentPath = BOOT.initialDocPath || '';
let lastWatch = null;
let liveReloadOn = true;
let watchTimer = null;
let watchBackoffUntil = 0;
let authExpired = false;
let searchTimer = null;
let searchHits = null;
let activeSection = '';
let drawerOpen = false;
let drawerTab = 'notes';
let dispatchContext = null;
let lastDispatchOutcome = null;
let navConfirmBar = null;
let navConfirmTimer = null;

function safeRelativeDocPath(raw) {
  const s = String(raw || '').trim().replace(/^\\/+/, '');
  if (!s || s.includes('\\0') || s.includes('\\\\') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(s)) return '';
  const segs = s.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') return '';
  }
  return segs.join('/');
}
function safeAnchorHash(raw) {
  const s = String(raw || '').trim();
  if (!s || !s.startsWith('#') || /[\\s\\r\\n\\0]/.test(s)) return '';
  return s;
}
function showNavConfirmBar({ label, href, external = false }) {
  if (!navConfirmBar) {
    navConfirmBar = el('div', null, 'bb-nav-confirm');
    navConfirmBar.setAttribute('role', 'status');
    document.body.append(navConfirmBar);
  }
  clearTimeout(navConfirmTimer);
  navConfirmBar.replaceChildren();
  navConfirmBar.append(el('span', label));
  const link = el('a', external ? '新标签打开 ↗' : '前往查看 ↗', 'btn primary');
  link.href = href;
  if (external) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
  link.onclick = () => { navConfirmBar.hidden = true; };
  const closeBtn = el('button', '关闭', 'btn');
  closeBtn.type = 'button';
  closeBtn.onclick = () => { navConfirmBar.hidden = true; };
  navConfirmBar.append(link, closeBtn);
  navConfirmBar.hidden = false;
  navConfirmTimer = setTimeout(() => { if (navConfirmBar) navConfirmBar.hidden = true; }, 12000);
}

function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem('codeck-bb-theme'); } catch {}
  const dark = saved ? saved === 'dark' : (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  applyTheme(dark ? 'dark' : 'light');
}
function applyTheme(mode) {
  if (mode === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
  else document.documentElement.removeAttribute('data-theme');
  try { localStorage.setItem('codeck-bb-theme', mode); } catch {}
  try { els.frame.contentWindow?.postMessage({ type: 'codeck-bb-theme', theme: mode }, '*'); } catch {}
}

function enterAuthExpired(message) {
  authExpired = true;
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  els.livePill.classList.remove('on');
  els.liveLabel.textContent = '登录已过期';
  const loginHref = '/login.html?next=' + encodeURIComponent(window.location.pathname + window.location.search);
  els.frame.hidden = true;
  els.empty.hidden = false;
  els.empty.replaceChildren();
  const box = el('div', null, 'panel-card');
  box.append(el('strong', message || '登录状态已失效，请重新登录 Codeck'));
  const link = el('a', '前往登录 →', 'btn primary');
  link.href = loginHref;
  box.append(link);
  els.empty.append(box);
}

async function api(url, opts = {}) {
  const headers = { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.method && opts.method !== 'GET' ? ACTION_HEADER : {}), ...(opts.headers || {}) };
  let res;
  try {
    res = await fetch(url, { ...opts, headers, credentials: 'same-origin', redirect: 'error' });
  } catch {
    throw new Error('登录状态可能已失效或网络异常，请刷新页面重试');
  }
  if (res.status === 204) return {};
  const contentType = res.headers.get('content-type') || '';
  const isJson = contentType.toLowerCase().includes('application/json');
  const data = isJson ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    const retryAfter = Number(res.headers.get('retry-after')) || 0;
    const msg = res.status === 401
      ? ((data && data.error) || '登录已过期，请刷新页面重新登录')
      : res.status === 429
        ? ((data && data.error) || '请求过于频繁，请稍后再试')
        : ((data && data.error) || ('HTTP ' + res.status));
    const err = new Error(msg);
    err.status = res.status;
    err.retryAfter = retryAfter;
    throw err;
  }
  if (!isJson || data === null) throw new Error('登录状态可能已失效，请刷新页面重试');
  return data;
}

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

async function copyText(str) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(str); return true; } catch {}
  }
  return false;
}

function statusClass(s) {
  const v = String(s || '').toLowerCase();
  if (['accepted', 'active', 'done', 'pass', 'resolved', 'survives'].includes(v)) return 'ok';
  if (['draft', 'wip', 'open', 'warn', 'pending'].includes(v)) return 'warn';
  return 'accent';
}

function setDrawer(open, tab) {
  if (tab) drawerTab = tab;
  drawerOpen = open;
  els.body.classList.toggle('drawer-open', drawerOpen);
  els.drawerBtn.classList.toggle('active', drawerOpen);
  for (const b of els.drawerTabs) b.classList.toggle('active', b.dataset.drawerTab === drawerTab);
  if (drawerOpen) renderDrawer();
}

async function loadBlackboardList() {
  try {
    const data = await api('/blackboards/' + encodeURIComponent(bbId) + '/data/list');
    els.bbSelect.replaceChildren();
    for (const bb of (data.blackboards || [])) {
      const opt = document.createElement('option');
      opt.value = bb.id;
      opt.textContent = bb.name + ' (' + bb.id + ')';
      if (bb.id === bbId) opt.selected = true;
      els.bbSelect.append(opt);
    }
  } catch {}
}

function renderSectionPills() {
  els.sectionPills.replaceChildren();
  if (!treeData) { els.sectionPills.hidden = true; return; }
  const seen = new Set();
  const buckets = [];
  if (treeData.constitution?.length) {
    seen.add('core');
    buckets.push({ key: 'core', label: 'core', title: '项目宪法与核心规范' });
  }
  for (const g of (treeData.groups || [])) {
    const key = g.sectionKey || '__other__';
    if (seen.has(key)) continue;
    seen.add(key);
    buckets.push({
      key,
      label: g.sectionKey || '其他',
      title: g.description || g.group,
    });
  }
  const hasCanonical = buckets.some((b) => b.key !== '__other__');
  if (!hasCanonical || buckets.length < 2) {
    activeSection = '';
    els.sectionPills.hidden = true;
    return;
  }
  if (activeSection && !seen.has(activeSection)) activeSection = '';
  els.sectionPills.hidden = false;
  const allBtn = el('button', '全部', 'sec-pill' + (!activeSection ? ' active' : ''));
  allBtn.type = 'button';
  allBtn.onclick = () => { activeSection = ''; renderSectionPills(); renderTree(); };
  els.sectionPills.append(allBtn);
  for (const b of buckets) {
    const btn = el('button', b.label, 'sec-pill' + (activeSection === b.key ? ' active' : ''));
    btn.type = 'button';
    btn.title = b.title;
    btn.onclick = () => {
      activeSection = activeSection === b.key ? '' : b.key;
      renderSectionPills();
      renderTree();
    };
    els.sectionPills.append(btn);
  }
}

function renderTree() {
  els.treeHost.replaceChildren();
  if (!treeData) {
    els.treeHost.append(el('p', '正在扫描文档…', 'muted'));
    return;
  }
  const q = els.searchInput.value.trim().toLowerCase();
  if (q.length >= 2 && searchHits && searchHits.query === q && searchHits.results.length) {
    const det = el('details', null, 'tree-group');
    det.open = true;
    det.append(el('summary', '全文正文命中（' + searchHits.results.length + '）'));
    const wrap = el('div', null, 'tree-items');
    for (const h of searchHits.results.slice(0, 15)) {
      const btn = el('button', null, 'tree-item' + (h.docPath && h.docPath === currentPath ? ' active' : ''));
      btn.type = 'button';
      btn.append(el('span', (h.subKind === 'note' ? '[批注] ' : '') + h.title + (h.line ? ' :L' + h.line : ''), 'tree-item-title'));
      btn.append(el('span', h.excerpt || h.docPath || '', 'tree-item-meta'));
      btn.onclick = () => {
        if (h.docPath) selectDoc(h.docPath, { push: true });
        if (h.subKind === 'note') setDrawer(true, 'notes');
        els.sidebar.classList.remove('open');
      };
      wrap.append(btn);
    }
    det.append(wrap);
    els.treeHost.append(det);
  }

  const sections = [];
  if (treeData.constitution?.length) {
    sections.push({ group: '项目宪法', sectionKey: 'core', description: '项目愿景、全局规范与不可逾越的红线', files: treeData.constitution });
  }
  for (const g of (treeData.groups || [])) sections.push(g);

  let shown = 0;
  for (const sec of sections) {
    const secKey = sec.sectionKey || '__other__';
    if (activeSection && secKey !== activeSection) continue;
    const matched = sec.files.filter(f => !q || (f.title + ' ' + f.path + ' ' + (f.tags || []).join(' ') + ' ' + (f.status || '') + ' ' + (f.section || '')).toLowerCase().includes(q));
    if (!matched.length) continue;
    shown += matched.length;
    const det = el('details', null, 'tree-group');
    det.open = true;
    const summary = el('summary', sec.group + '（' + matched.length + '）');
    if (sec.description) summary.title = sec.description;
    det.append(summary);
    const wrap = el('div', null, 'tree-items');
    for (const f of matched) {
      const btn = el('button', null, 'tree-item' + (f.path === currentPath ? ' active' : ''));
      btn.type = 'button';
      btn.append(el('span', f.title || f.name, 'tree-item-title'));
      const meta = el('div', null, 'tree-item-meta');
      meta.append(el('span', f.path));
      if (f.status) meta.append(el('span', f.status, 'pill ' + statusClass(f.status)));
      if (f.noteCount) meta.append(el('span', f.noteCount + '注', 'pill accent'));
      btn.append(meta);
      btn.onclick = () => {
        selectDoc(f.path, { push: true });
        els.sidebar.classList.remove('open');
      };
      wrap.append(btn);
    }
    det.append(wrap);
    els.treeHost.append(det);
  }
  if (!shown) els.treeHost.append(el('p', '没有匹配的文档。', 'muted'));
}

function updateDocChrome() {
  const file = orderedFiles.find(f => f.path === currentPath) || null;
  const idx = orderedFiles.findIndex(f => f.path === currentPath);
  els.crumbs.replaceChildren();
  els.crumbs.append(el('span', treeData?.blackboard?.name || BOOT.name));
  if (currentPath) {
    els.crumbs.append(el('span', '/'));
    els.crumbs.append(el('strong', file?.title || currentPath));
    els.crumbs.append(el('span', currentPath, 'pill'));
  }
  els.metaTags.replaceChildren();
  if (file?.status) els.metaTags.append(el('span', file.status, 'pill ' + statusClass(file.status)));
  for (const tag of (file?.tags || []).slice(0, 4)) els.metaTags.append(el('span', '#' + tag, 'pill'));
  if (file?.bytes) els.metaTags.append(el('span', Math.max(1, Math.round(file.bytes / 1024)) + ' KB', 'muted'));

  els.llmsLink.href = '/blackboards/' + encodeURIComponent(bbId) + '/llms.txt';
  if (currentPath) {
    els.rawLink.hidden = false;
    els.rawLink.href = '/blackboards/' + encodeURIComponent(bbId) + '/raw?path=' + encodeURIComponent(currentPath);
  } else {
    els.rawLink.hidden = true;
  }

  const prev = idx > 0 ? orderedFiles[idx - 1] : null;
  const next = idx >= 0 && idx < orderedFiles.length - 1 ? orderedFiles[idx + 1] : null;
  els.prevBtn.disabled = !prev;
  els.prevBtn.textContent = prev ? ('← ' + (prev.title || prev.name).slice(0, 26)) : '← 已是第一篇';
  els.prevBtn.onclick = () => prev && selectDoc(prev.path, { push: true });
  els.nextBtn.disabled = !next;
  els.nextBtn.textContent = next ? ((next.title || next.name).slice(0, 26) + ' →') : '已是最后一篇 →';
  els.nextBtn.onclick = () => next && selectDoc(next.path, { push: true });

  const notesCount = (treeData?.notes || []).filter(n => !currentPath || !n.docPath || n.docPath === currentPath).length;
  els.drawerBtn.textContent = '批注与审稿 (' + notesCount + ')';
}

function docPathFromLocation() {
  const prefix = '/blackboards/' + encodeURIComponent(bbId) + '/doc/';
  const pathname = window.location.pathname || '';
  if (pathname.startsWith(prefix)) {
    const rest = pathname.slice(prefix.length);
    try {
      const decoded = rest.split('/').filter(Boolean).map(decodeURIComponent).join('/');
      if (decoded) return decoded;
    } catch {}
  }
  return BOOT.initialDocPath || orderedFiles[0]?.path || '';
}

let pendingScrollHash = '';
let lastExternalOpenAt = 0;

function bindFrameThemeSync(frame, scrollHash = '') {
  frame.addEventListener('load', () => {
    const mode = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    try { frame.contentWindow?.postMessage({ type: 'codeck-bb-theme', theme: mode }, '*'); } catch {}
    const h = scrollHash || pendingScrollHash || window.location.hash || '';
    if (h) {
      pendingScrollHash = '';
      try { frame.contentWindow?.postMessage({ type: 'codeck-bb-scroll', hash: h }, '*'); } catch {}
    }
  });
}

function loadFrameSrc(nextSrc, scrollHash = '') {
  const prev = els.frame;
  const fresh = document.createElement('iframe');
  fresh.id = 'bbContentFrame';
  fresh.className = 'doc-frame';
  fresh.title = '项目文档正文';
  fresh.setAttribute('sandbox', 'allow-scripts');
  fresh.setAttribute('referrerpolicy', 'no-referrer');
  fresh.src = nextSrc;
  bindFrameThemeSync(fresh, scrollHash);
  prev.replaceWith(fresh);
  els.frame = fresh;
}

function selectDoc(relPath, { push = false, replace = false, cacheBust = '', hash = '' } = {}) {
  if (authExpired) return;
  const cleanHash = typeof hash === 'string' && hash.startsWith('#') ? hash : '';
  currentPath = String(relPath || '');
  pendingScrollHash = cleanHash;
  lastWatch = null;
  if (push && currentPath) {
    const nextUrl = '/blackboards/' + encodeURIComponent(bbId) + '/doc/' + currentPath.split('/').map(encodeURIComponent).join('/') + cleanHash;
    try { history.pushState({ path: currentPath, hash: cleanHash }, '', nextUrl); } catch {}
  } else if (replace && currentPath) {
    try { history.replaceState({ path: currentPath, hash: cleanHash }, '', window.location.href); } catch {}
  }
  updateDocChrome();
  renderTree();
  if (!currentPath) {
    els.frame.hidden = true;
    els.empty.hidden = false;
    return;
  }
  els.empty.hidden = true;
  const qs = new URLSearchParams({ path: currentPath, site: '1' });
  if (cacheBust) qs.set('v', String(cacheBust));
  loadFrameSrc('/blackboards/' + encodeURIComponent(bbId) + '/content?' + qs.toString(), cleanHash);
  if (drawerOpen) renderDrawer();
}

async function loadTree({ keepDoc = false } = {}) {
  treeData = await api('/blackboards/' + encodeURIComponent(bbId) + '/data/tree');
  orderedFiles = [];
  for (const f of (treeData.constitution || [])) orderedFiles.push(f);
  for (const g of (treeData.groups || [])) for (const f of g.files) orderedFiles.push(f);
  const exists = currentPath && orderedFiles.some(f => f.path === currentPath);
  const target = (keepDoc && exists) ? currentPath : (exists ? currentPath : (orderedFiles[0]?.path || ''));
  renderSectionPills();
  renderTree();
  if (target !== currentPath || !els.frame.getAttribute('src')) {
    selectDoc(target, { push: false, replace: !window.history.state?.path });
  } else {
    if (!window.history.state?.path && currentPath) {
      try { history.replaceState({ path: currentPath }, '', window.location.href); } catch {}
    }
    updateDocChrome();
    if (drawerOpen) renderDrawer();
  }
}

async function pollWatch() {
  if (authExpired || !liveReloadOn || document.visibilityState !== 'visible' || !currentPath) return;
  if (watchBackoffUntil && Date.now() < watchBackoffUntil) return;
  const watchedPath = currentPath;
  try {
    const w = await api('/blackboards/' + encodeURIComponent(bbId) + '/data/watch?path=' + encodeURIComponent(watchedPath));
    if (watchedPath !== currentPath) return;
    if (watchBackoffUntil) {
      watchBackoffUntil = 0;
      els.liveLabel.textContent = '热刷新开';
    }
    if (lastWatch && (w.mtimeMs !== lastWatch.mtimeMs || w.size !== lastWatch.size)) {
      const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      els.liveLabel.textContent = '已热更新 ' + stamp;
      selectDoc(watchedPath, { push: false, cacheBust: w.mtimeMs || Date.now() });
      await loadTree({ keepDoc: true });
    } else if (lastWatch && w.bbUpdatedAt !== lastWatch.bbUpdatedAt) {
      await loadTree({ keepDoc: true });
    }
    if (watchedPath === currentPath) lastWatch = w;
  } catch (err) {
    if (err?.status === 401) {
      enterAuthExpired(err.message);
    } else if (err?.status === 429) {
      const waitSec = Math.max(5, err.retryAfter || 30);
      watchBackoffUntil = Date.now() + waitSec * 1000;
      els.liveLabel.textContent = '触发限流，' + waitSec + 's 后重试';
    }
  }
}

function renderDrawer() {
  els.drawerBody.replaceChildren();
  if (drawerTab === 'notes') {
    const form = el('form', null, 'panel-card');
    form.append(el('strong', '新增侧栏批注（不修改你的 Git 仓库）'));
    const ta = document.createElement('textarea');
    ta.rows = 3;
    ta.placeholder = currentPath ? ('针对 ' + currentPath + ' 记一条批注或纠偏…') : '记一条全局架构批注…';
    const submit = el('button', '保存批注', 'btn primary');
    submit.type = 'submit';
    form.onsubmit = async (e) => {
      e.preventDefault();
      const text = ta.value.trim();
      if (!text) return;
      submit.disabled = true;
      try {
        await api('/blackboards/' + encodeURIComponent(bbId) + '/notes', {
          method: 'POST',
          body: JSON.stringify({ docPath: currentPath || '', text }),
        });
        ta.value = '';
        await loadTree({ keepDoc: true });
      } catch (err) { alert(err.message); }
      finally { submit.disabled = false; }
    };
    form.append(ta, submit);
    els.drawerBody.append(form);

    const notes = (treeData?.notes || []).filter(n => !currentPath || !n.docPath || n.docPath === currentPath);
    if (!notes.length) {
      els.drawerBody.append(el('p', '当前文档暂无批注或对抗 Review 记录。', 'muted'));
      return;
    }
    for (const n of notes.slice(0, 20)) {
      const card = el('div', null, 'panel-card');
      const head = el('div', null, 'row');
      const left = el('div', null, 'row');
      left.append(el('span', n.docPath || '全局', 'pill'));
      if (n.kind === 'review') left.append(el('span', '对抗Review' + (n.provider ? ' · ' + n.provider : ''), 'pill ok'));
      const right = el('div', null, 'row');
      const dispBtn = el('button', '派发', 'btn');
      dispBtn.type = 'button';
      dispBtn.onclick = () => {
        dispatchContext = { docPath: n.docPath || currentPath || '', noteId: n.id, label: (n.kind === 'review' ? '对抗Review' : '批注') + ' · ' + (n.docPath || '全局') };
        setDrawer(true, 'dispatch');
      };
      const delBtn = el('button', '删', 'btn danger');
      delBtn.type = 'button';
      delBtn.onclick = async () => {
        if (delBtn.disabled || !confirm('确认删除此条侧栏批注？')) return;
        delBtn.disabled = true;
        try {
          await api('/blackboards/' + encodeURIComponent(bbId) + '/notes/' + encodeURIComponent(n.id), { method: 'DELETE' });
          await loadTree({ keepDoc: true });
        } catch (err) {
          if (err?.status === 401) enterAuthExpired(err.message);
          else alert(err.message || '删除批注失败');
        } finally {
          delBtn.disabled = false;
        }
      };
      right.append(dispBtn, delBtn);
      head.append(left, right);
      const pre = el('pre', n.text || '');
      pre.onclick = () => pre.classList.toggle('expanded');
      card.append(head, pre);
      if (n.dispatch) {
        const dRow = el('div', null, 'row');
        const dLabel = n.reply?.status === 'completed'
          ? ('已回复 · ' + (n.dispatch.session || ''))
          : n.reply?.status === 'error'
            ? ('回复异常 · ' + (n.dispatch.session || ''))
            : (n.dispatch.status === 'unknown' ? ('投递未确认 · ' + (n.dispatch.session || '')) : ('已派发 · ' + (n.dispatch.session || '')));
        dRow.append(el('span', dLabel, 'pill' + (n.reply?.status === 'completed' ? ' ok' : '')));
        if (!n.reply || n.reply.status !== 'completed') {
          const syncBtn = el('button', '拉取回复', 'btn');
          syncBtn.type = 'button';
          syncBtn.onclick = async () => {
            syncBtn.disabled = true; syncBtn.textContent = '拉取中…';
            try {
              await api('/blackboards/' + encodeURIComponent(bbId) + '/notes/sync', { method: 'POST', body: '{}' });
              await loadTree({ keepDoc: true });
            } catch (err) { alert(err.message || '拉取回复失败'); }
            finally { syncBtn.disabled = false; }
          };
          dRow.append(syncBtn);
        }
        if (n.dispatch.session) {
          const sessLink = el('a', '前往会话 ↗', 'btn');
          sessLink.href = '/?session=' + encodeURIComponent(n.dispatch.session);
          dRow.append(sessLink);
        }
        card.append(dRow);
        if (n.reply?.text) {
          const rPre = el('pre', n.reply.text);
          rPre.onclick = () => rPre.classList.toggle('expanded');
          card.append(rPre);
        }
        if (n.reply?.error) {
          card.append(el('p', '执行异常：' + n.reply.error, 'bb-reply-error'));
        }
      }
      els.drawerBody.append(card);
    }
    return;
  }

  if (drawerTab === 'review') {
    const form = el('form', null, 'panel-card');
    form.append(el('strong', '冷启动异构对抗 Review（严格只读沙盒）'));
    form.append(el('span', '审查范围：' + (currentPath || '整站 llms.txt 总览'), 'muted'));
    const prov = document.createElement('select');
    for (const [v, t] of [['codex', 'Codex (gpt-6-luna)'], ['claude', 'Claude Code'], ['agy', 'Antigravity (AGY)'], ['qodercli', 'QoderCLI']]) {
      const opt = document.createElement('option'); opt.value = v; opt.textContent = t; prov.append(opt);
    }
    const focus = document.createElement('input');
    focus.type = 'text';
    focus.placeholder = '可选：重点审查方向（如安全漏洞、过度抽象、缺少证伪条件）';
    const diffLabel = el('label', null, 'row');
    const diffCb = document.createElement('input'); diffCb.type = 'checkbox'; diffCb.style.width = 'auto';
    diffLabel.append(diffCb, el('span', '附带当前 git diff'));
    const pubLabel = el('label', null, 'row');
    const pubCb = document.createElement('input'); pubCb.type = 'checkbox'; pubCb.checked = true; pubCb.style.width = 'auto';
    pubLabel.append(pubCb, el('span', '同步发布只读 Codeck Page'));
    const status = el('span', '', 'muted');
    const btn = el('button', '发起对抗 Review', 'btn primary');
    btn.type = 'submit';
    form.onsubmit = async (e) => {
      e.preventDefault();
      btn.disabled = true; btn.textContent = '冷启动盲审中…'; status.textContent = '正在调用异构只读模型挑刺…';
      try {
        await api('/blackboards/' + encodeURIComponent(bbId) + '/review', {
          method: 'POST',
          body: JSON.stringify({ docPath: currentPath || '', provider: prov.value, focus: focus.value.trim(), includeDiff: diffCb.checked, publishPage: pubCb.checked }),
        });
        await loadTree({ keepDoc: true });
        setDrawer(true, 'notes');
      } catch (err) {
        status.textContent = err.message;
        btn.disabled = false; btn.textContent = '发起对抗 Review';
      }
    };
    form.append(prov, focus, diffLabel, pubLabel, status, btn);
    els.drawerBody.append(form);
    return;
  }

  if (drawerTab === 'dispatch') {
    if (lastDispatchOutcome) {
      const banner = el('div', null, 'panel-card');
      const isUnknown = lastDispatchOutcome.deliveryStatus === 'unknown';
      banner.append(el('strong', isUnknown ? '投递待核实（请勿重复派发）' : '已派发到会话'));
      banner.append(el('span', isUnknown
        ? ('会话「' + lastDispatchOutcome.session + '」投递结果未确认（' + lastDispatchOutcome.commandId + '）' + (lastDispatchOutcome.error ? '：' + lastDispatchOutcome.error : '，请先前往会话核实'))
        : ('已派发到「' + lastDispatchOutcome.session + '」（commandId: ' + lastDispatchOutcome.commandId + '）'), 'muted'));
      const bRow = el('div', null, 'row');
      if (lastDispatchOutcome.session) {
        const openSess = el('a', '前往会话「' + lastDispatchOutcome.session + '」 ↗', 'btn primary');
        openSess.href = '/?session=' + encodeURIComponent(lastDispatchOutcome.session);
        bRow.append(openSess);
      }
      const dismissBanner = el('button', '知道了', 'btn');
      dismissBanner.type = 'button';
      dismissBanner.onclick = () => { lastDispatchOutcome = null; renderDrawer(); };
      bRow.append(dismissBanner);
      banner.append(bRow);
      els.drawerBody.append(banner);
    }
    const ctx = dispatchContext || { docPath: currentPath || '', noteId: '', label: currentPath || BOOT.name };
    const form = el('form', null, 'panel-card');
    form.append(el('strong', '派发到活 Agent 会话'));
    form.append(el('span', '锚定对象：' + ctx.label, 'muted'));
    const sessSel = document.createElement('select');
    const loadingOpt = document.createElement('option'); loadingOpt.value = ''; loadingOpt.textContent = '正在加载活会话…';
    sessSel.append(loadingOpt);
    const instr = document.createElement('textarea');
    instr.rows = 3;
    instr.placeholder = '可选：补充一句明确要求（例如「核实文档并补齐回归测试后回写黑板」）';
    const status = el('span', '', 'muted');
    const btn = el('button', '确认派发到会话', 'btn primary');
    btn.type = 'submit'; btn.disabled = true;
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (!sessSel.value) return;
      btn.disabled = true; btn.textContent = '派发中…';
      try {
        const res = await api('/blackboards/' + encodeURIComponent(bbId) + '/dispatch', {
          method: 'POST',
          body: JSON.stringify({ session: sessSel.value, docPath: ctx.docPath || '', noteId: ctx.noteId || '', instruction: instr.value.trim() }),
        });
        lastDispatchOutcome = {
          session: res.session || sessSel.value,
          commandId: res.commandId || '',
          deliveryStatus: res.deliveryStatus || 'accepted',
          error: res.error || '',
        };
        dispatchContext = null;
        await loadTree({ keepDoc: true }).catch(() => {});
        renderDrawer();
      } catch (err) {
        status.textContent = err.message;
        btn.disabled = false; btn.textContent = '确认派发到会话';
      }
    };
    form.append(sessSel, instr, status, btn);
    els.drawerBody.append(form);
    api('/blackboards/' + encodeURIComponent(bbId) + '/data/sessions').then((data) => {
      sessSel.replaceChildren();
      const list = data.sessions || [];
      if (!list.length) {
        const o = document.createElement('option'); o.value = ''; o.textContent = '暂无运行中的 Agent 会话'; sessSel.append(o); return;
      }
      let def = list[0].name;
      for (const s of list) {
        const match = Boolean(s.cwd && BOOT.rootPath && (s.cwd === BOOT.rootPath || s.cwd.startsWith(BOOT.rootPath + '/')));
        if (match) def = s.name;
        const o = document.createElement('option');
        o.value = s.name;
        o.textContent = s.name + ' (' + s.provider + ')' + (match ? ' · 同目录' : '');
        sessSel.append(o);
      }
      sessSel.value = def;
      btn.disabled = false;
    }).catch((err) => { status.textContent = err.message; });
  }
}

// Strict sandboxed iframe message listener: same-blackboard validated doc nav stays in-frame;
// cross-page, cross-blackboard, and external URLs always require an explicit parent-DOM click (never auto window.open / location.href).
window.addEventListener('message', (event) => {
  if (event.source !== els.frame.contentWindow) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'codeck-bb-nav' && typeof msg.path === 'string') {
    const clean = safeRelativeDocPath(msg.path);
    if (!clean) return;
    const nextHash = safeAnchorHash(msg.hash);
    if (orderedFiles.length && !orderedFiles.some(f => f.path === clean)) {
      els.liveLabel.textContent = '不支持预览：' + clean;
      return;
    }
    if (clean === currentPath && nextHash) {
      try { els.frame.contentWindow?.postMessage({ type: 'codeck-bb-scroll', hash: nextHash }, '*'); } catch {}
      return;
    }
    selectDoc(clean, { push: true, hash: nextHash });
    return;
  }
  if (msg.type === 'codeck:open-page' && typeof msg.pageId === 'string') {
    const pid = msg.pageId.trim();
    if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(pid)) {
      const h = safeAnchorHash(msg.hash);
      showNavConfirmBar({ label: '打开页面 /pages/' + pid + h, href: '/pages/' + encodeURIComponent(pid) + h });
    }
    return;
  }
  if (msg.type === 'codeck:open-blackboard' && typeof msg.bbId === 'string') {
    const targetBb = msg.bbId.trim();
    if (/^bb-[a-zA-Z0-9-]+$/.test(targetBb)) {
      const h = safeAnchorHash(msg.hash);
      const rawDoc = typeof msg.docPath === 'string' ? msg.docPath.trim() : '';
      const doc = rawDoc ? safeRelativeDocPath(rawDoc) : '';
      if (rawDoc && !doc) return;
      if (targetBb === bbId && doc) {
        if (orderedFiles.length && !orderedFiles.some(f => f.path === doc)) {
          els.liveLabel.textContent = '不支持预览：' + doc;
          return;
        }
        selectDoc(doc, { push: true, hash: h });
      } else {
        const targetHref = '/blackboards/' + encodeURIComponent(targetBb) + (doc ? ('/doc/' + doc.split('/').map(encodeURIComponent).join('/')) : '/') + h;
        showNavConfirmBar({ label: '前往黑板 ' + targetBb + (doc ? ' · ' + doc : ''), href: targetHref });
      }
    }
    return;
  }
  if (msg.type === 'codeck:open-external' && typeof msg.url === 'string') {
    try {
      const parsed = new URL(msg.url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        const shortUrl = parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname.slice(0, 48));
        showNavConfirmBar({ label: '打开外部链接：' + shortUrl, href: parsed.href, external: true });
      }
    } catch {}
  }
});

window.addEventListener('popstate', (event) => {
  const nextPath = event.state?.path || docPathFromLocation();
  if (nextPath) selectDoc(nextPath, { push: false });
});

bindFrameThemeSync(els.frame);

els.bbSelect.onchange = () => {
  if (els.bbSelect.value && els.bbSelect.value !== bbId) {
    window.location.href = '/blackboards/' + encodeURIComponent(els.bbSelect.value) + '/';
  }
};
els.menuBtn.onclick = () => els.sidebar.classList.toggle('open');
els.drawerBtn.onclick = () => setDrawer(!drawerOpen, drawerTab);
els.drawerCloseBtn.onclick = () => setDrawer(false);
for (const b of els.drawerTabs) b.onclick = () => setDrawer(true, b.dataset.drawerTab);
els.themeBtn.onclick = () => {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  applyTheme(dark ? 'light' : 'dark');
};
els.livePill.onclick = () => {
  if (authExpired) return;
  liveReloadOn = !liveReloadOn;
  els.livePill.classList.toggle('on', liveReloadOn);
  els.liveLabel.textContent = liveReloadOn ? '热刷新开' : '热刷新停';
};
els.copyAnchorBtn.onclick = async () => {
  try {
    const qs = currentPath ? ('?path=' + encodeURIComponent(currentPath)) : '';
    const res = await api('/blackboards/' + encodeURIComponent(bbId) + '/data/anchor' + qs);
    const ok = await copyText(res.prompt || '');
    els.copyAnchorBtn.textContent = ok ? '已复制锚点' : '复制失败';
    setTimeout(() => { els.copyAnchorBtn.textContent = '复制交接锚点'; }, 1600);
  } catch (err) { alert(err.message); }
};
els.searchInput.addEventListener('input', () => {
  renderTree();
  clearTimeout(searchTimer);
  const q = els.searchInput.value.trim();
  if (q.length < 2) { searchHits = null; renderTree(); return; }
  searchTimer = setTimeout(async () => {
    try {
      const res = await api('/blackboards/' + encodeURIComponent(bbId) + '/data/search?q=' + encodeURIComponent(q) + '&limit=15');
      if (els.searchInput.value.trim() !== q) return;
      searchHits = { query: q.toLowerCase(), results: res.results || [] };
      renderTree();
    } catch {}
  }, 240);
});
window.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
    e.preventDefault();
    els.sidebar.classList.add('open');
    els.searchInput.focus();
  }
});

initTheme();
void loadBlackboardList().catch(() => {});
void loadTree().then(() => pollWatch()).catch((err) => {
  if (err?.status === 401) {
    enterAuthExpired(err.message);
  } else {
    els.treeHost.replaceChildren(el('p', err?.message || '读取文档目录失败，请刷新重试', 'muted'));
  }
});
watchTimer = setInterval(pollWatch, 3000);
})();`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(blackboard.name)} · Codeck 项目文档站</title>
  <style>${SITE_CSS}</style>
</head>
<body>
  <div class="site-app">
    <header class="site-topbar">
      <div class="site-brand">
        <button id="menuBtn" class="btn mobile-only" type="button" aria-label="展开文档目录">☰</button>
        <a class="btn" href="/" title="返回 Codeck 终端">← Codeck</a>
        <select id="bbSelect" aria-label="切换项目黑板"><option value="${escapeHtml(blackboard.id)}">${escapeHtml(blackboard.name)}</option></select>
      </div>
      <div class="site-top-actions">
        <button id="livePill" class="live-pill on" type="button" title="文档落盘时自动热刷新"><span class="dot"></span><span id="liveLabel">热刷新开</span></button>
        <a id="llmsLink" class="btn" href="/blackboards/${encodeURIComponent(blackboard.id)}/llms.txt" target="_blank" rel="noopener">llms.txt</a>
        <a id="rawLink" class="btn" href="#" target="_blank" rel="noopener" hidden>原文</a>
        <button id="copyAnchorBtn" class="btn" type="button">复制交接锚点</button>
        <button id="drawerBtn" class="btn" type="button">批注与审稿 (0)</button>
        <button id="themeBtn" class="btn" type="button" aria-label="切换明暗主题">明/暗</button>
      </div>
    </header>
    <div id="siteBody" class="site-body">
      <aside id="siteSidebar" class="site-sidebar" aria-label="项目文档目录">
        <input id="searchInput" class="site-search-box" type="search" placeholder="搜索标题、标签或正文… (按 / )" autocomplete="off">
        <div id="sectionPills" class="section-pills" aria-label="按栏目筛选" hidden></div>
        <nav id="treeHost" class="site-tree"></nav>
      </aside>
      <main class="site-main">
        <div class="doc-bar">
          <div id="docCrumbs" class="doc-crumbs"></div>
          <div id="docMetaTags" class="row"></div>
        </div>
        <div class="doc-frame-wrap">
          <iframe id="bbContentFrame" class="doc-frame" title="项目文档正文" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
          <div id="docEmpty" class="doc-empty" hidden>请从左侧选择一篇文档开始阅读。</div>
        </div>
        <footer class="doc-pager">
          <button id="prevDocBtn" class="btn" type="button" disabled>← 上一篇</button>
          <button id="nextDocBtn" class="btn" type="button" disabled>下一篇 →</button>
        </footer>
      </main>
      <aside class="site-drawer" aria-label="批注、对抗 Review 与派发">
        <div class="drawer-head">
          <div class="drawer-tabs">
            <button type="button" class="btn active" data-drawer-tab="notes">批注</button>
            <button type="button" class="btn" data-drawer-tab="review">对抗Review</button>
            <button type="button" class="btn" data-drawer-tab="dispatch">派发会话</button>
          </div>
          <button id="drawerCloseBtn" class="btn" type="button" aria-label="关闭抽屉">×</button>
        </div>
        <div id="drawerBody" class="drawer-body"></div>
      </aside>
    </div>
  </div>
  <script nonce="${escapeHtml(nonce)}">${clientScript}</script>
</body>
</html>`;
}
