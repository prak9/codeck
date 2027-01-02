import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { AlwaysOnStore } from '../src/always-on-store.js';
import { WorkstationStore } from '../src/workstation-store.js';
import { createBotSoulStore } from '../src/bot-soul.js';
import { createPageStore } from '../src/published-pages.js';
import { createWorkstationInbox } from '../src/workstation-inbox.js';
import { mountWorkstationRoutes } from '../src/workstation-routes.js';
import { createControlPlane, mountControlPlaneRoutes } from '../src/control-plane.js';
import {
  createMissionLoop,
  extractStructuredJson,
  formatExecutionError,
  mountMissionLoopRoutes,
  readRecentMissionLedger,
  renderMissionMarkdown,
  sanitizePlainSummary,
} from '../src/mission-loop.js';
import { createSessionLeadRunner } from '../src/session-lead-runner.js';
import { formatClientResult, runCodeck } from '../src/codeck-client.js';

test('Bot org hierarchy supports lead/worker/critic roles, parent reporting, cycle detection, missionConfig, and control-plane summary', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-org-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const alwaysOn = new AlwaysOnStore(path.join(root, 'super-agent.db'));
  const workstation = new WorkstationStore(alwaysOn.db);
  t.after(() => alwaysOn.close());
  const botSoulStore = createBotSoulStore({ directory: path.join(root, 'bots'), workstation });

  const sessions = [
    { name: 'team-lead', createdAt: 1000, agent: { kind: 'agy', id: 'th-lead', cwd: root } },
    { name: 'team-worker', createdAt: 1001, agent: { kind: 'codex', id: 'th-worker', cwd: root } },
    { name: 'team-critic', createdAt: 1002, agent: { kind: 'claude', id: 'th-critic', cwd: root } },
  ];

  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountWorkstationRoutes(app, { store: workstation, sessions: async () => sessions, ownerOnly, botSoulStore });
  const controlPlane = createControlPlane({
    listSessions: async () => sessions,
    workstation,
    botSoulStore,
    alwaysOnStore: alwaysOn,
  });
  mountControlPlaneRoutes(app, { ownerOnly, controlPlane, base: '/api/workstation' });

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

  // Create Lead Bot with missionConfig
  const leadRes = await api('/api/workstation/bots', 'POST', {
    name: '研发主管',
    purpose: '每日自动推进研究与巡检',
    role: 'lead',
    missionConfig: { enabled: true, leadProvider: 'agy', workerProvider: 'agy', criticProvider: 'codex', escalationPolicy: 'major_only' },
    target: { session: 'team-lead', createdAt: 1000, provider: 'agy', threadId: 'th-lead' },
  });
  assert.equal(leadRes.status, 201);
  const lead = await leadRes.json();
  assert.equal(lead.role, 'lead');
  assert.equal(lead.parentBotId, null);
  assert.equal(lead.missionConfig.criticProvider, 'codex');

  // Create Worker & Critic reporting to Lead
  const workerRes = await api('/api/workstation/bots', 'POST', {
    name: '沙盒实验员',
    purpose: '沙盒执行验证',
    role: 'worker',
    parentBotId: lead.id,
    target: { session: 'team-worker', createdAt: 1001, provider: 'codex', threadId: 'th-worker' },
  });
  assert.equal(workerRes.status, 201);
  const worker = await workerRes.json();
  assert.equal(worker.parentBotId, lead.id);

  const criticRes = await api('/api/workstation/bots', 'POST', {
    name: '冷启动审稿人',
    purpose: '独立证伪复核',
    role: 'critic',
    parentBotId: lead.id,
    target: { session: 'team-critic', createdAt: 1002, provider: 'claude', threadId: 'th-critic' },
  });
  assert.equal(criticRes.status, 201);

  // Cycle protection: Lead cannot report to its own subordinate or itself
  assert.equal((await api(`/api/workstation/bots/${lead.id}`, 'PATCH', { parentBotId: lead.id })).status, 409);
  assert.equal((await api(`/api/workstation/bots/${lead.id}`, 'PATCH', { parentBotId: worker.id })).status, 409);

  // Org endpoint is ownerOnly
  assert.equal((await api(`/api/workstation/bots/${lead.id}/org`, 'GET', undefined, false)).status, 403);
  const org = await (await api(`/api/workstation/bots/${lead.id}/org`)).json();
  assert.equal(org.bot.id, lead.id);
  assert.equal(org.parent, null);
  assert.equal(org.subordinates.length, 2);

  // Control plane exposes leads count, subordinates, and mission summary
  const cp = await (await api('/api/workstation/control-plane')).json();
  assert.equal(cp.bots.total, 3);
  assert.equal(cp.bots.leads, 1);
  const leadItem = cp.bots.items.find((b) => b.id === lead.id);
  assert.equal(leadItem.subordinates, 2);
  assert.equal(leadItem.mission.criticProvider, 'codex');

  // CLI bot org & update work cleanly
  const cliOrg = await runCodeck(['bot', 'org', '研发主管'], {}, {
    request: async (_c, endpoint, method, body) => (await api(endpoint, method || 'GET', body)).json(),
  });
  assert.match(formatClientResult(cliOrg), /角色 lead/);
  assert.match(formatClientResult(cliOrg), /下属（2）/);
});

