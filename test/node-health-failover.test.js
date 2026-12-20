import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
  isFailoverEligibleError,
  resolveFailoverChain,
  runWithExplicitFailover,
} from '../src/provider-failover.js';
import { createNodeHealthMonitor, mountNodeHealthRoutes } from '../src/node-health.js';
import { AlwaysOnStore } from '../src/always-on-store.js';
import { WorkstationStore } from '../src/workstation-store.js';
import { createWorkstationAutomations } from '../src/workstation-automations.js';
import { createWorkstationInbox } from '../src/workstation-inbox.js';
import { formatClientResult, runCodeck } from '../src/codeck-client.js';

test('explicit failover never falls back silently and never retries uncertain/started failures', async () => {
  assert.deepEqual(resolveFailoverChain({ primary: 'codex' }), ['codex']);
  assert.deepEqual(
    resolveFailoverChain({ primary: 'codex', fallbacks: ['claude', 'agy', 'qodercli'], dispatchOnly: true }),
    ['codex', 'claude', 'qodercli'],
  );
  assert.equal(isFailoverEligibleError(Object.assign(new Error('429 quota exceeded'), {})), true);
  assert.equal(isFailoverEligibleError(Object.assign(new Error('uncertain'), { notStarted: false })), false);

  // Without explicit fallbacks, failure stops immediately.
  const calls1 = [];
  await assert.rejects(
    runWithExplicitFailover({
      primary: 'codex',
      attempt: async (provider) => {
        calls1.push(provider);
        throw Object.assign(new Error('429 rate limit'), { notStarted: true });
      },
    }),
    (err) => err.requestedProvider === 'codex' && err.realizedProvider === null && err.fallbackAttempts.length === 1,
  );
  assert.deepEqual(calls1, ['codex']);

  // Uncertain failure (notStarted !== true under requireNotStarted: true) MUST NOT retry fallback.
  const calls2 = [];
  await assert.rejects(
    runWithExplicitFailover({
      primary: 'codex',
      fallbacks: ['claude'],
      requireNotStarted: true,
      attempt: async (provider) => {
        calls2.push(provider);
        throw new Error('socket closed after spawn');
      },
    }),
    /socket closed/,
  );
  assert.deepEqual(calls2, ['codex']);

  // Explicit fallback chain records requested vs realized provider transparently.
  const calls3 = [];
  const res = await runWithExplicitFailover({
    primary: 'codex',
    fallbacks: ['claude', 'qodercli'],
    dispatchOnly: true,
    requireNotStarted: true,
    attempt: async (provider) => {
      calls3.push(provider);
      if (provider === 'codex') throw Object.assign(new Error('codex quota exhausted'), { notStarted: true });
      return { provider, paneId: '%9' };
    },
  });
  assert.deepEqual(calls3, ['codex', 'claude']);
  assert.equal(res.requestedProvider, 'codex');
  assert.equal(res.realizedProvider, 'claude');
  assert.equal(res.fallbackUsed, true);
  assert.equal(res.fallbackAttempts.length, 2);
  assert.equal(res.fallbackAttempts[0].error, 'codex quota exhausted');
  assert.equal(res.fallbackAttempts[1].ok, true);
});

test('node health monitor detects overload, zombie panes, stale worktrees, and enforces ownerOnly on /api/system/health', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-health-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const wtRoot = path.join(root, 'worktrees');
  const activeWt = path.join(wtRoot, 'active-wt');
  const staleWt = path.join(wtRoot, 'stale-wt');
  await fs.mkdir(activeWt, { recursive: true });
  await fs.mkdir(staleWt, { recursive: true });
  const oldDate = new Date(Date.now() - 100 * 3_600_000);
  await fs.utimes(staleWt, oldDate, oldDate);

  let metrics = { cores: 4, loadavg: [1.0, 0.8, 0.5], totalMem: 1000, freeMem: 600, uptimeSeconds: 3600 };
  const monitor = createNodeHealthMonitor({
    worktreeRoot: wtRoot,
    listSessions: async () => [{ name: 'dev', status: 'working', cwd: activeWt }],
    listPanes: async () => [{ session: 'old', paneId: '%3', dead: true, command: 'bash' }],
    probeBinary: async (bin) => ({ available: bin !== 'qodercli', path: bin === 'qodercli' ? null : `/usr/bin/${bin}` }),
    systemMetrics: () => metrics,
  });

  const degraded = await monitor.snapshot();
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.deferNonUrgent, false);
  assert.equal(degraded.sessions.zombiePanes.length, 1);
  assert.equal(degraded.worktrees.staleCount, 1);
  assert.equal(degraded.providers.codex.available, true);
  assert.equal(degraded.providers.qodercli.available, false);

  // Push CPU load over threshold -> overloaded + deferNonUrgent = true
  metrics = { cores: 4, loadavg: [8.0, 6.0, 4.0], totalMem: 1000, freeMem: 50, uptimeSeconds: 3600 };
  const guard = await monitor.shouldDeferNonUrgent();
  assert.equal(guard.defer, true);
  assert.equal(guard.status, 'overloaded');
  assert.match(guard.reason, /CPU 负载过高/);
  assert.match(guard.reason, /内存占用过高/);

  const app = express();
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountNodeHealthRoutes(app, { ownerOnly, healthMonitor: monitor });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  assert.equal((await fetch(`${base}/api/system/health`, { headers: { Authorization: 'Bearer share' } })).status, 403);
  const ok = await fetch(`${base}/api/system/health?refresh=1`, { headers: { Authorization: 'Bearer owner' } });
  assert.equal(ok.status, 200);
  const json = await ok.json();
  assert.equal(json.status, 'overloaded');

  // CLI command & formatter
  const cliEndpoints = [];
  const cliResult = await runCodeck(['health', '--refresh'], {}, {
    request: async (_c, endpoint) => { cliEndpoints.push(endpoint); return json; },
  });
  assert.deepEqual(cliEndpoints, ['/api/system/health?refresh=1']);
  assert.match(formatClientResult(cliResult), /节点状态：overloaded/);
});

