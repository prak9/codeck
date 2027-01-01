import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RECENT_SESSIONS_LIMIT,
  SESSION_COLLAPSED_DRAWER_OPEN_STORAGE_KEY,
  SESSION_FOLDER_EXPANSION_STORAGE_KEY,
  SESSION_FOLDER_MINIMIZED_STORAGE_KEY,
  SESSION_FOLDER_PREFIXES_STORAGE_KEY,
  SESSION_MINIMIZED_STORAGE_KEY,
  SESSION_RECENT_COLLAPSED_STORAGE_KEY,
  SESSION_RECENT_INTERACTIONS_STORAGE_KEY,
  SESSION_RECENT_MINIMIZED_STORAGE_KEY,
  SESSION_SEARCH_COLLAPSED_STORAGE_KEY,
  SESSION_SECTION_COLLAPSED_STORAGE_KEY,
  SESSION_SECTION_MINIMIZED_STORAGE_KEY,
  SESSION_VISIBILITY_STORAGE_KEY,
  groupSessionsByPrefix,
  loadCollapsedSessionsDrawerOpen,
  loadExpandedSessionFolders,
  isSessionVisible,
  loadHiddenSessionPrefixes,
  loadMinimizedSessionFolders,
  loadMinimizedSessions,
  loadRecentSectionCollapsed,
  loadRecentSectionMinimized,
  loadRecentSessions,
  loadSessionFolderPrefixes,
  loadSessionSearchCollapsed,
  loadSessionsSectionCollapsed,
  loadSessionsSectionMinimized,
  matchesSessionRule,
  normalizeSessionPrefixes,
  parseSessionPrefixInput,
  partitionSessionsByPrefix,
  recordRecentSession,
  renameRecentSession,
  saveCollapsedSessionsDrawerOpen,
  saveExpandedSessionFolders,
  saveHiddenSessionPrefixes,
  saveMinimizedSessionFolders,
  saveMinimizedSessions,
  saveRecentSectionCollapsed,
  saveRecentSectionMinimized,
  saveRecentSessions,
  saveSessionFolderPrefixes,
  saveSessionSearchCollapsed,
  saveSessionsSectionCollapsed,
  saveSessionsSectionMinimized,
  selectRecentSessions,
  setSessionFolderExpanded,
  setSessionFolderMinimized,
  setSessionMinimized,
} from '../public/session-visibility.js';

const appHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const remoteHtml = fs.readFileSync(new URL('../public/remote.html', import.meta.url), 'utf8');
const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const remoteJs = fs.readFileSync(new URL('../public/remote.js', import.meta.url), 'utf8');
const appCss = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const remoteCss = fs.readFileSync(new URL('../public/remote.css', import.meta.url), 'utf8');

function memoryStorage(entries = {}) {
  const values = new Map(Object.entries(entries));
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
}

test('session prefix rules are trimmed, deduplicated and matched literally', () => {
  assert.deepEqual(normalizeSessionPrefixes([' tmp-', 'tmp-', '', 'Skills', null]), ['tmp-', 'Skills']);
  assert.deepEqual(parseSessionPrefixInput('tmp-\r\n\nSkills\ntmp-'), ['tmp-', 'Skills']);
  assert.equal(isSessionVisible('tmp-agent-1', ['tmp-']), false);
  assert.equal(isSessionVisible('TMP-agent-1', ['tmp-']), true);
  assert.equal(isSessionVisible('my-tmp-agent', ['tmp-']), true);
});

test('session prefix rules persist only in the supplied browser storage', () => {
  const storage = memoryStorage();
  assert.deepEqual(saveHiddenSessionPrefixes(storage, ['tmp-', 'archive-']), ['tmp-', 'archive-']);
  assert.deepEqual(loadHiddenSessionPrefixes(storage), ['tmp-', 'archive-']);

  saveHiddenSessionPrefixes(storage, []);
  assert.equal(storage.getItem(SESSION_VISIBILITY_STORAGE_KEY), null);
  assert.deepEqual(loadHiddenSessionPrefixes(storage), []);

  const corrupt = memoryStorage({ [SESSION_VISIBILITY_STORAGE_KEY]: '{broken' });
  assert.deepEqual(loadHiddenSessionPrefixes(corrupt), []);
});

