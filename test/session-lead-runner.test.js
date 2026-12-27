import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSessionLeadRunner } from '../src/session-lead-runner.js';

test('session-lead-runner detects a new turn even when AgentHub sliding window is capped at 20 turns', async () => {
  const initialTurns = Array.from({ length: 20 }, (_, i) => ({
    id: `turn-${i + 1}`,
    status: 'completed',
    items: [{ type: 'agentMessage', text: `older reply ${i + 1}` }],
  }));
  let sentCount = 0;
  let pollCount = 0;
  const rpc = async (_conn, message) => {
    if (message.type === 'sendSessionMessage') {
      sentCount += 1;
      return { inputReceived: true, submissionStatus: 'submitted' };
    }
    if (message.type === 'openThread') {
      pollCount += 1;
      if (sentCount === 0) return { thread: { id: 'agy-lead-1', turns: initialTurns } };
      // Sliding 20-turn window: length stays 20, oldest dropped, newest turn-21 appended!
      const nextTurns = [
        ...initialTurns.slice(1),
        {
          id: 'turn-21',
          status: 'completed',
          items: [{ type: 'agentMessage', text: '```json\n{"action":"skip","reason":"no anomaly"}\n```' }],
        },
      ];
      return { thread: { id: 'agy-lead-1', turns: nextTurns } };
    }
    throw new Error(`unexpected rpc ${message.type}`);
  };

  const runner = createSessionLeadRunner({
    connection: { url: 'https://127.0.0.1:4310', token: 'tok' },
    sessionName: 'quant-lead',
    rpc,
    request: async () => ({
      sessions: [{ name: 'quant-lead', status: 'done', executionState: 'idle', agent: { kind: 'agy', id: 'agy-lead-1' } }],
    }),
    sleep: async () => {},
  });

  const result = await runner.runTurn({
    prompt: '请给出本轮调度决策',
    expectJson: true,
    timeoutMs: 10_000,
    initialWaitMs: 0,
    pollMs: 1,
  });

  assert.equal(sentCount, 1);
  assert.ok(pollCount >= 2);
  assert.equal(result.turnId, 'turn-21');
  assert.deepEqual(result.structured, { action: 'skip', reason: 'no anomaly' });
});