test('overloaded node health monitor defers non-urgent automation dispatch and inbox proposal failover records realizedProvider', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-failover-int-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'repo');
  await fs.mkdir(projectDir, { recursive: true });
  const alwaysOn = new AlwaysOnStore(path.join(root, 'super-agent.db'));
  const workstation = new WorkstationStore(alwaysOn.db);
  t.after(() => alwaysOn.close());

  let overloaded = true;
  const createdCalls = [];
  const automations = createWorkstationAutomations({
    store: alwaysOn,
    tracking: workstation,
    listSessions: async () => [],
    send: async () => ({ submissionStatus: 'submitted' }),
    wake: () => {},
    healthMonitor: {
      shouldDeferNonUrgent: async () => (overloaded
        ? { defer: true, status: 'overloaded', reason: 'CPU 过载' }
        : { defer: false, status: 'healthy', reason: null }),
    },
    create: async (task) => {
      createdCalls.push(task.provider);
      if (task.provider === 'codex') throw Object.assign(new Error('codex 429'), { notStarted: true });
      return { provider: task.provider, tmuxSession: task.name, paneId: '%19' };
    },
  });

  // Insert an enqueued automation timer + event with explicit fallbackProviders
  alwaysOn.putTimer({
    id: 'ws-test-1',
    scopeKey: 'workstation:ws-test-1',
    kind: 'schedule',
    dueAt: Date.now(),
    recurrenceMs: 3600_000,
    reason: '定期检查',
    provider: 'codex',
    cwd: projectDir,
    payload: { workstation: { cwd: projectDir, fallbackProviders: ['claude'] } },
  });
  const ev = alwaysOn.enqueueEvent({
    scopeKey: 'workstation:ws-test-1',
    source: 'timer',
    payload: {
      timerId: 'ws-test-1',
      reason: '定期检查',
      provider: 'codex',
      workstation: { cwd: projectDir, fallbackProviders: ['claude'] },
    },
  });
  const nowTs = Date.now();
  alwaysOn.db.prepare("INSERT INTO timer_checks(timer_id,occurrence,due_at,checked_at,status,event_id) VALUES(?,?,?,?,'enqueued',?)")
    .run('ws-test-1', 'occ-1', nowTs, nowTs, ev.event.id);

  const helpers = { markSubmitting: () => {} };
  const deferred = await automations.dispatch('workstation:ws-test-1', [ev.event], helpers);
  assert.equal(deferred.status, 'requeue');
  assert.deepEqual(createdCalls, []);

  // Once load drops, explicit fallback kicks in cleanly when codex fails with notStarted.
  overloaded = false;
  const dispatched = await automations.dispatch('workstation:ws-test-1', [ev.event], helpers);
  assert.equal(dispatched.status, 'done');
  assert.equal(dispatched.requestedProvider, 'codex');
  assert.equal(dispatched.realizedProvider, 'claude');
  assert.equal(dispatched.fallbackUsed, true);
  assert.deepEqual(createdCalls, ['codex', 'claude']);

  // Inbox proposal explicit fallback
  const inboxCreated = [];
  const inbox = createWorkstationInbox({
    workstation,
    alwaysOnStore: alwaysOn,
    interactions: { list: async () => [], pending: async () => [] },
    resolveDir: async (d) => d,
    create: async (task) => {
      inboxCreated.push(task.provider);
      if (task.provider === 'codex') throw Object.assign(new Error('codex unavailable'), { notStarted: true });
      return { provider: task.provider, tmuxSession: task.name, paneId: '%21' };
    },
  });
  const { proposal } = await inbox.createProposal({
    title: '显式降级派工验证',
    prompt: '执行检查',
    project: { provider: 'codex', cwd: projectDir },
  });
  const accepted = await inbox.acceptProposal(proposal.id, { fallbackProviders: ['qodercli'] });
  assert.deepEqual(inboxCreated, ['codex', 'qodercli']);
  assert.equal(accepted.proposal.dispatchResult.requestedProvider, 'codex');
  assert.equal(accepted.proposal.dispatchResult.realizedProvider, 'qodercli');
  assert.equal(accepted.proposal.dispatchResult.fallbackUsed, true);
  assert.equal(accepted.proposal.dispatchResult.fallbackAttempts.length, 2);
});
