import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import {
  AGENT_PROVIDER_IDS,
  CLIENT_IDS,
  COUNCIL_PROVIDER_IDS,
  DISPATCH_PROVIDER_IDS,
  TELEGRAM_PROVIDER_IDS,
  buildClientLaunchCommand,
  detectAgentKindFromCommandLine,
  getProviderAdapter,
  isAgentProvider,
  isDispatchProvider,
  isProviderPromptReady,
  isTelegramProvider,
  isValidClient,
  listProviderAdapters,
  resolveAgyProxyUrl,
} from '../src/provider-registry.js';
import { CORE_CONTROL_PLANE_CONCEPTS, createControlPlane, mountControlPlaneRoutes } from '../src/control-plane.js';
import { AlwaysOnStore } from '../src/always-on-store.js';
import { WorkstationStore } from '../src/workstation-store.js';

test('provider registry is the single source of truth for capabilities, launch commands, process detection, and prompt readiness', () => {
  assert.deepEqual(CLIENT_IDS, ['shell', 'codex', 'claude', 'qodercli', 'agy']);
  assert.deepEqual(AGENT_PROVIDER_IDS, ['codex', 'claude', 'qodercli', 'agy']);
  assert.deepEqual(DISPATCH_PROVIDER_IDS, ['codex', 'claude', 'qodercli']);
  assert.deepEqual(TELEGRAM_PROVIDER_IDS, ['codex', 'claude', 'qodercli', 'agy']);
  assert.deepEqual(COUNCIL_PROVIDER_IDS, ['codex', 'claude', 'qodercli', 'agy']);

  assert.equal(isValidClient('agy'), true);
  assert.equal(isValidClient('unknown'), false);
  assert.equal(isAgentProvider('shell'), false);
  assert.equal(isAgentProvider('codex'), true);
  assert.equal(isDispatchProvider('agy'), false);
  assert.equal(isDispatchProvider('claude'), true);
  assert.equal(isTelegramProvider('qodercli'), true);
  assert.equal(isTelegramProvider('agy'), true);

  assert.match(buildClientLaunchCommand('agy', 'new'), /HTTP_PROXY=http:\/\/127\.0\.0\.1:7890.*agy --dangerously-skip-permissions$/);
  assert.match(buildClientLaunchCommand('agy', 'resume'), /--continue$/);
  assert.equal(buildClientLaunchCommand('codex', 'new'), 'codex --no-alt-screen -c check_for_update_on_startup=false');
  assert.equal(buildClientLaunchCommand('codex', 'resume'), 'codex --no-alt-screen -c check_for_update_on_startup=false resume');
  assert.equal(buildClientLaunchCommand('claude', 'resume'), 'claude --resume');
  assert.throws(() => buildClientLaunchCommand('shell', 'resume'), /Shell 会话不支持恢复模式/);
  assert.throws(() => buildClientLaunchCommand('codex', 'bogus'), /未知的会话启动方式/);

  assert.equal(detectAgentKindFromCommandLine('codex --no-alt-screen'), 'codex');
  assert.equal(detectAgentKindFromCommandLine('codex app-server'), null);
  assert.equal(detectAgentKindFromCommandLine('/home/x/.local/bin/agy --dangerously-skip-permissions'), 'agy');
  assert.equal(detectAgentKindFromCommandLine('agy remote-control start'), null);
  assert.equal(detectAgentKindFromCommandLine('claude --resume'), 'claude');
  assert.equal(detectAgentKindFromCommandLine('/usr/local/bin/qodercli'), 'qodercli');

  assert.equal(isProviderPromptReady('────────\n>\n────────\n? for shortcuts', 'agy'), true);
  assert.equal(isProviderPromptReady('› Ask Codex to do anything\n? for shortcuts', 'codex'), true);
  assert.equal(isProviderPromptReady('❯\n? for shortcuts', 'claude'), true);
  assert.equal(isProviderPromptReady('❯\nqoder ctx 12%', 'qodercli'), true);
  assert.equal(isProviderPromptReady('bash-5.1$', 'codex'), false);

  const dispatchAdapters = listProviderAdapters({ dispatchOnly: true });
  assert.deepEqual(dispatchAdapters.map((a) => a.id), ['codex', 'claude', 'qodercli']);
  assert.ok(getProviderAdapter('codex').councilExecSpec('hello', '/tmp'));
  assert.equal(getProviderAdapter('shell').councilExecSpec('hello'), null);

  assert.equal(resolveAgyProxyUrl({ CODECK_AGY_PROXY: 'http://10.0.0.1:8080' }), 'http://10.0.0.1:8080');
  assert.equal(resolveAgyProxyUrl({ CODECK_AGY_PROXY: '' }), '');
  const prevProxy = process.env.CODECK_AGY_PROXY;
  try {
    process.env.CODECK_AGY_PROXY = '';
    assert.equal(buildClientLaunchCommand('agy', 'new'), 'agy --dangerously-skip-permissions');
    assert.deepEqual(getProviderAdapter('agy').councilExecSpec('hi').env, {});
  } finally {
    if (prevProxy === undefined) delete process.env.CODECK_AGY_PROXY;
    else process.env.CODECK_AGY_PROXY = prevProxy;
  }
});