test('session-lead-runner fails fast on baseline openThread error and ignores deliveryOnly synthetic turns', async () => {
  const broken = createSessionLeadRunner({
    connection: { url: 'https://127.0.0.1:4310', token: 'tok' },
    sessionName: 'quant-lead',
    rpc: async (_conn, message) => {
      if (message.type === 'openThread') throw new Error('rpc unavailable');
      return { submissionStatus: 'submitted' };
    },
    request: async () => ({
      sessions: [{ name: 'quant-lead', status: 'done', executionState: 'idle', agent: { kind: 'agy', id: 'agy-lead-1' } }],
    }),
    sleep: async () => {},
  });
  await assert.rejects(
    broken.runTurn({ prompt: 'hi', timeoutMs: 5_000, initialWaitMs: 0, pollMs: 1 }),
    /基线历史/,
  );

  let polls = 0;
  const runner = createSessionLeadRunner({
    connection: { url: 'https://127.0.0.1:4310', token: 'tok' },
    sessionName: 'quant-lead',
    rpc: async (_conn, message) => {
      if (message.type === 'sendSessionMessage') return { submissionStatus: 'submitted' };
      if (message.type === 'openThread') {
        polls += 1;
        if (polls === 1) {
          return { thread: { id: 'agy-lead-1', turns: [{ id: 't1', status: 'completed', items: [{ type: 'agentMessage', text: 'old' }] }] } };
        }
        if (polls === 2) {
          return {
            thread: {
              id: 'agy-lead-1',
              turns: [
                { id: 't1', status: 'completed', items: [{ type: 'agentMessage', text: 'old' }] },
                { id: 'synthetic-1', deliveryOnly: true, status: 'completed', items: [{ type: 'userMessage', text: 'prompt' }] },
              ],
            },
          };
        }
        return {
          thread: {
            id: 'agy-lead-1',
            turns: [
              { id: 't1', status: 'completed', items: [{ type: 'agentMessage', text: 'old' }] },
              { id: 't2', status: 'completed', items: [{ type: 'agentMessage', text: '真实回复' }] },
              // Trailing unresolved deliveryOnly receipt must not mask t2!
              { id: 'delivery-turn:stale', deliveryOnly: true, status: 'completed', items: [{ type: 'userMessage', text: 'pending' }] },
            ],
          },
        };
      }
      throw new Error(`unexpected ${message.type}`);
    },
    request: async () => ({
      sessions: [{ name: 'quant-lead', status: 'done', executionState: 'idle', agent: { kind: 'agy', id: 'agy-lead-1' } }],
    }),
    sleep: async () => {},
  });
  const res = await runner.runTurn({ prompt: 'hi', timeoutMs: 5_000, initialWaitMs: 0, pollMs: 1 });
  assert.equal(res.turnId, 't2');
  assert.equal(res.output, '真实回复');

  // Disabled-Critic postDebrief and updateCheckpoint report deterministic gate wording without 盲审/SKIPPED
  let debriefPrompt = '';
  let checkpointPayload = null;
  let turnSeq = 0;
  const noCriticRunner = createSessionLeadRunner({
    connection: { url: 'https://127.0.0.1:4310', token: 'tok' },
    sessionName: 'invest-lead',
    directorTitle: '投研主管',
    initialWaitMs: 0,
    pollIntervalMs: 1,
    sleep: async () => {},
    request: async (_c, endpoint, method, body) => {
      if (method === 'PUT' && endpoint.includes('/checkpoint')) {
        checkpointPayload = body;
        return { ok: true };
      }
      return {
        sessions: [{ name: 'invest-lead', status: 'done', executionState: 'idle', agent: { kind: 'agy', id: 'agy-inv' } }],
      };
    },
    rpc: async (_c, message) => {
      if (message.type === 'sendSessionMessage') {
        debriefPrompt = message.text;
        turnSeq += 1;
        return { submissionStatus: 'submitted' };
      }
      return {
        thread: {
          id: 'agy-inv',
          turns: Array.from({ length: turnSeq + 1 }, (_, i) => ({
            id: `t${i}`,
            status: 'completed',
            items: [{ type: 'agentMessage', text: i === 0 ? 'init' : `已复盘-${i}` }],
          })),
        },
      };
    },
  });
  const noCriticRecord = {
    title: '每日投研',
    outcome: 'SURVIVES',
    summary: '宁德时代通过 5 关',
    providers: { lead: { requested: 'agy' }, worker: { requested: 'agy' }, critic: { requested: null } },
    leadPlan: { topic: 'catl', executiveSummary: '宁德时代通过 5 关' },
    rounds: [{
      round: 1,
      worker: { parsed: { summary: '一手财报核验通过' } },
      critic: { verdict: 'SKIPPED', summary: '已关闭 Critic 审稿' },
    }],
    escalation: { escalated: true },
  };
  await noCriticRunner.postDebrief(noCriticRecord);
  assert.match(debriefPrompt, /确定性门禁：通过/);
  assert.match(debriefPrompt, /候选通过验证/);
  assert.doesNotMatch(debriefPrompt, /异构审稿人裁决|候选通过盲审|SKIPPED/);

  await noCriticRunner.updateCheckpoint(noCriticRecord);
  assert.match(checkpointPayload.progress.current, /候选通过验证/);
  assert.match(checkpointPayload.progress.verified, /确定性门禁通过/);
  assert.doesNotMatch(checkpointPayload.progress.verified, /冷启动审稿|SKIPPED/);

  // Disabled-Critic crashed Worker (critic: null) and DIES outcome must NEVER claim 确定性门禁通过
  debriefPrompt = '';
  checkpointPayload = null;
  const crashedRecord = {
    title: '每日投研',
    outcome: 'HARD_BLOCKER',
    summary: '第 1 轮沙盒执行超时',
    providers: { lead: { requested: 'agy' }, worker: { requested: 'agy' }, critic: { requested: null } },
    leadPlan: { topic: 'timeout_case' },
    rounds: [{ round: 1, worker: { error: '执行超时' }, critic: null }],
    escalation: { escalated: true },
  };
  await noCriticRunner.postDebrief(crashedRecord);
  assert.match(debriefPrompt, /确定性门禁：未进入/);
  assert.doesNotMatch(debriefPrompt, /确定性门禁：通过/);
  await noCriticRunner.updateCheckpoint(crashedRecord);
  assert.equal(checkpointPayload.progress.verified, undefined);

  debriefPrompt = '';
  checkpointPayload = null;
  const diesRecord = {
    title: '每日投研',
    outcome: 'DIES',
    summary: '未过 5 关，已淘汰',
    providers: { lead: { requested: 'agy' }, worker: { requested: 'agy' }, critic: { requested: null } },
    leadPlan: { topic: 'dies_case' },
    rounds: [{
      round: 1,
      worker: { parsed: { summary: '现金流造假，判淘汰' } },
      critic: { verdict: 'SKIPPED', summary: '已关闭 Critic 审稿' },
    }],
    escalation: { escalated: false },
  };
  await noCriticRunner.postDebrief(diesRecord);
  assert.doesNotMatch(debriefPrompt, /确定性门禁：通过/);
  await noCriticRunner.updateCheckpoint(diesRecord);
  assert.equal(checkpointPayload.progress.verified, undefined);
});

