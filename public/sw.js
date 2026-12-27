/* Codeck App-Shell Service Worker — caches immutable versioned static assets only.
 * Never caches /api/*, /pages/*, /blackboards/*, /uploads/*, or authenticated HTML.
 */

const CACHE_NAME = 'codeck-static-v1';
const BLOCKED_PREFIXES = ['/api/', '/pages/', '/blackboards/', '/collectors/', '/uploads/', '/ios/', '/ws', '/agent'];
const STATIC_EXACT_PATHS = new Set(['/app-icon.png', '/manifest.webmanifest']);
const VERSIONED_EXT_RE = /\.(?:js|mjs|css|woff2?|png|svg)$/i;

function classifyRequest(request, url) {
  if (request.method !== 'GET') return 'bypass';
  if (url.origin !== self.location.origin) return 'bypass';
  const pathname = url.pathname;
  if (pathname === '/sw.js') return 'bypass';
  for (const prefix of BLOCKED_PREFIXES) {
    if (pathname.startsWith(prefix)) return 'bypass';
  }
  if (request.mode === 'navigate') {
    if (pathname === '/' || pathname === '/index.html' || pathname === '/remote' || pathname === '/remote.html') {
      return 'network-first-page';
    }
    return 'bypass';
  }
  if (STATIC_EXACT_PATHS.has(pathname)) return 'cache-first-static';
  if (pathname.startsWith('/fonts/')) return 'cache-first-static';
  if (pathname.startsWith('/vendor/') && VERSIONED_EXT_RE.test(pathname)) return 'cache-first-static';
  if (VERSIONED_EXT_RE.test(pathname) && /(?:^\?|&)v=[^&]+/.test(url.search)) {
    return 'cache-first-static';
  }
  return 'bypass';
}

function isCacheableStatic(response) {
  if (!response || response.status !== 200 || response.type !== 'basic') return false;
  const ct = String(response.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html')) return false;
  return true;
}

const OFFLINE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <meta name="theme-color" content="#151517">
  <title>Codeck · 离线重连</title>
  <style>
    :root { color-scheme: dark; --bg: #151517; --card: #202024; --ink: #f5f5f7; --muted: #9b9ba1; --line: #ffffff1f; --accent: #ff6b35; }
    :root[data-theme="light"] { color-scheme: light; --bg: #ffffff; --card: #f6f6f7; --ink: #111111; --muted: #5f6368; --line: #00000018; }
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100dvh; background: var(--bg); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif; display: grid; place-items: center; padding: max(20px, env(safe-area-inset-top)) 20px max(24px, env(safe-area-inset-bottom)); }
    .card { width: min(100%, 400px); padding: 24px 20px; border: 1px solid var(--line); border-radius: 18px; background: var(--card); display: grid; gap: 14px; text-align: center; }
    .mark { width: 46px; height: 46px; margin: 0 auto; border-radius: 12px; background: var(--accent); color: #fff; font: 800 16px "Courier New", monospace; display: grid; place-items: center; }
    h1 { margin: 0; font-size: 18px; font-weight: 650; }
    p { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.6; }
    .actions { display: grid; gap: 10px; margin-top: 4px; }
    button, a { min-height: 46px; padding: 10px 16px; border-radius: 12px; border: 1px solid var(--line); background: transparent; color: var(--ink); font: 600 15px inherit; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; touch-action: manipulation; }
    .primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  </style>
</head>
<body>
  <main class="card">
    <div class="mark">C/</div>
    <h1>暂时无法连接 Codeck</h1>
    <p>请检查当前网络，或先切换至对应内网 / VPN 后再重试。</p>
    <div class="actions" id="actions">
      <button type="button" class="primary" id="retryBtn">重新连接</button>
    </div>
  </main>
  <script>
    try {
      if (localStorage.getItem('codeck-remote-theme') === 'light') {
        document.documentElement.dataset.theme = 'light';
        document.querySelector('meta[name="theme-color"]').content = '#ffffff';
      }
      var raw = (localStorage.getItem('codeck-offline-vpn-url') || '').trim();
      if (raw && !/[\\s\\r\\n\\0]/.test(raw)) {
        var parsed = new URL(raw);
        if (['https:', 'http:', 'shortcuts:', 'alivpn:', 'shadowrocket:', 'wireguard:'].indexOf(parsed.protocol.toLowerCase()) !== -1) {
          var a = document.createElement('a');
          a.href = parsed.href;
          a.textContent = '打开 VPN / 快捷指令';
          document.getElementById('actions').appendChild(a);
        }
      }
    } catch (e) {}
    document.getElementById('retryBtn').addEventListener('click', function () { location.reload(); });
    window.addEventListener('online', function () { location.reload(); });
  </script>
</body>
</html>`;

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith('codeck-static-') && key !== CACHE_NAME)
        .map((key) => caches.delete(key)),
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const strategy = classifyRequest(event.request, url);
  if (strategy === 'bypass') return;

  if (strategy === 'cache-first-static') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(event.request);
      if (cached) return cached;
      const response = await fetch(event.request);
      if (isCacheableStatic(response)) {
        const writeAndPrune = cache.put(event.request, response.clone()).then(async () => {
          if (!/(?:^\?|&)v=[^&]+/.test(url.search)) return;
          const keys = await cache.keys();
          await Promise.all(keys
            .filter((req) => {
              const entryUrl = new URL(req.url);
              return entryUrl.origin === url.origin
                && entryUrl.pathname === url.pathname
                && entryUrl.search !== url.search;
            })
            .map((req) => cache.delete(req)));
        }).catch(() => {});
        event.waitUntil(writeAndPrune);
      }
      return response;
    })());
    return;
  }

  if (strategy === 'network-first-page') {
    event.respondWith(
      fetch(event.request).catch(() => new Response(OFFLINE_HTML, {
        status: 503,
        statusText: 'Service Unavailable',
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      })),
    );
  }
});
