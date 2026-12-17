import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { AlwaysOnStore } from '../src/always-on-store.js';
import { WorkstationStore } from '../src/workstation-store.js';
import { createWorkstationInbox } from '../src/workstation-inbox.js';
import { mountWorkstationActions } from '../src/workstation-actions.js';
import { createNightlyReviewStore } from '../src/nightly-review.js';
import { runCodeck, formatClientResult } from '../src/codeck-client.js';

async function createInboxFixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-inbox-'));
  const alwaysOnStore = new AlwaysOnStore(path.join(root, 'super-agent.db'));
  const workstation = new WorkstationStore(alwaysOnStore.db);
  const projectDir = path.join(root, 'repo');
  await fs.mkdir(projectDir, { recursive: true });

  const liveSessions = overrides.sessions || [
    {
      name: 'research',
      createdAt: 1000,
      activityAt: 2000,
      status: 'worked',
      cwd: projectDir,
      agent: { kind: 'codex', id: 'thread-1', cwd: projectDir },
      checkpoint: {
        stale: false,
        text: '核对完 Q3 财报',
        progress: { current: '整理对比表', next: '生成摘要', needsUser: '确认是否按非 GAAP 口径？', sourceTurnId: 'turn-9' },
        attention: { id: 'att-1', kind: 'review' },
      },
    },
    {
      name: 'builder',
      createdAt: 1500,
      activityAt: 3000,
      status: 'working',
      cwd: projectDir,
      agent: { kind: 'claude', id: 'thread-2', cwd: projectDir, activity: '正在运行单元测试' },
    },
    {
      name: 'idle-shell',
      createdAt: 1200,
      activityAt: 1300,
      status: 'worked',
      cwd: projectDir,
      agent: null,
    },
  ];
  const pendingItems = overrides.pendingItems || [
    {
      key: 'req-1',
      kind: 'approval',
      label: '允许运行 git push？',
      actionable: true,
      target: { session: 'builder', createdAt: 1500, provider: 'claude', threadId: 'thread-2' },
    },
  ];

  const createdSessions = [];
  const sentMessages = [];
  let createImpl = overrides.create || (async ({ name, provider, cwd, text }) => {
    createdSessions.push({ name, provider, cwd, text });
    return { provider, threadId: null, tmuxSession: name, paneId: '%42' };
  });
  let sendImpl = overrides.send || (async ({ target, text, commandId }) => {
    sentMessages.push({ target, text, commandId });
    return { submissionStatus: 'submitted' };
  });

  const nightlyReviewStore = createNightlyReviewStore({
    directory: path.join(root, 'nightly'),
    listSessions: async () => liveSessions,
    openThread: async () => ({
      thread: {
        turns: [
          { items: [{ type: 'userMessage', text: '不要用旧脚本，重新按规范跑评测' }] },
          { items: [{ type: 'userMessage', text: '提交推送并做深度复盘' }] },
          { items: [{ type: 'userMessage', text: '提交推送并做深度复盘' }] },
        ],
      },
    }),
    now: () => new Date('2026-12-16T23:05:00+08:00'),
  });

  const interactions = {
    list: async () => liveSessions,
    pending: async () => pendingItems,
    act: async () => {},
  };

  const inbox = createWorkstationInbox({
    workstation,
    alwaysOnStore,
    nightlyReviewStore,
    interactions,
    create: (args) => createImpl(args),
    send: (args) => sendImpl(args),
    resolveDir: async (dir) => {
      const resolved = path.resolve(dir);
      await fs.access(resolved);
      return resolved;
    },
  });

  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountWorkstationActions(app, {
    ownerOnly,
    interactions,
    automations: { list: () => [], scriptOptions: async () => [] },
    conditionalTasks: { list: async () => [] },
    inbox,
  });
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    alwaysOnStore.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const base = 'http://127.0.0.1:' + server.address().port;
  const req = (url, method = 'GET', body, owner = true) => fetch(base + url, {
    method,
    headers: {
      Authorization: owner ? 'Bearer owner' : 'Bearer share',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  return {
    root, projectDir, alwaysOnStore, workstation, nightlyReviewStore, inbox,
    liveSessions, pendingItems, createdSessions, sentMessages, req,
    setCreate(fn) { createImpl = fn; },
    setSend(fn) { sendImpl = fn; },
  };
}

test('Unified Inbox aggregates todos, approvals, proposals, nightly reviews, and sorted updates under ownerOnly isolation', async (t) => {
  const f = await createInboxFixture(t);

  // Non-owner share token must be rejected on all Inbox and proposal endpoints
  for (const [method, url, body] of [
    ['GET', '/inbox'],
    ['GET', '/proposals'],
    ['POST', '/proposals', { title: 'Sneaky', prompt: 'hi' }],
    ['POST', '/inbox/dismiss-all', {}],
    ['POST', '/proposals/prop-x/accept', {}],
    ['POST', '/proposals/prop-x/dismiss', {}],
  ]) {
    const res = await f.req(url, method, body, false);
    assert.equal(res.status, 403, `${method} ${url} must reject share tokens`);
  }

  // Seed Bot, Task, Approval, Proposal, and Nightly Review
  const bot = f.workstation.createBot({
    name: '投研助手',
    purpose: '跟踪财报与公告',
    target: { session: 'research', createdAt: 1000, provider: 'codex', threadId: 'thread-1' },
  });
  f.workstation.trackTask({
    title: 'Q3 财报对比',
    target: { session: 'research', createdAt: 1000, provider: 'codex', threadId: 'thread-1' },
    anchor: 'turn:9',
    botId: bot.id,
    status: 'active',
  });
  f.alwaysOnStore.createApproval({
    scopeKey: 'butler',
    sessionName: 'research',
    summary: '公开分享 Q3 对比页',
    action: { kind: 'page_share' },
    risk: 'defer',
  });
  await f.nightlyReviewStore.run({ date: '2026-12-16', force: true });

  const created = await f.req('/proposals', 'POST', {
    title: '补充 API 并发测试',
    summary: '近期 2 次会话提到锁竞争边界',
    prompt: '为提案审批补齐并发竞态测试',
    evidence: 'sessions: research, builder',
    dedupeKey: 'task:concurrency-test',
    project: { provider: 'codex', cwd: f.projectDir },
  });
  assert.equal(created.status, 201);
  const prop1 = await created.json();

  // Duplicate dedupeKey must be idempotent (200, same ID)
  const dup = await f.req('/proposals', 'POST', {
    title: '补充 API 并发测试',
    prompt: '为提案审批补齐并发竞态测试',
    dedupeKey: 'task:concurrency-test',
    project: { provider: 'codex', cwd: f.projectDir },
  });
  assert.equal(dup.status, 200);
  assert.equal((await dup.json()).id, prop1.id);

  const res = await f.req('/inbox');
  assert.equal(res.status, 200);
  const snap = await res.json();

  // Interactions: 1 native approval (builder) + 1 checkpoint needsUser note (research)
  assert.equal(snap.todos.interactions.length, 2);
  assert.equal(snap.todos.interactions[0].kind, 'approval');
  assert.equal(snap.todos.interactions[1].kind, 'note');
  assert.equal(snap.todos.interactions[1].anchor, 'turn:turn-9');

  assert.equal(snap.todos.approvals.length, 1);
  assert.equal(snap.todos.proposals.length, 1);
  assert.ok(snap.todos.nightlyReviews.length >= 1);
  assert.equal(
    snap.counts.todos,
    snap.counts.pending + snap.counts.approvals + snap.counts.proposals + snap.counts.nightlyReviews,
  );

  // Updates prioritize needsUser (research) -> working (builder) -> idle (idle-shell)
  assert.deepEqual(snap.updates.map(u => u.session), ['research', 'builder', 'idle-shell']);
  assert.equal(snap.updates[0].bot.name, '投研助手');
  assert.equal(snap.updates[0].task.title, 'Q3 财报对比');
  assert.equal(snap.updates[0].summary, '整理对比表');
  assert.equal(snap.updates[0].nextStep, '生成摘要');
  assert.equal(snap.updates[1].summary, '正在运行单元测试');
});

test('accepting a project proposal spawns one isolated session and blocks concurrent double-dispatch', async (t) => {
  const f = await createInboxFixture(t);
  let releaseCreate;
  const createEntered = new Promise(resolve => {
    f.setCreate(async ({ name, provider, cwd, text }) => {
      resolve();
      await new Promise(done => { releaseCreate = done; });
      f.createdSessions.push({ name, provider, cwd, text });
      return { provider, threadId: null, tmuxSession: name, paneId: '%77' };
    });
  });

  const prop = await (await f.req('/proposals', 'POST', {
    title: '更新 README 文档',
    prompt: '同步最新功能到 README.md',
    project: { provider: 'codex', cwd: f.projectDir },
  })).json();

  const first = f.req(`/proposals/${prop.id}/accept`, 'POST', {});
  await createEntered;
  const concurrent = await f.req(`/proposals/${prop.id}/accept`, 'POST', {});
  assert.equal(concurrent.status, 409);
  assert.match((await concurrent.json()).error, /正在派发/);

  releaseCreate();
  const firstRes = await first;
  assert.equal(firstRes.status, 200);
  const body = await firstRes.json();
  assert.equal(body.proposal.status, 'accepted');
  assert.equal(body.proposal.dispatchResult.status, 'launched');
  assert.equal(body.proposal.dispatchResult.paneId, '%77');
  assert.equal(f.createdSessions.length, 1);
  assert.match(f.createdSessions[0].text, new RegExp(`提案派工标识：proposal-${prop.id}`));

  // Re-accepting an already accepted proposal must fail closed with 409
  const again = await f.req(`/proposals/${prop.id}/accept`, 'POST', {});
  assert.equal(again.status, 409);
  assert.equal(f.createdSessions.length, 1);
});

test('accepting a session proposal verifies live identity, tracks a Workstation task, and rolls back on stale target', async (t) => {
  const f = await createInboxFixture(t);
  const prop = await (await f.req('/proposals', 'POST', {
    title: '让 research 补齐对比表',
    prompt: '补充 2026Q3 现金流字段',
    session: 'research',
  })).json();
  assert.equal(prop.dispatchMode, 'session');

  // Replace live session identity -> accept must reject with 409 and keep proposal pending
  f.liveSessions[0] = { ...f.liveSessions[0], createdAt: 9999 };
  const staleRes = await f.req(`/proposals/${prop.id}/accept`, 'POST', {});
  assert.equal(staleRes.status, 409);
  assert.equal(f.workstation.proposal(prop.id).status, 'pending');
  assert.equal(f.sentMessages.length, 0);

  // Accept with explicit live override targeting builder succeeds and creates tracked task + run
  const okRes = await f.req(`/proposals/${prop.id}/accept`, 'POST', {
    dispatchMode: 'session',
    session: 'builder',
  });
  assert.equal(okRes.status, 200);
  const { proposal, task } = await okRes.json();
  assert.equal(proposal.status, 'accepted');
  assert.equal(proposal.dispatchResult.status, 'submitted');
  assert.equal(proposal.dispatchResult.sessionName, 'builder');
  assert.equal(proposal.dispatchResult.taskId, task.id);
  assert.equal(f.sentMessages.length, 1);
  assert.equal(f.sentMessages[0].target.tmuxSession, 'builder');
  assert.equal(f.workstation.task(task.id).runs.length, 1);
});

test('notStarted dispatch failure stays retryable, uncertain crash never duplicates, and dismiss works cleanly', async (t) => {
  const f = await createInboxFixture(t);

  // 1. notStarted failure marks failed and can be retried after recovery
  f.setCreate(async () => {
    const err = new Error('工作目录暂时不可用');
    err.notStarted = true;
    throw err;
  });
  const p1 = await (await f.req('/proposals', 'POST', {
    title: '失败后重试测试',
    prompt: '执行检查',
    project: { provider: 'claude', cwd: f.projectDir },
  })).json();
  const failRes = await f.req(`/proposals/${p1.id}/accept`, 'POST', {});
  assert.equal(failRes.status, 409);
  assert.equal(f.workstation.proposal(p1.id).status, 'failed');

  f.setCreate(async ({ name, provider }) => ({ provider, threadId: null, tmuxSession: name, paneId: '%88' }));
  const retryRes = await f.req(`/proposals/${p1.id}/accept`, 'POST', {});
  assert.equal(retryRes.status, 200);
  assert.equal((await retryRes.json()).proposal.status, 'accepted');

  // 2. Startup recovery of interrupted dispatching proposal marks unknown, never re-dispatches
  const p2 = await (await f.req('/proposals', 'POST', {
    title: '崩溃中断恢复测试',
    prompt: '执行检查',
    project: { provider: 'codex', cwd: f.projectDir },
  })).json();
  f.workstation.claimProposalDispatch(p2.id);
  assert.equal(f.workstation.proposal(p2.id).status, 'dispatching');
  assert.equal(f.inbox.recoverInterruptedProposals(), 1);
  const recovered = f.workstation.proposal(p2.id);
  assert.equal(recovered.status, 'accepted');
  assert.equal(recovered.dispatchResult.status, 'unknown');

  // 3. Finding acknowledge / dismiss flow
  const finding = await (await f.req('/proposals', 'POST', {
    kind: 'finding',
    title: '演示环境已就绪',
    summary: '研发刚确认 demo 环境上线，销售客户可提前试用',
    dispatchMode: 'none',
  })).json();
  const disRes = await f.req(`/proposals/${finding.id}/dismiss`, 'POST', { note: '已同步销售' });
  assert.equal(disRes.status, 200);
  const dismissed = (await disRes.json()).proposal;
  assert.equal(dismissed.status, 'dismissed');
  assert.equal(dismissed.decisionNote, '已同步销售');
});

test('codeck inbox CLI supports list, propose, accept, dismiss and formats readable output', async () => {
  const calls = [];
  const fakeRequest = async (_conn, endpoint, method = 'GET', body) => {
    calls.push({ endpoint, method, body });
    if (endpoint === '/api/workstation/inbox') {
      return {
        counts: { todos: 1, updates: 1 },
        todos: {
          interactions: [],
          approvals: [],
          proposals: [{ id: 'prop-1', kind: 'task', title: '修测试', status: 'pending' }],
          nightlyReviews: [],
        },
        updates: [{ session: 'codeck', statusLabel: '空闲', summary: '已完成左边栏改造' }],
      };
    }
    if (endpoint === '/api/workstation/proposals') {
      return { id: 'prop-1', status: 'pending', title: body.title };
    }
    if (endpoint.endsWith('/accept')) {
      return { proposal: { id: 'prop-1', status: 'accepted', title: '修测试', dispatchResult: { sessionName: 'prop-1', status: 'launched' } } };
    }
    if (endpoint.endsWith('/dismiss')) {
      return { proposal: { id: 'prop-1', status: 'dismissed', title: '修测试' } };
    }
    return {};
  };

  const listOut = await runCodeck(['inbox', 'list'], {}, { request: fakeRequest });
  assert.match(formatClientResult(listOut), /Inbox：1 项待处理 · 1 个运行中会话/);
  assert.match(formatClientResult(listOut), /\[提议\] prop-1\t修测试/);

  await runCodeck(
    ['inbox', 'propose', '修测试', '--prompt', '跑完并修复失败用例', '--provider', 'codex', '--cwd', '/data/code/codeck', '--dedupe-key', 'k1'],
    {},
    { request: fakeRequest },
  );
  assert.equal(calls[1].endpoint, '/api/workstation/proposals');
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].body.dispatchMode, 'project');
  assert.equal(calls[1].body.project.provider, 'codex');
  assert.equal(calls[1].body.dedupeKey, 'k1');

  const accepted = await runCodeck(['inbox', 'accept', 'prop-1', '--note', 'go'], {}, { request: fakeRequest });
  assert.match(formatClientResult(accepted), /prop-1\taccepted\t修测试 → 会话 prop-1（launched）/);

  await runCodeck(['inbox', 'dismiss', 'prop-1', '--note', '暂不做'], {}, { request: fakeRequest });
  assert.equal(calls[3].endpoint, '/api/workstation/proposals/prop-1/dismiss');
});