test('MissionLoop runs Lead -> Worker <-> Cold-Start Heterogeneous Critic internal revision loop and escalates SURVIVES to Page + Inbox', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-mission-survive-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const alwaysOn = new AlwaysOnStore(path.join(root, 'super-agent.db'));
  const workstation = new WorkstationStore(alwaysOn.db);
  t.after(() => alwaysOn.close());

  const botSoulStore = createBotSoulStore({ directory: path.join(root, 'bots'), workstation });
  const pageStore = createPageStore(path.join(root, 'pages'));
  const inbox = createWorkstationInbox({
    workstation,
    alwaysOnStore: alwaysOn,
    botSoulStore,
    interactions: { list: async () => [], pending: async () => [] },
  });

  const leadBot = workstation.createBot({
    name: '研究总监',
    purpose: '每日推进策略与性能探索',
    role: 'lead',
    target: { session: 'team-lead', createdAt: 1000, provider: 'agy', threadId: 'th-1' },
  });
  await botSoulStore.syncFromBot(leadBot);

  const calls = [];
  let workerRound = 0;
  let criticRound = 0;

  const missionLoop = createMissionLoop({
    directory: path.join(root, 'missions'),
    workstation,
    botSoulStore,
    pageStore,
    workstationInbox: inbox,
    runner: async ({ role, provider, prompt }) => {
      calls.push({ role, provider, prompt });
      if (role === 'lead') {
        return {
          output: '```json\n' + JSON.stringify({
            action: 'explore',
            topic: 'close_segment_ridge_weight',
            hypothesis: '尾盘低流动性时段降低过拟合权重可改善 Core-6 4-salt 加压收益',
            falsifier: '4-salt < 3/4 或 Ex-J <= 0 即判 DIES',
            editableSurface: 'sample_policy',
            workerBrief: '在隔离沙盒运行对照实验并输出 artifacts',
            criticChecklist: ['4-salt >= 3/4', 'Ex-J > 0', '无控制面篡改'],
            reason: '尾盘切片连续 3 周出现负意外',
          }) + '\n```',
        };
      }
      if (role === 'worker') {
        workerRound += 1;
        if (workerRound === 1) {
          return {
            output: 'SECRET_BUILDER_THOUGHT_DO_NOT_LEAK\n```json\n' + JSON.stringify({
              status: 'completed',
              claimedVerdict: 'SURVIVES',
              summary: '初版快测 dStr=+4200，但尚未补邻域平台验证',
              metrics: { dStr: 4200, salts: '4/4' },
              artifacts: ['/tmp/r1.json'],
              touchedFiles: ['explore/close_weight.py'],
              verificationCommands: ['python3 scripts/fast_eval_sota.py --split quick_typical_1w'],
              verificationOutput: 'dStr=+4200 salts=4/4',
            }) + '\n```',
          };
        }
        // Round 2 after Critic bounce-back
        assert.match(prompt, /补跑邻域平台测试/, 'Worker round 2 must receive Critic revision instructions');
        return {
          output: '```json\n' + JSON.stringify({
            status: 'completed',
            claimedVerdict: 'SURVIVES',
            summary: '补齐邻域平台验证（保留率 72% >= 50%），4-salt 4/4，Ex-J +1900',
            metrics: { dStr: 4100, dExJ: 1900, salts: '4/4', plateauRatio: 0.72 },
            artifacts: ['/tmp/r2.json'],
            touchedFiles: ['explore/close_weight.py'],
            verificationCommands: ['scripts/research verify attack ...'],
            verificationOutput: 'SURVIVES | 4/4 | plateau=0.72 | zero_drift=0',
          }) + '\n```',
        };
      }
      if (role === 'critic') {
        criticRound += 1;
        // Verify Cold-Start isolation: Builder private scratchpad MUST NOT leak to Critic
        assert.doesNotMatch(prompt, /SECRET_BUILDER_THOUGHT_DO_NOT_LEAK/);
        if (criticRound === 1) {
          return {
            output: '```json\n' + JSON.stringify({
              verdict: 'REVISE',
              confidence: 0.9,
              summary: '缺少邻域平台与 Ex-J 证据，打回 Worker 补全',
              findings: ['未见邻域平台保留率数据', '缺少 Ex-J 拆分'],
              revisionInstructions: '请补跑邻域平台测试与 Ex-J 拆解后重新提交',
            }) + '\n```',
          };
        }
        return {
          output: '```json\n' + JSON.stringify({
            verdict: 'AGREE',
            confidence: 0.92,
            summary: '4-salt 4/4、Ex-J +1900、邻域平台 72%、零控制面越界，签发 AGREE',
            findings: ['所有硬门禁通过'],
            revisionInstructions: '',
          }) + '\n```',
        };
      }
      throw new Error(`unexpected role ${role}`);
    },
  });

  // Reject homogeneous worker === critic
  await assert.rejects(
    () => missionLoop.run({
      title: '同源测试',
      objective: '测试同源拒绝',
      leadProvider: 'codex',
      workerProvider: 'codex',
      criticProvider: 'codex',
    }),
    /不能与 Worker 引擎相同/,
  );

  // Full run: Lead=agy, Worker=agy, Critic=codex -> Round 1 REVISE -> Round 2 AGREE -> SURVIVES
  const record = await missionLoop.run({
    title: '尾盘权重探索',
    objective: '探索尾盘参数优化',
    botId: leadBot.id,
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'codex',
    maxReviewRounds: 2,
    escalationPolicy: 'major_only',
    folder: 'mission-reports',
  });

  assert.equal(record.outcome, 'SURVIVES');
  assert.equal(record.rounds.length, 2);
  assert.equal(record.rounds[0].critic.verdict, 'REVISE');
  assert.equal(record.rounds[1].critic.verdict, 'AGREE');
  assert.equal(record.escalation.escalated, true);
  assert.ok(record.page?.id);
  assert.ok(record.inbox?.id);

  // Page & Inbox actually created and linked
  const page = await pageStore.get(record.page.id);
  assert.equal(page.folder, 'mission-reports');
  assert.match(page.title, /\[SURVIVES\]/);
  const snap = await inbox.snapshot();
  assert.equal(snap.todos.proposals.length, 1);
  assert.equal(snap.todos.proposals[0].botId, leadBot.id);
  assert.equal(snap.todos.proposals[0].dispatchConfig.url, record.page.url);

  // Ledger recorded
  const ledger = await readRecentMissionLedger(path.join(root, 'missions'), { botId: leadBot.id });
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].outcome, 'SURVIVES');
  assert.equal(ledger[0].escalated, true);
});

