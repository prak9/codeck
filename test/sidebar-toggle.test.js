import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SIDEBAR_HIDDEN_STORAGE_KEY,
  applySidebarHidden,
  isSidebarToggleShortcut,
  loadSidebarHidden,
  saveSidebarHidden,
  syncSidebarToggleButton,
} from '../public/sidebar-state.js';

const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const remoteHtml = fs.readFileSync(new URL('../public/remote.html', import.meta.url), 'utf8');
const appCss = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const remoteCss = fs.readFileSync(new URL('../public/remote.css', import.meta.url), 'utf8');
const workstationCss = fs.readFileSync(new URL('../public/workstation.css', import.meta.url), 'utf8');
const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const remoteJs = fs.readFileSync(new URL('../public/remote.js', import.meta.url), 'utf8');

function memoryStorage(entries = {}) {
  const values = new Map(Object.entries(entries));
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
}

function blockedStorage() {
  return {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
    removeItem() { throw new Error('blocked'); },
  };
}

function fakeButton() {
  const attrs = new Map();
  return {
    title: '',
    attrs,
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.get(name) ?? null; },
  };
}

test('sidebar hidden state defaults to visible, persists cleanly, and tolerates blocked storage', () => {
  const storage = memoryStorage();
  assert.equal(loadSidebarHidden(storage), false);

  assert.equal(saveSidebarHidden(storage, true), true);
  assert.equal(storage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY), '1');
  assert.equal(loadSidebarHidden(storage), true);

  assert.equal(saveSidebarHidden(storage, false), false);
  assert.equal(storage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY), null);
  assert.equal(loadSidebarHidden(storage), false);

  assert.equal(loadSidebarHidden(memoryStorage({ [SIDEBAR_HIDDEN_STORAGE_KEY]: 'true' })), false);
  assert.equal(loadSidebarHidden(blockedStorage()), false);
  assert.equal(saveSidebarHidden(blockedStorage(), true), true);
});

test('applySidebarHidden toggles root data-sidebar attribute', () => {
  const root = { dataset: {} };
  assert.equal(applySidebarHidden(root, true), true);
  assert.equal(root.dataset.sidebar, 'hidden');

  assert.equal(applySidebarHidden(root, false), false);
  assert.equal('sidebar' in root.dataset, false);
});

test('syncSidebarToggleButton sets accessible labels for desktop and mobile viewports', () => {
  const button = fakeButton();

  syncSidebarToggleButton(button, { expanded: true, mobile: false });
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(button.getAttribute('aria-label'), '隐藏左边栏');
  assert.equal(button.title, '隐藏左边栏');

  syncSidebarToggleButton(button, { expanded: false, mobile: false });
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.equal(button.getAttribute('aria-label'), '显示左边栏');
  assert.equal(button.title, '显示左边栏');

  syncSidebarToggleButton(button, { expanded: false, mobile: true });
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.equal(button.getAttribute('aria-label'), '打开会话列表');

  syncSidebarToggleButton(button, { expanded: true, mobile: true });
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(button.getAttribute('aria-label'), '关闭会话列表');
});

test('sidebar keyboard shortcut matches Cmd+B without intercepting tmux Ctrl+B or browser shortcuts', () => {
  assert.equal(isSidebarToggleShortcut({ code: 'KeyB', key: 'b', metaKey: true }), true);
  assert.equal(isSidebarToggleShortcut({ code: 'KeyB', key: 'B', metaKey: true }), true);
  // Ctrl+B is tmux's default prefix key and must pass through untouched.
  assert.equal(isSidebarToggleShortcut({ code: 'KeyB', key: 'b', ctrlKey: true }), false);
  assert.equal(isSidebarToggleShortcut({ code: 'KeyB', key: 'b', altKey: true }), false);
  assert.equal(isSidebarToggleShortcut({ code: 'KeyB', key: 'b', metaKey: true, shiftKey: true }), false);
  assert.equal(isSidebarToggleShortcut({ code: 'KeyB', key: 'b', metaKey: true, isComposing: true }), false);
  assert.equal(isSidebarToggleShortcut({ code: 'KeyB', key: 'b', metaKey: true, defaultPrevented: true }), false);
});