test('normal sessions and remote tmux threads use the same prefix partition', () => {
  const sessions = [{ name: 'codeck' }, { name: 'tmp-debug' }, { name: 'skills' }];
  assert.deepEqual(partitionSessionsByPrefix(sessions, ['tmp-']), {
    visible: [sessions[0], sessions[2]],
    hidden: [sessions[1]],
  });

  const threads = [
    { id: 'one', tmux: { name: 'archive-old' } },
    { id: 'two', tmux: { name: 'research' } },
  ];
  assert.deepEqual(partitionSessionsByPrefix(threads, ['archive-'], (thread) => thread.tmux?.name), {
    visible: [threads[1]],
    hidden: [threads[0]],
  });
});

test('sessions use the longest matching folder prefix and preserve first-folder order', () => {
  const sessions = [
    { name: 'work-ui' },
    { name: 'work-api-auth' },
    { name: 'skills' },
    { name: 'work-docs' },
  ];
  assert.deepEqual(groupSessionsByPrefix(sessions, ['work-', 'work-api-']), [
    { type: 'folder', prefix: 'work-', items: [sessions[0], sessions[3]] },
    { type: 'folder', prefix: 'work-api-', items: [sessions[1]] },
    { type: 'session', item: sessions[2] },
  ]);

  const threads = [
    { id: 'one', tmux: { name: 'client-web' } },
    { id: 'two', tmux: { name: 'research' } },
  ];
  assert.deepEqual(groupSessionsByPrefix(threads, ['client-'], (thread) => thread.tmux?.name), [
    { type: 'folder', prefix: 'client-', items: [threads[0]] },
    { type: 'session', item: threads[1] },
  ]);
});

test('session folders are listed before ungrouped sessions', () => {
  const sessions = [
    { name: 'skills' },
    { name: 'work-ui' },
    { name: 'research' },
    { name: 'client-web' },
  ];

  assert.deepEqual(groupSessionsByPrefix(sessions, ['work-', 'client-']), [
    { type: 'folder', prefix: 'work-', items: [sessions[1]] },
    { type: 'folder', prefix: 'client-', items: [sessions[3]] },
    { type: 'session', item: sessions[0] },
    { type: 'session', item: sessions[2] },
  ]);
});

test('folder prefixes and expanded folders persist only in browser storage', () => {
  const storage = memoryStorage();
  assert.deepEqual(saveSessionFolderPrefixes(storage, ['work-', 'client-']), ['work-', 'client-']);
  assert.deepEqual(loadSessionFolderPrefixes(storage), ['work-', 'client-']);

  let expanded = setSessionFolderExpanded([], 'work-', true);
  assert.deepEqual(expanded, ['work-']);
  expanded = setSessionFolderExpanded(expanded, 'client-', true);
  expanded = setSessionFolderExpanded(expanded, 'work-', false);
  assert.deepEqual(expanded, ['client-']);
  assert.deepEqual(saveExpandedSessionFolders(storage, expanded), ['client-']);
  assert.deepEqual(loadExpandedSessionFolders(storage), ['client-']);

  saveSessionFolderPrefixes(storage, []);
  saveExpandedSessionFolders(storage, []);
  assert.equal(storage.getItem(SESSION_FOLDER_PREFIXES_STORAGE_KEY), null);
  assert.equal(storage.getItem(SESSION_FOLDER_EXPANSION_STORAGE_KEY), null);
});

test('wildcard rules support * and ? with literal escaping, Unicode safety and linear time', () => {
  // Plain prefix compatibility (no wildcards)
  assert.equal(matchesSessionRule('project-api', 'project-'), true);
  assert.equal(matchesSessionRule('my-project-api', 'project-'), false);
  assert.equal(matchesSessionRule('', '*'), false);
  assert.equal(matchesSessionRule('abc', '  '), false);

  // * wildcard (0 or more chars, anchored full-string)
  assert.equal(matchesSessionRule('api-prod', '*-prod'), true);
  assert.equal(matchesSessionRule('-prod', '*-prod'), true);
  assert.equal(matchesSessionRule('api-prod-2', '*-prod'), false);
  assert.equal(matchesSessionRule('my-invest-lead', '*invest*'), true);
  assert.equal(matchesSessionRule('invest', '*invest*'), true);
  assert.equal(matchesSessionRule('work-ui', 'work-*'), true);
  assert.equal(matchesSessionRule('a-mid-b-tail-c', 'a*b*c'), true);
  assert.equal(matchesSessionRule('a-mid-b-tail-d', 'a*b*c'), false);
  assert.equal(matchesSessionRule('anything', '*'), true);
  assert.equal(matchesSessionRule('work-api', 'work-**'), true);

  // ? wildcard (single Unicode character)
  assert.equal(matchesSessionRule('agent-1234', 'agent-????'), true);
  assert.equal(matchesSessionRule('agent-123', 'agent-????'), false);
  assert.equal(matchesSessionRule('agent-12345', 'agent-????'), false);
  assert.equal(matchesSessionRule('研究-1', '研究-?'), true);
  assert.equal(matchesSessionRule('🚀-1', '?-1'), true);

  // Case sensitivity
  assert.equal(matchesSessionRule('API-PROD', '*-prod'), false);
  assert.equal(matchesSessionRule('API-PROD', '*-PROD'), true);

  // Regex metacharacters remain literal
  assert.equal(matchesSessionRule('v1.2[prod]+(a)', 'v1.2[*]+(a)'), true);
  assert.equal(matchesSessionRule('v1X2[prod]+(a)', 'v1.2[*]+(a)'), false);
  assert.equal(matchesSessionRule('^foo$bar\\baz', '^foo*\\baz'), true);

  // ReDoS-free pathological backtracking input completes rapidly
  const start = performance.now();
  assert.equal(matchesSessionRule(`${'a'.repeat(500)}x`, '*a*a*a*a*a*a*b'), false);
  assert.ok(performance.now() - start < 100);
});