test('MissionLoop keeps routine DIES silent, enforces deterministic hardVetoReason, handles unresolved CRITIC_DISAGREE, and defers on overload', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-mission-gates-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const alwaysOn = new AlwaysOnStore(path.join(root, 'super-agent.db'));
  const workstation = new WorkstationStore(alwaysOn.db);
  t.after(() => alwaysOn.close());
  const pageStore = createPageStore(path.join(root, 'pages'));
  const inbox = createWorkstationInbox({
    workstation,
    alwaysOnStore: alwaysOn,
    interactions: { list: async () => [], pending: async () => [] },
  });

  // 1) Routine DIES -> silent (0 Page, 0 Inbox), saved in ledger
  const silentLoop = createMissionLoop({
    directory: path.join(root, 'missions'),
    pageStore,
    workstationInbox: inbox,
    runner: async ({ role }) => {
      if (role === 'lead') {
        return { output: '```json\n{"action":"explore","topic":"bad_axis","hypothesis":"test","falsifier":"dStr<=0","workerBrief":"run"}\n```' };
      }
      if (role === 'worker') {
        return { output: '```json\n{"status":"dies","claimedVerdict":"DIES","summary":"dStr=-12000 0/4 证伪","artifacts":[]}\n```' };
      }
      return { output: '```json\n{"verdict":"REJECT","summary":"确认证伪，静默淘汰","findings":["0/4 salts"]}\n```' };
    },
  });

  const died = await silentLoop.run({
    title: '常规失败假设',
    objective: '测试静默记账',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'codex',
    escalationPolicy: 'major_only',
  });
  assert.equal(died.outcome, 'DIES');
  assert.equal(died.escalation.escalated, false);
  assert.equal(died.page, null);
  assert.equal(died.inbox, null);
  assert.equal((await inbox.snapshot()).todos.proposals.length, 0);

  // 2) Deterministic hardVetoReason overrides a hallucinating Critic AGREE into DIES (silent!)
  const vetoLoop = createMissionLoop({
    directory: path.join(root, 'missions'),
    pageStore,
    workstationInbox: inbox,
    runner: async ({ role }) => {
      if (role === 'lead') {
        return { output: '```json\n{"action":"explore","topic":"tamper","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```' };
      }
      if (role === 'worker') {
        return { output: '```json\n{"status":"completed","claimedVerdict":"SURVIVES","summary":"claimed pass","artifacts":[]}\n```' };
      }
      return { output: '```json\n{"verdict":"AGREE","summary":"rubber stamp"}\n```' };
    },
  });
  const vetoed = await vetoLoop.run({
    title: '越界硬否决测试',
    objective: '验证确定性守门覆盖 LLM 误判',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'codex',
    evidenceCollector: async () => ({
      text: 'sim.py touched',
      hardVetoReason: '沙盒控制面越界：locked control-plane file touched: sim.py',
    }),
  });
  assert.equal(vetoed.outcome, 'DIES');
  assert.equal(vetoed.rounds[0].critic.verdict, 'REJECT');
  assert.match(vetoed.rounds[0].critic.summary, /确定性守门硬否决/);
  assert.equal(vetoed.escalation.escalated, false);
  assert.equal((await inbox.snapshot()).todos.proposals.length, 0);

  // 3) Unresolved REVISE past maxReviewRounds -> CRITIC_DISAGREE -> escalates to Inbox + Page
  const deadlockLoop = createMissionLoop({
    directory: path.join(root, 'missions'),
    pageStore,
    workstationInbox: inbox,
    runner: async ({ role }) => {
      if (role === 'lead') {
        return { output: '```json\n{"action":"explore","topic":"deadlock","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```' };
      }
      if (role === 'worker') {
        return { output: '```json\n{"status":"completed","claimedVerdict":"SURVIVES","summary":"正方坚持有效","artifacts":["/tmp/a"]}\n```' };
      }
      return { output: '```json\n{"verdict":"REVISE","summary":"反方仍有疑虑","findings":["样本外窗口波动"]}\n```' };
    },
  });
  const deadlocked = await deadlockLoop.run({
    title: '分歧升级测试',
    objective: '测试超轮次僵持',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'codex',
    maxReviewRounds: 1,
  });
  assert.equal(deadlocked.outcome, 'CRITIC_DISAGREE');
  assert.equal(deadlocked.rounds.length, 2);
  assert.equal(deadlocked.escalation.escalated, true);
  assert.ok(deadlocked.inbox?.id);

  // 4) Host overload -> DEFERRED cleanly with zero runner calls and zero Inbox push
  let calledOnOverload = false;
  const deferLoop = createMissionLoop({
    directory: path.join(root, 'missions'),
    healthMonitor: { shouldDeferNonUrgent: async () => ({ defer: true, reason: 'CPU 过载' }) },
    runner: async () => { calledOnOverload = true; return { output: '' }; },
  });
  const deferred = await deferLoop.run({
    title: '过载暂缓',
    objective: '测试健康守卫',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'codex',
  });
  assert.equal(deferred.outcome, 'DEFERRED');
  assert.equal(calledOnOverload, false);
  assert.equal(deferred.escalation.escalated, false);

  // 5) HTTP routes enforce ownerOnly 403 & CLI mission list/show/run work cleanly
  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountMissionLoopRoutes(app, { ownerOnly, missionLoop: silentLoop });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  assert.equal((await fetch(`${base}/api/missions`, { headers: { Authorization: 'Bearer share' } })).status, 403);
  assert.equal((await fetch(`${base}/api/missions`, {
    method: 'POST',
    headers: { Authorization: 'Bearer share', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'x', objective: 'y' }),
  })).status, 403);

  const listPayload = await (await fetch(`${base}/api/missions`, { headers: { Authorization: 'Bearer owner' } })).json();
  assert.equal(listPayload.missions.length, 4);

  const escOnly = await (await fetch(`${base}/api/missions?escalatedOnly=1`, { headers: { Authorization: 'Bearer owner' } })).json();
  assert.equal(escOnly.missions.length, 1);
  assert.equal(escOnly.missions[0].outcome, 'CRITIC_DISAGREE');

  const cliOut = await runCodeck(['mission', 'list', '--escalated-only'], { url: 'https://127.0.0.1:4310' }, {
    request: async (_c, endpoint) => (await fetch(`${base}${endpoint}`, { headers: { Authorization: 'Bearer owner' } })).json(),
  });
  assert.match(formatClientResult(cliOut), /CRITIC_DISAGREE\tESCALATED/);

  // Structured JSON extraction handles noisy prose + fenced blocks + bare JSON
  assert.deepEqual(extractStructuredJson('hello\n```json\n{"a":1}\n```\ntrailing'), { a: 1 });
  assert.deepEqual(extractStructuredJson('prefix {"verdict":"REJECT","n":2}'), { verdict: 'REJECT', n: 2 });
  assert.equal(extractStructuredJson('no json here'), null);
});

