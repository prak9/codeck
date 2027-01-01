import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WORKSPACE_TABS_LIMIT,
  INITIAL_SESSION_SEED_LIMIT,
  WORKSPACE_TABS_STORAGE_KEY,
  closeWorkspaceTab,
  createWorkspaceTabStore,
  hasStoredWorkspaceTabs,
  loadWorkspaceTabs,
  makeInboxItemTab,
  makePageTab,
  makeSessionTab,
  makeViewTab,
  orderTabsForDropdown,
  pruneWorkspaceSessionTabs,
  renameWorkspaceSessionTab,
  routeToWorkspaceTab,
  saveWorkspaceTabs,
  seedInitialWorkspaceTabs,
  upsertWorkspaceTab,
  workspaceTabsSignature,
} from '../public/workspace-tabs.js';

function memoryStorage(entries = {}) {
  const values = new Map(Object.entries(entries));
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
}

test('unified workspace tabs mix sessions, Outbox pages, Inbox items, and views with stable order and 10-tab LRU cap', () => {
  assert.equal(DEFAULT_WORKSPACE_TABS_LIMIT, 10);
  assert.equal(INITIAL_SESSION_SEED_LIMIT, 4);

  let tabs = [];
  tabs = upsertWorkspaceTab(tabs, makeSessionTab('codeck', 100), { now: 100 });
  tabs = upsertWorkspaceTab(tabs, makePageTab('daily-01', '期货日报 01', { inboxProposalId: 'p1', inboxItemKey: 'prop:p1' }, 200), { now: 200 });
  tabs = upsertWorkspaceTab(tabs, makeInboxItemTab('prop:p2', '需要确认策略', 300), { now: 300 });
  tabs = upsertWorkspaceTab(tabs, makeViewTab('docs', 'Docs · codeck', { bbId: 'bb-1' }, 400), { now: 400 });
  tabs = upsertWorkspaceTab(tabs, makeViewTab('drive', 'Drive', {}, 500), { now: 500 });

  assert.deepEqual(
    tabs.map((t) => t.id),
    ['session:codeck', 'page:daily-01', 'inbox-item:prop:p2', 'view:docs', 'view:drive'],
  );

  // Re-activating 'codeck' updates lastUsedAt WITHOUT moving its position (zero jumping)
  tabs = upsertWorkspaceTab(tabs, makeSessionTab('codeck', 600), { now: 600 });
  assert.equal(tabs[0].id, 'session:codeck');
  assert.equal(tabs[0].lastUsedAt, 600);

  // Fill up to 10 tabs, then open an 11th -> evicts the least-recently-used tab ('page:daily-01', lastUsedAt=200)
  for (let i = 6; i <= 10; i += 1) {
    tabs = upsertWorkspaceTab(tabs, makePageTab(`report-${i}`, `报告 ${i}`, {}, i * 100), { now: i * 100 });
  }
  assert.equal(tabs.length, 10);

  tabs = upsertWorkspaceTab(tabs, makeSessionTab('lakehouse', 1200), { now: 1200 });
  assert.equal(tabs.length, 10, 'capped at 10 open tabs');
  assert.equal(tabs.some((t) => t.id === 'page:daily-01'), false, 'evicted least-recently-used tab');
  assert.equal(tabs.some((t) => t.id === 'session:codeck'), true, 're-activated earlier tab survived LRU eviction');
  assert.equal(tabs[tabs.length - 1].id, 'session:lakehouse', 'newly opened tab appended cleanly');
});

test('manual close picks right neighbor, falls back to left neighbor, and leaves inactive view untouched', () => {
  const tabs = [
    makeSessionTab('s1', 100),
    makePageTab('p1', '日报 A', {}, 200),
    makeInboxItemTab('i1', '审批 1', 300),
  ];

  // Closing inactive tab does not switch active view
  const c1 = closeWorkspaceTab(tabs, 'inbox-item:i1', 'session:s1');
  assert.equal(c1.closed, true);
  assert.equal(c1.nextActiveTab, null);
  assert.deepEqual(c1.tabs.map((t) => t.id), ['session:s1', 'page:p1']);

  // Closing active middle tab switches to right neighbor
  const c2 = closeWorkspaceTab(tabs, 'page:p1', 'page:p1');
  assert.equal(c2.nextActiveTab?.id, 'inbox-item:i1');

  // Closing rightmost active tab falls back to left neighbor
  const c3 = closeWorkspaceTab(tabs, 'inbox-item:i1', 'inbox-item:i1');
  assert.equal(c3.nextActiveTab?.id, 'page:p1');

  // Closing sole remaining tab returns nextActiveTab: null
  const c4 = closeWorkspaceTab([tabs[1]], 'page:p1', 'page:p1');
  assert.deepEqual(c4.tabs, []);
  assert.equal(c4.nextActiveTab, null);
});

