import test from 'node:test';
import assert from 'node:assert/strict';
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
});