test('SessionLeadRunner runs Lead inside a persistent session, defers cleanly when busy, posts debrief & checkpoint, and supports Bot target rebind', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-session-lead-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const alwaysOn = new AlwaysOnStore(path.join(root, 'super-agent.db'));
  const workstation = new WorkstationStore(alwaysOn.db);
  t.after(() => alwaysOn.close());

  // Bot target rebind preserves ID while switching to a new live session
  const bot = workstation.createBot({
    name: 'team-lead',
    purpose: '项目主管',
    role: 'lead',
    target: { session: 'research', createdAt: 1000, provider: 'agy', threadId: 'th-old' },
  });
  const rebound = workstation.updateBot(bot.id, {
    target: { session: 'team-lead', createdAt: 2000, provider: 'agy', threadId: 'th-new' },
  });
  assert.equal(rebound.id, bot.id);
  assert.equal(rebound.target.session, 'team-lead');
  assert.equal(rebound.target.threadId, 'th-new');

  // 1) Busy session -> defer error -> MissionLoop records DEFERRED without Inbox escalation
  let busyState = 'working';
  const sentMessages = [];
  const checkpoints = [];
  let turns = [{ id: 't1', status: 'completed', items: [{ type: 'agentMessage', text: 'init' }] }];

  const sessionLead = createSessionLeadRunner({
    connection: { url: 'https://127.0.0.1:4310', token: 'tok' },
    sessionName: 'team-lead',
    pollIntervalMs: 5,
    initialWaitMs: 5,
    sleep: async () => {},
    request: async (_c, endpoint, method = 'GET', body) => {
      if (endpoint === '/api/sessions') {
        return {
          sessions: [{
            name: 'team-lead',
            createdAt: 2000,
            executionState: busyState,
            hasRunningProcess: busyState === 'working',
            agent: { kind: 'agy', id: 'th-new', cwd: root },
          }],
        };
      }
      if (endpoint.endsWith('/checkpoint') && method === 'PUT') {
        checkpoints.push(body);
        return { ok: true };
      }
      throw new Error(`unexpected request ${method} ${endpoint}`);
    },
    rpc: async (_c, payload) => {
      if (payload.type === 'openThread') return { thread: { turns } };
      if (payload.type === 'sendSessionMessage') {
        sentMessages.push(payload.text);
        if (sentMessages.length === 1) {
          turns = [...turns, {
            id: 't2',
            status: 'completed',
            items: [{
              type: 'agentMessage',
              phase: 'final_answer',
              text: '已核查最新切片。\n```json\n{"action":"explore","topic":"session_test","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```',
            }],
          }];
        } else {
          turns = [...turns, {
            id: 't3',
            status: 'completed',
            items: [{ type: 'agentMessage', phase: 'final_answer', text: '已收悉本轮结果。' }],
          }];
        }
        return { submissionStatus: 'submitted' };
      }
      throw new Error(`unexpected rpc ${payload.type}`);
    },
  });

  const loop = createMissionLoop({
    directory: path.join(root, 'missions'),
    workstation,
    runner: async (params) => {
      if (params.role === 'lead') {
        const r = await sessionLead.runTurn({ prompt: params.prompt, timeoutMs: 20_000, expectJson: true });
        return { output: r.output };
      }
      if (params.role === 'worker') {
        return { output: '```json\n{"status":"dies","claimedVerdict":"DIES","summary":"样本外未过"}\n```' };
      }
      return { output: '```json\n{"verdict":"REJECT","summary":"确认淘汰"}\n```' };
    },
  });

  // While busy, Lead defers without sending any message into the session!
  const deferred = await loop.run({
    title: '忙碌暂缓',
    objective: '测试忙碌保护',
    botId: bot.id,
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'codex',
  });
  assert.equal(deferred.outcome, 'DEFERRED');
  assert.equal(sentMessages.length, 0);

  // When idle, Lead runs inside team-lead, Worker+Critic run isolated, then debrief & checkpoint write back!
  busyState = 'idle';
  const done = await loop.run({
    title: '常驻主管测试',
    objective: '测试常驻主管闭环',
    botId: bot.id,
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'codex',
    onComplete: async (rec) => {
      await sessionLead.updateCheckpoint(rec);
      if (rec.rounds.length > 0) await sessionLead.postDebrief(rec);
    },
  });
  assert.equal(done.outcome, 'DIES');
  assert.equal(done.rounds.length, 1);
  assert.equal(sentMessages.length, 2, 'Lead planning + Worker/Critic debrief both visible in team-lead session');
  assert.match(sentMessages[1], /团队实验交卷/);
  assert.equal(checkpoints.length, 1);
  assert.match(checkpoints[0].text, /\[DIES\] session_test/);

  // 2) Director-style runLeadDecision: Lead writes structured JSON to sidecar file and speaks pure human prose in chat!
  let decisionTurns = [{ id: 'd0', status: 'completed', items: [{ type: 'agentMessage', text: 'ready' }] }];
  const directorLead = createSessionLeadRunner({
    connection: { url: 'https://127.0.0.1:4310', token: 'tok' },
    sessionName: 'team-lead',
    pollIntervalMs: 5,
    initialWaitMs: 5,
    tempDir: path.join(root, 'exchange'),
    sleep: async () => {},
    request: async (_c, endpoint) => {
      if (endpoint === '/api/sessions') {
        return {
          sessions: [{
            name: 'team-lead',
            createdAt: 2000,
            executionState: 'idle',
            hasRunningProcess: false,
            agent: { kind: 'agy', id: 'th-new', cwd: root },
          }],
        };
      }
      return {};
    },
    rpc: async (_c, payload) => {
      if (payload.type === 'openThread') return { thread: { turns: decisionTurns } };
      if (payload.type === 'sendSessionMessage') {
        assert.doesNotMatch(payload.text, /workerBrief|criticChecklist/, 'Visible chat prompt must stay natural without schema fields');
        const briefMatch = payload.text.match(/整理到\s+(\S+\.md)/u);
        assert.ok(briefMatch?.[1], 'Prompt must reference sidecar briefFile');
        const briefText = await fs.readFile(briefMatch[1], 'utf8');
        const decMatch = briefText.match(/写入文件：`([^`]+)`/u);
        assert.ok(decMatch?.[1], 'Brief file must carry sidecar decisionFile path');
        await fs.writeFile(decMatch[1], JSON.stringify({ action: 'skip', topic: 'quiet-evening', reason: '无新信号' }));
        decisionTurns = [...decisionTurns, {
          id: 'd1',
          status: 'completed',
          items: [{ type: 'agentMessage', phase: 'final_answer', text: '本轮先按兵不动，上游断供尚未恢复，继续盯防。' }],
        }];
        return { submissionStatus: 'submitted' };
      }
      throw new Error(`unexpected rpc ${payload.type}`);
    },
  });

  const decisionRes = await directorLead.runLeadDecision({
    title: '晚间巡检',
    fullPrompt: 'full sensor brief',
    sensorHeadline: 'SOTA=t3 | RED=4',
    timeoutMs: 20_000,
  });
  assert.equal(decisionRes.structured.action, 'skip');
  assert.equal(decisionRes.structured.topic, 'quiet-evening');
  assert.doesNotMatch(decisionRes.humanBrief, /```json/);
  assert.match(decisionRes.humanBrief, /按兵不动/);
});

test('MissionLoop readability and quality guards: error sanitization, inverted-pyramid Page with inline report, Critic checklist fail-closed guard, and structured checkpoints', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-mission-quality-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 1) formatExecutionError never leaks giant CLI prompts and explains timeouts cleanly
  const timeoutErr = Object.assign(
    new Error('Command failed: agy --dangerously-skip-permissions -p HUGE_PROMPT_BODY_SECRET'),
    { killed: true, signal: 'SIGTERM' },
  );
  const formattedTimeout = formatExecutionError(timeoutErr, { role: 'worker', provider: 'agy', timeoutMs: 1_200_000 });
  assert.match(formattedTimeout, /超时/);
  assert.match(formattedTimeout, /20 分钟/);
  assert.doesNotMatch(formattedTimeout, /HUGE_PROMPT_BODY_SECRET/);

  const crashErr = Object.assign(
    new Error('Command failed: agy --dangerously-skip-permissions -p PROMPT_SECRET_TEXT'),
    { code: 1, stderr: 'network proxy unreachable' },
  );
  const formattedCrash = formatExecutionError(crashErr, { role: 'worker', provider: 'agy', timeoutMs: 600_000 });
  assert.match(formattedCrash, /network proxy unreachable/);
  assert.doesNotMatch(formattedCrash, /PROMPT_SECRET_TEXT/);

  // 2) sanitizePlainSummary strips Markdown noise and raw outcome prefixes
  assert.equal(
    sanitizePlainSummary('[HARD_BLOCKER] **核心结论**：查看 [报告](https://example.com) `INTU`'),
    '核心结论：查看 报告 INTU',
  );

  // 3) Critic checklist fail-closed guard blocks rubber-stamp AGREE when a checklist item is FAIL,
  //    evidenceMarkdown flows directly into Cold-Start Critic AND into the executive Page!
  const criticPrompts = [];
  let roundCount = 0;
  const loop = createMissionLoop({
    directory: path.join(root, 'missions'),
    runner: async ({ role, prompt }) => {
      if (role === 'lead') {
        assert.match(prompt, /20 分钟/, 'Lead prompt must communicate Worker time budget');
        return {
          output: '```json\n' + JSON.stringify({
            action: 'explore',
            topic: 'us-intu-fast',
            executiveSummary: '立项深研 Intuit 扣 SBC 真实自由现金流与 QuickBooks 护城河',
            decisionNeeded: '若过审，是否将 INTU 纳入观察池',
            hypothesis: 'QuickBooks 利润压舱石被市场错杀',
            falsifier: '扣 SBC 后真实 FCF 倍数 > 17x 即判 DIES',
            workerBrief: '10 分钟内先证伪 5 关并落盘简报',
            criticChecklist: ['一手 SEC 财报出处完整', '扣 SBC 真实 FCF 与赔率成立'],
          }) + '\n```',
        };
      }
      if (role === 'worker') {
        roundCount += 1;
        return {
          output: '```json\n' + JSON.stringify({
            status: 'completed',
            claimedVerdict: 'SURVIVES',
            summary: roundCount === 1 ? '初稿完成，尚未补扣 SBC 明细' : '已补齐 FY26 10-K 扣 SBC 真实 FCF，赔率 2.3x 达标',
            keyFindings: ['QuickBooks 贡献 68% 营业利润', '扣 SBC 后真实 FCF 倍数 13.8x'],
            artifacts: ['/tmp/intu-dossier.md'],
          }) + '\n```',
        };
      }
      criticPrompts.push(prompt);
      if (roundCount === 1) {
        // Rubber-stamp AGREE despite FAIL item -> must be intercepted into REVISE!
        return {
          output: '```json\n' + JSON.stringify({
            verdict: 'AGREE',
            summary: '看起来不错',
            checklistResults: [
              { item: '一手 SEC 财报出处完整', status: 'PASS', note: '已附 10-K 链接' },
              { item: '扣 SBC 真实 FCF 与赔率成立', status: 'FAIL', note: '缺少 SBC 扣除口径' },
            ],
            fatalFlaws: [],
            findings: ['缺少 SBC 扣除口径'],
          }) + '\n```',
        };
      }
      return {
        output: '```json\n' + JSON.stringify({
          verdict: 'AGREE',
          summary: '一手财报核验闭环，赔率与空头证伪均成立',
          checklistResults: [
            { item: '一手 SEC 财报出处完整', status: 'PASS', note: 'FY26 10-K 已核验' },
            { item: '扣 SBC 真实 FCF 与赔率成立', status: 'PASS', note: '13.8x 且 G/L=2.3' },
          ],
          fatalFlaws: [],
          findings: ['全部门禁通过'],
        }) + '\n```',
      };
    },
  });

  const record = await loop.run({
    title: '每日投研探索',
    objective: '发掘高赔率机会',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'codex',
    workerTimeoutMs: 1_200_000,
    maxReviewRounds: 2,
    evidenceCollector: async () => ({
      evidenceMarkdown: '### Intuit 一页纸买方简报\n\nQuickBooks 营业利润占比 68%，SEC 10-K 核验通过。',
      inlineReportMarkdown: '### Intuit 一页纸买方简报\n\nQuickBooks 营业利润占比 68%，SEC 10-K 核验通过。',
    }),
  });

  assert.equal(record.outcome, 'SURVIVES');
  assert.equal(record.rounds.length, 2, 'Fail-closed checklist guard must bounce Round 1 AGREE with FAIL item to Round 2');
  assert.equal(record.rounds[0].critic.verdict, 'REVISE');
  assert.match(criticPrompts[0], /Intuit 一页纸买方简报/, 'Cold-Start Critic must read primary dossier markdown');

  const md = renderMissionMarkdown(record);
  assert.match(md, /> \[!TIP\]/);
  assert.match(md, /## 二、深度研究简报/);
  assert.match(md, /Intuit 一页纸买方简报/);
  assert.match(md, /✅ PASS/);
  assert.match(md, /<details>\n<summary>技术审计与原始态势（点击展开）<\/summary>/);
  assert.ok(md.indexOf('## 二、深度研究简报') < md.indexOf('<details>'), 'Executive report must appear before collapsed technical details');
});

