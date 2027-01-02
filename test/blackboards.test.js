import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createBlackboardStore, mountBlackboardRoutes } from '../src/blackboards.js';
import { createPageStore } from '../src/published-pages.js';
import { createControlPlane } from '../src/control-plane.js';
import { AlwaysOnStore } from '../src/always-on-store.js';
import { handoffSession } from '../src/session-handoff.js';
import { formatClientResult, runCodeck } from '../src/codeck-client.js';
import { formatHandoffStatusMessage, normalizeHandoffRequest } from '../public/session-client-core.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

test('Project Blackboard supports zero-copy mounting, strict containment, Markdown/TSV rendering, llms.txt, sidecar notes, and cold-start adversarial review', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-bb-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const projectDir = path.join(root, 'demo-proj');
  const outsideDir = path.join(root, 'outside-secret');
  await fs.mkdir(path.join(projectDir, 'docs', 'img'), { recursive: true });
  await fs.mkdir(path.join(projectDir, 'journal'), { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });

  await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE');
  await fs.writeFile(path.join(projectDir, 'AGENTS.md'), '# Demo Constitution\n\nRule 1: Always verify before merging.\n');
  await fs.writeFile(path.join(projectDir, 'docs', 'img', 'diagram.png'), TINY_PNG);
  await fs.writeFile(
    path.join(projectDir, 'docs', 'adr-001.md'),
    '# ADR-001: Blackboard Pattern\n\n## 背景\n外置文档黑板。\n\n## 图示\n![架构图](img/diagram.png)\n\n## 结论\n零拷贝直读。\n',
  );
  await fs.writeFile(
    path.join(projectDir, 'journal', 'metrics.tsv'),
    'date\tmetric\tstatus\n2026-12-25\t+12.3%\tPASS\n',
  );
  // Malicious symlink pointing outside project root
  await fs.symlink(path.join(outsideDir, 'secret.txt'), path.join(projectDir, 'docs', 'escape.txt'));

  const reviewPrompts = [];
  const store = createBlackboardStore(path.join(root, 'blackboards.json'), {
    execFn: async (cmd, args) => {
      if (cmd === 'git') return { stdout: '+new line in diff\n', stderr: '' };
      reviewPrompts.push({ cmd, args });
      return {
        stdout: '### 总体裁决：需修订\n- **P1**: 缺少回滚触发条件与压测上限。\n',
        stderr: '',
      };
    },
  });
  const pageStore = createPageStore(path.join(root, 'pages'));

  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountBlackboardRoutes(app, { store, ownerOnly, pageAuth: ownerOnly, pageStore });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = (url, method = 'GET', body, owner = true) => fetch(base + url, {
    method,
    headers: {
      Authorization: owner ? 'Bearer owner' : 'Bearer share',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  // Owner-only enforcement
  assert.equal((await api('/api/blackboards', 'GET', undefined, false)).status, 403);
  assert.equal((await api('/api/blackboards', 'POST', { rootPath: projectDir }, false)).status, 403);

  // Mount project with auto-discovered docPaths (AGENTS.md, docs, journal)
  const createRes = await api('/api/blackboards', 'POST', {
    name: 'Demo Project',
    rootPath: projectDir,
    description: '架构与实验黑板',
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.id, 'bb-demo-project');
  assert.ok(created.docPaths.includes('AGENTS.md'));
  assert.ok(created.docPaths.includes('docs'));
  assert.ok(created.docPaths.includes('journal'));

  // Tree scan categorizes constitution + groups and skips outside symlink
  const treeRes = await (await api(`/api/blackboards/${created.id}`)).json();
  assert.equal(treeRes.constitution.length, 1);
  assert.equal(treeRes.constitution[0].path, 'AGENTS.md');
  assert.equal(treeRes.constitution[0].title, 'Demo Constitution');
  const allPaths = treeRes.files.map((f) => f.path);
  assert.ok(allPaths.includes('docs/adr-001.md'));
  assert.ok(allPaths.includes('journal/metrics.tsv'));
  assert.equal(allPaths.includes('docs/escape.txt'), false, 'symlink escaping rootPath must never appear');

  // Direct traversal & symlink read are strictly blocked
  assert.equal((await api(`/api/blackboards/${created.id}/file?path=../outside-secret/secret.txt`)).status, 400);
  assert.equal((await api(`/api/blackboards/${created.id}/file?path=docs/escape.txt`)).status, 403);

  // Markdown rendering inlines local image & full view applies strict opaque-origin sandbox CSP
  const mdFile = await (await api(`/api/blackboards/${created.id}/file?path=docs/adr-001.md`)).json();
  assert.equal(mdFile.title, 'ADR-001: Blackboard Pattern');
  assert.match(mdFile.html, /data:image\/png;base64,/);

  const viewRes = await api(`/blackboards/${created.id}/view?path=docs/adr-001.md`);
  assert.equal(viewRes.status, 200);
  assert.match(viewRes.headers.get('content-security-policy') || '', /sandbox allow-scripts/);

  // TSV table rendering works cleanly
  const tsvFile = await (await api(`/api/blackboards/${created.id}/file?path=journal/metrics.tsv`)).json();
  assert.match(tsvFile.html, /<table>/);
  assert.match(tsvFile.html, /\+12\.3%/);

  // Sidecar note stored outside user's repo (zero git pollution)
  const noteRes = await api(`/api/blackboards/${created.id}/notes`, 'POST', {
    docPath: 'docs/adr-001.md',
    text: '下一步补齐超时重试约束',
  });
  assert.equal(noteRes.status, 201);
  const savedNote = await noteRes.json();
  const projRootEntries = await fs.readdir(projectDir);
  assert.equal(projRootEntries.includes('.codeck'), false, 'project directory must remain untouched');

  // llms.txt & anchor prompt include constitution, docs, and recent human note
  const llmsRes = await api(`/api/blackboards/${created.id}/llms.txt`);
  assert.equal(llmsRes.status, 200);
  const llmsText = await llmsRes.text();
  assert.match(llmsText, /Demo Constitution/);
  assert.match(llmsText, /ADR-001: Blackboard Pattern/);
  assert.match(llmsText, /下一步补齐超时重试约束/);

  const anchorRes = await (await api(`/api/blackboards/${created.id}/anchor?path=docs/adr-001.md&goal=补齐测试`)).json();
  assert.match(anchorRes.prompt, /项目公共黑板锚点/);
  assert.match(anchorRes.prompt, /AGENTS\.md/);
  assert.match(anchorRes.prompt, /adr-001\.md/);

  // Cold-start adversarial review records review note & optionally publishes a Page
  const reviewRes = await api(`/api/blackboards/${created.id}/review`, 'POST', {
    docPath: 'docs/adr-001.md',
    provider: 'codex',
    focus: '检查边界与过度设计',
    includeDiff: true,
    publishPage: true,
  });
  assert.equal(reviewRes.status, 201);
  const reviewed = await reviewRes.json();
  assert.equal(reviewed.note.kind, 'review');
  assert.match(reviewed.reviewMarkdown, /缺少回滚触发条件/);
  assert.ok(reviewed.page?.id);
  assert.equal(reviewPrompts.length, 1);

  // Delete note
  assert.equal((await api(`/api/blackboards/${created.id}/notes/${savedNote.id}`, 'DELETE')).status, 204);

  // CLI commands work end-to-end
  const reqShim = async (_c, endpoint, method, body) => {
    const res = await api(endpoint, method || 'GET', body);
    if (res.status === 204) return {};
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  };
  const cliList = await runCodeck(['blackboard', 'list'], { url: base }, { request: reqShim });
  assert.match(formatClientResult(cliList), /bb-demo-project\tDemo Project/);
  const cliLlms = await runCodeck(['blackboard', 'llms', created.id], { url: base }, { request: reqShim });
  assert.match(formatClientResult(cliLlms), /Project Blackboard \(llms\.txt\)/);
  const cliTree = await runCodeck(['blackboard', 'tree', created.id], { url: base }, { request: reqShim });
  assert.match(formatClientResult(cliTree), /\[宪法\] AGENTS\.md/);
  const cliDel = await runCodeck(['blackboard', 'remove', created.id], { url: base }, { request: reqShim });
  assert.match(formatClientResult(cliDel), /已移除项目黑板 bb-demo-project/);
});

test('Blackboard-Anchored Handoff injects project blackboard anchor automatically by CWD or explicitly by --blackboard', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-bb-handoff-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const repoDir = path.join(root, 'mimus');
  await fs.mkdir(path.join(repoDir, 'spec'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'AGENTS.md'), '# Mimus Constitution\n');
  await fs.writeFile(path.join(repoDir, 'spec', 'issue-42.md'), '# Issue 42: Wire Protocol\n');

  const blackboards = createBlackboardStore(path.join(root, 'blackboards.json'));
  const bb = await blackboards.create({ name: 'Mimus', rootPath: repoDir });
  await blackboards.addNote(bb.id, { docPath: 'spec/issue-42.md', text: '优先保障协议兼容性' });

  const submitted = [];
  const sessions = [{ name: 'dev', createdAt: 1000, agent: { kind: 'codex', id: 'th-1', cwd: repoDir } }];
  const res = await handoffSession({
    sourceName: 'dev',
    targetName: 'dev-h2',
    client: 'agy',
    blackboardDoc: 'spec/issue-42.md',
  }, {
    listSessions: async () => sessions,
    createSession: async ({ name, client, cwd }) => {
      sessions.push({ name, createdAt: 2000, agent: { kind: client, id: 'th-2', cwd } });
    },
    blackboards,
    submitBrief: async (name, text) => { submitted.push({ name, text }); },
  });

  assert.equal(res.blackboardId, bb.id);
  assert.equal(submitted.length, 1);
  assert.match(submitted[0].text, /项目公共黑板锚点（Mimus/);
  assert.match(submitted[0].text, /AGENTS\.md/);
  assert.match(submitted[0].text, /issue-42\.md/);
  assert.match(submitted[0].text, /优先保障协议兼容性/);
});

test('Docs UI mounts read-only Project Blackboard under Drive cleanly', async () => {
  const [wsJs, wsCss, indexHtml, remoteHtml] = await Promise.all([
    fs.readFile(path.resolve('public/workstation.js'), 'utf8'),
    fs.readFile(path.resolve('public/workstation.css'), 'utf8'),
    fs.readFile(path.resolve('public/index.html'), 'utf8'),
    fs.readFile(path.resolve('public/remote.html'), 'utf8'),
  ]);
  assert.match(wsJs, /async function renderDocsView\(/);
  assert.match(wsJs, /function buildDriveSubnav\(/);
  assert.match(wsJs, /文档库 \(Docs\)/);
  assert.match(wsJs, /只读挂载 · 不改动业务仓库/);
  assert.match(wsJs, /\/api\/blackboards/);
  assert.match(wsJs, /复制 llms\.txt/);
  assert.match(wsJs, /复制交接锚点/);
  assert.match(wsJs, /对抗 Review/);
  assert.match(wsCss, /\.ws-bb-workspace/);
  assert.match(wsCss, /\.ws-drive-subnav/);
  assert.doesNotMatch(indexHtml, /id="docsButton"/);
  assert.doesNotMatch(remoteHtml, /id="docsButton"/);
  assert.match(indexHtml, /id="driveSection"[^>]*hidden/);
  assert.match(remoteHtml, /id="driveSection"[^>]*hidden/);
  assert.match(indexHtml, /id="driveButton"[^>]*hidden[^>]*>[\s\S]*?Drive/);
  assert.match(remoteHtml, /id="driveButton"[^>]*hidden[^>]*>[\s\S]*?Drive/);
  assert.match(indexHtml, /id="drivePreviewToggle"[^>]*aria-controls="stationDrivePreview"/);
  assert.match(remoteHtml, /id="drivePreviewToggle"[^>]*aria-controls="stationDrivePreview"/);
  assert.match(indexHtml, /workstation\.css\?v=54/);
  assert.match(remoteHtml, /workstation\.css\?v=54/);
});

test('Project Blackboard fair quota prevents a huge docs directory from starving sibling journal/plan directories', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-bb-quota-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const repoDir = path.join(root, 'big-repo');
  await fs.mkdir(path.join(repoDir, 'docs'), { recursive: true });
  await fs.mkdir(path.join(repoDir, 'journal'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'RESEARCH.md'), '# Research Constitution\n');
  await fs.writeFile(path.join(repoDir, 'journal', 'research_log.tsv'), 'ts\tstrategy\n2026\tsota\n');
  // Create 620 docs files (exceeds 600 cap)
  await Promise.all(Array.from({ length: 620 }, (_, i) => (
    fs.writeFile(path.join(repoDir, 'docs', `doc-${String(i).padStart(4, '0')}.md`), `# Doc ${i}\n`)
  )));

  const store = createBlackboardStore(path.join(root, 'blackboards.json'));
  const bb = await store.create({ name: 'Big Repo', rootPath: repoDir });
  const tree = await store.tree(bb.id);

  assert.equal(tree.stats.truncated, true);
  assert.ok(tree.constitution.some((f) => f.path === 'RESEARCH.md'));
  assert.ok(tree.files.some((f) => f.path === 'journal/research_log.tsv'), 'sibling journal/ must never be starved by huge docs/');
});

test('Blackboard dispatch-to-session, handoff opt-out (none), control-plane summary, Handoff UI helpers, and DB history pruner', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-bb-dispatch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const repoDir = path.join(root, 'repo');
  await fs.mkdir(path.join(repoDir, 'docs'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'AGENTS.md'), '# Repo Constitution\n');
  await fs.writeFile(path.join(repoDir, 'docs', 'spec.md'), '# Feature Spec\n');

  const store = createBlackboardStore(path.join(root, 'blackboards.json'));
  const bb = await store.create({ name: 'Repo', rootPath: repoDir });
  const reviewNote = await store.addNote(bb.id, {
    docPath: 'docs/spec.md',
    kind: 'review',
    provider: 'codex',
    text: 'P1: 缺少异常重试上限定义',
  });

  const sent = [];
  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountBlackboardRoutes(app, {
    store,
    ownerOnly,
    resolveTarget: async (name) => ({ tmuxSession: name, provider: 'agy', threadId: 'th-live' }),
    sendToSession: async (target, text, commandId) => {
      sent.push({ target, text, commandId });
      return { submissionStatus: 'submitted' };
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const reqShim = async (_c, endpoint, method = 'GET', body) => {
    const res = await fetch(base + endpoint, {
      method,
      headers: {
        Authorization: 'Bearer owner',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = res.status === 204 ? {} : await res.json();
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  };

  // CLI blackboard dispatch delivers anchored prompt + review note to target live session
  const dispatched = await runCodeck(
    ['blackboard', 'dispatch', bb.id, '--session', 'codeck', '--note-id', reviewNote.id, '--text', '请按审稿意见补齐重试上限'],
    { url: base },
    { request: reqShim },
  );
  assert.equal(dispatched.dispatched, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].target.tmuxSession, 'codeck');
  assert.match(sent[0].text, /AGENTS\.md/);
  assert.match(sent[0].text, /缺少异常重试上限定义/);
  assert.match(sent[0].text, /请按审稿意见补齐重试上限/);
  assert.match(formatClientResult(dispatched), /已派发黑板 bb-repo \(docs\/spec\.md\) → 会话 codeck/);

  // Control plane exposes blackboards summary
  const cp = createControlPlane({ blackboardStore: store });
  const snap = await cp.snapshot();
  assert.equal(snap.blackboards.total, 1);
  assert.equal(snap.blackboards.totalNotes, 1);

  // Handoff explicit opt-out ("none") skips auto CWD blackboard anchoring
  const handoffBriefs = [];
  const sessions = [{ name: 'dev', createdAt: 1000, agent: { kind: 'codex', id: 'th-1', cwd: repoDir } }];
  const optedOut = await handoffSession({
    sourceName: 'dev',
    targetName: 'dev-clean',
    client: 'agy',
    blackboard: 'none',
  }, {
    listSessions: async () => sessions,
    createSession: async ({ name, client, cwd }) => {
      sessions.push({ name, createdAt: 2000, agent: { kind: client, id: 'th-2', cwd } });
    },
    blackboards: store,
    submitBrief: async (_n, text) => { handoffBriefs.push(text); },
  });
  assert.equal(optedOut.blackboardId, null);
  assert.doesNotMatch(handoffBriefs[0], /项目公共黑板锚点/);

  // Client handoff payload & message helpers include blackboard fields cleanly
  assert.deepEqual(
    normalizeHandoffRequest({ sourceProvider: 'agy', targetProvider: 'codex', blackboard: 'bb-py', blackboardDoc: 'RESEARCH.md' }),
    { client: 'codex', blackboard: 'bb-py', blackboardDoc: 'RESEARCH.md', crossProvider: true },
  );
  assert.deepEqual(
    normalizeHandoffRequest({ blackboard: 'none', blackboardDoc: 'ignored.md' }),
    { blackboard: 'none' },
  );
  assert.match(
    formatHandoffStatusMessage({ session: 'dev', sourceProvider: 'agy', realizedProvider: 'codex', copiedWorkfiles: 2, blackboardId: 'bb-py', briefSent: true }, 'dev'),
    /锚定黑板 bb-py/,
  );

  // AlwaysOnStore.pruneHistory deletes old terminal events/timer_checks while preserving active/recent/pending rows
  const alwaysOn = new AlwaysOnStore(path.join(root, 'super-agent.db'));
  t.after(() => alwaysOn.close());
  const now = Date.parse('2026-12-25T12:00:00Z');
  const oldTs = now - 30 * 86_400_000;
  const freshTs = now - 2 * 86_400_000;

  // Insert 60 old skipped timer_checks + done events (must be pruned down to keepLatest=50)
  for (let i = 0; i < 60; i += 1) {
    const evId = `ev-old-${i}`;
    alwaysOn.db.prepare(
      "INSERT INTO events (id, scope_key, source, payload_json, status, created_at, updated_at) VALUES (?, 's', 'timer', '{}', 'done', ?, ?)",
    ).run(evId, oldTs + i, oldTs + i);
    alwaysOn.db.prepare(
      "INSERT INTO timer_checks (timer_id, occurrence, due_at, checked_at, status, event_id, dispatch_status) VALUES ('t1', ?, ?, ?, 'enqueued', ?, 'skipped')",
    ).run(`occ-old-${i}`, oldTs + i, oldTs + i, evId);
  }
  // Insert 1 old pending event + 1 old launched timer_check + 1 fresh skipped check (ALL MUST SURVIVE!)
  alwaysOn.db.prepare(
    "INSERT INTO events (id, scope_key, source, payload_json, status, created_at, updated_at) VALUES ('ev-pending', 's', 'timer', '{}', 'pending', ?, ?)",
  ).run(oldTs, oldTs);
  alwaysOn.db.prepare(
    "INSERT INTO events (id, scope_key, source, payload_json, status, created_at, updated_at) VALUES ('ev-launched', 's', 'timer', '{}', 'done', ?, ?)",
  ).run(oldTs, oldTs);
  alwaysOn.db.prepare(
    "INSERT INTO timer_checks (timer_id, occurrence, due_at, checked_at, status, event_id, dispatch_status) VALUES ('t1', 'occ-launched', ?, ?, 'enqueued', 'ev-launched', 'launched')",
  ).run(oldTs, oldTs);
  alwaysOn.db.prepare(
    "INSERT INTO timer_checks (timer_id, occurrence, due_at, checked_at, status, event_id, dispatch_status) VALUES ('t1', 'occ-fresh', ?, ?, 'enqueued', NULL, 'skipped')",
  ).run(freshTs, freshTs);

  // Insert old NULL dispatch_status (skipped + enqueued->done), confirmed, submitted, and task-bound launched rows (MUST be pruned)
  alwaysOn.db.prepare(
    "INSERT INTO events (id, scope_key, source, payload_json, status, created_at, updated_at) VALUES ('ev-null-done', 's', 'timer', '{}', 'done', ?, ?)",
  ).run(oldTs - 10, oldTs - 10);
  alwaysOn.db.prepare(
    "INSERT INTO timer_checks (timer_id, occurrence, due_at, checked_at, status, event_id, dispatch_status) VALUES ('t1', 'occ-null-skip', ?, ?, 'skipped', NULL, NULL)",
  ).run(oldTs - 12, oldTs - 12);
  alwaysOn.db.prepare(
    "INSERT INTO timer_checks (timer_id, occurrence, due_at, checked_at, status, event_id, dispatch_status) VALUES ('t1', 'occ-null-done', ?, ?, 'enqueued', 'ev-null-done', NULL)",
  ).run(oldTs - 11, oldTs - 11);
  alwaysOn.db.prepare(
    "INSERT INTO timer_checks (timer_id, occurrence, due_at, checked_at, status, event_id, dispatch_status) VALUES ('t1', 'occ-confirmed', ?, ?, 'enqueued', NULL, 'confirmed')",
  ).run(oldTs - 9, oldTs - 9);
  alwaysOn.db.prepare(
    "INSERT INTO timer_checks (timer_id, occurrence, due_at, checked_at, status, event_id, dispatch_status, task_id) VALUES ('t1', 'occ-launched-bound', ?, ?, 'enqueued', NULL, 'launched', 'task-1')",
  ).run(oldTs - 8, oldTs - 8);

  const pruned = alwaysOn.pruneHistory({ maxAgeDays: 14, keepLatest: 50, now });
  assert.ok(pruned.deletedTimerChecks >= 14);
  assert.ok(pruned.deletedEvents >= 11);
  assert.equal(alwaysOn.db.prepare("SELECT 1 FROM timer_checks WHERE occurrence = 'occ-null-skip'").get(), undefined, 'old NULL skipped check must be pruned');
  assert.equal(alwaysOn.db.prepare("SELECT 1 FROM timer_checks WHERE occurrence = 'occ-null-done'").get(), undefined, 'old NULL check with done event must be pruned');
  assert.equal(alwaysOn.db.prepare("SELECT 1 FROM events WHERE id = 'ev-null-done'").get(), undefined, 'event unpinned by pruned NULL check must be pruned');
  assert.equal(alwaysOn.db.prepare("SELECT 1 FROM timer_checks WHERE occurrence = 'occ-confirmed'").get(), undefined, 'old confirmed check must be pruned');
  assert.equal(alwaysOn.db.prepare("SELECT 1 FROM timer_checks WHERE occurrence = 'occ-launched-bound'").get(), undefined, 'old task-bound launched check must be pruned');
  assert.ok(alwaysOn.db.prepare("SELECT 1 FROM events WHERE id = 'ev-pending'").get(), 'pending event must survive');
  assert.ok(alwaysOn.db.prepare("SELECT 1 FROM events WHERE id = 'ev-launched'").get(), 'event referenced by remaining unbound launched timer_check must survive');
  assert.ok(alwaysOn.db.prepare("SELECT 1 FROM timer_checks WHERE occurrence = 'occ-launched'").get(), 'unbound launched timer_check must survive');
  assert.ok(alwaysOn.db.prepare("SELECT 1 FROM timer_checks WHERE occurrence = 'occ-fresh'").get(), 'fresh timer_check must survive');

  // UI wiring sanity for Handoff blackboard selector & Blackboard dispatch button
  const [indexHtml, remoteHtml, wsJs] = await Promise.all([
    fs.readFile(path.resolve('public/index.html'), 'utf8'),
    fs.readFile(path.resolve('public/remote.html'), 'utf8'),
    fs.readFile(path.resolve('public/workstation.js'), 'utf8'),
  ]);
  assert.match(indexHtml, /id="handoffBlackboardSelect"/);
  assert.match(remoteHtml, /id="handoffBlackboardSelect"/);
  assert.match(wsJs, /派发到会话/);
  assert.match(wsJs, /\/dispatch/);
  assert.match(wsJs, /打开文档站/);
});

test('Built-in Docs Site enforces 5-layer security (secret blocklist, dual sandbox CSP, anti-CSRF), parses frontmatter weight/status, and supports live watch', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-bb-site-sec-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const repoDir = path.join(root, 'sec-repo');
  await fs.mkdir(path.join(repoDir, 'spec'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'AGENTS.md'), '# Sec Repo Constitution\n');
  // Legitimate docs with frontmatter weight/status/tags + relative link
  await fs.writeFile(
    path.join(repoDir, 'spec', 'b-second.md'),
    '---\ntitle: 第二篇设计\nweight: 20\nstatus: draft\ntags: [api, security]\n---\n# 正文标题\n\n回到 [第一篇](a-first.md)\n',
  );
  await fs.writeFile(
    path.join(repoDir, 'spec', 'a-first.md'),
    '---\ntitle: 第一篇总纲\nweight: 10\nstatus: accepted\ntags:\n  - core\n  - architecture\n---\n# 总纲\n\n<script>window.pwned=1</script>安全说明。\n',
  );
  // Sensitive credential/secret files that MUST be blocked everywhere
  await fs.writeFile(path.join(repoDir, '.env'), 'SECRET_TOKEN=leaked_env_value\n');
  await fs.writeFile(path.join(repoDir, 'spec', '.env.prod'), 'DB_PASS=leaked_prod\n');
  await fs.writeFile(path.join(repoDir, 'spec', 'secrets.json'), '{"api_key":"leaked_json"}\n');
  await fs.writeFile(path.join(repoDir, 'spec', 'api_token.txt'), 'leaked_token_txt\n');
  await fs.writeFile(path.join(repoDir, 'spec', 'server.key'), '-----BEGIN PRIVATE KEY-----\n');
  await fs.writeFile(path.join(repoDir, 'spec', 'credentials.json'), '{"password":"leaked"}\n');

  const store = createBlackboardStore(path.join(root, 'blackboards.json'));
  const bb = await store.create({ name: 'SecRepo', rootPath: repoDir, docPaths: ['AGENTS.md', 'spec'] });

  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  // Simulate cookie-authenticated browser session (no Authorization header) OR Bearer owner token
  const pageAuth = (req, res, next) => {
    if (req.headers.authorization === 'Bearer owner' || req.headers.cookie === 'codeck_web_session=valid') return next();
    return res.status(401).json({ error: 'unauthorized' });
  };
  mountBlackboardRoutes(app, {
    store,
    ownerOnly,
    pageAuth,
    listSessions: async () => [{ name: 'codeck', agent: { kind: 'agy', id: 'th-1', cwd: repoDir } }],
  });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookieHeaders = { Cookie: 'codeck_web_session=valid' };

  // 1. Auth enforced on Docs Site routes
  assert.equal((await fetch(`${base}/blackboards/${bb.id}/`)).status, 401);
  assert.equal((await fetch(`${base}/blackboards/${bb.id}/content?path=AGENTS.md`)).status, 401);

  // 2. Sensitive files never appear in tree, search, or llms.txt, and direct reads return 403
  const tree = await (await fetch(`${base}/blackboards/${bb.id}/data/tree`, { headers: cookieHeaders })).json();
  const paths = tree.files.map((f) => f.path);
  assert.deepEqual(paths, ['AGENTS.md', 'spec/a-first.md', 'spec/b-second.md'], 'weight 10 must sort before weight 20 and all secret files must be excluded');
  const firstMeta = tree.files.find((f) => f.path === 'spec/a-first.md');
  assert.equal(firstMeta.title, '第一篇总纲');
  assert.equal(firstMeta.status, 'accepted');
  assert.deepEqual(firstMeta.tags, ['core', 'architecture']);

  for (const secretPath of ['.env', 'spec/.env.prod', 'spec/secrets.json', 'spec/api_token.txt', 'spec/server.key', 'spec/credentials.json']) {
    assert.equal((await fetch(`${base}/blackboards/${bb.id}/content?path=${encodeURIComponent(secretPath)}`, { headers: cookieHeaders })).status, 403, `content must block ${secretPath}`);
    assert.equal((await fetch(`${base}/blackboards/${bb.id}/raw?path=${encodeURIComponent(secretPath)}`, { headers: cookieHeaders })).status, 403, `raw must block ${secretPath}`);
    assert.equal((await fetch(`${base}/blackboards/${bb.id}/data/watch?path=${encodeURIComponent(secretPath)}`, { headers: cookieHeaders })).status, 403, `watch must block ${secretPath}`);
  }
  const secretSearch = await (await fetch(`${base}/blackboards/${bb.id}/data/search?q=leaked`, { headers: cookieHeaders })).json();
  assert.equal(secretSearch.results.length, 0, 'search must never leak content from blocked secret files');

  // 3. Outer Docs Site shell has strict nonce CSP & frame-ancestors none; never injects raw markdown HTML
  const siteRes = await fetch(`${base}/blackboards/${bb.id}/doc/spec/a-first.md`, { headers: cookieHeaders });
  assert.equal(siteRes.status, 200);
  const siteCsp = siteRes.headers.get('content-security-policy') || '';
  assert.match(siteCsp, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
  assert.match(siteCsp, /frame-ancestors 'none'/);
  assert.equal(siteRes.headers.get('x-frame-options'), 'DENY');
  assert.match(siteRes.headers.get('cache-control') || '', /no-store/);
  const siteHtml = await siteRes.text();
  assert.match(siteHtml, /sandbox="allow-scripts"/);
  assert.doesNotMatch(siteHtml, /window\.pwned/, 'untrusted markdown content must never be embedded in outer site shell DOM');

  // 4. Inner content frame has strict opaque-origin sandbox CSP (connect-src none, no external https img-src), strips frontmatter, and embeds relative-link bridge
  const contentRes = await fetch(`${base}/blackboards/${bb.id}/content?path=spec/a-first.md&site=1`, { headers: cookieHeaders });
  assert.equal(contentRes.status, 200);
  const contentCsp = contentRes.headers.get('content-security-policy') || '';
  assert.match(contentCsp, /sandbox allow-scripts/);
  assert.match(contentCsp, /connect-src 'none'/);
  assert.match(contentCsp, /img-src data: blob:;/);
  const contentHtml = await contentRes.text();
  assert.match(contentHtml, /codeck-bb-nav/, 'site=1 content must include relative link navigation bridge');
  assert.doesNotMatch(contentHtml, /weight:\s*10/, 'YAML frontmatter must be stripped from rendered article body');

  // 5. Anti-CSRF protection on cookie-authenticated mutations
  const missingCsrf = await fetch(`${base}/blackboards/${bb.id}/notes`, {
    method: 'POST',
    headers: { ...cookieHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ docPath: 'spec/a-first.md', text: 'evil csrf' }),
  });
  assert.equal(missingCsrf.status, 403, 'cookie mutation without X-Codeck-Blackboard-Action header must be rejected');

  const crossSite = await fetch(`${base}/blackboards/${bb.id}/notes`, {
    method: 'POST',
    headers: { ...cookieHeaders, 'Content-Type': 'application/json', 'X-Codeck-Blackboard-Action': 'site', 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ docPath: 'spec/a-first.md', text: 'cross site csrf' }),
  });
  assert.equal(crossSite.status, 403, 'cross-site mutation must be rejected');

  const validNote = await fetch(`${base}/blackboards/${bb.id}/notes`, {
    method: 'POST',
    headers: { ...cookieHeaders, 'Content-Type': 'application/json', 'X-Codeck-Blackboard-Action': 'site', 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify({ docPath: 'spec/a-first.md', text: '合法站内批注' }),
  });
  assert.equal(validNote.status, 201);

  // 6. Live reload watch detects file modification on disk
  const watchBefore = await (await fetch(`${base}/blackboards/${bb.id}/data/watch?path=spec/a-first.md`, { headers: cookieHeaders })).json();
  await new Promise((r) => setTimeout(r, 25));
  await fs.appendFile(path.join(repoDir, 'spec', 'a-first.md'), '\n新增一行热更新内容。\n');
  const watchAfter = await (await fetch(`${base}/blackboards/${bb.id}/data/watch?path=spec/a-first.md`, { headers: cookieHeaders })).json();
  assert.ok(watchAfter.size > watchBefore.size, 'watch endpoint must reflect updated file size/mtime immediately');

  // 7. Index page, llms.txt, raw text, and sessions list work cleanly under pageAuth
  assert.equal((await fetch(`${base}/blackboards`, { headers: cookieHeaders })).status, 200);
  const rawRes = await fetch(`${base}/blackboards/${bb.id}/raw?path=spec/a-first.md`, { headers: cookieHeaders });
  assert.equal(rawRes.status, 200);
  assert.match(rawRes.headers.get('content-type') || '', /text\/plain/);
  const sessRes = await (await fetch(`${base}/blackboards/${bb.id}/data/sessions`, { headers: cookieHeaders })).json();
  assert.equal(sessRes.sessions[0].name, 'codeck');
  assert.match(siteHtml, /id="sectionPills"/, 'Docs Site shell must render section filter pills container');
});

test('Blackboard 3-layer 6-section classification (frontmatter > sectionMap > standard dirs), semantic llms.txt, and CLI update', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-bb-sections-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 1. Legacy + Hugo-hybrid repo to test all 3 classification layers without moving any existing files
  const legacyRepo = path.join(root, 'legacy-proj');
  await fs.mkdir(path.join(legacyRepo, 'docs'), { recursive: true });
  await fs.mkdir(path.join(legacyRepo, 'spec', 'content', 'adr'), { recursive: true });
  await fs.mkdir(path.join(legacyRepo, 'spec', 'idea'), { recursive: true });
  await fs.mkdir(path.join(legacyRepo, 'journal'), { recursive: true });
  await fs.mkdir(path.join(legacyRepo, 'misc'), { recursive: true });

  await fs.writeFile(path.join(legacyRepo, 'AGENTS.md'), '# Legacy Constitution\n');
  await fs.writeFile(path.join(legacyRepo, 'docs', 'architecture.md'), '---\ntitle: 架构现状\nstatus: accepted\n---\n# Arch\n');
  await fs.writeFile(path.join(legacyRepo, 'docs', 'api.md'), '# API Spec\n');
  // Frontmatter `section: ops` must override `sectionMap` (`docs -> spec`)!
  await fs.writeFile(path.join(legacyRepo, 'docs', 'runbook.md'), '---\ntitle: 值守手册\nsection: ops\nstatus: active\n---\n# Ops\n');
  // Hugo `spec/content/adr/` & `spec/idea/` auto-detected
  await fs.writeFile(path.join(legacyRepo, 'spec', 'content', 'adr', '001-storage.md'), '---\ntitle: ADR-001 存储选型\nstatus: accepted\n---\n# ADR\n');
  await fs.writeFile(path.join(legacyRepo, 'spec', 'idea', 'brainstorm.md'), '---\ntitle: 远期构想\nstatus: draft\n---\n# Idea\n');
  await fs.writeFile(path.join(legacyRepo, 'journal', 'log.tsv'), 'ts\tmetric\n2026\tok\n');
  await fs.writeFile(path.join(legacyRepo, 'misc', 'notes.md'), '# Unmapped Legacy Notes\n');

  const store = createBlackboardStore(path.join(root, 'blackboards.json'));
  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountBlackboardRoutes(app, { store, ownerOnly, pageAuth: ownerOnly });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const reqShim = async (_c, endpoint, method = 'GET', body) => {
    const res = await fetch(base + endpoint, {
      method,
      headers: {
        Authorization: 'Bearer owner',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = res.status === 204 ? {} : await res.json();
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  };

  // Mount legacy repo including `misc`
  const bb = await store.create({
    name: 'LegacyProj',
    rootPath: legacyRepo,
    docPaths: ['AGENTS.md', 'docs', 'spec', 'journal', 'misc'],
  });

  // Invalid sectionMap is strictly rejected (bad section key & directory traversal)
  await assert.rejects(() => store.update(bb.id, { sectionMap: { docs: 'unknown_sec' } }), /无效栏目/);
  await assert.rejects(() => store.update(bb.id, { sectionMap: { '../escape': 'arch' } }), /越界目录穿越/);

  // Apply external sectionMap via CLI `codeck blackboard update --section-map` (zero git mutation!)
  const mapFile = path.join(root, 'section-map.json');
  await fs.writeFile(mapFile, JSON.stringify({
    docs: 'spec',
    'docs/architecture.md': 'arch',
  }));
  const updated = await runCodeck(['blackboard', 'update', bb.id, '--section-map', mapFile], { url: base }, { request: reqShim });
  assert.equal(updated.sectionMap['docs/architecture.md'], 'arch');
  assert.match(formatClientResult(updated), /sectionMap:2条/);

  // Verify 3-layer classification & canonical semantic order:
  // arch -> adr -> spec -> idea -> ops -> journal -> misc (unmapped legacy dir last)
  const tree = await store.tree(bb.id);
  const byPath = new Map(tree.files.map((f) => [f.path, f]));
  assert.equal(byPath.get('AGENTS.md').section, 'core');
  assert.equal(byPath.get('docs/architecture.md').section, 'arch', 'specific file sectionMap rule beats broader dir rule');
  assert.equal(byPath.get('docs/api.md').section, 'spec', 'directory prefix sectionMap rule classifies legacy docs');
  assert.equal(byPath.get('docs/runbook.md').section, 'ops', 'frontmatter section overrides sectionMap');
  assert.equal(byPath.get('spec/content/adr/001-storage.md').section, 'adr', 'Hugo spec/content/<sec>/ auto-detected');
  assert.equal(byPath.get('spec/idea/brainstorm.md').section, 'idea', 'spec/<sec>/ auto-detected');
  assert.equal(byPath.get('journal/log.tsv').section, 'journal', 'journal/ auto-detected');
  assert.equal(byPath.get('misc/notes.md').section, '', 'unmapped legacy folder keeps empty canonical section');

  const groupKeys = tree.groups.map((g) => g.sectionKey || g.group);
  assert.deepEqual(groupKeys, ['arch', 'adr', 'spec', 'idea', 'ops', 'journal', 'misc']);

  // llms.txt includes Spec-Anchored Cycle, section descriptions, and [status] tags
  const llms = await store.renderLlmsTxt(bb.id);
  assert.match(llms, /Spec-Anchored Cycle/);
  assert.match(llms, /## arch · 架构\n> 系统现在长什么样/);
  assert.match(llms, /\[accepted\]/);
  assert.match(llms, /\[active\]/);
});

test('Docs Site bridge injection preserves docs containing literal </body> and $ paths, and decodes percent-encoded relative links', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-bb-bridge-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
  await fs.writeFile(
    path.join(repo, 'docs', "guide$'1.md"),
    "# HTML 模板说明\n\n文中提到字面量 `</body>` 标签，以及链接 [架构](./%E6%9E%B6%E6%9E%84.md#sec)。\n",
  );
  await fs.writeFile(path.join(repo, 'docs', '架构.md'), '# 架构\n');

  const store = createBlackboardStore(path.join(root, 'blackboards.json'));
  const bb = await store.create({ name: 'BridgeTest', rootPath: repo, docPaths: ['docs'] });
  const rendered = await store.readFile(bb.id, "docs/guide$'1.md", { forSite: true });

  // Bridge script must be injected right before the FINAL </body>, never inside #markdownSource.
  const firstBodyClose = rendered.html.indexOf('</body>');
  const lastBodyClose = rendered.html.lastIndexOf('</body>');
  const bridgeIdx = rendered.html.indexOf('codeck-bb-nav');
  assert.ok(bridgeIdx > firstBodyClose || firstBodyClose === lastBodyClose);
  assert.ok(bridgeIdx < lastBodyClose, 'bridge script must sit before the real closing </body>');
  assert.equal(rendered.html.includes('var CUR="docs/guide$\'1.md";'), true, 'filename containing $\' must not trigger String.replace expansion');

  // Verify the iframe bridge normPosix handles percent-encoded Chinese/spaces and blocks traversal/encoded slashes.
  const { buildSiteFrameBridgeScript } = await import('../src/blackboard-site.js');
  const scriptHtml = buildSiteFrameBridgeScript('docs/说明.md');
  const match = scriptHtml.match(/function normPosix\(baseDir, rel\)\{[\s\S]*?\n\}(?=\nfunction scrollToAnchor)/);
  assert.ok(match, 'normPosix helper must exist in site bridge script');
  const normPosix = new Function(`return (${match[0]});`)();
  assert.equal(normPosix('docs', './%E6%9E%B6%E6%9E%84.md#sec'), 'docs/架构.md');
  assert.equal(normPosix('docs', '../my%20doc.md?raw=1'), 'my doc.md');
  assert.equal(normPosix('docs', '%2e%2e/%2e%2e/etc/passwd'), '');
  assert.equal(normPosix('docs', 'sub%2Ffile.md'), '');
  assert.equal(normPosix('docs', 'sub%5Cfile.md'), '');
  assert.equal(normPosix('docs/100%25', 'child.md'), 'docs/100%25/child.md');
  const scriptBody = scriptHtml.replace(/^<script[^>]*>|<\/script>$/g, '');
  assert.doesNotThrow(() => new Function(scriptBody), 'generated bridge script must be syntactically valid JS');
});

test('Blackboard enforces srcdoc meta CSP, escapes non-Markdown HTML/fences, and blocks sensitive extensions and hidden/secret dirs', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-bb-sec-hardening-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
  await fs.mkdir(path.join(repo, '.docker'), { recursive: true });
  await fs.mkdir(path.join(repo, '.config', 'gh'), { recursive: true });
  await fs.mkdir(path.join(repo, 'secrets'), { recursive: true });
  await fs.mkdir(path.join(repo, 'credentials'), { recursive: true });

  // Normal docs + non-Markdown attack payloads (including legitimate engineering docs mentioning tokens)
  await fs.writeFile(path.join(repo, 'docs', 'readme.md'), '# Safe Doc\n');
  await fs.writeFile(path.join(repo, 'docs', 'design-tokens.md'), '# Design Tokens Spec\n');
  await fs.writeFile(path.join(repo, 'docs', 'table.csv'), 'k,v\na,<img src=x onerror=alert(1)>\n');
  await fs.writeFile(path.join(repo, 'docs', 'config.txt'), 'line1\n```\n<script>fetch("https://evil.test")</script>\n```\n');

  // Sensitive files & dirs that MUST be blocked everywhere
  await fs.writeFile(path.join(repo, 'docs', 'secrets.csv'), 'k,v\napi,leaked\n');
  await fs.writeFile(path.join(repo, 'docs', 'secrets.md'), '# leaked secret\n');
  await fs.writeFile(path.join(repo, 'docs', 'credentials.tsv'), 'u\tp\nroot\tpass\n');
  await fs.writeFile(path.join(repo, '.docker', 'config.json'), '{"auths":{"x":"leaked"}}\n');
  await fs.writeFile(path.join(repo, '.config', 'gh', 'hosts.yml'), 'oauth_token: leaked\n');
  await fs.writeFile(path.join(repo, 'secrets', 'prod.yaml'), 'db: leaked\n');
  await fs.writeFile(path.join(repo, 'credentials', 'gcp.json'), '{"type":"service_account"}\n');

  const store = createBlackboardStore(path.join(root, 'blackboards.json'));
  const bb = await store.create({ name: 'SecTest', rootPath: repo, docPaths: ['docs'] });

  // 1. Rendered HTML includes strict <meta http-equiv="Content-Security-Policy"> with connect-src 'none'
  const mdRendered = await store.readFile(bb.id, 'docs/readme.md');
  assert.match(mdRendered.html, /<meta http-equiv="Content-Security-Policy" content="[^"]*connect-src &#39;none&#39;/);
  assert.match(mdRendered.html, /default-src &#39;none&#39;/);

  // 2. CSV & TXT cannot inject raw HTML or break out of code fences inside rendered article body
  const articleOf = (html) => html.match(/<article class="md-article">([\s\S]*?)<\/article>/)?.[1] || '';
  const csvRendered = await store.readFile(bb.id, 'docs/table.csv');
  assert.doesNotMatch(articleOf(csvRendered.html), /<img src=x onerror=/);
  const txtRendered = await store.readFile(bb.id, 'docs/config.txt');
  assert.doesNotMatch(articleOf(txtRendered.html), /<script>fetch\("https:\/\/evil\.test"\)/);
  assert.match(articleOf(txtRendered.html), /&lt;script&gt;fetch\(&quot;https:\/\/evil\.test&quot;\)/);

  // 3. Sensitive extensions & hidden/sensitive directories are excluded from tree and rejected by readFile/watchFile,
  //    while routine engineering markdown docs (e.g. docs/design-tokens.md) remain readable.
  const tree = await store.tree(bb.id);
  const allPaths = [...tree.constitution, ...tree.groups.flatMap((g) => g.files)].map((f) => f.path);
  assert.deepEqual(allPaths.sort(), ['docs/config.txt', 'docs/design-tokens.md', 'docs/readme.md', 'docs/table.csv']);
  const tokensDoc = await store.readFile(bb.id, 'docs/design-tokens.md');
  assert.match(tokensDoc.html, /Design Tokens Spec/);
  for (const blocked of [
    'docs/secrets.csv', 'docs/secrets.md', 'docs/credentials.tsv',
    '.docker/config.json', '.config/gh/hosts.yml', 'secrets/prod.yaml', 'credentials/gcp.json',
  ]) {
    await assert.rejects(() => store.readFile(bb.id, blocked), /安全策略|禁止/);
    await assert.rejects(() => store.watchFile(bb.id, blocked), /安全策略|禁止/);
  }

  // 4. Docs Site shell JS is syntactically valid and handles 401/429, stale pollWatch races, restricted localStorage, and delete errors
  const { renderBlackboardSiteHtml } = await import('../src/blackboard-site.js');
  const siteHtml = renderBlackboardSiteHtml({ blackboard: bb, initialPath: 'docs/readme.md', nonce: 'testnonce' });
  const scriptMatch = siteHtml.match(/<script nonce="testnonce">([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Docs Site shell must embed nonced inline script');
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'Docs Site shell JS must be syntactically valid');
  assert.match(scriptMatch[1], /err\.status = res\.status/);
  assert.match(scriptMatch[1], /enterAuthExpired/);
  assert.match(scriptMatch[1], /err\?\.status === 429/);
  assert.match(scriptMatch[1], /const watchedPath = currentPath/);
  assert.match(scriptMatch[1], /try \{ saved = localStorage\.getItem/);
  assert.match(scriptMatch[1], /history\.replaceState\(\{ path: currentPath \}/);
  assert.match(scriptMatch[1], /event\.state\?\.path \|\| docPathFromLocation\(\)/);
  assert.match(scriptMatch[1], /prev\.replaceWith\(fresh\)/);
});

test('Blackboard bridge intercepts /pages, /blackboards, external URLs, cross-doc #hash, forSite=1 API, friendly unsupported-ext HTML, and note reply sync', async (t) => {
  const vm = await import('node:vm');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-bb-bridge-sync-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(path.join(repo, 'AGENTS.md'), '# 宪法\n\n参见 [Telegram 配置](docs/telegram.md#绑定工作台-bot)\n');
  await fs.writeFile(path.join(repo, 'docs', 'telegram.md'), '# Telegram\n\n## 绑定工作台 Bot\n\n步骤说明。\n');
  await fs.writeFile(path.join(repo, 'src', 'app.js'), 'export const x = 1;\n');

  // 1. VM test buildSiteFrameBridgeScript link routing + codeck-bb-scroll
  const { buildSiteFrameBridgeScript } = await import('../src/blackboard-site.js');
  const bridgeHtml = buildSiteFrameBridgeScript('docs/guide.md');
  const bridgeBody = bridgeHtml.replace(/^<script[^>]*>|<\/script>$/g, '');
  let clickFn = null;
  let msgFn = null;
  const posted = [];
  const scrolled = [];
  const targetAnchor = { id: '绑定工作台-bot', parentElement: null, scrollIntoView: () => scrolled.push('绑定工作台-bot') };
  const targetSec = { dataset: { sec: 'sec-2' }, parentElement: null, scrollIntoView: () => scrolled.push('sec-2') };
  const parentWin = { postMessage: (msg, origin) => posted.push({ msg, origin }) };
  vm.runInNewContext(bridgeBody, {
    document: {
      documentElement: { setAttribute() {}, removeAttribute() {} },
      addEventListener: (ev, fn) => { if (ev === 'click') clickFn = fn; },
      getElementById: (id) => (id === '绑定工作台-bot' ? targetAnchor : null),
      getElementsByName: () => [],
      querySelector: (sel) => (sel === '[data-sec="sec-2"]' ? targetSec : null),
    },
    window: {
      parent: parentWin,
      scrollTo() {},
      addEventListener: (ev, fn) => { if (ev === 'message') msgFn = fn; },
    },
  });

  const fireClick = (href, { isTrusted = true } = {}) => {
    let prevented = false;
    clickFn({
      defaultPrevented: false,
      button: 0,
      isTrusted,
      preventDefault: () => { prevented = true; },
      target: { closest: () => ({ getAttribute: () => href }) },
    });
    return prevented;
  };

  assert.equal(fireClick('/pages/report-1#sec-3'), true);
  assert.equal(fireClick('/blackboards/bb-other/doc/docs/spec.md#api'), true);
  assert.equal(fireClick('https://example.com/docs', { isTrusted: true }), true);
  assert.equal(fireClick('https://evil.test/synthetic', { isTrusted: false }), true);
  assert.equal(fireClick('./telegram.md#绑定工作台-bot'), true);
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
    { msg: { type: 'codeck:open-page', pageId: 'report-1', hash: '#sec-3' }, origin: '*' },
    { msg: { type: 'codeck:open-blackboard', bbId: 'bb-other', docPath: 'docs/spec.md', hash: '#api' }, origin: '*' },
    { msg: { type: 'codeck:open-external', url: 'https://example.com/docs' }, origin: '*' },
    { msg: { type: 'codeck-bb-nav', path: 'docs/telegram.md', hash: '#绑定工作台-bot' }, origin: '*' },
  ]);

  // Incoming codeck-bb-scroll scrolls both Unicode heading slug and data-sec fallback
  msgFn({ source: parentWin, data: { type: 'codeck-bb-scroll', hash: '#绑定工作台-bot' } });
  msgFn({ source: parentWin, data: { type: 'codeck-bb-scroll', hash: '#sec-2' } });
  assert.deepEqual(scrolled, ['绑定工作台-bot', 'sec-2']);

  // 2. HTTP integration: forSite=1 API, friendly HTML for .js on site=1, dispatch unconfirmed + commandId, and notes/sync
  const store = createBlackboardStore(path.join(root, 'blackboards.json'));
  const bb = await store.create({ name: 'BridgeRepo', rootPath: repo });
  const note = await store.addNote(bb.id, { docPath: 'docs/telegram.md', text: '请核实 bot 绑定流程' });

  let lastDispatchedPrompt = '';
  let lastCommandId = '';
  let sendMode = 'unconfirmed';
  const app = express();
  app.use(express.json());
  mountBlackboardRoutes(app, {
    store,
    ownerOnly(req, _res, next) { req.auth = { owner: true }; next(); },
    pageAuth(req, _res, next) { req.auth = { owner: true }; next(); },
    listSessions: async () => [{ name: 'worker-1', cwd: repo, agent: { kind: 'codex', id: 'th-bb-1' } }],
    resolveTarget: async (session) => ({ tmuxSession: session, provider: 'codex', threadId: 'th-bb-1' }),
    sendToSession: async (_target, text, commandId) => {
      lastDispatchedPrompt = text;
      lastCommandId = commandId;
      return {
        submissionStatus: sendMode === 'unconfirmed' ? 'unconfirmed' : 'submitted',
      };
    },
    openThread: async () => ({
      thread: {
        turns: [{
          id: 'turn-bb-1',
          status: 'completed',
          items: [
            { type: 'userMessage', content: [{ type: 'text', text: lastDispatchedPrompt }] },
            { type: 'agentMessage', phase: 'final_answer', text: '已核实：Bot 绑定流程需要先执行 `/bind` 再确认。' },
          ],
        }],
      },
    }),
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  // 2a. API /file?forSite=1 embeds bridge script and renders Unicode heading slug
  const fileRes = await fetch(`${base}/api/blackboards/${bb.id}/file?path=docs/telegram.md&forSite=1`);
  assert.equal(fileRes.status, 200);
  const fileData = await fileRes.json();
  assert.match(fileData.html, /data-codeck-bb-bridge="1"/);
  assert.match(fileData.html, /id="绑定工作台-bot"/);

  // 2b. site=1 content route returns friendly HTML card instead of raw 400 JSON for unsupported .js files
  const jsRes = await fetch(`${base}/blackboards/${bb.id}/content?path=src/app.js&site=1`);
  assert.equal(jsRes.status, 400);
  assert.match(jsRes.headers.get('content-type') || '', /text\/html/);
  const jsBody = await jsRes.text();
  assert.match(jsBody, /该文件不支持文档站预览/);

  // 2c. Dispatch embeds commandId, propagates deliveryStatus='unknown' on unconfirmed, and persists note.dispatch
  const dispRes = await fetch(`${base}/api/blackboards/${bb.id}/dispatch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: 'worker-1', docPath: 'docs/telegram.md', noteId: note.id }),
  });
  assert.equal(dispRes.status, 201);
  const dispData = await dispRes.json();
  assert.equal(dispData.deliveryStatus, 'unknown');
  assert.ok(lastCommandId && lastDispatchedPrompt.includes(lastCommandId));

  // 2d. POST /api/blackboards/:id/notes/sync captures Agent reply back onto the sidecar note
  const syncRes = await fetch(`${base}/api/blackboards/${bb.id}/notes/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(syncRes.status, 200);
  const syncData = await syncRes.json();
  assert.equal(syncData.synced, 1);
  assert.equal(syncData.pending, 0);
  const syncedNote = syncData.notes.find((n) => n.id === note.id);
  assert.match(syncedNote.reply.text, /已核实：Bot 绑定流程/);
  assert.equal(syncedNote.dispatch.status, 'accepted');

  // 2e. Throwing during sendToSession persists status='unknown' on the note, and error-turn sync is idempotent (synced=0 on repeat)
  const errNote = await store.addNote(bb.id, { docPath: 'docs/telegram.md', text: '测试异常与幂等同步' });
  sendMode = 'throw';
  // Temporarily override sendToSession behavior via sendMode
  const prevSend = lastCommandId;
  // Verify standalone site & Outbox never call window.open/location.href directly from iframe postMessage
  const siteSrc = await fs.readFile(path.resolve('src/blackboard-site.js'), 'utf8');
  assert.match(siteSrc, /function showNavConfirmBar/);
  assert.match(siteSrc, /function safeRelativeDocPath/);
  assert.doesNotMatch(siteSrc, /codeck:open-external[\s\S]{0,400}window\.open/);
  assert.ok(prevSend);
});

test('Blackboard dispatch throw persists unknown status and error-turn reply sync is idempotent', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-bb-err-sync-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
  await fs.writeFile(path.join(repo, 'docs', 'a.md'), '# A\n');
  const store = createBlackboardStore(path.join(root, 'blackboards.json'));
  const bb = await store.create({ name: 'ErrSync', rootPath: repo });
  const note = await store.addNote(bb.id, { docPath: 'docs/a.md', text: '检查异常' });

  let dispatchedPrompt = '';
  const app = express();
  app.use(express.json());
  mountBlackboardRoutes(app, {
    store,
    ownerOnly(req, _res, next) { req.auth = { owner: true }; next(); },
    pageAuth(req, _res, next) { req.auth = { owner: true }; next(); },
    resolveTarget: async (session) => ({ tmuxSession: session, provider: 'codex', threadId: 'th-err-1' }),
    sendToSession: async (_target, text) => {
      dispatchedPrompt = text;
      throw new Error('socket timeout after send');
    },
    openThread: async () => ({
      thread: {
        turns: [{
          id: 'turn-err-1',
          status: 'failed',
          error: { message: 'tool crashed' },
          items: [
            { type: 'userMessage', content: [{ type: 'text', text: dispatchedPrompt }] },
            { type: 'agentError', text: '执行失败：权限受限' },
          ],
        }],
      },
    }),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  const dispRes = await fetch(`${base}/api/blackboards/${bb.id}/dispatch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: 'worker-err', docPath: 'docs/a.md', noteId: note.id }),
  });
  assert.equal(dispRes.status, 201);
  const dispData = await dispRes.json();
  assert.equal(dispData.deliveryStatus, 'unknown');
  const afterThrow = await store.get(bb.id);
  assert.equal(afterThrow.notes[0].dispatch.status, 'unknown');

  const sync1 = await (await fetch(`${base}/api/blackboards/${bb.id}/notes/sync`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  assert.equal(sync1.synced, 1);
  assert.equal(sync1.pending, 0);
  assert.equal(sync1.notes[0].reply.status, 'error');
  assert.match(sync1.notes[0].reply.error, /权限受限/);

  // Second sync of unchanged error turn must be idempotent (synced=0, no updatedAt churn)
  const beforeUpdatedAt = (await store.get(bb.id)).updatedAt;
  const sync2 = await (await fetch(`${base}/api/blackboards/${bb.id}/notes/sync`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  assert.equal(sync2.synced, 0);
  assert.equal((await store.get(bb.id)).updatedAt, beforeUpdatedAt);
});