test('wildcard rules work for hiding and folder grouping with deterministic specificity', () => {
  const sessions = [
    { name: 'work-ui' },
    { name: 'work-api-prod' },
    { name: 'quant-prod' },
    { name: 'agent-1024' },
    { name: 'agent-v2' },
    { name: 'tmp-1' },
    { name: 'tmp-12' },
    { name: 'misc' },
  ];

  // Hiding with mixed plain prefix + glob wildcards
  const partitioned = partitionSessionsByPrefix(sessions, ['tmp-?', '*-unused']);
  assert.deepEqual(partitioned.hidden.map((s) => s.name), ['tmp-1']);
  assert.equal(partitioned.visible.some((s) => s.name === 'tmp-12'), true);

  // Specificity:
  // - `work-api-*` (9 literals) beats `work-` (5 literals) and `*-prod` (5 literals)
  // - `work-` (5 literals, non-wildcard) beats `work-*` (5 literals, wildcard)
  // - `agent-????` (6 literals, 0 stars) beats `agent-*` (6 literals, 1 star)
  // - `*-prod` (5 literals) beats `*` (0 literals)
  const grouped = groupSessionsByPrefix(
    partitioned.visible,
    ['*', 'work-*', 'work-', '*-prod', 'work-api-*', 'agent-*', 'agent-????'],
  );
  assert.deepEqual(
    grouped.map((entry) => [entry.prefix, entry.items.map((item) => item.name)]),
    [
      ['work-', ['work-ui']],
      ['work-api-*', ['work-api-prod']],
      ['*-prod', ['quant-prod']],
      ['agent-????', ['agent-1024']],
      ['agent-*', ['agent-v2']],
      ['*', ['tmp-12', 'misc']],
    ],
  );

  // Equal-specificity rules fall back to user-declared order
  assert.deepEqual(
    groupSessionsByPrefix([{ name: 'ab' }], ['a*', '*b']).map((entry) => entry.prefix),
    ['a*'],
  );
  assert.deepEqual(
    groupSessionsByPrefix([{ name: 'ab' }], ['*b', 'a*']).map((entry) => entry.prefix),
    ['*b'],
  );

  // Remote tmux threads also support wildcard folder grouping and hiding
  const threads = [
    { id: '1', tmux: { name: 'invest-us' } },
    { id: '2', tmux: { name: 'my-invest-hk' } },
    { id: '3', tmux: { name: 'debug-test' } },
    { id: '4', tmux: { name: 'codeck' } },
  ];
  const { visible: visibleThreads, hidden: hiddenThreads } = partitionSessionsByPrefix(
    threads,
    ['*-test'],
    (thread) => thread.tmux?.name,
  );
  assert.deepEqual(hiddenThreads.map((t) => t.id), ['3']);
  assert.deepEqual(
    groupSessionsByPrefix(visibleThreads, ['*invest*'], (thread) => thread.tmux?.name),
    [
      { type: 'folder', prefix: '*invest*', items: [threads[0], threads[1]] },
      { type: 'session', item: threads[3] },
    ],
  );
});

