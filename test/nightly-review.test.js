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

test('extractSessionSignals detects substantive corrections, repeated asks, and workflow candidates while filtering chatter noise', () => {
  const proposals = extractSessionSignals([
    {
      session: { name: 'codeck', agent: { kind: 'agy', id: 't1' } },
      turns: [
        { items: [{ type: 'userMessage', text: '不要自动修改我的 published-pages 文件' }] },
        { items: [{ type: 'userMessage', text: '发布日报前请先核对实盘和模拟口径一致' }] },
        { items: [{ type: 'userMessage', text: '提交推送' }] },
        { items: [{ type: 'userMessage', text: '怎么样了' }] },
      ],
    },
    {
      session: { name: 'research', agent: { kind: 'codex', id: 't2' } },
      turns: [
        { status: 'failed', items: [{ type: 'userMessage', text: '跑一下回测' }] },
        { items: [{ type: 'userMessage', text: '不对，这里口径用错了，重新按收盘价算' }] },
        { items: [{ type: 'userMessage', text: '发布日报前请先核对实盘和模拟口径一致' }] },
        { items: [{ type: 'userMessage', text: '提交推送' }] },
        { items: [{ type: 'userMessage', text: '好像还是不行' }] },
        { items: [{ type: 'userMessage', text: '基于优化后的代码对比下之前多周验证的效果 看下是否有回退' }] },
      ],
    },
  ], { maxGenericProposals: 6 });

  assert.ok(proposals.some((p) => p.kind === 'correction' && p.evidence.includes('不要自动修改')));
  assert.ok(proposals.some((p) => p.kind === 'correction' && p.evidence.includes('口径用错了')));
  assert.ok(proposals.some((p) => p.kind === 'repeated_ask' && p.evidence.includes('核对实盘和模拟口径')));
  assert.ok(proposals.some((p) => p.kind === 'skill_candidate' && p.evidence.includes('日报')));
  assert.ok(!proposals.some((p) => p.evidence.includes('提交推送')));
  assert.ok(!proposals.some((p) => p.evidence.includes('怎么样了')));
  assert.ok(!proposals.some((p) => p.evidence.includes('好像还是不行')));
  assert.ok(!proposals.some((p) => p.evidence.includes('看下是否有回退')));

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

test('extractSessionSignals strips attachment boilerplate, caps generic noise, and prioritizes Bot SOUL proposals', () => {
  const bots = [{ id: 'bot-1', name: 'quant-lead', target: { session: 'quant-lead', threadId: 't-bot' } }];
  const proposals = extractSessionSignals([
    {
      session: { name: 's1', agent: { kind: 'agy', id: 't-1' } },
      turns: [
        { items: [{ type: 'userMessage', text: '再重新跑下这几天日报' }] },
        { items: [{ type: 'userMessage', text: '不要把调试日志直接打印到正式日报里' }] },
        { items: [{ type: 'userMessage', text: '不要省略风险提示和退出条件说明' }] },
        { items: [{ type: 'userMessage', text: '别再覆盖我手动编辑好的参数表了' }] },
      ],
    },
    {
      session: { name: 's2', agent: { kind: 'agy', id: 't-2' } },
      turns: [
        { items: [{ type: 'userMessage', text: '不要把测试数据混进正式工作文件目录' }] },
        { items: [{ type: 'userMessage', text: '你是 Joe（期货日报助手），职责：按需只读解读日报' }] },
      ],
    },
    {
      session: { name: 'quant-lead', agent: { kind: 'agy', id: 't-bot' } },
      turns: [
        {
          items: [{
            type: 'userMessage',
            text: '不要在没有样本外验证时宣布突破\n\n附件（已上传到服务器，请读取以下路径）：\n- /data/codeck-state/uploads/remote/demo.png',
          }],
        },
      ],
    },
  ], { bots, date: '2027-01-02' });

  assert.equal(proposals[0].botName, 'quant-lead', 'Bot SOUL proposal must be prioritized first');
  assert.doesNotMatch(proposals[0].evidence, /附件（已上传到服务器/);
  assert.doesNotMatch(proposals[0].soulDiff, /demo\.png/);
  const genericCount = proposals.filter((p) => !p.botId).length;
  assert.ok(genericCount <= 3, `generic proposals must be capped at <=3, got ${genericCount}`);
  assert.ok(!proposals.some((p) => p.evidence.includes('再重新跑下这几天日报')));
  assert.ok(!proposals.some((p) => p.evidence.includes('你是 Joe')));
});

test('extractSessionSignals ignores automated mission prompts, long pasted articles, and routine skill reruns', () => {
  const proposals = extractSessionSignals([
    {
      session: { name: 'quant-lead', agent: { kind: 'agy', id: 't-lead' } },
      turns: [
        {
          items: [{
            type: 'userMessage',
            text: '你正在担任自主研究/工程组织中的【主管（Lead Agent）】。你的职责不是盲目干活，而是决定是否立题。',
          }],
        },
        {
          items: [{
            type: 'userMessage',
            text: '【12/25 02:30 · 每日量化策略探索（2026-12-25）】速览：当前锁定 SOTA，不要忽略前瞻红灯',
          }],
        },
        {
          items: [{
            type: 'userMessage',
            text: '对话自然，不要有额外json这种格式',
          }],
        },
      ],
    },
    {
      session: { name: 'invest-nvda', agent: { kind: 'agy', id: 't-inv' } },
      turns: [
        { items: [{ type: 'userMessage', text: '$invest 重新深入分析NVDA当下的投资机会' }] },
        { items: [{ type: 'userMessage', text: '不要忽略这句长文摘录：' + '段落内容。'.repeat(100) }] },
      ],
    },
  ]);

  assert.equal(proposals.length, 1);
  assert.match(proposals[0].evidence, /不要有额外json/);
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

    // Concurrent decide() calls on the same date must serialize without losing either decision
    const concurrentStore = createNightlyReviewStore({
      directory: path.join(dir, 'concurrent'),
      listSessions: async () => [{ name: 's1', agent: { kind: 'agy', id: 't1' } }],
      openThread: async () => ({
        thread: {
          turns: [
            { items: [{ type: 'userMessage', text: '不要自动覆盖配置文件' }] },
            { items: [{ type: 'userMessage', text: '不要把密钥写进日志里' }] },
          ],
        },
      }),
    });
    const rep = await concurrentStore.run({ date: '2026-12-27' });
    assert.ok(rep.proposals.length >= 2);
    await Promise.all([
      concurrentStore.decide('2026-12-27', rep.proposals[0].id, 'approved'),
      concurrentStore.decide('2026-12-27', rep.proposals[1].id, 'rejected'),
    ]);
    const loaded = await concurrentStore.get('2026-12-27');
    assert.equal(loaded.proposals.find((p) => p.id === rep.proposals[0].id).status, 'approved');
    assert.equal(loaded.proposals.find((p) => p.id === rep.proposals[1].id).status, 'rejected');

    // Invalid date rejects upfront with 400 WITHOUT scanning sessions; concurrent different dates run independently
    let scannedOnInvalid = 0;
    let releaseFirst;
    let firstStarted;
    const firstReady = new Promise(resolve => { firstStarted = resolve; });
    const scopedStore = createNightlyReviewStore({
      directory: path.join(dir, 'scoped'),
      listSessions: async () => {
        scannedOnInvalid += 1;
        return [{ name: 's1', agent: { kind: 'agy', id: 't1' } }];
      },
      openThread: async () => {
        if (!releaseFirst) {
          firstStarted();
          await new Promise(resolve => { releaseFirst = resolve; });
        }
        return { thread: { turns: [] } };
      },
    });
    await assert.rejects(scopedStore.run({ date: 'not-a-date', force: true }), err => err.status === 400);
    assert.equal(scannedOnInvalid, 0, 'invalid date must reject before scanning sessions');

    const runA = scopedStore.run({ date: '2026-12-25', force: true });
    await firstReady;
    const runB = scopedStore.run({ date: '2026-12-26', force: true });
    releaseFirst();
    const [resA, resB] = await Promise.all([runA, runB]);
    assert.equal(resA.date, '2026-12-25');
    assert.equal(resB.date, '2026-12-26');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