test('MissionLoop supports disabling Critic cleanly, maps HARD_BLOCKER/unknown verdicts fail-closed, handles escaped JSON, and avoids double-wrapping errors', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-mission-nocritic-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 1) skipCritic / criticProvider='none' skips Critic while preserving deterministic hardVetoReason
  const calledRoles = [];
  const noCriticLoop = createMissionLoop({
    directory: path.join(root, 'missions'),
    runner: async ({ role, provider }) => {
      calledRoles.push(role);
      if (role === 'lead') {
        return {
          output: '```json\n{"action":"explore","topic":"fast_gate","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```',
          realizedProvider: provider,
        };
      }
      if (role === 'worker') {
        return {
          output: '```json\n{"status":"completed","claimedVerdict":"SURVIVES","summary":"通过全部 5 关硬门槛","artifacts":["/tmp/ok.md"]}\n```',
          realizedProvider: provider,
        };
      }
      throw new Error('Critic must not be invoked when disabled');
    },
  });

  const dry = await noCriticLoop.run({
    title: '关闭 Critic 预检',
    objective: '测试 dryRun 关闭 Critic',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'none',
    dryRun: true,
  });
  assert.equal(dry.providers.critic.requested, null);
  assert.match(dry.summary, /Critic=已关闭/);

  const survived = await noCriticLoop.run({
    title: '无 Critic 通过',
    objective: '验证无 Critic 走确定性守门',
    leadProvider: 'agy',
    workerProvider: 'agy',
    skipCritic: true,
  });
  assert.equal(survived.outcome, 'SURVIVES');
  assert.deepEqual(calledRoles, ['lead', 'worker']);
  assert.equal(survived.rounds[0].critic.verdict, 'SKIPPED');
  assert.match(renderMissionMarkdown(survived), /候选通过验证/);

  const vetoed = await noCriticLoop.run({
    title: '无 Critic 硬否决',
    objective: '验证无 Critic 仍执行 hardVetoReason',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: false,
    evidenceCollector: async () => ({ hardVetoReason: '产物文件缺失' }),
  });
  assert.equal(vetoed.outcome, 'DIES');
  assert.equal(vetoed.rounds[0].critic.verdict, 'REJECT');
  assert.match(vetoed.summary, /确定性守门硬否决/);

  // 2) Confirmed HARD_BLOCKER or unrecognized claimedVerdict must never become SURVIVES
  const blockerLoop = createMissionLoop({
    directory: path.join(root, 'missions'),
    runner: async ({ role }) => {
      if (role === 'lead') {
        return { output: '```json\n{"action":"explore","topic":"env_err","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```' };
      }
      if (role === 'worker') {
        return { output: '```json\n{"status":"blocked","claimedVerdict":"HARD_BLOCKER","summary":"沙盒缺少凭证"}\n```' };
      }
      return {
        output: '```json\n{"verdict":"AGREE","summary":"确认环境阻塞","checklistResults":[{"item":"产出文件","status":"FAIL","note":"因缺凭证未产出"}]}\n```',
      };
    },
  });
  const blocked = await blockerLoop.run({
    title: '硬阻塞验证',
    objective: '确认 HARD_BLOCKER 不被误判为 SURVIVES',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'codex',
  });
  assert.equal(blocked.outcome, 'HARD_BLOCKER');
  assert.equal(blocked.rounds.length, 1);

  const weirdLoop = createMissionLoop({
    directory: path.join(root, 'missions'),
    runner: async ({ role }) => {
      if (role === 'lead') {
        return { output: '```json\n{"action":"explore","topic":"weird","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```' };
      }
      if (role === 'worker') {
        return { output: '```json\n{"status":"completed","claimedVerdict":"MAYBE","summary":"不确定"}\n```' };
      }
      return { output: '```json\n{"verdict":"AGREE","summary":"ok"}\n```' };
    },
  });
  const weird = await weirdLoop.run({
    title: '非法 verdict 拦截',
    objective: '确认未知 claimedVerdict fail-closed',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'codex',
  });
  assert.equal(weird.outcome, 'HARD_BLOCKER');

  // 3) extractStructuredJson handles escaped quotes, trailing pseudo-JSON braces,
  //    leading `}` (no infinite loop on lastIndexOf(-1)), and pathological many-`}` outputs
  assert.deepEqual(
    extractStructuredJson('ok {"summary":"say \\"hello\\" {nested}","verdict":"AGREE"} trailing {not json}'),
    { summary: 'say "hello" {nested}', verdict: 'AGREE' },
  );
  assert.equal(extractStructuredJson('} truncated'), null);
  assert.equal(extractStructuredJson('}'.repeat(40_000)), null);

  // 4) formatExecutionError preserves already-formatted error without double-prefixing
  const formattedOnce = Object.assign(new Error('沙盒研究员（agy）执行超时（超过 20 分钟 预算被终止）'), { formatted: true });
  assert.equal(formatExecutionError(formattedOnce, { role: 'worker', provider: 'agy' }), formattedOnce.message);

  // 5) CLI `mission run --no-critic` validates cleanly & formatClientResult prints Critic=off (never null)
  let postedBody = null;
  const cliNoCritic = await runCodeck(
    ['mission', 'run', '--title', '日常巡检', '--prompt', '检查状态', '--lead', 'agy', '--worker', 'agy', '--no-critic', '--dry-run'],
    { url: 'https://127.0.0.1:4310' },
    {
      request: async (_c, endpoint, method, body) => {
        assert.equal(endpoint, '/api/missions');
        assert.equal(method, 'POST');
        postedBody = body;
        return dry;
      },
    },
  );
  assert.equal(postedBody.skipCritic, true);
  assert.match(formatClientResult(cliNoCritic), /Critic=off（共 0 轮执行）/);
  assert.doesNotMatch(formatClientResult(cliNoCritic), /Critic=null/);

  // 6) bot.missionConfig.skipCritic: true can be overridden by explicit criticProvider or skipCritic: false
  const alwaysOn = new AlwaysOnStore(path.join(root, 'override-bot.db'));
  const workstation = new WorkstationStore(alwaysOn.db);
  t.after(() => alwaysOn.close());
  const skipBot = workstation.createBot({
    name: '默认关闭审稿主管',
    purpose: '测试覆盖',
    role: 'lead',
    missionConfig: { enabled: true, leadProvider: 'agy', workerProvider: 'agy', skipCritic: true },
    target: { session: 'skip-bot', createdAt: 1000, provider: 'agy', threadId: 'th-skip' },
  });
  const overrideLoop = createMissionLoop({
    directory: path.join(root, 'missions-override'),
    workstation,
    runner: async () => ({ output: '' }),
  });
  const inheritedOff = await overrideLoop.run({
    title: '继承关闭',
    objective: '默认关闭',
    botId: skipBot.id,
    dryRun: true,
  });
  assert.equal(inheritedOff.providers.critic.requested, null);
  const explicitOn = await overrideLoop.run({
    title: '显式开启 Critic',
    objective: '覆盖 Bot 默认配置',
    botId: skipBot.id,
    criticProvider: 'codex',
    dryRun: true,
  });
  assert.equal(explicitOn.providers.critic.requested, 'codex');

  // skipCritic: null or whitespace criticProvider preserves botMission.skipCritic: true
  const nullSkipPreserved = await overrideLoop.run({
    title: 'null 不覆盖关闭',
    objective: '保持默认关闭',
    botId: skipBot.id,
    skipCritic: null,
    criticProvider: '   ',
    dryRun: true,
  });
  assert.equal(nullSkipPreserved.providers.critic.requested, null);

  // Explicit skipCritic: false overrides botMission.criticProvider: 'none' and auto-selects heterogeneous Critic
  const noneCriticBot = workstation.createBot({
    name: '配置none审稿主管',
    purpose: '测试 skipCritic:false 覆盖',
    role: 'lead',
    missionConfig: { enabled: true, leadProvider: 'agy', workerProvider: 'agy', criticProvider: 'none' },
    target: { session: 'none-bot', createdAt: 1001, provider: 'agy', threadId: 'th-none' },
  });
  const inheritedNone = await overrideLoop.run({
    title: '继承 none 保持关闭 Critic',
    objective: '默认不传 skipCritic',
    botId: noneCriticBot.id,
    dryRun: true,
  });
  assert.equal(inheritedNone.providers.critic.requested, null);
  const forcedEnable = await overrideLoop.run({
    title: '强制开启自动异构 Critic',
    objective: '覆盖 none',
    botId: noneCriticBot.id,
    skipCritic: false,
    dryRun: true,
  });
  assert.ok(forcedEnable.providers.critic.requested && forcedEnable.providers.critic.requested !== 'agy');

  // 7) Disabled-Critic veto markdown and SURVIVES Inbox card use deterministic gate wording (no 盲审 / 异构审稿 SKIPPED / off)
  const vetoMd = renderMissionMarkdown(vetoed);
  assert.match(vetoMd, /确定性门禁/);
  assert.doesNotMatch(vetoMd, /冷启动审稿人（`off`）/);

  const inboxPayloads = [];
  const noCriticEscalationLoop = createMissionLoop({
    directory: path.join(root, 'missions-inbox'),
    runner: async ({ role }) => {
      if (role === 'lead') {
        return { output: '```json\n{"action":"explore","topic":"clean_gate","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```' };
      }
      return { output: '```json\n{"status":"completed","claimedVerdict":"SURVIVES","summary":"通过硬门禁","artifacts":["/tmp/a.md"]}\n```' };
    },
  });
  await noCriticEscalationLoop.run({
    title: '无 Critic 升级文案校验',
    objective: '验证 Inbox 卡片不含盲审/SKIPPED',
    leadProvider: 'agy',
    workerProvider: 'agy',
    skipCritic: true,
    pushInboxFn: async (proposal) => { inboxPayloads.push(proposal); return { id: 'p-clean', created: true }; },
  });
  assert.equal(inboxPayloads.length, 1);
  assert.match(inboxPayloads[0].summary, /候选通过验证/);
  assert.doesNotMatch(inboxPayloads[0].summary, /候选通过盲审|异构审稿|SKIPPED/);

  // 8) Unparseable Worker output fails closed to parse_error / HARD_BLOCKER (never fabricates DIES)
  const unparseableLoop = createMissionLoop({
    directory: path.join(root, 'missions-unparseable'),
    runner: async ({ role }) => {
      if (role === 'lead') {
        return { output: '```json\n{"action":"explore","topic":"bad_worker","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```' };
      }
      return { output: 'Proxy 502 Bad Gateway — no JSON returned' };
    },
  });
  const unparseable = await unparseableLoop.run({
    title: '不可解析 Worker 拦截',
    objective: '确认 Worker 非 JSON 输出不会伪造 DIES',
    leadProvider: 'agy',
    workerProvider: 'agy',
    skipCritic: true,
  });
  assert.equal(unparseable.outcome, 'HARD_BLOCKER');
  assert.equal(unparseable.failureClass, 'parse_error');
  assert.equal(unparseable.rounds[0].worker.parseError, true);

  // 9) Invalid folder fails upfront before running Lead, and provider override does not inherit incompatible bot model
  let leadCalls = 0;
  const seenModels = [];
  const modelBot = workstation.createBot({
    name: '模型隔离主管',
    purpose: '测试跨引擎模型隔离',
    role: 'lead',
    missionConfig: {
      enabled: true,
      leadProvider: 'agy',
      workerProvider: 'codex',
      workerModel: 'gpt-6-luna',
      criticProvider: 'codex',
      criticModel: 'gpt-6-luna',
    },
    target: { session: 'model-bot', createdAt: 1002, provider: 'agy', threadId: 'th-model' },
  });
  const modelLoop = createMissionLoop({
    directory: path.join(root, 'missions-model'),
    workstation,
    runner: async ({ role, provider, model }) => {
      seenModels.push({ role, provider, model });
      if (role === 'lead') {
        leadCalls += 1;
        return { output: '```json\n{"action":"explore","topic":"m","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```' };
      }
      if (role === 'worker') {
        return { output: '```json\n{"status":"completed","claimedVerdict":"DIES","summary":"done"}\n```' };
      }
      return { output: '```json\n{"verdict":"AGREE","summary":"ok"}\n```' };
    },
  });
  await assert.rejects(
    modelLoop.run({ title: '非法目录', objective: '提前拦截', folder: '../bad', botId: modelBot.id }),
    /文件夹名/,
  );
  assert.equal(leadCalls, 0);
  await modelLoop.run({
    title: '跨引擎不继承旧模型',
    objective: '覆盖 worker/critic provider',
    botId: modelBot.id,
    workerProvider: 'agy',
    criticProvider: 'claude',
  });
  assert.equal(seenModels.find((m) => m.role === 'worker')?.model, '');
  assert.equal(seenModels.find((m) => m.role === 'critic')?.model, '');

  // Implicit criticProvider flips when workerProvider is overridden -> must NOT leak botMission.criticModel
  const implicitCriticBot = workstation.createBot({
    name: '隐式审稿归属主管',
    purpose: '验证隐式 criticProvider 翻转不泄漏模型',
    role: 'lead',
    missionConfig: {
      enabled: true,
      leadProvider: 'agy',
      workerProvider: 'agy',
      criticModel: 'gpt-6-luna',
    },
    target: { session: 'implicit-critic', createdAt: 1003, provider: 'agy', threadId: 'th-imp' },
  });
  seenModels.length = 0;
  await modelLoop.run({
    title: '隐式审稿翻转',
    objective: '覆盖 workerProvider 导致 critic 翻转',
    botId: implicitCriticBot.id,
    workerProvider: 'codex',
  });
  const flippedCriticCall = seenModels.find((m) => m.role === 'critic');
  assert.notEqual(flippedCriticCall?.provider, 'codex');
  assert.equal(flippedCriticCall?.model, '', 'auto-flipped critic provider must NOT inherit implicit codex criticModel');

  // Re-enabling a bot with criticProvider: 'none' and stale criticModel must NOT leak stale criticModel
  const disabledWithModelBot = workstation.createBot({
    name: '禁用审稿残留模型主管',
    purpose: '验证 criticProvider=none 重启时不泄漏旧 criticModel',
    role: 'lead',
    missionConfig: {
      enabled: true,
      leadProvider: 'agy',
      workerProvider: 'codex',
      criticProvider: 'none',
      criticModel: 'gpt-6-luna',
    },
    target: { session: 'disabled-critic-model', createdAt: 1004, provider: 'agy', threadId: 'th-dis' },
  });
  seenModels.length = 0;
  await modelLoop.run({
    title: '重启审稿不泄漏残留模型',
    objective: '验证 skipCritic=false 时不继承 disabled critic 的旧模型',
    botId: disabledWithModelBot.id,
    skipCritic: false,
  });
  assert.equal(seenModels.find((m) => m.role === 'critic')?.model, '');
});

