import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  bindBottomSheetGestures,
  bindMobileDrawerGestures,
  computeDrawerDragOffset,
  isHorizontalSwipeIntent,
  isVerticalSwipeDownIntent,
  shouldCompleteSwipe,
} from '../public/mobile-gestures.js';
import {
  classifySwRequest,
  isCacheableStaticResponse,
  sanitizeOfflineActionUrl,
} from '../public/sw-policy.js';

test('mobile-gestures distinguishes horizontal drawer swipes from vertical scroll and computes clamped drag offsets', () => {
  assert.equal(isHorizontalSwipeIntent(24, 6), true);
  assert.equal(isHorizontalSwipeIntent(-24, 6), true);
  assert.equal(isHorizontalSwipeIntent(12, 22), false);
  assert.equal(isHorizontalSwipeIntent(5, 0), false);

  assert.equal(isVerticalSwipeDownIntent(4, 24), true);
  assert.equal(isVerticalSwipeDownIntent(20, 24), false);
  assert.equal(isVerticalSwipeDownIntent(0, -18), false);

  assert.deepEqual(computeDrawerDragOffset({ mode: 'open', dx: 150, width: 300 }), {
    translateX: -150,
    progress: 0.5,
  });
  assert.deepEqual(computeDrawerDragOffset({ mode: 'open', dx: 450, width: 300 }), {
    translateX: 0,
    progress: 1,
  });
  assert.deepEqual(computeDrawerDragOffset({ mode: 'close', dx: -150, width: 300 }), {
    translateX: -150,
    progress: 0.5,
  });
  assert.deepEqual(computeDrawerDragOffset({ mode: 'close', dx: 40, width: 300 }), {
    translateX: 0,
    progress: 1,
  });

  // Slow drag past 28% ratio completes; short slow drag cancels; fast flick >= 24px completes
  assert.equal(shouldCompleteSwipe({ distance: 90, velocityPxPerMs: 0.1, dimension: 300 }), true);
  assert.equal(shouldCompleteSwipe({ distance: 40, velocityPxPerMs: 0.1, dimension: 300 }), false);
  assert.equal(shouldCompleteSwipe({ distance: 30, velocityPxPerMs: 0.6, dimension: 300 }), true);
  assert.equal(shouldCompleteSwipe({ distance: 10, velocityPxPerMs: 0.9, dimension: 300 }), false);
});

test('sw-policy strictly bypasses private/API routes and caches only versioned static assets', () => {
  // Never cache dynamic, private, or write endpoints
  for (const req of [
    { method: 'GET', pathname: '/api/sessions' },
    { method: 'GET', pathname: '/api/workstation/inbox' },
    { method: 'GET', pathname: '/pages/source-abc' },
    { method: 'GET', pathname: '/blackboards/bb-codeck/' },
    { method: 'GET', pathname: '/uploads/a.png' },
    { method: 'GET', pathname: '/sw.js' },
    { method: 'POST', pathname: '/remote.js', search: '?v=218' },
  ]) {
    assert.equal(classifySwRequest(req), 'bypass', `must bypass ${req.method} ${req.pathname}`);
  }

  // Navigations use network-first with offline fallback
  assert.equal(classifySwRequest({ method: 'GET', pathname: '/remote.html', mode: 'navigate' }), 'network-first-page');
  assert.equal(classifySwRequest({ method: 'GET', pathname: '/', mode: 'navigate' }), 'network-first-page');

  // Versioned static modules, styles, fonts, and manifest icons use cache-first
  assert.equal(classifySwRequest({ method: 'GET', pathname: '/remote.js', search: '?v=218' }), 'cache-first-static');
  assert.equal(classifySwRequest({ method: 'GET', pathname: '/remote.css', search: '?v=61' }), 'cache-first-static');
  assert.equal(classifySwRequest({ method: 'GET', pathname: '/fonts/inter/wght.css' }), 'cache-first-static');
  assert.equal(classifySwRequest({ method: 'GET', pathname: '/app-icon.png' }), 'cache-first-static');
  // Unversioned JS/CSS stays bypassed so un-busted scripts can never stick
  assert.equal(classifySwRequest({ method: 'GET', pathname: '/remote.js', search: '' }), 'bypass');

  // Login HTML redirects must NEVER poison static cache entries
  assert.equal(isCacheableStaticResponse({ status: 200, type: 'basic', contentType: 'application/javascript; charset=utf-8' }), true);
  assert.equal(isCacheableStaticResponse({ status: 200, type: 'basic', contentType: 'text/html; charset=utf-8' }), false);
  assert.equal(isCacheableStaticResponse({ status: 401, type: 'basic', contentType: 'application/javascript' }), false);
  assert.equal(isCacheableStaticResponse({ status: 200, type: 'opaque', contentType: 'application/javascript' }), false);

  // Offline quick-action URL sanitizer allows safe VPN/Shortcut schemes and blocks dangerous ones
  assert.equal(sanitizeOfflineActionUrl('shortcuts://run-shortcut?name=AliVPN'), 'shortcuts://run-shortcut?name=AliVPN');
  assert.equal(sanitizeOfflineActionUrl('alivpn://connect'), 'alivpn://connect');
  assert.equal(sanitizeOfflineActionUrl('shadowrocket://disconnect'), 'shadowrocket://disconnect');
  assert.equal(sanitizeOfflineActionUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeOfflineActionUrl('data:text/html,<h1>x</h1>'), '');
  assert.equal(sanitizeOfflineActionUrl('not a url'), '');
});

