import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { AlwaysOnStore } from '../src/always-on-store.js';
import { WorkstationStore } from '../src/workstation-store.js';
import { createBotSoulStore, extractSoulSections } from '../src/bot-soul.js';
import { mountWorkstationRoutes } from '../src/workstation-routes.js';
import { createNightlyReviewStore } from '../src/nightly-review.js';
import { createWorkstationInbox } from '../src/workstation-inbox.js';
import { formatClientResult, runCodeck } from '../src/codeck-client.js';
import {
  clampDecisionIndex,
  classifyDiffLines,
  nextDecisionIndex,
  resolveQuickDecisionShortcut,
} from '../public/inbox-quick-decisions.js';

test('Bot white-box SOUL.md creates timestamped backups before every edit, syncs DB, and enforces ownerOnly isolation', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-soul-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const alwaysOn = new AlwaysOnStore(path.join(root, 'super-agent.db'));
  const workstation = new WorkstationStore(alwaysOn.db);
  t.after(() => alwaysOn.close());

  let tick = 0;
  const botSoulStore = createBotSoulStore({
    directory: path.join(root, 'bots'),
    workstation,
    now: () => new Date(Date.UTC(2026, 11, 20, 10, 0, tick++)),
  });

  const liveSession = {
    name: 'research',
    createdAt: 1000,
    agent: { kind: 'codex', id: 'thread-1', cwd: root },
  };
  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountWorkstationRoutes(app, {
    store: workstation,
    sessions: async () => [liveSession],
    ownerOnly,
    botSoulStore,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = (url, method = 'GET', body, owner = true) => fetch(base + url, {
    method,
    headers: {
      Authorization: owner ? 'Bearer owner' : 'Bearer share',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  const createdRes = await req('/api/workstation/bots', 'POST', {
    name: '投研助手',
    purpose: '跟踪季度财报',
    instructions: '默认使用非 GAAP 口径并附原文链接',
    target: { session: 'research', createdAt: 1000, provider: 'codex', threadId: 'thread-1' },
  });
  assert.equal(createdRes.status, 201);
  const bot = await createdRes.json();

  // Share tokens must receive 403 on all SOUL endpoints
  assert.equal((await req(`/api/workstation/bots/${bot.id}/soul`, 'GET', undefined, false)).status, 403);
  assert.equal((await req(`/api/workstation/bots/${bot.id}/soul`, 'PUT', { content: 'hack' }, false)).status, 403);
  assert.equal((await req(`/api/workstation/bots/${bot.id}/soul/backups`, 'GET', undefined, false)).status, 403);

  // Initial SOUL.md is auto-initialized on disk
  const initial = await (await req(`/api/workstation/bots/${bot.id}/soul`)).json();
  assert.equal(initial.exists, true);
  assert.match(initial.content, /跟踪季度财报/);
  assert.equal(initial.backups.length, 0);

  // Editing SOUL.md creates a timestamped backup and syncs DB purpose/instructions
  const updatedMarkdown = [
    '# 投研助手 · SOUL',
    '',
    '## 职责（Purpose）',
    '跟踪美股与港股季报及电话会纪要',
    '',
    '## 行为准则与偏好（Instructions）',
    '结论先行，区分事实与推测',
    '',
    '## 进化规则（Evolution Rules）',
    '- [2026-12-20] 始终核对分部营收口径',
  ].join('\n');

  const putRes = await req(`/api/workstation/bots/${bot.id}/soul`, 'PUT', { content: updatedMarkdown });
  assert.equal(putRes.status, 200);
  const putBody = await putRes.json();
  assert.match(putBody.backupFile, /^SOUL\.backup-\d{8}-\d{6}-\d{3}\.md$/);

  const syncedBot = workstation.bot(bot.id);
  assert.equal(syncedBot.purpose, '跟踪美股与港股季报及电话会纪要');
  assert.match(syncedBot.instructions, /结论先行/);
  assert.match(syncedBot.instructions, /始终核对分部营收口径/);

  const backups = await (await req(`/api/workstation/bots/${bot.id}/soul/backups`)).json();
  assert.equal(backups.backups.length, 1);
  assert.equal(backups.backups[0].fileName, putBody.backupFile);

  // Parsed sections sanity check
  const parsed = extractSoulSections(updatedMarkdown);
  assert.equal(parsed.purpose, '跟踪美股与港股季报及电话会纪要');
  assert.match(parsed.instructions, /始终核对分部营收口径/);

  // CLI bot soul show / write / backups
  const soulFile = path.join(root, 'new-soul.md');
  await fs.writeFile(soulFile, updatedMarkdown + '\n- [2026-12-20] 追加约束\n');
  const cliRead = await runCodeck(['bot', 'soul', '投研助手'], {}, {
    request: async (_c, endpoint, method, body) => (await req(endpoint, method || 'GET', body)).json(),
  });
  assert.match(formatClientResult(cliRead), /投研助手/);

  const cliWrite = await runCodeck(['bot', 'soul', '投研助手', '--file', soulFile], {}, {
    request: async (_c, endpoint, method, body) => (await req(endpoint, method || 'GET', body)).json(),
  });
  assert.match(cliWrite.backupFile, /^SOUL\.backup-/);

  const cliBackups = await runCodeck(['bot', 'soul-backups', '投研助手'], {}, {
    request: async (_c, endpoint) => (await req(endpoint)).json(),
  });
  assert.equal(cliBackups.backups.length, 2);
});

test('Nightly Review generates Bot SOUL.md Diff proposals, never writes before approval, and injects approved rules into Inbox dispatch', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-soul-loop-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'repo');
  await fs.mkdir(projectDir, { recursive: true });

  const alwaysOn = new AlwaysOnStore(path.join(root, 'super-agent.db'));
  const workstation = new WorkstationStore(alwaysOn.db);
  t.after(() => alwaysOn.close());

  const botSoulStore = createBotSoulStore({
    directory: path.join(root, 'bots'),
    workstation,
  });

  const liveSession = {
    name: 'research',
    createdAt: 1000,
    activityAt: 2000,
    status: 'worked',
    cwd: projectDir,
    agent: { kind: 'codex', id: 'thread-1', cwd: projectDir },
  };
  const bot = workstation.createBot({
    name: '投研助手',
    purpose: '财报复盘',
    instructions: '客观中立',
    target: { session: 'research', createdAt: 1000, provider: 'codex', threadId: 'thread-1' },
  });
  await botSoulStore.syncFromBot(bot);

  const nightly = createNightlyReviewStore({
    directory: path.join(root, 'nightly'),
    workstation,
    botSoulStore,
    listSessions: async () => [liveSession],
    openThread: async () => ({
      thread: {
        turns: [
          { items: [{ type: 'userMessage', text: '不对，财报同比必须同时给出固定汇率口径' }] },
        ],
      },
    }),
    now: () => new Date('2026-12-20T23:10:00+08:00'),
  });

  const report = await nightly.run({ date: '2026-12-20', force: true });
  assert.equal(report.proposals.length, 1);
  const p1 = report.proposals[0];
  assert.equal(p1.botId, bot.id);
  assert.equal(p1.botName, '投研助手');
  assert.equal(p1.target, `bots/${bot.id}/SOUL.md`);
  assert.match(p1.soulDiff, /\+- \[2026-12-20 · P1\] 不对，财报同比必须同时给出固定汇率口径/);

  // Before explicit approval, SOUL.md MUST remain untouched!
  const before = await botSoulStore.read(bot.id);
  assert.doesNotMatch(before.content, /固定汇率口径/);
  assert.equal(before.backups.length, 0);

  // Unified Inbox surfaces quickDecisions with soulDiff & recommended action
  const dispatchedTexts = [];
  const inbox = createWorkstationInbox({
    workstation,
    alwaysOnStore: alwaysOn,
    nightlyReviewStore: nightly,
    botSoulStore,
    interactions: { list: async () => [liveSession], pending: async () => [] },
    resolveDir: async (d) => d,
    create: async ({ name, provider, text }) => {
      dispatchedTexts.push(text);
      return { provider, tmuxSession: name, paneId: '%55' };
    },
  });
  const snap = await inbox.snapshot();
  assert.equal(snap.quickDecisions.length, 1);
  assert.equal(snap.quickDecisions[0].kind, 'nightly');
  assert.equal(snap.quickDecisions[0].recommendedAction.id, 'approve_soul');
  assert.match(snap.quickDecisions[0].soulDiff, /固定汇率口径/);

  // Explicit approval with applyToSoul: true backs up SOUL.md and appends rule atomically
  const decided = await nightly.decide('2026-12-20', 'P1', 'approved', { applyToSoul: true, note: '采纳' });
  assert.equal(decided.proposals[0].status, 'approved');
  assert.equal(decided.proposals[0].soulApplied.botId, bot.id);
  assert.match(decided.proposals[0].soulApplied.backupFile, /^SOUL\.backup-/);

  const after = await botSoulStore.read(bot.id);
  assert.match(after.content, /固定汇率口径/);
  assert.equal(after.backups.length, 1);

  // Subsequent Bot proposal dispatch injects SOUL.md rules automatically
  const { proposal } = await inbox.createProposal({
    title: '分析 Q4 季报',
    prompt: '请整理 Q4 财报摘要',
    botId: bot.id,
    project: { provider: 'codex', cwd: projectDir },
  });
  await inbox.acceptProposal(proposal.id);
  assert.equal(dispatchedTexts.length, 1);
  assert.match(dispatchedTexts[0], /Bot SOUL 准则/);
  assert.match(dispatchedTexts[0], /固定汇率口径/);
});

test('Inbox quick-decision keyboard shortcuts, focus cycling, and SOUL diff classification work cleanly', () => {
  assert.equal(resolveQuickDecisionShortcut({ key: 'j', target: { tagName: 'BODY' } }), 'next');
  assert.equal(resolveQuickDecisionShortcut({ key: 'k', target: { tagName: 'BODY' } }), 'prev');
  assert.equal(resolveQuickDecisionShortcut({ key: 't', target: { tagName: 'BODY' } }), 'accept');
  assert.equal(resolveQuickDecisionShortcut({ key: 's', target: { tagName: 'BODY' } }), 'skip');
  // Must ignore shortcuts while typing in inputs/textareas/contentEditable or with modifier keys
  assert.equal(resolveQuickDecisionShortcut({ key: 't', target: { tagName: 'INPUT' } }), null);
  assert.equal(resolveQuickDecisionShortcut({ key: 's', target: { tagName: 'TEXTAREA' } }), null);
  assert.equal(resolveQuickDecisionShortcut({ key: 'j', target: { tagName: 'DIV', isContentEditable: true } }), null);
  assert.equal(resolveQuickDecisionShortcut({ key: 't', metaKey: true, target: { tagName: 'BODY' } }), null);

  assert.equal(clampDecisionIndex(5, 3), 2);
  assert.equal(clampDecisionIndex(0, 0), -1);
  assert.equal(nextDecisionIndex(2, 3, 'next'), 0);
  assert.equal(nextDecisionIndex(0, 3, 'prev'), 2);

  const classified = classifyDiffLines('--- a\n+++ b\n@@ h @@\n-old\n+new\n ctx');
  assert.deepEqual(classified.map((c) => c.kind), ['meta', 'meta', 'hunk', 'del', 'add', 'ctx']);
});

test('BotSoulStore preserves $&/$\' patterns in bot.purpose and serializes concurrent appendEvolutionRule writes per bot', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-soul-hardening-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const alwaysOn = new AlwaysOnStore(path.join(root, 'super-agent.db'));
  const workstation = new WorkstationStore(alwaysOn.db);
  t.after(() => alwaysOn.close());
  const botSoulStore = createBotSoulStore({ directory: path.join(root, 'bots'), workstation });

  const bot = workstation.createBot({
    name: '量化主管',
    purpose: '初始职责',
    instructions: '保留原指令',
    target: { session: 'quant', createdAt: 1000, provider: 'codex', threadId: 'thr-quant' },
  });
  await botSoulStore.syncFromBot(bot);

  // Updating purpose with $& and $' must NOT expand replacement patterns or duplicate sections
  const updated = workstation.updateBot(bot.id, { purpose: "Track $& and $' PnL $$ daily" });
  const synced = await botSoulStore.syncFromBot(updated);
  assert.ok(synced.content.includes("Track $& and $' PnL $$ daily"));
  assert.equal((synced.content.match(/## 职责（Purpose）/g) || []).length, 1);
  assert.equal((synced.content.match(/保留原指令/g) || []).length, 1);

  // Concurrent appendEvolutionRule calls for the same bot must preserve BOTH rules without lost updates
  await Promise.all([
    botSoulStore.appendEvolutionRule(bot.id, { date: '2026-12-26', proposalId: 'P1', rule: '规则甲：核对成交量口径' }),
    botSoulStore.appendEvolutionRule(bot.id, { date: '2026-12-27', proposalId: 'P2', rule: '规则乙：检查滑点假设' }),
  ]);
  const finalSoul = await botSoulStore.read(bot.id);
  assert.match(finalSoul.content, /规则甲：核对成交量口径/);
  assert.match(finalSoul.content, /规则乙：检查滑点假设/);

  // Rejected write inside withBotLock must NOT trigger unhandledRejection or wedge subsequent writes
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await assert.rejects(botSoulStore.write(bot.id, '   '), /不能为空/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(unhandled.length, 0, 'withBotLock must neutralize rejected queue tail');
    const afterReject = await botSoulStore.appendEvolutionRule(bot.id, { date: '2026-12-27', proposalId: 'P3', rule: '规则丙：失败后不阻塞队列' });
    assert.match(afterReject.content, /规则丙：失败后不阻塞队列/);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
