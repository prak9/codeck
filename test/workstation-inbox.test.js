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
import {
  expandInlineNumberedList,
  formatNightlyDisplay,
  parseEvidenceLinks,
  parseMessageSummary,
  parseProposalDisplay,
  safeInboxUrl,
} from '../public/inbox-format.js';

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
    clearCheckpoint: overrides.clearCheckpoint || (async (session) => {
      if (session?.checkpoint?.progress) session.checkpoint.progress.needsUser = '';
      return true;
    }),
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
    assert.doesNotMatch(html, /id="stationSpacesSection"/, `${name} keeps Inbox/Outbox/Drive/Bots flat at first level`);
    assert.match(html, /id="stationCollapsedDock"[^>]*hidden/, `${name} hides collapsed nav dock by default for non-owner isolation`);
    assert.match(html, /data-collapse-nav="inbox"/, `${name} supports collapsing Inbox individually`);
    assert.match(html, /data-collapse-nav="pages"/, `${name} supports collapsing Outbox individually`);
    assert.doesNotMatch(html, /data-collapse-nav="docs"/, `${name} mounts Docs under Drive instead of a separate top-level nav row`);
    assert.match(html, /data-collapse-nav="drive"/, `${name} supports collapsing Drive individually`);
    assert.match(html, /data-collapse-nav="bots"/, `${name} supports collapsing Bots individually`);
    assert.match(html, /id="inboxButton"[^>]*hidden/, `${name} hides inboxButton by default for non-owner isolation`);
    assert.match(html, /id="inboxPreviewToggle"[^>]*aria-controls="stationInboxPreview"/, `${name} wires Inbox inline preview toggle`);
    assert.match(html, /id="stationInboxPreview"[^>]*hidden/, `${name} hides Inbox inline preview by default`);
    assert.match(html, /id="pagesButton"[^>]*hidden/, `${name} hides pagesButton by default for non-owner isolation`);
    assert.match(html, /id="pagesPreviewToggle"[^>]*aria-controls="stationPagesPreview"/, `${name} wires Outbox inline preview toggle`);
    assert.match(html, /id="stationPagesPreview"[^>]*hidden/, `${name} hides Outbox inline preview by default`);
    assert.doesNotMatch(html, /id="docsButton"/, `${name} mounts Docs inside Drive instead of a top-level docsButton`);
    assert.match(html, /class="mode-switch"/, `${name} renders unified mode switch in sidebar brand`);
    assert.match(html, /id="driveButton"[^>]*hidden/, `${name} hides driveButton by default for non-owner isolation`);
    assert.match(html, /id="drivePreviewToggle"[^>]*aria-controls="stationDrivePreview"/, `${name} wires Drive inline preview toggle (files, clipboards, read-only Docs)`);
    assert.match(html, /id="stationDrivePreview"[^>]*hidden/, `${name} hides Drive inline preview by default`);
    assert.match(html, /id="driveCountBadge"[^>]*hidden/, `${name} includes drive count badge`);
    assert.match(html, /id="botsSection"[^>]*hidden/, `${name} promotes Bots to a top-level owner-only section`);
    assert.match(html, /id="botsCountBadge"[^>]*hidden/, `${name} includes bots count badge`);
    assert.match(html, /id="workstationGroup"[^>]*hidden/, `${name} hides 工作台 (Automations) by default`);
    assert.ok(html.indexOf('id="botsSection"') < html.indexOf('id="inboxSection"'), `${name} places Bots at the very top ahead of Inbox`);
    assert.ok(html.indexOf('id="inboxSection"') < html.indexOf('id="pagesSection"'), `${name} places Inbox ahead of Outbox`);
    assert.ok(html.indexOf('id="pagesSection"') < html.indexOf('id="sessionsSection"'), `${name} places Outbox ahead of Sessions`);
    assert.ok(html.indexOf('id="sessionsSection"') < html.indexOf('id="collapsedSessionsHost"'), `${name} places Sessions ahead of Folded`);
    assert.ok(html.indexOf('id="collapsedSessionsHost"') < html.indexOf('id="driveSection"'), `${name} places Drive at the very bottom of the sidebar`);
    assert.match(html, /id="workstationBottomNav"[^>]*hidden/, `${name} hides bottom Drive nav by default for non-owner isolation`);
    assert.ok(html.indexOf('id="botsSection"') < html.indexOf('id="workstationGroup"'), `${name} renders Bots outside hidden workstationGroup`);
    assert.match(html, /id="inboxCountBadge"[^>]*hidden/, `${name} includes inbox count badge`);
    assert.match(html, /id="stationInboxBadge"[^>]*hidden/, `${name} includes workstation summary badge`);
  }
  const {
    sortWorkstationBots,
    buildInboxPreviewItems,
    groupInboxPreviewItems,
    buildOutboxPreviewItems,
    buildSandboxedPageSrcdoc,
    groupOutboxPreviewItems,
    filterQuickSwitchWorkstationItems,
  } = await import('../public/workstation.js');
  const { inboxItemKey } = await import('../public/inbox-format.js');
  const inboxSample = {
    counts: { todos: 7 },
    todos: {
      interactions: [{ key: 'k-1', title: '需要确认参数', target: { session: 'quant-exp' } }, { key: 'k-2', text: '检查回测指标', target: { session: 'alpha' } }],
      approvals: [{ id: 'ap-1', title: '执行发布命令', sessionName: 'codeck' }],
      proposals: [
        { id: 'p1', title: '[TOP 1] 2027-01-01 · Intel 公告', source: 'invest_monitor', dispatchMode: 'none', createdAt: 1700000000000 },
        { id: 'p2', title: '[HARD_BLOCKER] 回归异常', source: 'quant_researcher', dispatchMode: 'project', createdAt: 1700000001000 },
      ],
      nightlyReviews: [{ id: 'n1', date: '2027-01-01', title: '夜间复盘：重复交代' }, { id: 'n2', date: '2027-01-01', title: '夜间复盘：纠偏', botId: 'b1', soulDiff: '+rule' }],
    },
  };
  const inboxPreview = buildInboxPreviewItems(inboxSample, 4);
  assert.equal(inboxPreview.items.length, 4);
  assert.equal(inboxPreview.remaining, 3);
  assert.equal(inboxPreview.items[0].kind, 'interaction');
  assert.equal(inboxPreview.items[0].itemKey, inboxItemKey('interaction', inboxSample.todos.interactions[0]));
  assert.equal(inboxPreview.items[0].quickAction.canAccept, false);
  assert.equal(inboxPreview.items[0].quickAction.canDismiss, false);
  assert.equal(inboxPreview.items[0].tone, 'danger');
  assert.equal(inboxPreview.items[1].title, '检查回测指标');
  assert.equal(inboxPreview.items[2].kind, 'approval');
  assert.equal(inboxPreview.items[2].itemKey, 'approval:ap-1');
  assert.equal(inboxPreview.items[2].quickAction.canDismiss, false);
  assert.equal(inboxPreview.items[3].tone, 'danger');
  assert.equal(inboxPreview.items[3].itemKey, 'proposal:p2');
  assert.equal(inboxPreview.items[3].quickAction.canAccept, false);
  assert.equal(inboxPreview.items[3].quickAction.canDismiss, true);
  const inboxAll = buildInboxPreviewItems(inboxSample);
  assert.equal(inboxAll.items.length, 7);
  assert.equal(inboxAll.remaining, 0);
  assert.equal(inboxAll.items[4].quickAction.canAccept, true);
  assert.equal(inboxAll.items[5].itemKey, 'nightly:2027-01-01:n1');
  assert.equal(inboxAll.items[5].quickAction.canDismiss, true);
  assert.equal(inboxAll.items[6].quickAction.canDismiss, false);
  const inboxGroups = groupInboxPreviewItems([
    ...inboxAll.items,
    { itemKey: 'proposal:d1', kind: 'proposal', groupLabel: '日报与简报', tone: 'neutral', title: '期货日报' },
  ]);
  assert.deepEqual(inboxGroups.map(g => g.label), ['需决策', '告警与信号', '日报与简报', '夜间复盘']);
  assert.equal(inboxGroups[0].tone, 'danger');
  assert.equal(inboxGroups[0].items.length, 4);
  assert.equal(inboxGroups[1].tone, 'accent');
  assert.equal(inboxGroups[1].items.length, 1);
  assert.equal(inboxGroups[2].items.length, 1);
  assert.equal(inboxGroups[3].items.length, 2);
  const dailyReportPreview = buildInboxPreviewItems({
    counts: { todos: 2 },
    todos: {
      interactions: [],
      approvals: [],
      proposals: [
        {
          id: 'p-daily',
          source: 'daily_report',
          title: 'Joe 期货日报 · 2026-12-31',
          dispatchMode: 'none',
          evidence: '已归档至 Pages（期货日报）：/pages/source-cd738187746d196d78aa8e00c419558d · 完整 PDF',
          createdAt: 1700000002000,
        },
        {
          id: 'p-alert',
          source: 'invest_monitor',
          title: '[TOP 1] 公告提醒',
          dispatchMode: 'none',
          evidence: '附带链接 /pages/source-999',
          createdAt: 1700000001000,
        },
      ],
      nightlyReviews: [],
    },
  });
  const dailyItem = dailyReportPreview.items.find(i => i.itemKey === 'proposal:p-daily');
  const alertItem = dailyReportPreview.items.find(i => i.itemKey === 'proposal:p-alert');
  assert.equal(dailyItem.pageId, 'source-cd738187746d196d78aa8e00c419558d');
  assert.equal(dailyItem.groupLabel, '日报与简报');
  assert.equal(alertItem.pageId, '');
  const fullDoc = buildSandboxedPageSrcdoc('<!doctype html><html><head><title>R</title></head><body>ok</body></html>', { leftAlign: true, enablePicker: true });
  assert.match(fullDoc, /^<!doctype html><html data-codeck-embed="1"><head><meta http-equiv="Content-Security-Policy" content="[^"]*connect-src 'none'[^"]*"><title>R<\/title>/);
  assert.doesNotMatch(fullDoc, /data-theme="dark"/, 'preserves original HTML theme without forcing dark mode');
  assert.match(fullDoc, /id="codeck-embed-style"/);
  assert.match(fullDoc, /margin-left:0 !important/);
  assert.match(fullDoc, /codeck:quote/);
  const fragDoc = buildSandboxedPageSrcdoc('<div><script>const s = "<head>";</script>hi</div>');
  assert.match(fragDoc, /^<!doctype html><html data-codeck-embed="1"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="[^"]*connect-src 'none'[^"]*">/);
  const nowMs = Date.parse('2027-01-01T12:00:00+08:00');
  const timeGrouped = groupOutboxPreviewItems([
    { id: '1', updatedAtMs: Date.parse('2027-01-01T10:00:00+08:00') },
    { id: '2', updatedAtMs: Date.parse('2026-12-29T10:00:00+08:00') },
    { id: '3', updatedAtMs: Date.parse('2026-12-28T10:00:00+08:00') },
    { id: '4', updatedAtMs: Date.parse('2026-12-01T10:00:00+08:00') },
  ], nowMs);
  assert.deepEqual(timeGrouped.map(g => g.label), ['今天', '本周', '更早']);
  const folderGrouped = groupOutboxPreviewItems([
    { id: '1', folder: '日报', updatedAtMs: nowMs },
    { id: '2', folder: '日报', updatedAtMs: nowMs - 1000 },
    { id: '3', folder: '评审', updatedAtMs: nowMs - 2000 },
    { id: '4', folder: '', updatedAtMs: nowMs - 3000 },
  ], nowMs);
  assert.deepEqual(folderGrouped.map(g => g.label), ['日报', '评审', '未归档']);
  const smallFolderGrouped = groupOutboxPreviewItems([
    { id: '1', folder: '日报', updatedAtMs: nowMs },
    { id: '2', folder: '评审', updatedAtMs: nowMs - 1000 },
  ], nowMs);
  assert.deepEqual(smallFolderGrouped.map(g => g.label), ['日报', '评审']);
  const qsSample = [
    { kind: 'inbox', badge: 'Inbox', title: '升级基准', subtitle: '待处理', searchText: 'inbox 升级基准' },
    { kind: 'outbox', badge: 'Outbox', title: '期货日报', subtitle: '日报', searchText: 'outbox 期货日报' },
    { kind: 'docs', badge: 'Docs', title: 'codeck', subtitle: '/data/code/codeck', searchText: 'docs codeck' },
  ];
  assert.deepEqual(filterQuickSwitchWorkstationItems(qsSample, 'out: 期货').map(x => x.title), ['期货日报']);
  assert.deepEqual(filterQuickSwitchWorkstationItems(qsSample, 'in:').map(x => x.title), ['升级基准']);
  assert.deepEqual(filterQuickSwitchWorkstationItems(qsSample, 'doc: codeck').map(x => x.title), ['codeck']);
  const outboxPages = [
    { id: 'old', title: 'Old Page', updatedAt: '2026-12-20T00:00:00.000Z' },
    { id: 'new', title: 'Joe 期货日报', folder: '期货日报', updatedAt: '2026-12-31T10:00:00.000Z' },
    { id: 'mid', title: 'Mid Page', updatedAt: '2026-12-28T00:00:00.000Z' },
    { id: 'p4', title: 'Page 4', updatedAt: '2026-12-27T00:00:00.000Z' },
    { id: 'p5', title: 'Page 5', updatedAt: '2026-12-26T00:00:00.000Z' },
    { id: 'p6', title: 'Page 6', updatedAt: '2026-12-25T00:00:00.000Z' },
    { id: 'p7', title: 'Page 7', updatedAt: '2026-12-24T00:00:00.000Z' },
  ];
  const outboxPreview = buildOutboxPreviewItems(outboxPages, 2);
  assert.equal(outboxPreview.items.length, 2);
  assert.equal(outboxPreview.remaining, 5);
  assert.equal(outboxPreview.items[0].id, 'new');
  assert.equal(outboxPreview.items[0].url, '/pages/new');
  assert.equal(outboxPreview.items[1].id, 'mid');
  const outboxAll = buildOutboxPreviewItems(outboxPages);
  assert.equal(outboxAll.items.length, 7);
  assert.equal(outboxAll.remaining, 0);
  const sorted = sortWorkstationBots([
    { id: 'w1', name: 'codeckbot', role: 'worker', target: { session: 'codeckbot', provider: 'codex', threadId: 't1', createdAt: 100 } },
    { id: 'l2', name: 'quant-lead', role: 'lead', target: { session: 'quant-lead', provider: 'agy', threadId: 't2', createdAt: 200 } },
    { id: 'c1', name: 'critic-bot', role: 'critic', target: { session: 'critic-bot', provider: 'codex', threadId: 't3', createdAt: 300 } },
    { id: 'l1', name: 'invest-lead', role: 'lead', target: { session: 'invest-lead', provider: 'agy', threadId: 't4', createdAt: 400 } },
  ], [
    { name: 'quant-lead', createdAt: 200, agent: { kind: 'agy', id: 't2' } },
    { name: 'invest-lead', createdAt: 400, agent: { kind: 'agy', id: 't4' } },
  ]);
  assert.deepEqual(sorted.map((item) => item.bot.name), ['invest-lead', 'quant-lead', 'critic-bot', 'codeckbot']);
  assert.deepEqual(sorted.map((item) => item.live), [true, true, false, false]);
  assert.match(workstationJs, /codeck-bots-collapsed/);
  assert.match(workstationJs, /station-bot-role-lead/);
  assert.match(workstationJs, /renderInbox/);
  assert.match(workstationJs, /view === 'inbox'/);
  assert.match(workstationJs, /view === 'pages'/);
  assert.match(workstationJs, /refreshInboxCounts/);
  assert.match(inboxJs, /\/api\/workstation\/inbox/);
  assert.match(inboxJs, /\/api\/workstation\/inbox\/read/);
  assert.match(inboxJs, /\/api\/workstation\/proposals/);
  assert.match(inboxJs, /已读列表/);
  assert.match(inboxJs, /daily_report/);
  assert.match(inboxJs, /inbox-format\.js/);
  assert.match(inboxJs, /new MarkdownIt\(\{ html: false/);
  assert.match(workstationCss, /\.ws-inbox\s*\{/);
  assert.match(workstationCss, /\.ws-inbox-list\s*\{/);
  assert.match(workstationCss, /\.ws-inbox-prose\s*\{/);
  assert.match(workstationCss, /\.ws-pages\s*\{/);
  assert.match(workstationCss, /\.ws-update-row\s*\{/);
});

test('inbox-format transforms noisy titles, telemetry walls, inline lists, and raw evidence URLs into readable display models', () => {
  const blocker = parseProposalDisplay({
    kind: 'finding',
    source: 'quant_researcher',
    title: '[HARD_BLOCKER] 每日量化策略探索（2026-12-25）',
    dispatchMode: 'none',
  });
  assert.equal(blocker.title, '每日量化策略探索（2026-12-25）');
  assert.equal(blocker.cardTone, 'danger');
  assert.equal(blocker.category, 'alert');
  assert.deepEqual(blocker.badges.map((b) => b.label), ['硬阻塞', '量化研究']);

  const signal = parseProposalDisplay({
    kind: 'finding',
    source: 'session_signal',
    title: '2026-12-26 · quant-lead · 突破进展：结论：已完成第 52 周复盘页改版',
    dispatchConfig: { sourceSession: 'quant-lead' },
    dispatchMode: 'none',
  });
  assert.equal(signal.title, '已完成第 52 周复盘页改版');
  assert.equal(signal.cardTone, 'success');
  assert.deepEqual(signal.badges.map((b) => b.label), ['突破进展', 'quant-lead']);

  const invest = parseProposalDisplay({
    kind: 'finding',
    source: 'invest_monitor',
    title: '[TOP 1] 2026-12-25 · GE Vernova（GEV）1条重点新闻',
    dispatchConfig: { sourceSession: 'invest-gev' },
    dispatchMode: 'none',
  });
  assert.equal(invest.title, 'GE Vernova（GEV）1条重点新闻');
  assert.equal(invest.cardTone, 'accent');
  assert.deepEqual(invest.badges.map((b) => b.label), ['TOP 1', '投研监控', 'invest-gev']);

  const parsedInvest = parseMessageSummary(
    '【触发信号】\n- 前置信号分：45\n\n【会话分析结论】\n判定为纯噪音，**无需采取任何行动**。',
  );
  assert.equal(parsedInvest.sections.length, 2);
  assert.equal(parsedInvest.sections[0].label, '分析结论');
  assert.equal(parsedInvest.sections[1].label, '触发信号');
  assert.equal(parsedInvest.shouldCollapse, false);

  const parsedMission = parseMessageSummary(
    '【终态】HARD_BLOCKER（内部互审 0 轮 · Lead:agy / Critic:codex）\n【结论】必须立即处理：(1) 补齐五所数据；(2) 重训纯净版 T3；(3) 补跑日报。' + 'a'.repeat(320),
  );
  assert.deepEqual(parsedMission.telemetry, ['内部互审 0 轮 · Lead:agy / Critic:codex']);
  assert.equal(parsedMission.shouldCollapse, true);
  assert.match(parsedMission.sections[0].markdown, /1\. 补齐五所数据/);
  assert.match(parsedMission.sections[0].markdown, /2\. 重训纯净版 T3/);

  const expandedQuestions = expandInlineNumberedList('1）今晚重训吗？2）是否暂降苯乙烯夜盘？');
  assert.equal(expandedQuestions, '1. 今晚重训吗？\n2. 是否暂降苯乙烯夜盘？');

  const ev = parseEvidenceLinks(
    '已归档至 Pages：/pages/source-1 · 完整 PDF：https://192.168.1.16:3391/a.pdf · 仓库底稿：/home/x/py/journal/a.md · 会话 quant-lead · 自动信号监控',
    'https://192.168.1.16:3392/pages/source-1',
    'quant-lead',
  );
  assert.deepEqual(ev.links, [{ label: '完整 PDF', url: 'https://192.168.1.16:3391/a.pdf' }]);
  assert.deepEqual(ev.notes, ['仓库底稿：~/py/journal/a.md']);
  assert.equal(safeInboxUrl('javascript:alert(1)'), '');
  // LAN/Codeck page URLs must be relativized so external port-forwarded access resolves to the active browser origin.
  assert.equal(safeInboxUrl('https://192.168.1.16:3392/pages/source-4d2211f6f860f8745983566bd95bfb00'), '/pages/source-4d2211f6f860f8745983566bd95bfb00');
  assert.equal(safeInboxUrl('https://192.168.1.16:3392/pages/report-1?share=abc#top'), '/pages/report-1?share=abc#top');
  assert.equal(safeInboxUrl('https://127.0.0.1:4310/blackboards/bb-py/view?doc=AGENTS.md'), '/blackboards/bb-py/view?doc=AGENTS.md');
  assert.equal(safeInboxUrl('https://github.com/pages/getting-started'), 'https://github.com/pages/getting-started');
  assert.equal(safeInboxUrl('https://www.sec.gov/Archives/edgar/data/1'), 'https://www.sec.gov/Archives/edgar/data/1');

  const nightly = formatNightlyDisplay({
    id: 'P1',
    date: '2026-12-25',
    botId: '9bde48de-eae5-45a9-8683-d403e8aac4c1',
    botName: 'quant-lead',
    target: 'bots/9bde48de-eae5-45a9-8683-d403e8aac4c1/SOUL.md',
    sessions: ['quant-lead'],
    soulDiff: '+rule',
  });
  assert.equal(nightly.title, 'quant-lead · SOUL.md');
  assert.equal(nightly.targetLabel, 'SOUL.md');
  assert.equal(nightly.hasSoulDiff, true);

  const genericTaste = formatNightlyDisplay({
    id: 'P5',
    date: '2027-01-01',
    kind: 'correction',
    target: 'memory/taste.md 或对应 SKILL.md',
    sessions: ['codeck'],
    evidence: '？和确认按钮不要隐藏',
  });
  assert.equal(genericTaste.title, 'codeck · ？和确认按钮不要隐藏');
  assert.equal(genericTaste.targetLabel, 'taste.md');
  assert.doesNotMatch(genericTaste.title, /taste\.md/);

  const repeatedAsk = formatNightlyDisplay({
    id: 'P10',
    date: '2027-01-01',
    kind: 'repeated_ask',
    target: 'memory/me.md 或 memory/facts.md',
    sessions: ['codeck', 'research'],
    evidence: '重复出现 3 次：「发布日报前先核对实盘和模拟口径一致」',
  });
  assert.match(repeatedAsk.title, /^重复 3 次：发布日报前先核对实盘和模拟口径一致/);
  assert.equal(repeatedAsk.targetLabel, 'me.md');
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

  // LAN host /pages/... URLs posted by scripts are stored as relative paths so port-forwarded access works.
  const lanRes = await f.req('/proposals', 'POST', {
    title: '投研简报 · 2026-12-26',
    kind: 'finding',
    source: 'invest_lead',
    summary: '新机会深研',
    url: 'https://192.168.1.16:3392/pages/source-4d2211f6f860f8745983566bd95bfb00?rev=2',
  });
  assert.equal(lanRes.status, 201);
  assert.equal((await lanRes.json()).dispatchConfig.url, '/pages/source-4d2211f6f860f8745983566bd95bfb00?rev=2');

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

test('checkpoint needsUser notes in Inbox support direct approve, custom reply, dismiss, and stale identity guard', async (t) => {
  const f = await createInboxFixture(t, {
    sessions: [
      {
        name: 'quant-lead',
        createdAt: 5000,
        activityAt: 6000,
        executionState: 'idle',
        agent: { kind: 'agy', id: 'th-quant', cwd: '/tmp' },
        checkpoint: {
          taskId: 'task-q1',
          text: '等待确认今晚同步',
          updatedAt: '2026-12-26T06:00:00Z',
          progress: { current: '复盘完成', needsUser: '是否今晚同步重训 T3？' },
        },
      },
    ],
    pendingItems: [],
  });

  const snap1 = await (await f.req('/inbox')).json();
  assert.equal(snap1.todos.interactions.length, 1);
  const note = snap1.todos.interactions[0];
  assert.equal(note.kind, 'note');
  assert.equal(note.actionable, true);

  // Stale key rejected with 409 without sending
  const staleRes = await f.req('/inbox/note/resolve', 'POST', {
    key: 'checkpoint:quant-lead:wrong-task',
    target: note.target,
    decision: 'approve',
  });
  assert.equal(staleRes.status, 409);
  assert.equal(f.sentMessages.length, 0);

  // Approve with optional instruction sends to quant-lead and clears needsUser
  const okApprove = await f.req('/inbox/note/resolve', 'POST', {
    key: note.key,
    target: note.target,
    decision: 'approve',
    note: '1 同意，2 先查成交流水',
  });
  assert.equal(okApprove.status, 200);
  assert.equal(f.sentMessages.length, 1);
  assert.equal(f.sentMessages[0].target.tmuxSession, 'quant-lead');
  assert.equal(f.sentMessages[0].target.provider, 'agy');
  assert.match(f.sentMessages[0].text, /已批准/);
  assert.match(f.sentMessages[0].text, /1 同意，2 先查成交流水/);
  assert.equal((await (await f.req('/inbox')).json()).todos.interactions.length, 0);

  // Restore needsUser to test dismiss (clears without sending any message)
  f.liveSessions[0].checkpoint.progress.needsUser = '第二条请示';
  const snap2 = await (await f.req('/inbox')).json();
  const note2 = snap2.todos.interactions[0];
  const badReply = await f.req('/inbox/note/resolve', 'POST', {
    key: note2.key,
    target: note2.target,
    decision: 'reply',
    note: '   ',
  });
  assert.equal(badReply.status, 400);

  const okDismiss = await f.req('/inbox/note/resolve', 'POST', {
    key: note2.key,
    target: note2.target,
    decision: 'dismiss',
  });
  assert.equal(okDismiss.status, 200);
  assert.equal(f.sentMessages.length, 1, 'dismiss must not send any message to session');
  assert.equal((await (await f.req('/inbox')).json()).todos.interactions.length, 0);
});

test('Inbox session proposals accept existing live AGY sessions while project dispatch keeps its provider guard', async (t) => {
  const f = await createInboxFixture(t, {
    sessions: [
      { name: 'quant-lead', createdAt: 9000, status: 'done', agent: { kind: 'agy', id: 'th-agy-1', cwd: '/tmp' } },
    ],
  });
  const created = await f.req('/proposals', 'POST', {
    title: '跟进前瞻异常',
    summary: '核实今日焦炭权重',
    prompt: '请核实今日焦炭实盘与模拟对照。',
    session: 'quant-lead',
  });
  assert.equal(created.status, 201);
  const prop = await created.json();
  assert.equal(prop.dispatchMode, 'session');
  assert.equal(prop.dispatchConfig.target.provider, 'agy');

  const accepted = await f.req(`/proposals/${prop.id}/accept`, 'POST', {});
  assert.equal(accepted.status, 200);
  assert.equal(f.sentMessages.length, 1);
  assert.equal(f.sentMessages[0].target.provider, 'agy');
  assert.equal(f.sentMessages[0].target.tmuxSession, 'quant-lead');

  const badProject = await f.req('/proposals', 'POST', {
    title: '非法项目派工',
    prompt: 'test',
    provider: 'agy',
    cwd: '/tmp',
  });
  assert.equal(badProject.status, 400);
});

test('acceptProposal rolls back cleanly on invalid note/session-collision/missing-createdAt and clips long send errors without stranding dispatching', async (t) => {
  const f = await createInboxFixture(t);

  // 1. >2000-char note returns 400 and rolls back to pending (never stuck in dispatching)
  const pNote = await (await f.req('/proposals', 'POST', {
    title: '超长备注校验',
    prompt: '执行任务',
    project: { provider: 'codex', cwd: f.projectDir },
  })).json();
  const longNoteRes = await f.req(`/proposals/${pNote.id}/accept`, 'POST', { note: 'a'.repeat(2005) });
  assert.equal(longNoteRes.status, 400);
  assert.equal(f.workstation.proposal(pNote.id).status, 'pending');
  assert.equal(f.createdSessions.length, 0);

  // 2. Auto session name exhaustion rolls back to pending cleanly
  const pColl = await (await f.req('/proposals', 'POST', {
    title: '自动会话名冲突回滚',
    prompt: '执行任务',
    project: { provider: 'codex', cwd: f.projectDir },
  })).json();
  const baseName = 'prop-' + pColl.id.replace(/^prop-/, '').slice(0, 12);
  f.liveSessions.push({ name: baseName, createdAt: 100, agent: null });
  for (let i = 2; i <= 99; i++) f.liveSessions.push({ name: `${baseName}-${i}`, createdAt: 100 + i, agent: null });
  const collRes = await f.req(`/proposals/${pColl.id}/accept`, 'POST', {});
  assert.equal(collRes.status, 409);
  assert.equal(f.workstation.proposal(pColl.id).status, 'pending');
  assert.equal(f.createdSessions.length, 0);

  // 3. Session without valid createdAt rejects with 409 and rolls back instead of crashing
  f.liveSessions.push({ name: 'bad-id-session', createdAt: null, agent: { kind: 'codex', id: 'th-bad' } });
  const badSessCreate = await f.req('/proposals', 'POST', {
    title: '异常会话身份',
    prompt: '执行任务',
    session: 'bad-id-session',
  });
  assert.equal(badSessCreate.status, 409);

  // 4. Huge >4000-char send error in session mode is clipped cleanly instead of stranding dispatching
  const pErr = await (await f.req('/proposals', 'POST', {
    title: '超长错误截断',
    prompt: '执行任务',
    session: 'builder',
  })).json();
  f.setSend(async () => { throw new Error('E'.repeat(5000)); });
  const errRes = await f.req(`/proposals/${pErr.id}/accept`, 'POST', {});
  assert.equal(errRes.status, 200);
  const errBody = await errRes.json();
  assert.equal(errBody.proposal.status, 'accepted');
  assert.equal(errBody.proposal.dispatchResult.status, 'unknown');
  assert.ok(errBody.proposal.dispatchResult.error.length <= 4000);
});

test('project proposals validate, persist, and honor stored fallbackProviders on dispatch', async (t) => {
  const f = await createInboxFixture(t);

  // Invalid fallbackProviders rejected with 400
  const badFb = await f.req('/proposals', 'POST', {
    title: '非法降级配置',
    prompt: '执行检查',
    project: { provider: 'codex', cwd: f.projectDir, fallbackProviders: ['agy'] },
  });
  assert.equal(badFb.status, 400);

  const createdRes = await f.req('/proposals', 'POST', {
    title: '持久化降级链验证',
    prompt: '执行检查',
    project: { provider: 'codex', cwd: f.projectDir, fallbackProviders: ['codex', 'claude', 'claude'] },
  });
  assert.equal(createdRes.status, 201);
  const prop = await createdRes.json();
  assert.deepEqual(prop.dispatchConfig.fallbackProviders, ['claude']);

  const attempted = [];
  f.setCreate(async ({ name, provider }) => {
    attempted.push(provider);
    if (provider === 'codex') throw Object.assign(new Error('codex 429'), { notStarted: true });
    return { provider, threadId: null, tmuxSession: name, paneId: '%91' };
  });
  const acceptedRes = await f.req(`/proposals/${prop.id}/accept`, 'POST', {});
  assert.equal(acceptedRes.status, 200);
  const accepted = await acceptedRes.json();
  assert.deepEqual(attempted, ['codex', 'claude']);
  assert.equal(accepted.proposal.dispatchResult.requestedProvider, 'codex');
  assert.equal(accepted.proposal.dispatchResult.realizedProvider, 'claude');
  assert.equal(accepted.proposal.dispatchResult.fallbackUsed, true);

  // Explicit fallbackProviders: null on flat acceptProposal override clears stored fallbacks instead of keeping them.
  const clearProp = await (await f.req('/proposals', 'POST', {
    title: '显式清除降级链验证',
    prompt: '执行检查',
    project: { provider: 'codex', cwd: f.projectDir, fallbackProviders: ['claude'] },
  })).json();
  const clearAttempts = [];
  f.setCreate(async ({ provider }) => {
    clearAttempts.push(provider);
    throw Object.assign(new Error('codex down'), { notStarted: true });
  });
  const clearedRes = await f.req(`/proposals/${clearProp.id}/accept`, 'POST', { fallbackProviders: null });
  assert.equal(clearedRes.status, 409);
  assert.deepEqual(clearAttempts, ['codex'], 'explicit null fallbackProviders must suppress stored fallbacks');
});

test('resolveCheckpointNote normalizes unconfirmed delivery to unknown and inputReceived to submitted', async (t) => {
  const f = await createInboxFixture(t, {
    sessions: [
      {
        name: 'builder',
        createdAt: 5000,
        activityAt: 6000,
        executionState: 'idle',
        agent: { kind: 'agy', id: 'th-builder', cwd: '/tmp' },
        checkpoint: {
          taskId: 'task-b1',
          text: '等待确认',
          updatedAt: '2026-12-26T06:00:00Z',
          progress: { current: '等待用户回复', needsUser: '是否继续执行？' },
        },
      },
    ],
    pendingItems: [],
  });

  const snap1 = await (await f.req('/inbox')).json();
  const note1 = snap1.todos.interactions[0];
  f.setSend(async () => ({ submissionStatus: 'unconfirmed' }));
  const unconfirmedRes = await f.req('/inbox/note/resolve', 'POST', {
    key: note1.key,
    target: note1.target,
    decision: 'reply',
    note: '继续',
  });
  assert.equal(unconfirmedRes.status, 200);
  const unconfirmedData = await unconfirmedRes.json();
  assert.equal(unconfirmedData.deliveryStatus, 'unknown');

  // Re-open waiting checkpoint and verify inputReceived: true resolves to submitted
  f.liveSessions[0].checkpoint.progress.needsUser = '确认发送？';
  const snap2 = await (await f.req('/inbox')).json();
  const note2 = snap2.todos.interactions[0];
  f.setSend(async () => ({ inputReceived: true }));
  const receivedRes = await f.req('/inbox/note/resolve', 'POST', {
    key: note2.key,
    target: note2.target,
    decision: 'reply',
    note: '确认',
  });
  assert.equal(receivedRes.status, 200);
  const receivedData = await receivedRes.json();
  assert.equal(receivedData.deliveryStatus, 'submitted');
});