test('session prune and rename preserve non-session tabs and exact positions', () => {
  const tabs = [
    makeSessionTab('alive', 100),
    makePageTab('p1', '日报', {}, 200),
    makeSessionTab('dead', 300),
    makeViewTab('inbox', 'Inbox', {}, 400),
  ];
  const pruned = pruneWorkspaceSessionTabs(tabs, new Set(['alive']));
  assert.equal(pruned.changed, true);
  assert.deepEqual(pruned.tabs.map((t) => t.id), ['session:alive', 'page:p1', 'view:inbox']);

  const renamed = renameWorkspaceSessionTab(pruned.tabs, 'alive', 'alive-v2');
  assert.equal(renamed.changed, true);
  assert.deepEqual(renamed.tabs.map((t) => t.id), ['session:alive-v2', 'page:p1', 'view:inbox']);
  assert.equal(renamed.tabs[0].title, 'alive-v2');
});

test('store persists to localStorage, seeds initial sessions only once, respects close-all, and updates page meta', () => {
  const storage = memoryStorage();
  assert.equal(hasStoredWorkspaceTabs(storage), false);

  const store = createWorkspaceTabStore({ storage, limit: 10 });
  const live = [
    { name: 'alpha', interactionAt: 3000 },
    { name: 'beta', interactionAt: 2000 },
    { name: 'gamma', interactionAt: 1000 },
  ];
  store.seedIfEmpty(live, [], { activeName: 'beta', now: 5000 });
  assert.equal(hasStoredWorkspaceTabs(storage), true);
  assert.deepEqual(store.getTabs().map((t) => t.id), ['session:alpha', 'session:beta', 'session:gamma']);

  // Route conversion & page meta update
  const pageRouteTab = routeToWorkspaceTab({
    view: 'page-item',
    id: 'rep-1',
    title: '期货日报',
    inboxProposalId: 'prop-99',
    inboxItemKey: 'proposal:prop-99',
  }, 6000);
  store.open(pageRouteTab, { now: 6000 });
  assert.equal(store.getTabs().find((t) => t.id === 'page:rep-1')?.inboxProposalId, 'prop-99');

  store.updatePageMeta('rep-1', { title: '期货日报（完整标题）', inboxProposalId: '', inboxItemKey: '' });
  const updated = store.getTabs().find((t) => t.id === 'page:rep-1');
  assert.equal(updated.title, '期货日报（完整标题）');
  assert.equal(updated.inboxProposalId, undefined);

  // Mobile dropdown orders active first, then MRU descending
  const ordered = orderTabsForDropdown(store.getTabs(), 'session:beta');
  assert.equal(ordered[0].id, 'session:beta');
  assert.equal(ordered[1].id, 'page:rep-1');

  // Signature changes when session status changes
  const sig1 = workspaceTabsSignature(store.getTabs(), 'session:beta', (name) => ({ status: name === 'alpha' ? 'working' : 'done' }));
  const sig2 = workspaceTabsSignature(store.getTabs(), 'session:beta', () => ({ status: 'done' }));
  assert.notEqual(sig1, sig2);

  // Manual close-all saves [] and subsequent seedIfEmpty does NOT resurrect closed tabs
  for (const tab of [...store.getTabs()]) {
    store.close(tab.id, '');
  }
  assert.deepEqual(loadWorkspaceTabs(storage), []);
  assert.equal(storage.getItem(WORKSPACE_TABS_STORAGE_KEY), '[]');
  store.seedIfEmpty(live, [], { activeName: 'alpha', now: 9000 });
  assert.deepEqual(store.getTabs(), [], 'must not resurrect manually closed tabs');

  // Save/load roundtrip with corrupt storage guard
  saveWorkspaceTabs(storage, [makeViewTab('pages', 'Outbox', {}, 7000)]);
  assert.deepEqual(loadWorkspaceTabs(storage).map((t) => t.id), ['view:pages']);
  assert.deepEqual(loadWorkspaceTabs(memoryStorage({ [WORKSPACE_TABS_STORAGE_KEY]: '{broken' })), []);
});

test('workstation single-row topbar wires unified workspace tabs and compact overflow menu for Outbox and Inbox', () => {
  const wsJs = fs.readFileSync(new URL('../public/workstation.js', import.meta.url), 'utf8');
  const inboxJs = fs.readFileSync(new URL('../public/workstation-inbox.js', import.meta.url), 'utf8');
  const wsCss = fs.readFileSync(new URL('../public/workstation.css', import.meta.url), 'utf8');

  assert.match(wsJs, /workspace-tabs\.js\?v=1/);
  assert.match(wsJs, /data-workspace-tabs/);
  assert.match(wsJs, /data-ws-title-trigger/);
  assert.match(wsJs, /data-ws-tabs-dropdown/);
  assert.match(wsJs, /function createTopbarOverflowMenu\(/);
  assert.match(wsJs, /function openWorkspaceTab\(/);
  assert.match(wsJs, /ws-topbar-overflow-menu/);
  assert.match(wsJs, /renderOverflowMenu:\s*createTopbarOverflowMenu/);
  assert.match(inboxJs, /renderOverflowMenu = null/);
  assert.match(wsCss, /\.ws-topbar-more-wrap\s*\{/);
  assert.match(wsCss, /\.ws-topbar-overflow-menu\s*\{/);
  assert.match(wsCss, /\.ws-tab-kind-icon\s*\{/);
});