test('both sidebars expose accessible browser-local visibility and folder controls', () => {
  for (const html of [appHtml, remoteHtml]) {
    assert.match(html, /id="sidebarScroll"/);
    assert.match(html, /id="sessionsSection"/);
    assert.match(html, /id="sessionsToggle"/);
    assert.match(html, /id="sessionsCollapseBtn"/);
    assert.match(html, /id="collapsedSessionsHost"[^>]*hidden/);
    assert.match(html, /<h1 class="visually-hidden">运行中的会话<\/h1>/);
    assert.match(html, /id="sessionSearchToggle"[^>]*aria-controls="sessionSearchBox"/);
    assert.match(html, /id="sessionSearchCollapseButton"[^>]*aria-label="收起搜索框"/);
    assert.match(html, /codeck-session-search-collapsed-v1/);
    assert.match(html, /id="sessionVisibilityButton"[^>]*aria-haspopup="dialog"[^>]*aria-controls="sessionVisibilityDialog"/);
    assert.match(html, /id="sessionVisibilityDialog"[^>]*aria-labelledby="sessionVisibilityTitle"/);
    assert.match(html, /<label for="folderSessionPrefixesInput">折叠为文件夹的 session 前缀<\/label>/);
    assert.match(html, /id="folderSessionPrefixesInput"[^>]*autocomplete="off"/);
    assert.match(html, /<label for="hiddenSessionPrefixesInput">隐藏的 session 前缀<\/label>/);
    assert.match(html, /<code>\*<\/code>[^<]*<code>\?<\/code>/);
    assert.match(html, /id="sessionVisibilitySummary"[^>]*role="status"[^>]*aria-live="polite"/);
    assert.match(html, /id="showAllSessionsButton"[^>]*type="button"/);
  }
  for (const source of [appJs, remoteJs]) {
    assert.match(source, /loadHiddenSessionPrefixes/);
    assert.match(source, /loadSessionFolderPrefixes/);
    assert.match(source, /loadExpandedSessionFolders/);
    assert.match(source, /loadMinimizedSessionFolders/);
    assert.match(source, /loadMinimizedSessions/);
    assert.match(source, /loadCollapsedSessionsDrawerOpen/);
    assert.match(source, /saveCollapsedSessionsDrawerOpen/);
    assert.match(source, /loadSessionSearchCollapsed/);
    assert.match(source, /saveSessionSearchCollapsed/);
    assert.match(source, /SESSION_SEARCH_COLLAPSED_STORAGE_KEY/);
    assert.match(source, /SESSION_COLLAPSED_DRAWER_OPEN_STORAGE_KEY/);
    assert.match(source, /partitionSessionsByPrefix/);
    assert.match(source, /groupSessionsByPrefix/);
    assert.match(source, /setSessionFolderExpanded/);
    assert.match(source, /setSessionFolderMinimized/);
    assert.match(source, /setSessionMinimized/);
    assert.match(source, /SESSION_FOLDER_PREFIXES_STORAGE_KEY/);
    assert.match(source, /SESSION_FOLDER_EXPANSION_STORAGE_KEY/);
    assert.match(source, /SESSION_FOLDER_MINIMIZED_STORAGE_KEY/);
    assert.match(source, /SESSION_MINIMIZED_STORAGE_KEY/);
    assert.match(source, /session-collapsed-drawer/);
    assert.match(source, /session-station-dock/);
    assert.match(source, /session-folder-dock/);
    assert.match(source, /session-item-dock/);
    assert.match(source, /data-restore-all-collapsed|restoreAllCollapsed/);
    assert.match(source, /data-switch-collapsed-session|switchCollapsedSession/);
    assert.match(source, /openCollapsedNav/);
    assert.match(source, /openCollapsedBot/);
    assert.match(source, /restoreAllCollapsedStation/);
    assert.match(source, /loadSessionsSectionCollapsed/);
    assert.match(source, /loadSessionsSectionMinimized/);
    assert.match(source, /collapsedSessionsHost/);
    assert.match(source, /Folded/);
  }
  assert.match(appJs, /renderCollapsedHost\(searching \? '' : minimizedSessionsDrawerHtml\(minimizedFolders, minimizedLooseSessions, \{[\s\S]*station: stationCollapsed/s);
  assert.match(remoteJs, /renderCollapsedHost\(hasCollapsedDrawer \? minimizedThreadsDrawer\(minimizedFolders, minimizedLooseThreads, \{ station: drawerStation, recentSummary: foldedRecent, sessionsSummary: foldedSessions \}\) : null\)/);
  for (const css of [appCss, remoteCss]) {
    assert.match(css, /\.session-collapsed-host\s*\{/);
    assert.match(css, /\.sidebar-heading-actions\s*\{[^}]*display:\s*flex/s);
    assert.match(css, /\.session-visibility-button\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px/s);
    assert.match(css, /\.session-prefix-input\s*\{[^}]*font-size:\s*16px/s);
    assert.match(css, /\.session-folder-summary\s*\{[^}]*min-height:\s*44px/s);
    assert.match(css, /\.session-folder-children\s*\{[^}]*border-left:/s);
    assert.match(css, /\.session-folder-collapse\s*\{/);
    assert.match(css, /\.session-collapsed-drawer\s*\{/);
    assert.match(css, /\.session-collapsed-summary\s*\{/);
    assert.match(css, /\.session-collapsed-restore-all\s*\{/);
    assert.match(css, /\.session-collapsed-restore\s*\{/);
    assert.match(css, /\.session-folder-chip\s*\{/);
    assert.match(css, /\.session-collapse\s*\{/);
    assert.match(css, /\.session-item-dock\s*\{/);
    assert.match(css, /\.session-item-chip\s*\{/);
  }

  const storage = memoryStorage();
  const min1 = saveMinimizedSessionFolders(storage, setSessionFolderMinimized([], 'work-', true));
  assert.deepEqual(min1, ['work-']);
  assert.deepEqual(loadMinimizedSessionFolders(storage), ['work-']);
  const min2 = saveMinimizedSessionFolders(storage, setSessionFolderMinimized(min1, 'work-', false));
  assert.deepEqual(min2, []);
  assert.equal(storage.getItem(SESSION_FOLDER_MINIMIZED_STORAGE_KEY), null);

  const s1 = saveMinimizedSessions(storage, setSessionMinimized([], 'research', true));
  assert.deepEqual(s1, ['research']);
  assert.deepEqual(loadMinimizedSessions(storage), ['research']);
  const s2 = saveMinimizedSessions(storage, setSessionMinimized(s1, 'codeck', true));
  assert.deepEqual(s2, ['research', 'codeck']);
  const s3 = saveMinimizedSessions(storage, setSessionMinimized(s2, 'research', false));
  assert.deepEqual(s3, ['codeck']);
  assert.deepEqual(loadMinimizedSessions(storage), ['codeck']);
  const s4 = saveMinimizedSessions(storage, setSessionMinimized(s3, 'codeck', false));
  assert.deepEqual(s4, []);
  assert.equal(storage.getItem(SESSION_MINIMIZED_STORAGE_KEY), null);

  assert.equal(loadCollapsedSessionsDrawerOpen(storage), false);
  assert.equal(saveCollapsedSessionsDrawerOpen(storage, true), true);
  assert.equal(storage.getItem(SESSION_COLLAPSED_DRAWER_OPEN_STORAGE_KEY), '1');
  assert.equal(loadCollapsedSessionsDrawerOpen(storage), true);
  assert.equal(saveCollapsedSessionsDrawerOpen(storage, false), false);
  assert.equal(storage.getItem(SESSION_COLLAPSED_DRAWER_OPEN_STORAGE_KEY), null);

  assert.equal(loadSessionsSectionCollapsed(storage), false);
  assert.equal(saveSessionsSectionCollapsed(storage, true), true);
  assert.equal(storage.getItem(SESSION_SECTION_COLLAPSED_STORAGE_KEY), '1');
  assert.equal(loadSessionsSectionCollapsed(storage), true);
  assert.equal(saveSessionsSectionCollapsed(storage, false), false);
  assert.equal(storage.getItem(SESSION_SECTION_COLLAPSED_STORAGE_KEY), null);

  assert.equal(loadSessionsSectionMinimized(storage), false);
  assert.equal(saveSessionsSectionMinimized(storage, true), true);
  assert.equal(storage.getItem(SESSION_SECTION_MINIMIZED_STORAGE_KEY), '1');
  assert.equal(loadSessionsSectionMinimized(storage), true);
  assert.equal(saveSessionsSectionMinimized(storage, false), false);
  assert.equal(storage.getItem(SESSION_SECTION_MINIMIZED_STORAGE_KEY), null);

  assert.equal(loadSessionSearchCollapsed(storage), false);
  assert.equal(saveSessionSearchCollapsed(storage, true), true);
  assert.equal(storage.getItem(SESSION_SEARCH_COLLAPSED_STORAGE_KEY), '1');
  assert.equal(loadSessionSearchCollapsed(storage), true);
  assert.equal(saveSessionSearchCollapsed(storage, false), false);
  assert.equal(storage.getItem(SESSION_SEARCH_COLLAPSED_STORAGE_KEY), null);
});

test('Recent sidebar section ranks by local MRU + server interactionAt, caps at 5, and wires both Terminal & Remote', () => {
  const storage = memoryStorage();
  assert.equal(DEFAULT_RECENT_SESSIONS_LIMIT, 5);
  assert.deepEqual(loadRecentSessions(storage), []);

  let rec = saveRecentSessions(storage, recordRecentSession([], 'alpha', 1_000));
  rec = saveRecentSessions(storage, recordRecentSession(rec, 'beta', 2_000));
  rec = saveRecentSessions(storage, recordRecentSession(rec, 'alpha', 3_000));
  assert.deepEqual(rec, [{ name: 'alpha', at: 3_000 }, { name: 'beta', at: 2_000 }]);
  assert.deepEqual(loadRecentSessions(storage), rec);

  rec = saveRecentSessions(storage, renameRecentSession(rec, 'alpha', 'alpha-v2'));
  assert.deepEqual(rec, [{ name: 'alpha-v2', at: 3_000 }, { name: 'beta', at: 2_000 }]);

  const liveSessions = [
    { name: 'alpha-v2', createdAt: 100, interactionAt: 500 },
    { name: 'beta', createdAt: 200, interactionAt: 500 },
    { name: 'phone-active', createdAt: 300, interactionAt: 4_000 },
    { name: 'gamma', createdAt: 400, interactionAt: 1_500 },
    { name: 'delta', createdAt: 500, interactionAt: 1_200 },
    { name: 'epsilon', createdAt: 600, interactionAt: 800 },
  ];
  const top5 = selectRecentSessions(liveSessions, rec, { limit: 5 });
  assert.deepEqual(
    top5.map((entry) => entry.name),
    ['phone-active', 'alpha-v2', 'beta', 'gamma', 'delta'],
    'merges cross-device server interactionAt with local MRU and caps at 5',
  );

  // Dead sessions recorded in storage are filtered out automatically
  const withDead = recordRecentSession(rec, 'deleted-session', 9_999);
  assert.equal(selectRecentSessions(liveSessions, withDead, { limit: 5 }).some((e) => e.name === 'deleted-session'), false);

  assert.equal(loadRecentSectionCollapsed(storage), false);
  assert.equal(saveRecentSectionCollapsed(storage, true), true);
  assert.equal(storage.getItem(SESSION_RECENT_COLLAPSED_STORAGE_KEY), '1');
  assert.equal(loadRecentSectionCollapsed(storage), true);
  assert.equal(saveRecentSectionCollapsed(storage, false), false);
  assert.equal(storage.getItem(SESSION_RECENT_COLLAPSED_STORAGE_KEY), null);

  assert.equal(loadRecentSectionMinimized(storage), false);
  assert.equal(saveRecentSectionMinimized(storage, true), true);
  assert.equal(storage.getItem(SESSION_RECENT_MINIMIZED_STORAGE_KEY), '1');
  assert.equal(loadRecentSectionMinimized(storage), true);
  assert.equal(saveRecentSectionMinimized(storage, false), false);
  assert.equal(storage.getItem(SESSION_RECENT_MINIMIZED_STORAGE_KEY), null);

  for (const html of [appHtml, remoteHtml]) {
    assert.match(html, /id="recentSessionsSection"/);
    assert.match(html, /id="recentToggle"/);
    assert.match(html, /id="recentSessionList"/);
    assert.match(html, /id="recentCollapseBtn"/);
    assert.ok(html.indexOf('id="recentSessionsSection"') < html.indexOf('id="sessionsSection"'), 'Recent sits right above Sessions');
  }
  for (const source of [appJs, remoteJs]) {
    assert.match(source, /SESSION_RECENT_INTERACTIONS_STORAGE_KEY/);
    assert.match(source, /selectRecentSessions/);
    assert.match(source, /recordRecentSessionInteraction/);
    assert.match(source, /data-restore-recent-section|restoreRecentSection/);
    assert.match(source, /recentRenderDeferred/);
  }
  const wsCss = fs.readFileSync(new URL('../public/workstation.css', import.meta.url), 'utf8');
  assert.match(wsCss, /\.station-recent-section/);
  assert.match(wsCss, /\.recent-session-list\s*\{/);
  assert.match(wsCss, /\.recent-session-row\s*\{/);
});