test('both terminal and remote views wire Inbox navigation and owner-only default hidden guard', async () => {
  const [indexHtml, remoteHtml, workstationJs, inboxJs, workstationCss] = await Promise.all([
    fs.readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/remote.html', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/workstation.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/workstation-inbox.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/workstation.css', import.meta.url), 'utf8'),
  ]);
  for (const [name, html] of [['index.html', indexHtml], ['remote.html', remoteHtml]]) {
    assert.match(html, /id="inboxButton"[^>]*hidden/, `${name} hides inboxButton by default for non-owner isolation`);
    assert.match(html, /id="pagesButton"[^>]*hidden/, `${name} hides pagesButton by default for non-owner isolation`);
    assert.match(html, /id="workstationGroup"[^>]*hidden/, `${name} hides 工作台 (Automations/Bots) by default`);
    assert.match(html, /id="inboxCountBadge"[^>]*hidden/, `${name} includes inbox count badge`);
    assert.match(html, /id="stationInboxBadge"[^>]*hidden/, `${name} includes workstation summary badge`);
  }
  assert.match(workstationJs, /renderInbox/);
  assert.match(workstationJs, /view === 'inbox'/);
  assert.match(workstationJs, /view === 'pages'/);
  assert.match(workstationJs, /refreshInboxCounts/);
  assert.match(inboxJs, /\/api\/workstation\/inbox/);
  assert.match(inboxJs, /\/api\/workstation\/inbox\/read/);
  assert.match(inboxJs, /\/api\/workstation\/proposals/);
  assert.match(inboxJs, /已读列表/);
  assert.match(inboxJs, /daily_report/);
  assert.match(workstationCss, /\.ws-inbox\s*\{/);
  assert.match(workstationCss, /\.ws-pages\s*\{/);
  assert.match(workstationCss, /\.ws-update-row\s*\{/);
});

test('inbox read list aggregates handled proposals, approvals, and nightly reviews and supports reopening', async (t) => {
  const f = await createInboxFixture(t);
  const reportRes = await f.req('/proposals', 'POST', {
    title: 'Joe 期货日报 · 2026-12-16',
    kind: 'finding',
    source: 'daily_report',
    summary: '实盘净收益合计：+1,087.8 元',
    url: '/pages/source-16',
    dispatchMode: 'none',
  });
  const report = await reportRes.json();
  await f.req(`/proposals/${report.id}/accept`, 'POST', {});

  const taskRes = await f.req('/proposals', 'POST', {
    title: '已派发任务',
    kind: 'task',
    prompt: '执行任务',
    dispatchMode: 'project',
    project: { provider: 'codex', cwd: f.projectDir },
  });
  const task = await taskRes.json();
  await f.req(`/proposals/${task.id}/accept`, 'POST', {});

  const dismissedRes = await f.req('/proposals', 'POST', {
    title: '已忽略发现',
    kind: 'finding',
    dispatchMode: 'none',
  });
  const dismissed = await dismissedRes.json();
  await f.req(`/proposals/${dismissed.id}/dismiss`, 'POST', { note: '先跳过' });

  const approval = f.alwaysOnStore.createApproval({
    scopeKey: 'butler',
    sessionName: 'research',
    summary: '测试审批',
    action: { kind: 'page_share' },
    risk: 'defer',
  });
  f.alwaysOnStore.resolveApproval(approval.id, { status: 'approved', decisionNote: 'ok' });

  const readRes = await f.req('/inbox/read');
  assert.equal(readRes.status, 200);
  const readData = await readRes.json();
  assert.equal(readData.counts.proposals, 3);
  assert.equal(readData.counts.approvals, 1);
  assert.equal(readData.counts.total, 4);
  assert.ok(readData.proposals.some(p => p.id === report.id && p.dispatchConfig.url === '/pages/source-16'));

  // Reopening a read daily report moves it back to pending todos
  const reopenReport = await f.req(`/proposals/${report.id}/reopen`, 'POST', {});
  assert.equal(reopenReport.status, 200);
  assert.equal((await reopenReport.json()).proposal.status, 'pending');

  // Reopening a dispatched task is rejected (409)
  const reopenDispatched = await f.req(`/proposals/${task.id}/reopen`, 'POST', {});
  assert.equal(reopenDispatched.status, 409);

  // Snapshot reflects reopened item in todos and remaining 2 in counts.read
  const snap = await (await f.req('/inbox')).json();
  assert.equal(snap.counts.proposals, 1);
  assert.equal(snap.counts.read, 2);
});

test('daily report proposals preserve page url via CLI and API while rejecting unsafe schemes', async (t) => {
  const f = await createInboxFixture(t);
  const okRes = await f.req('/proposals', 'POST', {
    title: 'Joe 期货日报 · 2026-12-16',
    kind: 'finding',
    source: 'daily_report',
    summary: '实盘净收益合计：+1,087.8 元',
    url: '/pages/source-abc123',
    dedupeKey: 'joe:daily:inbox:20261216',
  });
  assert.equal(okRes.status, 201);
  const saved = await okRes.json();
  assert.equal(saved.source, 'daily_report');
  assert.equal(saved.dispatchConfig.url, '/pages/source-abc123');

  const badRes = await f.req('/proposals', 'POST', {
    title: '恶意链接',
    kind: 'finding',
    url: 'javascript:alert(1)',
  });
  assert.equal(badRes.status, 400);

  const calls = [];
  await runCodeck(
    ['inbox', 'propose', 'Joe 期货日报 · 2026-12-17', '--kind', 'finding', '--source', 'daily_report', '--url', '/pages/p17', '--dedupe-key', 'joe:daily:inbox:20261217'],
    {},
    { request: async (_conn, endpoint, method, body) => { calls.push({ endpoint, method, body }); return { id: 'prop-17' }; } },
  );
  assert.equal(calls[0].body.url, '/pages/p17');
  assert.equal(calls[0].body.source, 'daily_report');

  const invRes = await f.req('/proposals', 'POST', {
    title: '2026-12-18 · NVIDIA 重要动态',
    kind: 'finding',
    source: 'invest_monitor',
    sourceSession: 'invest-nvda',
    summary: '触发信号与分析结论',
  });
  assert.equal(invRes.status, 201);
  const inv = await invRes.json();
  assert.equal(inv.dispatchConfig.sourceSession, 'invest-nvda');
  const acceptedInv = await (await f.req(`/proposals/${inv.id}/accept`, 'POST', {})).json();
  assert.equal(acceptedInv.proposal.dispatchConfig.sourceSession, 'invest-nvda');

  const badSession = await f.req('/proposals', 'POST', {
    title: '坏会话名',
    kind: 'finding',
    sourceSession: '../bad',
  });
  assert.equal(badSession.status, 400);

  await runCodeck(
    ['inbox', 'propose', 'NVDA 监控', '--kind', 'finding', '--source', 'invest_monitor', '--source-session', 'invest-nvda'],
    {},
    { request: async (_conn, endpoint, method, body) => { calls.push({ endpoint, method, body }); return { id: 'prop-nvda' }; } },
  );
  assert.equal(calls[1].body.sourceSession, 'invest-nvda');
  assert.equal(calls[1].body.source, 'invest_monitor');
});

test('dismiss-all clears pending proposals, approvals, and nightly reviews without resurrecting older dates', async (t) => {
  const f = await createInboxFixture(t);
  f.alwaysOnStore.createApproval({
    scopeKey: 'butler',
    sessionName: 'research',
    summary: '公开分享页面',
    action: { kind: 'page_share' },
    risk: 'defer',
  });
  await f.nightlyReviewStore.run({ date: '2026-12-16', force: true });
  await f.req('/proposals', 'POST', { title: '待处理任务 1', prompt: '执行', dispatchMode: 'none' });
  await f.req('/proposals', 'POST', { title: '待处理发现 2', kind: 'finding', dispatchMode: 'none' });

  const before = await (await f.req('/inbox')).json();
  assert.equal(before.counts.proposals, 2);
  assert.equal(before.counts.approvals, 1);
  assert.ok(before.counts.nightlyReviews >= 1);

  const dismissRes = await f.req('/inbox/dismiss-all', 'POST', {});
  assert.equal(dismissRes.status, 200);
  const dismissed = await dismissRes.json();
  assert.equal(dismissed.dismissedProposals, 2);
  assert.equal(dismissed.dismissedApprovals, 1);
  assert.equal(dismissed.dismissedNightlyReviews, before.counts.nightlyReviews);
  assert.equal(dismissed.total, 3 + before.counts.nightlyReviews);

  const after = await (await f.req('/inbox')).json();
  assert.equal(after.counts.proposals, 0);
  assert.equal(after.counts.approvals, 0);
  assert.equal(after.counts.nightlyReviews, 0);

  // Verify clearing latest nightly review never digs up older dates
  const multiReports = {
    '2026-12-16': { date: '2026-12-16', generatedAt: '2026-12-16T15:00:00Z', proposals: [{ id: 'P1', status: 'pending', target: 'a', evidence: 'e', suggestion: 's' }] },
    '2026-12-15': { date: '2026-12-15', generatedAt: '2026-12-15T15:00:00Z', proposals: [{ id: 'P1', status: 'pending', target: 'b', evidence: 'e', suggestion: 's' }] },
  };
  const multiDateInbox = createWorkstationInbox({
    workstation: f.workstation,
    interactions: { list: async () => [], pending: async () => [] },
    nightlyReviewStore: {
      async list() {
        return Object.values(multiReports)
          .sort((a, b) => b.date.localeCompare(a.date))
          .map(r => ({ date: r.date, pendingCount: r.proposals.filter(p => p.status === 'pending').length }));
      },
      async get(date) { return multiReports[date] || null; },
      async decideAll(date, status) {
        let updated = 0;
        for (const p of multiReports[date].proposals) {
          if (p.status === 'pending') { p.status = status; updated += 1; }
        }
        return { date, updated };
      },
    },
    send: async () => ({}),
    create: async () => ({}),
  });

  assert.equal((await multiDateInbox.snapshot()).counts.nightlyReviews, 1);
  // Reject only the latest date (2026-12-16): older date (2026-12-15) must NOT resurface
  multiReports['2026-12-16'].proposals[0].status = 'rejected';
  assert.equal((await multiDateInbox.snapshot()).counts.nightlyReviews, 0);

  // Re-open 2026-12-16 and verify dismissAll clears both dates
  multiReports['2026-12-16'].proposals[0].status = 'pending';
  const resAll = await multiDateInbox.dismissAll();
  assert.equal(resAll.dismissedNightlyReviews, 2);
  assert.equal((await multiDateInbox.snapshot()).counts.nightlyReviews, 0);
});
