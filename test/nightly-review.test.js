import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createNightlyReviewStore,
  extractSessionSignals,
  renderNightlyProposalMarkdown,
} from '../src/nightly-review.js';

test('extractSessionSignals detects corrections, repeated asks, and workflow candidates across sessions', () => {
  const proposals = extractSessionSignals([
    {
      session: { name: 'codeck', agent: { kind: 'agy', id: 't1' } },
      turns: [
        { items: [{ type: 'userMessage', text: '不要自动修改我的 published-pages 文件' }] },
        { items: [{ type: 'userMessage', text: '提交推送' }] },
      ],
    },
    {
      session: { name: 'research', agent: { kind: 'codex', id: 't2' } },
      turns: [
        { status: 'failed', items: [{ type: 'userMessage', text: '跑一下回测' }] },
        { items: [{ type: 'userMessage', text: '不对，这里口径用错了，重新按收盘价算' }] },
        { items: [{ type: 'userMessage', text: '提交推送' }] },
      ],
    },
  ]);

  assert.ok(proposals.some((p) => p.kind === 'correction' && p.evidence.includes('不要自动修改')));
  assert.ok(proposals.some((p) => p.kind === 'correction' && p.evidence.includes('口径用错了')));
  assert.ok(proposals.some((p) => p.kind === 'repeated_ask' && p.evidence.includes('提交推送')));
  assert.ok(proposals.some((p) => p.kind === 'skill_candidate' && p.evidence.includes('提交推送')));

  const md = renderNightlyProposalMarkdown({
    date: '2026-12-08',
    generatedAt: '2026-12-08T15:00:00.000Z',
    scannedSessions: 2,
    proposals,
  });
  assert.match(md, /夜间跨会话复盘提案（2026-12-08）/);
  assert.match(md, /绝不自动修改正式 Skill \/ Memory 文件/);
  assert.match(md, /### P1 · \[ \] Pending/);
});

test('createNightlyReviewStore persists draft proposals, stays idempotent per date, and tracks approve/reject decisions', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-nightly-'));
  try {
    let opens = 0;
    const store = createNightlyReviewStore({
      directory: path.join(dir, 'data'),
      proposedDir: path.join(dir, 'proposed'),
      now: () => new Date(2026, 11, 8, 23, 5, 0),
      listSessions: async () => [{ name: 'agy', agent: { kind: 'agy', id: 'thread-1' } }],
      openThread: async () => {
        opens += 1;
        return {
          thread: {
            turns: [
              { items: [{ type: 'userMessage', text: '不对，agy /model 仍然不弹出有问题' }] },
            ],
          },
        };
      },
    });

    const first = await store.run();
    assert.equal(first.date, '2026-12-08');
    assert.equal(first.scannedSessions, 1);
    assert.equal(first.proposals.length, 1);
    assert.equal(opens, 1);

    // Idempotent run on the same date skips rescanning unless force: true.
    const second = await store.run();
    assert.equal(second.generatedAt, first.generatedAt);
    assert.equal(opens, 1);

    const decided = await store.decide('2026-12-08', 'P1', 'approved');
    assert.equal(decided.proposals[0].status, 'approved');
    const md = await fs.readFile(path.join(dir, 'proposed', '2026-12-08.md'), 'utf8');
    assert.match(md, /\[x\] Approved/);

    const list = await store.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].pendingCount, 0);

    const schedule = store.startSchedule({ hour: 23, minute: 0, intervalMs: 60_000 });
    try {
      await schedule.tick();
      assert.equal(opens, 1);
    } finally {
      schedule.stop();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
