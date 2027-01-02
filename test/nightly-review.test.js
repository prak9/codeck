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


test('createNightlyReviewStore enforces incremental turn watermarks and rejected-evidence tombstones across days', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-nightly-wm-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const turns = [
    { id: 'turn-1', items: [{ type: 'userMessage', text: '不要自动覆盖我手工调好的配置文件' }] },
  ];
  const store = createNightlyReviewStore({
    directory: path.join(dir, 'data'),
    proposedDir: path.join(dir, 'proposed'),
    listSessions: async () => [{ name: 'codeck', agent: { kind: 'agy', id: 'thr-1' } }],
    openThread: async () => ({ thread: { turns: [...turns] } }),
  });

  // Day 1 extracts turn-1
  const day1 = await store.run({ date: '2027-01-01', force: true });
  assert.equal(day1.proposals.length, 1);
  assert.match(day1.proposals[0].evidence, /不要自动覆盖/);

  // Day 2 with NO new turns must emit 0 zombie repeats!
  const day2Quiet = await store.run({ date: '2027-01-02', force: true });
  assert.equal(day2Quiet.proposals.length, 0, 'watermark must prevent cross-day zombie repeats');

  // Add a brand-new turn-2 and force-rerun Day 2 -> must extract ONLY turn-2 (preserving prevKey for same date)
  turns.push({ id: 'turn-2', items: [{ type: 'userMessage', text: '不要在汇报里输出原始 JSON 代码块' }] });
  const day2New = await store.run({ date: '2027-01-02', force: true });
  assert.equal(day2New.proposals.length, 1);
  assert.match(day2New.proposals[0].evidence, /原始 JSON/);

  // Reject day1 P1 -> tombstone must suppress it even if ignoreWatermark: true!
  await store.decide('2027-01-01', 'P1', 'rejected');
  const day3All = await store.run({ date: '2027-01-03', force: true, ignoreWatermark: true });
  assert.ok(!day3All.proposals.some((p) => p.evidence.includes('不要自动覆盖')), 'rejected evidence tombstone must suppress resurfacing');
});