test('control-plane facade unifies sessions, bots, inbox, pages and enforces ownerOnly isolation', async (t) => {
  const alwaysOnStore = new AlwaysOnStore(':memory:');
  const workstation = new WorkstationStore(alwaysOnStore.db);
  t.after(() => alwaysOnStore.close());

  const sessions = [
    {
      name: 'research',
      createdAt: 1000,
      activityAt: 2000,
      status: 'worked',
      cwd: '/tmp/repo',
      agent: { kind: 'codex', id: 'thread-1', cwd: '/tmp/repo' },
      checkpoint: { progress: { needsUser: '确认口径？' } },
    },
    {
      name: 'builder',
      createdAt: 1200,
      activityAt: 2500,
      status: 'working',
      cwd: '/tmp/repo',
      agent: { kind: 'agy', id: 'thread-2', cwd: '/tmp/repo' },
    },
  ];
  workstation.createBot({
    name: '投研助手',
    purpose: '跟踪公告',
    target: { session: 'research', createdAt: 1000, provider: 'codex', threadId: 'thread-1' },
  });
  alwaysOnStore.createApproval({
    scopeKey: 'butler',
    sessionName: 'research',
    summary: '公开分享',
    action: { kind: 'share' },
    risk: 'defer',
  });

  const controlPlane = createControlPlane({
    listSessions: async () => sessions,
    workstation,
    alwaysOnStore,
    pageStore: { list: async () => [{ id: 'p1', title: '周报', folder: 'reports', updatedAt: '2026-12-20T00:00:00Z' }] },
  });

  const app = express();
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountControlPlaneRoutes(app, { ownerOnly, controlPlane, base: '/api/workstation' });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Share / non-owner tokens must receive 403
  assert.equal((await fetch(`${baseUrl}/api/workstation/control-plane`, { headers: { Authorization: 'Bearer share' } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/providers`, { headers: { Authorization: 'Bearer share' } })).status, 403);

  const cpRes = await fetch(`${baseUrl}/api/workstation/control-plane`, { headers: { Authorization: 'Bearer owner' } });
  assert.equal(cpRes.status, 200);
  const snap = await cpRes.json();
  assert.deepEqual(snap.concepts, [...CORE_CONTROL_PLANE_CONCEPTS]);
  assert.equal(snap.sessions.total, 2);
  assert.equal(snap.sessions.working, 1);
  assert.equal(snap.sessions.needsAttention, 1);
  assert.deepEqual(snap.sessions.byProvider, { codex: 1, agy: 1 });
  assert.equal(snap.bots.total, 1);
  assert.equal(snap.pages.total, 1);
  assert.equal(snap.pages.mode, 'doc-viewer');
  assert.equal(snap.legacyBridge.pendingApprovals, 1);

  const provRes = await fetch(`${baseUrl}/api/providers`, { headers: { Authorization: 'Bearer owner' } });
  assert.equal(provRes.status, 200);
  const provPayload = await provRes.json();
  assert.equal(provPayload.providers.length, 5);
});