test('remote PWA wires gestures, Service Worker, reconnect strip, content-visibility, and authenticated /sw.js route', () => {
  const remoteHtml = fs.readFileSync(new URL('../public/remote.html', import.meta.url), 'utf8');
  const remoteJs = fs.readFileSync(new URL('../public/remote.js', import.meta.url), 'utf8');
  const remoteCss = fs.readFileSync(new URL('../public/remote.css', import.meta.url), 'utf8');
  const wsCss = fs.readFileSync(new URL('../public/workstation.css', import.meta.url), 'utf8');
  const swJs = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const serverJs = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

  assert.match(remoteHtml, /id="connectionBanner"/);
  assert.match(remoteHtml, /id="offlineVpnUrlInput"/);
  assert.match(remoteJs, /bindMobileDrawerGestures\(/);
  assert.match(remoteJs, /bindBottomSheetGestures\(/);
  assert.match(remoteJs, /serviceWorker\.register\('\/sw\.js'/);
  assert.match(remoteJs, /window\.addEventListener\('online'/);
  assert.match(remoteJs, /window\.addEventListener\('pageshow'/);

  assert.match(remoteCss, /@media \(display-mode: standalone\)/);
  assert.doesNotMatch(remoteCss, /\.turns\s*>\s*\.turn[^{]*\{[^}]*content-visibility:\s*auto/s,
    'turns must not use content-visibility: auto because deferred heights jump when scrolling up');
  assert.match(remoteCss, /@keyframes sheetSlideUp/);
  assert.match(remoteCss, /\.reconnect-strip\s*\{/);
  assert.match(wsCss, /@keyframes stationPanelIn/);
  assert.match(wsCss, /\.ws-inbox-list > \.ws-inbox-card\s*\{[^}]*content-visibility:\s*auto/s);

  assert.match(swJs, /codeck-static-v1/);
  assert.match(swJs, /ct\.includes\('text\/html'\)/);
  assert.ok(
    serverJs.indexOf('app.use(requireWebSession)') < serverJs.indexOf("app.get('/sw.js'"),
    '/sw.js must remain behind requireWebSession',
  );
  assert.match(serverJs, /app\.get\('\/sw\.js'[\s\S]{0,120}Cache-Control', 'no-cache'/);
});

test('bindBottomSheetGestures ignores downward swipes inside scrolled nested containers and still dismisses at scrollTop=0 or from header', () => {
  const prevDoc = globalThis.document;
  const listeners = new Map();
  const fakeDoc = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  globalThis.document = fakeDoc;
  try {
    let closedCount = 0;
    const sheet = {
      id: 'switchDialog',
      scrollTop: 0,
      style: {},
      classList: { add() {}, remove() {} },
      getBoundingClientRect: () => ({ height: 400 }),
      dispatchEvent: () => true,
      close() { closedCount += 1; },
      parentElement: fakeDoc,
      closest(sel) { return sel === 'dialog.sheet[open]' ? sheet : null; },
    };
    const innerList = {
      scrollTop: 48,
      parentElement: sheet,
      closest(sel) { return sel === 'dialog.sheet[open]' ? sheet : null; },
    };
    const rowItem = {
      scrollTop: 0,
      parentElement: innerList,
      closest(sel) { return sel === 'dialog.sheet[open]' ? sheet : null; },
    };
    const headerNode = {
      scrollTop: 0,
      parentElement: sheet,
      closest(sel) {
        if (sel === '.sheet-head') return headerNode;
        if (sel === 'dialog.sheet[open]') return sheet;
        return null;
      },
    };

    const unbind = bindBottomSheetGestures({ isMobile: () => true });
    try {
      let prevented = false;
      listeners.get('touchstart')({ target: rowItem, touches: [{ clientX: 100, clientY: 100 }] });
      listeners.get('touchmove')({
        touches: [{ clientX: 100, clientY: 260 }],
        cancelable: true,
        preventDefault() { prevented = true; },
      });
      listeners.get('touchend')({});
      assert.equal(prevented, false);
      assert.equal(closedCount, 0);

      listeners.get('touchstart')({ target: headerNode, touches: [{ clientX: 100, clientY: 100 }] });
      listeners.get('touchmove')({
        touches: [{ clientX: 100, clientY: 260 }],
        cancelable: true,
        preventDefault() { prevented = true; },
      });
      listeners.get('touchend')({});
      assert.equal(prevented, true);
      assert.equal(closedCount, 1);

      innerList.scrollTop = 0;
      prevented = false;
      listeners.get('touchstart')({ target: rowItem, touches: [{ clientX: 100, clientY: 100 }] });
      listeners.get('touchmove')({
        touches: [{ clientX: 100, clientY: 260 }],
        cancelable: true,
        preventDefault() { prevented = true; },
      });
      listeners.get('touchend')({});
      assert.equal(prevented, true);
      assert.equal(closedCount, 2);

      // touchcancel past dismiss threshold must abort and reset styles without closing sheet
      listeners.get('touchstart')({ target: headerNode, touches: [{ clientX: 100, clientY: 100 }] });
      listeners.get('touchmove')({
        touches: [{ clientX: 100, clientY: 280 }],
        cancelable: true,
        preventDefault() {},
      });
      listeners.get('touchcancel')({});
      assert.equal(closedCount, 2, 'touchcancel must never close bottom sheet');
      assert.equal(sheet.style.transform, '');
    } finally {
      unbind();
    }
  } finally {
    globalThis.document = prevDoc;
  }
});

test('bindMobileDrawerGestures aborts on touchcancel without committing open/close/panel-back', () => {
  const listeners = new Map();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.window = { innerWidth: 390 };
  globalThis.document = {
    querySelector: () => null,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  let opened = 0;
  let closed = 0;
  let backed = 0;
  const drawer = {
    style: {},
    classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ width: 300 }),
  };
  const scrim = { style: {}, classList: { add() {}, remove() {} } };
  const target = { closest: () => null };
  try {
    const unbind = bindMobileDrawerGestures({
      drawer,
      scrim,
      isMobile: () => true,
      isOpen: () => false,
      onOpen: () => { opened += 1; },
      onClose: () => { closed += 1; },
      onPanelBack: () => { backed += 1; },
    });
    try {
      listeners.get('touchstart')({ target, touches: [{ clientX: 8, clientY: 200 }] });
      listeners.get('touchmove')({ touches: [{ clientX: 200, clientY: 202 }], cancelable: true, preventDefault() {} });
      listeners.get('touchcancel')({});
      assert.equal(opened, 0);
      assert.equal(closed, 0);
      assert.equal(backed, 0);
      assert.equal(drawer.style.transform, '');
    } finally {
      unbind();
    }
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});