test('createNightlyReviewStore supports semantic reflect with assistant context, structural routing, zero-LLM skip, and non-silent fallback', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-nightly-sem-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const bots = [{ id: 'bot-q', name: 'quant-lead', target: { session: 'quant-lead', threadId: 'thr-q' } }];
  let runnerCalls = 0;
  let capturedPrompt = '';
  const store = createNightlyReviewStore({
    directory: path.join(dir, 'data'),
    proposedDir: path.join(dir, 'proposed'),
    workstation: { listBots: () => bots },
    listSessions: async () => [
      { name: 'quant-lead', agent: { kind: 'agy', id: 'thr-q' } },
      { name: 'codeck', agent: { kind: 'agy', id: 'thr-c' } },
    ],
    openThread: async (_prov, tid) => ({
      thread: {
        turns: tid === 'thr-q'
          ? [
            {
              id: 'q1',
              items: [
                { type: 'userMessage', text: '总结这周实盘表现' },
                { type: 'agentMessage', phase: 'final_answer', text: '汇总收益为正，假设实盘运行的是 t3。' },
              ],
            },
            {
              id: 'q2',
              items: [{ type: 'userMessage', text: '本周实盘跑的一直是t2，另外，复盘需要深入分品种 session分析。' }],
            },
          ]
          : [
            {
              id: 'c1',
              items: [
                { type: 'userMessage', text: '更新 outbox 样式' },
                { type: 'agentMessage', text: '已向 Outbox HTML iframe 注入暗黑主题 CSS。' },
              ],
            },
            {
              id: 'c2',
              items: [{ type: 'userMessage', text: '但是outbox pages背景黑掉了 没有保持原有的html样式' }],
            },
          ],
      },
    }),
    reflectRunner: async ({ provider, prompt }) => {
      runnerCalls += 1;
      capturedPrompt = prompt;
      return {
        realizedProvider: provider,
        model: 'flash-test',
        output: '```json\n' + JSON.stringify({
          items: [
            {
              id: 'T1',
              keep: true,
              route: 'bot_soul',
              target: 'bots/bot-q/SOUL.md',
              distilled_rule: '复盘前先核对实盘真实运行权重版本，并按品种与日夜盘拆分归因。',
              reason: '长期复盘方法纪律',
            },
            {
              id: 'T2',
              keep: true,
              route: 'structural',
              target: 'test/pages.test.js',
              distilled_rule: '禁止宿主暗黑主题 CSS 覆盖 Outbox 原发布 HTML 样式，需补回归测试保护。',
              reason: '可测试的渲染不变量',
            },
          ],
        }) + '\n```',
      };
    },
  });

  const rep = await store.run({ date: '2027-01-02', force: true });
  assert.equal(runnerCalls, 1);
  assert.match(capturedPrompt, /汇总收益为正/, 'prior assistant context must be passed to semantic reflect');
  assert.equal(rep.reflectMeta.mode, 'semantic');
  assert.equal(rep.reflectMeta.realizedProvider, 'agy');
  assert.equal(rep.proposals.length, 2);
  assert.equal(rep.proposals[0].botId, 'bot-q');
  assert.match(rep.proposals[0].soulDiff, /复盘前先核对实盘真实运行权重版本/, 'SOUL diff must use distilled rule');
  assert.equal(rep.proposals[1].kind, 'structural_guardrail');
  assert.equal(rep.proposals[1].route, 'structural');

  // Next day with no new turns must skip LLM call completely (zero wasted tokens!)
  const repQuiet = await store.run({ date: '2027-01-03', force: true });
  assert.equal(runnerCalls, 1, 'no new turns should trigger zero LLM calls');
  assert.equal(repQuiet.reflectMeta.skippedReason, 'no_new_candidates');

  // Non-silent degradation: explicit semantic mode throws 502; auto mode records explicit fallback metadata & Markdown warning
  const failingStore = createNightlyReviewStore({
    directory: path.join(dir, 'fail'),
    proposedDir: path.join(dir, 'fail-proposed'),
    listSessions: async () => [{ name: 's1', agent: { kind: 'agy', id: 't1' } }],
    openThread: async () => ({
      thread: { turns: [{ id: 'x1', items: [{ type: 'userMessage', text: '不要把内部日志写进用户报告里' }] }] },
    }),
    reflectRunner: async () => { throw new Error('provider quota exceeded'); },
  });
  await assert.rejects(
    () => failingStore.run({ date: '2027-01-02', force: true, mode: 'semantic' }),
    (err) => err.status === 502 && /quota exceeded/.test(err.message),
  );
  const autoFallback = await failingStore.run({ date: '2027-01-02', force: true, mode: 'auto' });
  assert.equal(autoFallback.reflectMeta.mode, 'heuristic');
  assert.equal(autoFallback.reflectMeta.fallbackUsed, true);
  assert.match(autoFallback.reflectMeta.error, /quota exceeded/);
  const md = await fs.readFile(autoFallback.markdownPath, 'utf8');
  assert.match(md, /语义复盘失败已显式回退/);
});

test('createNightlyReviewStore meditate audits Bot SOULs and enforces >=3 actionable early-exit Inbox gate', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-nightly-med-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const inboxCalls = [];
  const makeStore = (findingsCount) => createNightlyReviewStore({
    directory: path.join(dir, `m-${findingsCount}`),
    proposedDir: path.join(dir, `m-${findingsCount}-prop`),
    workstation: { listBots: () => [{ id: 'b1', name: 'quant-lead' }] },
    botSoulStore: { read: async () => ({ content: '# quant-lead · SOUL\n## 职责\n量化探索' }) },
    workstationInbox: {
      createProposal: async (payload) => { inboxCalls.push(payload); return { id: `prop-${inboxCalls.length}` }; },
    },
    reflectRunner: async ({ provider }) => ({
      realizedProvider: provider,
      output: '```json\n' + JSON.stringify({
        summary: '审计完成',
        soulFindings: Array.from({ length: findingsCount }, (_, idx) => ({
          botId: 'b1',
          botName: 'quant-lead',
          type: 'redundancy',
          finding: `重复条目 ${idx + 1}`,
          suggestedAction: '合并',
        })),
        proposalAudits: [],
      }) + '\n```',
    }),
  });

  // < 3 findings -> early-exit gate skips Inbox notification
  const low = await makeStore(2).meditate({ date: '2027-01-02', force: true });
  assert.equal(low.actionableCount, 2);
  assert.equal(low.inboxProposalId, null);
  assert.equal(inboxCalls.length, 0);

  // >= 3 findings -> emits ONE deduped summary finding card to Inbox
  const high = await makeStore(3).meditate({ date: '2027-01-02', force: true });
  assert.equal(high.actionableCount, 3);
  assert.ok(high.inboxProposalId);
  assert.equal(inboxCalls.length, 1);
  assert.equal(inboxCalls[0].source, 'meditate_audit');
  const md = await fs.readFile(high.markdownPath, 'utf8');
  assert.match(md, /周期精炼审计报告/);
});


