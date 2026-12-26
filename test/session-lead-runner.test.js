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