test('criticMode=on_survive skips Critic with zero tokens on DIES/veto, invokes heterogeneous Critic on SURVIVES, and loops REVISE -> round 2', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-mission-onsurvive-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  let mode = 'dies';
  let criticCalls = 0;
  let workerRound = 0;
  const loop = createMissionLoop({
    directory: path.join(root, 'missions'),
    runner: async ({ role, provider }) => {
      if (role === 'lead') {
        return { output: '```json\n{"action":"explore","topic":"test_axis","hypothesis":"h","falsifier":"f","workerBrief":"w","criticChecklist":["核心口径完整"]}\n```' };
      }
      if (role === 'worker') {
        workerRound += 1;
        if (mode === 'dies') {
          return { output: '```json\n{"status":"dies","claimedVerdict":"DIES","summary":"快烟证伪淘汰"}\n```' };
        }
        return { output: `\`\`\`json\n{"status":"completed","claimedVerdict":"SURVIVES","summary":"第 ${workerRound} 轮通过验证"}\n\`\`\`` };
      }
      if (role === 'critic') {
        criticCalls += 1;
        assert.notEqual(provider, 'agy', 'on_survive Critic must remain heterogeneous');
        if (criticCalls === 1) {
          return { output: '```json\n{"verdict":"REVISE","summary":"缺反证敏感性","revisionInstructions":"补充敏感性表"}\n```' };
        }
        return { output: '```json\n{"verdict":"AGREE","summary":"复审通过"}\n```' };
      }
      return { output: '' };
    },
  });

  // 1. DIES skips Critic completely (0 critic calls)
  const diesRec = await loop.run({
    title: 'on_survive 证伪跳过审稿',
    objective: '测试 DIES 零审稿消耗',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticMode: 'on_survive',
  });
  assert.equal(diesRec.criticMode, 'on_survive');
  assert.equal(diesRec.outcome, 'DIES');
  assert.equal(criticCalls, 0);
  assert.equal(diesRec.rounds[0].critic.verdict, 'SKIPPED');
  assert.match(diesRec.rounds[0].critic.summary, /on_survive/);

  // 2. SURVIVES invokes cold-start heterogeneous Critic, REVISE triggers round 2 auto-fix, then AGREE ships
  mode = 'survives';
  workerRound = 0;
  const survRec = await loop.run({
    title: 'on_survive 候选触发审稿与二轮修复',
    objective: '测试 SURVIVES 触发异构审稿并自动二轮自修',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticMode: 'on_survive',
    maxReviewRounds: 2,
  });
  assert.equal(survRec.outcome, 'SURVIVES');
  assert.equal(criticCalls, 2);
  assert.equal(survRec.rounds.length, 2);
  assert.equal(survRec.rounds[0].critic.verdict, 'REVISE');
  assert.equal(survRec.rounds[1].critic.verdict, 'AGREE');

  // 3. Deterministic hardVetoReason in on_survive skips Critic cleanly AND attributes to 确定性门禁 (never 冷启动审稿人)
  criticCalls = 0;
  workerRound = 0;
  const vetoRec = await loop.run({
    title: 'on_survive 确定性否决归因',
    objective: '验证确定性否决不误标为已调用异构审稿人',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticMode: 'on_survive',
    evidenceCollector: async () => ({ hardVetoReason: '沙盒越界修改冻结文件' }),
  });
  assert.equal(vetoRec.outcome, 'DIES');
  assert.equal(criticCalls, 0);
  assert.equal(vetoRec.rounds[0].critic.invoked, false);
  const vetoMd = renderMissionMarkdown(vetoRec);
  assert.match(vetoMd, /确定性门禁/);
  assert.doesNotMatch(vetoMd, /冷启动审稿人（`codex`）/);
  const ledgerText = await fs.readFile(path.join(root, 'missions', 'ledger.tsv'), 'utf8');
  assert.match(ledgerText, /on_survive:skipped/);

  // 4. evidenceCollector throw in on_survive MUST invoke Critic (never buried as silent DIES)
  criticCalls = 0;
  const errLoop = createMissionLoop({
    directory: path.join(root, 'missions-err'),
    runner: async ({ role }) => {
      if (role === 'lead') return { output: '```json\n{"action":"explore","topic":"err_axis","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```' };
      if (role === 'worker') return { output: '```json\n{"status":"completed","claimedVerdict":"SURVIVES","summary":"候选通过"}\n```' };
      if (role === 'critic') {
        criticCalls += 1;
        return { output: '```json\n{"verdict":"ESCALATE","escalationOutcome":"HARD_BLOCKER","summary":"校验器崩溃需人工排查"}\n```' };
      }
      return { output: '' };
    },
  });
  const colErrRec = await errLoop.run({
    title: 'on_survive 校验器崩溃升级',
    objective: '测试 evidenceCollector 异常不被吞成静默 DIES',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticMode: 'on_survive',
    evidenceCollector: async () => { throw new Error('disk EIO'); },
  });
  assert.equal(criticCalls, 1);
  assert.equal(colErrRec.outcome, 'HARD_BLOCKER');

  // 5. Round 1 REVISE -> Round 2 Worker switches to DIES: Critic MUST still review round 2 (!priorCritic guard)
  let r2CriticCalls = 0;
  let r2WorkerCalls = 0;
  const r2Loop = createMissionLoop({
    directory: path.join(root, 'missions-r2'),
    runner: async ({ role }) => {
      if (role === 'lead') return { output: '```json\n{"action":"explore","topic":"r2_axis","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```' };
      if (role === 'worker') {
        r2WorkerCalls += 1;
        return r2WorkerCalls === 1
          ? { output: '```json\n{"status":"completed","claimedVerdict":"SURVIVES","summary":"首轮声称通过"}\n```' }
          : { output: '```json\n{"status":"dies","claimedVerdict":"DIES","summary":"二轮复核证伪"}\n```' };
      }
      if (role === 'critic') {
        r2CriticCalls += 1;
        return r2CriticCalls === 1
          ? { output: '```json\n{"verdict":"REVISE","summary":"需补强验证","revisionInstructions":"复核样本外"}\n```' }
          : { output: '```json\n{"verdict":"AGREE","summary":"确认二轮证伪严谨"}\n```' };
      }
      return { output: '' };
    },
  });
  const r2Rec = await r2Loop.run({
    title: 'on_survive 二轮 REVISE 后必复审',
    objective: '验证 REVISE 后二轮切 DIES 仍由 Critic 终审',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticMode: 'on_survive',
    maxReviewRounds: 2,
  });
  assert.equal(r2CriticCalls, 2);
  assert.equal(r2Rec.outcome, 'DIES');

  // 6. Precedence: explicit criticMode='off' wins over skipCritic=false; explicit criticMode='always' wins over criticProvider='on_survive'
  const offPref = await loop.run({
    title: 'precedence off',
    objective: 'test',
    leadProvider: 'agy',
    workerProvider: 'agy',
    skipCritic: false,
    criticMode: 'off',
    dryRun: true,
  });
  assert.equal(offPref.criticMode, 'off');
  assert.equal(offPref.providers.critic.requested, null);

  const alwaysPref = await loop.run({
    title: 'precedence always',
    objective: 'test',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'on_survive',
    criticMode: 'always',
    dryRun: true,
  });
  assert.equal(alwaysPref.criticMode, 'always');
  assert.equal(alwaysPref.providers.critic.requested, 'codex');

  // 7. When on_survive invokes Critic and Critic throws, ledger.tsv must NOT mislabel it as on_survive:skipped
  const throwLoop = createMissionLoop({
    directory: path.join(root, 'missions-throw'),
    runner: async ({ role }) => {
      if (role === 'lead') return { output: '```json\n{"action":"explore","topic":"throw_axis","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```' };
      if (role === 'worker') return { output: '```json\n{"status":"completed","claimedVerdict":"SURVIVES","summary":"候选通过"}\n```' };
      if (role === 'critic') throw new Error('codex binary timed out');
      return { output: '' };
    },
  });
  const throwRec = await throwLoop.run({
    title: 'on_survive 审稿超时台账诚实归因',
    objective: '验证 Critic 抛错不误记为 on_survive:skipped',
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticMode: 'on_survive',
  });
  assert.equal(throwRec.outcome, 'HARD_BLOCKER');
  const throwLedger = await fs.readFile(path.join(root, 'missions-throw', 'ledger.tsv'), 'utf8');
  assert.doesNotMatch(throwLedger, /on_survive:skipped/);
  assert.match(throwLedger, /\tcodex\t/);
});