test('nightly-review guards: out-of-order date backfill cannot regress watermarks, missing items fails closed, and fallback attemptErrors are retained', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-nightly-reg-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const turns = [{ id: 't1', items: [{ type: 'userMessage', text: '不要在汇报里出现内部代号' }] }];
  let calls = 0;
  const store = createNightlyReviewStore({
    directory: path.join(dir, 'data'),
    proposedDir: path.join(dir, 'proposed'),
    listSessions: async () => [{ name: 's1', agent: { kind: 'agy', id: 'thr-1' } }],
    openThread: async () => ({ thread: { turns: [...turns] } }),
    reflectFallbackProviders: ['claude'],
    reflectRunner: async ({ provider }) => {
      calls += 1;
      if (provider === 'agy') throw new Error('agy timeout');
      if (calls === 2) return { realizedProvider: 'claude', output: '```json\n{}\n```' }; // missing items!
      return {
        realizedProvider: 'claude',
        output: '```json\n{"items":[{"id":"T1","keep":true,"route":"memory","target":"memory/p.md","distilled_rule":"汇报禁止内部代号","reason":"规范"}]}\n```',
      };
    },
  });

  // Missing `items` array must fail closed in semantic mode!
  await assert.rejects(
    () => store.run({ date: '2027-01-02', force: true, mode: 'semantic' }),
    (err) => err.status === 502 && /缺少 items 数组/.test(err.message),
  );

  // Explicit fallback succeeds and preserves primary failure in reflectMeta.attemptErrors & error!
  const ok = await store.run({ date: '2027-01-02', force: true, mode: 'semantic' });
  assert.equal(ok.reflectMeta.requestedProvider, 'agy');
  assert.equal(ok.reflectMeta.realizedProvider, 'claude');
  assert.equal(ok.reflectMeta.fallbackUsed, true);
  assert.match(ok.reflectMeta.error, /agy timeout/);
  assert.equal(ok.reflectMeta.attemptErrors.length, 1);

  const wmBefore = (await store.readState()).watermarks['agy:thr-1'];
  assert.equal(wmBefore.committedDate, '2027-01-02');

  // Out-of-order earlier backfill date must NOT regress committedDate!
  await store.run({ date: '2027-01-01', force: true, mode: 'heuristic' });
  const wmAfter = (await store.readState()).watermarks['agy:thr-1'];
  assert.equal(wmAfter.committedDate, '2027-01-02');
});

test('semantic reflect caps proposals at <=3 by default and injects existing Bot SOUL rules to suppress duplicates', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-nightly-cap-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  let capturedPrompt = '';
  const turns = [1, 2, 3, 4, 5].map((i) => ({
    id: `t${i}`,
    items: [{ type: 'userMessage', text: `不要在报告里出现第 ${i} 类冗余原始日志与未核实数字` }],
  }));
  const store = createNightlyReviewStore({
    directory: path.join(dir, 'data'),
    proposedDir: path.join(dir, 'proposed'),
    listSessions: async () => [{ name: 'quant-lead', agent: { kind: 'agy', id: 'thr-q' } }],
    openThread: async () => ({ thread: { turns } }),
    workstation: { listBots: () => [{ id: 'bot-q', name: 'quant-lead', target: { session: 'quant-lead', threadId: 'thr-q' } }] },
    botSoulStore: {
      read: async () => ({
        content: [
          '# Quant Lead SOUL',
          `## Instructions\n${'常规职责说明背景文本。'.repeat(70)}`,
          '## 进化规则（Evolution Rules）',
          '- [2027-01-01] 严禁原始 JSON 日志进入高管汇报',
        ].join('\n'),
      }),
    },
    reflectRunner: async ({ prompt }) => {
      capturedPrompt = prompt;
      return {
        realizedProvider: 'agy',
        output: '```json\n' + JSON.stringify({
          items: [1, 2, 3, 4, 5].map((i) => ({
            id: `T${i}`,
            keep: true,
            route: i <= 2 ? 'structural' : 'memory',
            target: i <= 2 ? `test/guard-${i}.test.js` : 'memory/taste.md',
            distilled_rule: `规则 ${i}：禁止未核实数字进入汇报`,
            reason: '高频纠偏',
          })),
        }) + '\n```',
      };
    },
  });

  const report = await store.run({ date: '2027-01-02', force: true, mode: 'semantic' });
  assert.match(capturedPrompt, /已有规则\/记忆摘要/);
  assert.match(capturedPrompt, /严禁原始 JSON 日志/);
  assert.ok(report.proposals.length <= 3, `semantic proposals must be capped at <=3, got ${report.proposals.length}`);
});