test('createSessionLeadRunner uses private per-run mkdtemp by default and rejects symlinked tempDir', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-lead-sec-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const targetDir = path.join(root, 'real');
  await fs.mkdir(targetDir, { recursive: true });
  const linkDir = path.join(root, 'symlink-exchange');
  await fs.symlink(targetDir, linkDir);

  const symRunner = createSessionLeadRunner({
    connection: { url: 'https://127.0.0.1:4310' },
    sessionName: 'quant-lead',
    tempDir: linkDir,
    request: async () => ({ sessions: [] }),
    rpc: async () => ({}),
  });
  await assert.rejects(symRunner.runLeadDecision({ title: 't', fullPrompt: 'p' }), /符号链接/);

  // Default tempDir creates an isolated 0700 mkdtemp dir (never shared /tmp/codeck-lead-exchange) and removes it after run
  let observedBriefPath = '';
  let observedDirMode = null;
  let sentCount = 0;
  const defaultRunner = createSessionLeadRunner({
    connection: { url: 'https://127.0.0.1:4310' },
    sessionName: 'quant-lead',
    initialWaitMs: 0,
    pollIntervalMs: 1,
    sleep: async () => {},
    request: async () => ({
      sessions: [{ name: 'quant-lead', status: 'done', executionState: 'idle', agent: { kind: 'agy', id: 'agy-1' } }],
    }),
    rpc: async (_c, message) => {
      if (message.type === 'sendSessionMessage') {
        sentCount += 1;
        const briefMatch = message.text.match(/(\/[^\s`]+brief-[^\s`]+\.md)/);
        observedBriefPath = briefMatch?.[1] || '';
        if (observedBriefPath) {
          const dir = path.dirname(observedBriefPath);
          observedDirMode = (await fs.stat(dir)).mode & 0o777;
          const decisionPath = path.join(dir, path.basename(observedBriefPath).replace(/^brief-/, 'decision-').replace(/\.md$/, '.json'));
          await fs.writeFile(decisionPath, JSON.stringify({ action: 'skip', topic: 'ok', executiveSummary: '正常' }));
        }
        return { submissionStatus: 'submitted' };
      }
      return {
        thread: {
          id: 'agy-1',
          turns: sentCount === 0
            ? [{ id: 't0', status: 'completed', items: [{ type: 'agentMessage', text: 'init' }] }]
            : [
              { id: 't0', status: 'completed', items: [{ type: 'agentMessage', text: 'init' }] },
              { id: 't1', status: 'completed', items: [{ type: 'agentMessage', text: '无异常' }] },
            ],
        },
      };
    },
  });
  const res = await defaultRunner.runLeadDecision({ title: '巡检', fullPrompt: 'sensor' });
  assert.equal(res.structured.action, 'skip');
  assert.ok(observedBriefPath && !observedBriefPath.includes('codeck-lead-exchange'));
  assert.equal(observedDirMode, 0o700);
  await assert.rejects(fs.access(path.dirname(observedBriefPath)), /ENOENT/);
});

test('createSessionLeadRunner defers on waitingForInput/question and rejects timeout with non-JSON commentary', async () => {
  let sendCalls = 0;
  const waitingRunner = createSessionLeadRunner({
    connection: { url: 'https://127.0.0.1:4310' },
    sessionName: 'quant-lead',
    request: async () => ({
      sessions: [{
        name: 'quant-lead',
        status: 'done',
        executionState: 'waitingForInput',
        hasRunningProcess: false,
        agent: { kind: 'agy', id: 'agy-q', question: { id: 'q1', prompt: 'Proceed?' } },
      }],
    }),
    rpc: async (_c, msg) => {
      if (msg.type === 'sendSessionMessage') sendCalls += 1;
      return {};
    },
  });
  await assert.rejects(
    waitingRunner.runTurn({ prompt: 'scheduled check', timeoutMs: 10_000 }),
    (err) => err?.defer === true,
  );
  assert.equal(sendCalls, 0, 'waitingForInput session must defer without injecting prompt + Enter');

  // Preliminary non-JSON commentary before timeout under expectJson=true must throw timeout (not return structured: null)
  let clock = 1_000;
  let sent = false;
  const timeoutRunner = createSessionLeadRunner({
    connection: { url: 'https://127.0.0.1:4310' },
    sessionName: 'quant-lead',
    initialWaitMs: 0,
    pollIntervalMs: 5_000,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    request: async () => ({
      sessions: [{ name: 'quant-lead', status: sent ? 'working' : 'done', executionState: sent ? 'working' : 'idle', agent: { kind: 'agy', id: 'agy-t' } }],
    }),
    rpc: async (_c, msg) => {
      if (msg.type === 'sendSessionMessage') { sent = true; return { submissionStatus: 'submitted' }; }
      return {
        thread: {
          id: 'agy-t',
          turns: sent
            ? [
              { id: 't0', status: 'completed', items: [{ type: 'agentMessage', text: 'old' }] },
              { id: 't1', status: 'inProgress', items: [{ type: 'agentMessage', text: '我先查看一下简报…' }] },
            ]
            : [{ id: 't0', status: 'completed', items: [{ type: 'agentMessage', text: 'old' }] }],
        },
      };
    },
  });
  await assert.rejects(
    timeoutRunner.runTurn({ prompt: 'check', timeoutMs: 10_000, expectJson: true }),
    /回复超时/,
  );
});
