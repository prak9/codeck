import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCheckpoints } from '../src/session-checkpoints.js';
import { createWorkfiles } from '../src/workfiles.js';
import { buildHandoffBrief, handoffSession, isAgentPromptReady, suggestHandoffName } from '../src/session-handoff.js';

test('suggestHandoffName increments cleanly and avoids collisions', () => {
  assert.equal(suggestHandoffName('research', ['research']), 'research-h2');
  assert.equal(suggestHandoffName('research-h2', ['research', 'research-h2']), 'research-h3');
  assert.equal(suggestHandoffName('research', ['research', 'research-h2', 'research-h3']), 'research-h4');
});

test('buildHandoffBrief composes structured progress, recent turns, workfiles, and enforces 1-page cap', () => {
  const brief = buildHandoffBrief({
    sourceSession: { name: 'codeck' },
    checkpoint: {
      text: 'fallback',
      progress: {
        goal: '实现一键 Handoff',
        verified: 'workfiles copy 完成',
        next: '补齐 UI 和测试',
        constraints: '不破坏现有会话',
      },
    },
    workfiles: [
      { kind: 'source', title: '架构笔记', key: '/docs/arch.md', versions: [{ sourcePath: '/data/code/codeck/docs/arch.md' }] },
      { kind: 'result', title: '发布报告', key: 'page:1', versions: [{ url: '/pages/report-1' }] },
    ],
    recentTurns: [
      {
        items: [
          { type: 'userMessage', content: [{ text: '请先检查 workfiles 怎么存的' }] },
          { type: 'agentMessage', text: '已确认 workfiles 按 session identity 分文件存储。' },
        ],
      },
    ],
    extraNote: '优先保证 AGY 为默认新建类型',
  });

  assert.match(brief, /## 会话交接（来自 codeck）/);
  assert.match(brief, /\*\*目标\*\*：实现一键 Handoff/);
  assert.match(brief, /\[资料\] 架构笔记/);
  assert.match(brief, /\[成果\] 发布报告/);
  assert.match(brief, /优先保证 AGY 为默认新建类型/);
  assert.match(brief, /最多 3 个问题/);

  const huge = buildHandoffBrief({
    sourceSession: { name: 'big' },
    checkpoint: { text: 'a'.repeat(5000) },
    recentTurns: Array.from({ length: 10 }, () => ({
      items: [
        { type: 'userMessage', text: 'u'.repeat(500) },
        { type: 'agentMessage', text: 'r'.repeat(500) },
      ],
    })),
    workfiles: Array.from({ length: 20 }, (_, i) => ({
      kind: 'source', title: `file-${i}`, key: `/tmp/${'x'.repeat(200)}-${i}`,
      versions: [{ sourcePath: `/tmp/${'x'.repeat(200)}-${i}` }],
    })),
  });
  assert.ok(huge.length <= 3600, `expected <= 3600 chars, got ${huge.length}`);
});

test('handoffSession resets the original session in place by default, preserving name, provider, workfiles, and checkpoint', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-handoff-'));
  try {
    const project = path.join(dir, 'project');
    await fs.mkdir(project, { recursive: true });
    const spec = path.join(project, 'spec.md');
    await fs.writeFile(spec, '# spec');

    const workfiles = createWorkfiles(path.join(dir, 'workfiles'));
    const checkpoints = await createCheckpoints(path.join(dir, 'checkpoints.json'));
    const source = { name: 'alpha', createdAt: 1000, agent: { kind: 'codex', id: 'thread-1', cwd: project } };
    let sessions = [source];

    await workfiles.put(source, { key: spec, kind: 'source', title: '规格说明', path: spec });
    await checkpoints.set(source, {
      text: '阶段 1 完成',
      progress: { goal: '重构引擎', current: '进入阶段 2', next: '运行全量回归' },
    });

    const killed = [];
    const createdCalls = [];
    const submitted = [];
    let captures = 0;
    const result = await handoffSession({ sourceName: 'alpha', note: '接着跑回归' }, {
      listSessions: async () => sessions,
      killSession: async (name) => {
        killed.push(name);
        sessions = sessions.filter((s) => s.name !== name);
      },
      createSession: async (opts) => {
        createdCalls.push(opts);
        sessions.push({ name: opts.name, createdAt: 2000, agent: { kind: opts.client, id: null, cwd: opts.cwd } });
      },
      checkpoints,
      workfiles,
      capturePane: async () => (++captures >= 2 ? '› Ask Codex to do anything\n? for shortcuts' : 'loading...'),
      submitBrief: async (name, text) => { submitted.push({ name, text }); },
      readyPollMs: 1,
      readyTimeoutMs: 500,
      openThread: async () => ({
        thread: {
          turns: [{
            items: [
              { type: 'userMessage', text: '先修核心 bug' },
              { type: 'agentMessage', text: '核心 bug 已修复并单测通过' },
            ],
          }],
        },
      }),
    });

    assert.equal(isAgentPromptReady('────────\n>\n────────\n? for shortcuts', 'agy'), true);
    assert.equal(isAgentPromptReady('bash-5.1$', 'agy'), false);
    assert.equal(result.session, 'alpha');
    assert.equal(result.reset, true);
    assert.equal(result.briefSent, true);
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].name, 'alpha');
    assert.match(submitted[0].text, /重构引擎/);
    assert.equal(result.client, 'codex');
    assert.equal(result.cwd, project);
    assert.equal(result.copiedWorkfiles, 1);
    assert.deepEqual(killed, ['alpha']);
    assert.deepEqual(createdCalls, [{ name: 'alpha', client: 'codex', cwd: project, mode: 'new' }]);
    assert.match(result.brief, /重构引擎/);
    assert.match(result.brief, /规格说明/);
    assert.match(result.brief, /接着跑回归/);

    const recreated = sessions.find((s) => s.name === 'alpha');
    const inherited = await workfiles.list(recreated);
    assert.equal(inherited.length, 1);
    assert.equal(inherited[0].title, '规格说明');

    const seededCheckpoint = checkpoints.get(recreated);
    assert.match(seededCheckpoint.text, /已交接重置会话/);
    assert.equal(seededCheckpoint.progress.goal, '重构引擎');

    // Explicit targetName still branches to a separate session without killing source.
    const branched = await handoffSession({ sourceName: 'alpha', targetName: 'alpha-v2', client: 'agy' }, {
      listSessions: async () => sessions,
      killSession: async (name) => { killed.push(name); },
      createSession: async (opts) => {
        createdCalls.push(opts);
        sessions.push({ name: opts.name, createdAt: 3000, agent: { kind: opts.client, id: null, cwd: opts.cwd } });
      },
      checkpoints,
      workfiles,
    });
    assert.equal(branched.session, 'alpha-v2');
    assert.equal(branched.reset, false);
    assert.equal(branched.client, 'agy');
    assert.deepEqual(killed, ['alpha']);

    await assert.rejects(
      handoffSession({ sourceName: 'missing' }, { listSessions: async () => sessions, createSession: async () => {} }),
      /来源会话不存在/,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('cross-provider hot handoff preserves workfiles, tracks workstation tasks/bots, and supports explicit failover only when configured', async () => {
  const { AlwaysOnStore } = await import('../src/always-on-store.js');
  const { WorkstationStore } = await import('../src/workstation-store.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-handoff-xprov-'));
  const alwaysOn = new AlwaysOnStore(path.join(dir, 'super-agent.db'));
  const workstation = new WorkstationStore(alwaysOn.db);
  try {
    const project = path.join(dir, 'repo');
    await fs.mkdir(project, { recursive: true });
    const spec = path.join(project, 'plan.md');
    await fs.writeFile(spec, '# plan');

    const workfiles = createWorkfiles(path.join(dir, 'workfiles'));
    const checkpoints = await createCheckpoints(path.join(dir, 'checkpoints.json'));
    const source = { name: 'research', createdAt: 1000, agent: { kind: 'agy', id: 'agy-t1', cwd: project } };
    let sessions = [source];
    await workfiles.put(source, { key: spec, kind: 'source', title: '研究计划', path: spec });
    await checkpoints.set(source, { text: '准备切引擎', progress: { goal: '完成回测分析', next: '用 Codex 跑全量单测' } });

    const bot = workstation.createBot({
      name: '研究 Bot',
      purpose: '跟踪回测',
      target: { session: 'research', createdAt: 1000, provider: 'agy', threadId: 'agy-t1' },
    });
    const task = workstation.trackTask({
      title: '回测验证',
      target: { session: 'research', createdAt: 1000, provider: 'agy', threadId: 'agy-t1' },
      anchor: 'turn:1',
      botId: bot.id,
      status: 'active',
    });

    // Without explicit fallbackProviders, primary launch failure MUST NOT fall back silently.
    await assert.rejects(
      handoffSession({ sourceName: 'research', targetName: 'research-codex', client: 'codex' }, {
        listSessions: async () => sessions,
        createSession: async () => {
          throw Object.assign(new Error('codex binary ENOENT'), { code: 'ENOENT', notStarted: true });
        },
        checkpoints,
        workfiles,
        workstation,
      }),
      /ENOENT/,
    );

    // With explicit fallbackProviders, primary failure cleanly falls back and records full attempt trail.
    const attempted = [];
    const result = await handoffSession({
      sourceName: 'research',
      client: 'codex',
      fallbackProviders: ['claude'],
      note: '切到备用引擎继续验证',
    }, {
      listSessions: async () => sessions,
      killSession: async (name) => { sessions = sessions.filter((s) => s.name !== name); },
      createSession: async (opts) => {
        attempted.push(opts.client);
        if (opts.client === 'codex') {
          throw Object.assign(new Error('429 rate limit'), { notStarted: true });
        }
        sessions.push({
          name: opts.name,
          createdAt: 2000,
          agent: { kind: opts.client, id: 'claude-t2', cwd: opts.cwd },
        });
      },
      checkpoints,
      workfiles,
      workstation,
    });

    assert.deepEqual(attempted, ['codex', 'claude']);
    assert.equal(result.sourceProvider, 'agy');
    assert.equal(result.requestedProvider, 'codex');
    assert.equal(result.realizedProvider, 'claude');
    assert.equal(result.crossProvider, true);
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.fallbackAttempts.length, 2);
    assert.equal(result.fallbackAttempts[0].provider, 'codex');
    assert.equal(result.fallbackAttempts[0].ok, false);
    assert.match(result.fallbackAttempts[0].error, /429/);
    assert.equal(result.fallbackAttempts[1].provider, 'claude');
    assert.equal(result.fallbackAttempts[1].ok, true);
    assert.match(result.brief, /跨引擎交接.*agy.*claude/);
    assert.equal(result.copiedWorkfiles, 1);
    assert.equal(result.reboundTasks, 1);
    assert.equal(result.reboundBots, 1);

    const updatedBot = workstation.bot(bot.id);
    assert.equal(updatedBot.target.provider, 'claude');
    assert.equal(updatedBot.target.threadId, 'claude-t2');
    const updatedTask = workstation.task(task.id);
    assert.ok(updatedTask.runs.some((r) => r.status === 'handed_off' && r.target.provider === 'claude'));
    assert.ok(updatedTask.updates.some((u) => u.handoff?.fromProvider === 'agy' && u.handoff?.toProvider === 'claude'));

    // Even when submitBrief throws, workfile copy, checkpoint set, and workstation rebind still complete
    const resSubmitFail = await handoffSession({
      sourceName: 'research',
      client: 'codex',
      sendBrief: true,
    }, {
      listSessions: async () => sessions,
      killSession: async (name) => { sessions = sessions.filter((s) => s.name !== name); },
      createSession: async (opts) => {
        sessions.push({ name: opts.name, createdAt: 3000, agent: { kind: opts.client, id: 'codex-t3', cwd: opts.cwd } });
      },
      submitBrief: async () => { throw new Error('terminal busy'); },
      checkpoints,
      workfiles,
      workstation,
    });
    assert.equal(resSubmitFail.briefSent, false);
    assert.match(resSubmitFail.briefError, /terminal busy/);
    assert.equal(resSubmitFail.copiedWorkfiles, 1);
    assert.equal(resSubmitFail.reboundBots, 1);
    assert.equal(workstation.bot(bot.id).target.threadId, 'codex-t3');

    // invalidateSessions throwing after submitBrief succeeded must NOT flip briefSent back to false
    const resInvalidateFail = await handoffSession({
      sourceName: 'research',
      client: 'agy',
      sendBrief: true,
    }, {
      listSessions: async () => sessions,
      killSession: async (name) => { sessions = sessions.filter((s) => s.name !== name); },
      createSession: async (opts) => {
        sessions.push({ name: opts.name, createdAt: 4000, agent: { kind: opts.client, id: 'agy-t4', cwd: opts.cwd } });
      },
      submitBrief: async () => {},
      invalidateSessions: async () => { throw new Error('cache refresh glitch'); },
      checkpoints,
      workfiles,
      workstation,
    });
    assert.equal(resInvalidateFail.briefSent, true);
    assert.equal(resInvalidateFail.briefError, undefined);
  } finally {
    alwaysOn.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('in-place handoff validates cwd before killing source and preserves pending workfiles/checkpoints after thread id binds', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-handoff-hardening-'));
  try {
    const project = path.join(dir, 'repo');
    await fs.mkdir(project, { recursive: true });
    const doc = path.join(project, 'spec.md');
    await fs.writeFile(doc, '# spec');

    const workfiles = createWorkfiles(path.join(dir, 'workfiles'));
    const checkpoints = await createCheckpoints(path.join(dir, 'checkpoints.json'));
    const source = { name: 'beta', createdAt: 1000, agent: { kind: 'codex', id: 'thr-old', cwd: project } };
    let sessions = [source];
    await workfiles.put(source, { key: doc, kind: 'source', title: '设计文档', path: doc });
    await checkpoints.set(source, { text: '正在验证', progress: { goal: '安全加固' } });

    // 1. Invalid cwd on in-place handoff MUST fail with 400 WITHOUT killing the source session
    const killed = [];
    await assert.rejects(
      handoffSession({ sourceName: 'beta', cwd: path.join(dir, 'nonexistent-dir') }, {
        listSessions: async () => sessions,
        killSession: async (name) => { killed.push(name); },
        createSession: async () => { throw new Error('must not be called'); },
        checkpoints,
        workfiles,
      }),
      err => err.status === 400,
    );
    assert.deepEqual(killed, [], 'source session must NOT be killed when target cwd validation fails');

    // 2. Handoff creating a session with agent.id === null adopts copied workfiles & checkpoint once real thread id appears
    await handoffSession({ sourceName: 'beta', client: 'codex', cwd: project }, {
      listSessions: async () => sessions,
      killSession: async (name) => {
        killed.push(name);
        sessions = sessions.filter((s) => s.name !== name);
      },
      createSession: async (opts) => {
        sessions.push({ name: opts.name, createdAt: 2000, agent: { kind: opts.client, id: null, cwd: opts.cwd } });
      },
      checkpoints,
      workfiles,
    });
    const boundLive = { name: 'beta', createdAt: 2000, agent: { kind: 'codex', id: 'thr-bound-live', cwd: project } };
    const inherited = await workfiles.list(boundLive);
    assert.equal(inherited.length, 1);
    assert.equal(inherited[0].title, '设计文档');
    const cp = checkpoints.get(boundLive);
    assert.equal(cp?.stale, false);
    assert.equal(cp?.progress?.goal, '安全加固');

    // 3. Missing primary binary fails BEFORE killSession when no fallback is given, and fails over cleanly when fallback is available
    const liveSource = { name: 'gamma', createdAt: 3000, agent: { kind: 'agy', id: 'agy-g', cwd: project } };
    let liveSessions = [liveSource];
    const killedMissing = [];
    await assert.rejects(
      handoffSession({ sourceName: 'gamma', client: 'qodercli', cwd: project }, {
        listSessions: async () => liveSessions,
        killSession: async (name) => { killedMissing.push(name); },
        createSession: async () => { throw new Error('should not be called'); },
        checkProviderAvailable: async (provider) => provider !== 'qodercli',
      }),
      /未安装|ENOENT/,
    );
    assert.deepEqual(killedMissing, [], 'in-place source must NOT be killed when primary binary is missing and no fallback exists');

    const createdProviders = [];
    const failoverRes = await handoffSession({
      sourceName: 'gamma',
      client: 'qodercli',
      fallbackProviders: ['codex'],
      cwd: project,
    }, {
      listSessions: async () => liveSessions,
      killSession: async (name) => {
        killedMissing.push(name);
        liveSessions = liveSessions.filter((s) => s.name !== name);
      },
      createSession: async (opts) => {
        createdProviders.push(opts.client);
        liveSessions.push({ name: opts.name, createdAt: 4000, agent: { kind: opts.client, id: 'codex-g', cwd: opts.cwd } });
      },
      checkProviderAvailable: async (provider) => provider === 'codex',
    });
    assert.deepEqual(killedMissing, ['gamma']);
    assert.deepEqual(createdProviders, ['codex']);
    assert.equal(failoverRes.realizedProvider, 'codex');
    assert.equal(failoverRes.fallbackUsed, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