test('both modes restore hidden sidebar preference before stylesheets paint', () => {
  assert.ok(
    indexHtml.indexOf("localStorage.getItem('codeck-sidebar-hidden')") > 0
      && indexHtml.indexOf("localStorage.getItem('codeck-sidebar-hidden')") < indexHtml.indexOf('/styles.css'),
    'normal mode restores sidebar state before styles.css',
  );
  assert.ok(
    remoteHtml.indexOf("localStorage.getItem('codeck-sidebar-hidden')") > 0
      && remoteHtml.indexOf("localStorage.getItem('codeck-sidebar-hidden')") < remoteHtml.indexOf('/remote.css'),
    'remote mode restores sidebar state before remote.css',
  );
});

test('normal mode supports hiding the left sidebar on desktop while keeping mobile drawer intact', () => {
  assert.match(indexHtml, /id="sidebarToggleButton"[^>]*type="button"[^>]*aria-controls="sidebar"/);
  assert.match(appCss, /:root\[data-sidebar="hidden"\] \.app-shell\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  assert.match(appCss, /:root\[data-sidebar="hidden"\] \.sidebar\s*\{[^}]*display:\s*none/s);
  assert.match(
    appCss,
    /@media \(max-width: 720px\)[\s\S]*?\.sidebar-toggle\s*\{[^}]*display:\s*none[\s\S]*?:root\[data-sidebar="hidden"\] \.sidebar\s*\{[^}]*display:\s*flex/s,
  );
  assert.match(appJs, /loadSidebarHidden/);
  assert.match(appJs, /saveSidebarHidden/);
  assert.match(appJs, /applySidebarHidden/);
  assert.match(appJs, /syncSidebarToggleButton/);
  assert.match(appJs, /#sidebarToggleButton'\)\.addEventListener\('click'/);
  assert.match(appJs, /if \(fit\) fitTerminalView\(\)/);
  assert.match(appJs, /event\.key === SIDEBAR_HIDDEN_STORAGE_KEY/);
});

test('remote mode supports hiding the left sidebar on desktop and revealing it from Workstation', () => {
  assert.match(remoteHtml, /id="drawerButton"[^>]*type="button"[^>]*aria-controls="threadDrawer"/);
  assert.doesNotMatch(remoteCss, /\.menu-button\s*\{[^}]*visibility:\s*hidden/s);
  assert.match(remoteCss, /:root\[data-sidebar="hidden"\] \.remote-app\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  assert.match(remoteCss, /:root\[data-sidebar="hidden"\] \.thread-drawer\s*\{[^}]*display:\s*none/s);
  assert.match(
    remoteCss,
    /@media \(max-width: 760px\)[\s\S]*?:root\[data-sidebar="hidden"\] \.remote-app\s*\{[^}]*display:\s*block[\s\S]*?:root\[data-sidebar="hidden"\] \.thread-drawer\s*\{[^}]*display:\s*flex/s,
  );
  assert.match(workstationCss, /:root\[data-sidebar="hidden"\] \.station-panel #stationMenu\s*\{[^}]*display:\s*inline-flex/s);
  assert.match(remoteJs, /loadSidebarHidden/);
  assert.match(remoteJs, /saveSidebarHidden/);
  assert.match(remoteJs, /applySidebarHidden/);
  assert.match(remoteJs, /syncSidebarToggleButton/);
  assert.match(remoteJs, /#drawerButton'\)\.addEventListener\('click', toggleSidebar\)/);
  assert.match(remoteJs, /openDrawer:\s*revealSidebar/);
  assert.match(remoteJs, /event\.key === SIDEBAR_HIDDEN_STORAGE_KEY/);
});
