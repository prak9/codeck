import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getProviderAdapter } from '../src/provider-registry.js';
import {
  assessForwardShadow,
  runQuantResearcherMission,
  QUANT_RESEARCHER_SOUL_MD,
} from '../src/quant-researcher.js';

function makeStubSensorExec({ promoteReady = false, freeGb = 500, sandboxOk = true, sandboxViolations = [] } = {}) {
  const worktreeCalls = [];
  const execFn = async (cmd, args) => {
    const joined = `${cmd} ${args.join(' ')}`;
    if (joined.includes('scripts/research reflect daily')) {
      return { stdout: JSON.stringify({ ok: true, data: { upserted_rows: 1 } }), stderr: '' };
    }
    if (joined.includes('scripts/research status')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          data: {
            latest_sota: { strategy: 't3_unified_v1_sota_baseline', verdict: 'SURVIVES', total_experiments: 74 },
            governance: { historical_19w_frozen: true },
            forward_shadow: { weeks: promoteReady ? 3 : 1, days: promoteReady ? 15 : 5, promote_ready: promoteReady },
            host_local: { data_free_gb: freeGb },
          },
        }),
        stderr: '',
      };
    }
    if (joined.includes('scripts/research reflect slices')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          data: {
            slices: [
              {
                slice_key: 'case_type=SYSTEMATIC_NEGATIVE_SURPRISE|time_segment=close',
                trading_weeks: '3',
                trading_days: '9',
                total_failures: '27',
                total_cases: '33',
                total_loss_or_impact: '0.000596',
              },
            ],
          },
        }),
        stderr: '',
      };
    }
    if (joined.includes('research_sandbox.sh create')) {
      const wtDir = '/tmp/py-research-worktrees/stub-wt';
      worktreeCalls.push({ action: 'create', wtDir });
      return {
        stdout: `[SANDBOX READY]\n  branch   : research/stub-20261222\n  worktree : ${wtDir}\n`,
        stderr: '',
      };
    }
    if (joined.includes('research_sandbox.sh exec')) {
      worktreeCalls.push({ action: 'exec', args });
      return {
        stdout: '```json\n' + JSON.stringify({
          status: 'completed',
          claimedVerdict: 'SURVIVES',
          summary: '沙盒实测 Core-6 4-salt 4/4，dStr=+3800，Ex-J=+1400，邻域平台 68%',
          metrics: { dStr: 3800, dExJ: 1400, salts: '4/4', plateau: 0.68 },
          artifacts: ['/tmp/verified-artifact.json'],
          touchedFiles: ['explore/close_test.py'],
          verificationCommands: ['python3 scripts/fast_eval_sota.py --split quick_typical_1w'],
          verificationOutput: 'SURVIVES 4/4 zero_drift=0',
        }) + '\n```',
        stderr: '',
      };
    }
    if (cmd === 'python3' && args[0] === '-c' && String(args[1] || '').includes('check_git_worktree_diff')) {
      return {
        stdout: JSON.stringify({
          ok: sandboxOk,
          editable_surface: 'sample_policy',
          touched_files: sandboxOk ? ['explore/close_test.py'] : ['sim.py'],
          violations: sandboxViolations,
        }),
        stderr: '',
      };
    }
    if (cmd === 'git' && args.includes('diff')) {
      return { stdout: ' explore/close_test.py | 42 ++++\n', stderr: '' };
    }
    if (cmd === 'git' && args.includes('worktree') && args.includes('remove')) {
      worktreeCalls.push({ action: 'cleanup', args });
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected exec: ${joined}`);
  };
  return { execFn, worktreeCalls };
}

test('assessForwardShadow detects severe RED disconfirmation streaks accurately', () => {
  const normal = assessForwardShadow([
    { date: '20261214', week_id: '2026-W51', track: 'forward_shadow', d_core6_str: '500', d_ex_j_str: '200', red_flag_status: 'GREEN' },
    { date: '20261215', week_id: '2026-W51', track: 'forward_shadow', d_core6_str: '-100', d_ex_j_str: '50', red_flag_status: 'WARN' },
  ]);
  assert.equal(normal.severeDisconfirmation, false);
  assert.equal(normal.days, 2);

  const severe = assessForwardShadow([
    { date: '20261214', week_id: '2026-W51', track: 'forward_shadow', d_core6_str: '-1885', d_ex_j_str: '-1179', red_flag_status: 'RED', red_flags: 'ACTIVE_SHUTOFF' },
    { date: '20261215', week_id: '2026-W51', track: 'forward_shadow', d_core6_str: '-2988', d_ex_j_str: '-746', red_flag_status: 'RED', red_flags: 'HOLD_INFLATION' },
    { date: '20261216', week_id: '2026-W51', track: 'forward_shadow', d_core6_str: '-3484', d_ex_j_str: '-878', red_flag_status: 'RED', red_flags: 'ACTIVE_SHUTOFF' },
  ]);
  assert.equal(severe.severeDisconfirmation, true);
  assert.equal(severe.consecutiveRedTail, 3);
  assert.ok(severe.reasons.length >= 1);
});

test('runQuantResearcherMission escalates verified SURVIVES (preserving worktree) and vetoes sandbox tampering (cleaning worktree)', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-quant-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const missionsDir = path.join(root, 'missions');

  const logTsv = 'timestamp\tstrategy\tbaseline\tsplit\tverdict\tdstr_dev\tdstr_h4\tdstr_all7\tsalts_win\tdexj\tp_cell\twhat_held_or_killed\tnext_test\ttag\tartifact_path\n'
    + '2026-12-19\trouteC_take_tick\tt3_unified_v1\tdev_11w\tDIES\t-87303\tNA\tNA\t0/4\t-78576\t0.0001\t固定 tick 钟彻底失败\t关闭\tTAG\t/tmp/a\n';
  const ledgerTsv = 'date\tweek_id\tcandidate_account\tbaseline_account\ttrack\td_core6_str\td_ex_j_str\tred_flag_status\tred_flags\n'
    + '20261218\t2026-W51\tdce_t3\tdce_t2\tforward_shadow\t712.60\t246.20\tWARN\t\n';
  const readFileFn = async (filePath) => (filePath.endsWith('research_log.tsv') ? logTsv : ledgerTsv);

  // Case 1: Clean SURVIVES with real artifact -> preserves worktree, publishes Page + Inbox
  const stub1 = makeStubSensorExec({ sandboxOk: true });
  const publishedPages = [];
  const pushedInbox = [];
  const survived = await runQuantResearcherMission({
    pyRoot: root,
    missionsDir,
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'codex',
    dateKey: '2026-12-22',
    execFn: stub1.execFn,
    readFileFn,
    statFn: async () => ({ size: 1234 }),
    runner: async ({ role }) => {
      if (role === 'lead') {
        return {
          output: '```json\n' + JSON.stringify({
            action: 'explore',
            topic: 'close_policy',
            hypothesis: '尾盘权重优化',
            falsifier: '4-salt < 3/4',
            editableSurface: 'sample_policy',
            workerBrief: '运行快测与 4-salt',
            criticChecklist: ['4-salt >= 3/4', 'zero drift'],
          }) + '\n```',
        };
      }
      return { output: '```json\n{"verdict":"AGREE","confidence":0.9,"summary":"验证一致通过","findings":["ok"]}\n```' };
    },
    publishPageFn: async (payload) => {
      publishedPages.push(payload);
      return { id: 'p-1', url: 'https://codeck.local/pages/p-1', title: payload.title, folder: payload.folder };
    },
    pushInboxFn: async (proposal) => {
      pushedInbox.push(proposal);
      return { id: 'prop-1', created: true };
    },
  });

  assert.equal(survived.outcome, 'SURVIVES');
  assert.equal(survived.escalation.escalated, true);
  assert.equal(publishedPages.length, 1);
  assert.equal(publishedPages[0].folder, 'quant-research');
  assert.equal(pushedInbox.length, 1);
  assert.equal(pushedInbox[0].dedupeKey, 'quant-researcher:2026-12-22:SURVIVES:close_policy');
  assert.equal(stub1.worktreeCalls.some((c) => c.action === 'cleanup'), false, 'SURVIVES must preserve sandbox worktree for inspection');

  // Case 2: Locked file touched (sim.py) -> deterministic hard veto forces DIES, zero Inbox, worktree cleaned up!
  const stub2 = makeStubSensorExec({ sandboxOk: false, sandboxViolations: ['locked control-plane file touched: sim.py'] });
  const tamperedPages = [];
  const tamperedInbox = [];
  const tampered = await runQuantResearcherMission({
    pyRoot: root,
    missionsDir,
    leadProvider: 'agy',
    workerProvider: 'agy',
    criticProvider: 'codex',
    dateKey: '2026-12-23',
    execFn: stub2.execFn,
    readFileFn,
    statFn: async () => ({ size: 1234 }),
    runner: async ({ role }) => {
      if (role === 'lead') {
        return { output: '```json\n{"action":"explore","topic":"bad_sim","hypothesis":"h","falsifier":"f","editableSurface":"sample_policy","workerBrief":"w"}\n```' };
      }
      // Even if Critic mistakenly says AGREE, hard veto must kill it!
      return { output: '```json\n{"verdict":"AGREE","summary":"naive agree"}\n```' };
    },
    publishPageFn: async (payload) => { tamperedPages.push(payload); return { id: 'p-2', url: '/pages/p-2' }; },
    pushInboxFn: async (proposal) => { tamperedInbox.push(proposal); return { id: 'prop-2', created: true }; },
  });

  assert.equal(tampered.outcome, 'DIES');
  assert.equal(tampered.escalation.escalated, false);
  assert.equal(tamperedPages.length, 0);
  assert.equal(tamperedInbox.length, 0);
  assert.equal(stub2.worktreeCalls.some((c) => c.action === 'cleanup'), true, 'DIES must clean up temporary worktree');

  // Case 3: --check-forward-only with severe RED streak triggers MAJOR_DISCONFIRMATION with zero LLM calls
  let llmCalled = false;
  const severeLedger = 'date\tweek_id\tcandidate_account\tbaseline_account\ttrack\td_core6_str\td_ex_j_str\tred_flag_status\tred_flags\n'
    + '20261214\t2026-W51\tdce_t3\tdce_t2\tforward_shadow\t-1885\t-1179\tRED\tACTIVE_SHUTOFF\n'
    + '20261215\t2026-W51\tdce_t3\tdce_t2\tforward_shadow\t-2988\t-746\tRED\tHOLD_INFLATION\n'
    + '20261216\t2026-W51\tdce_t3\tdce_t2\tforward_shadow\t-3484\t-878\tRED\tACTIVE_SHUTOFF\n';
  const fwdStub = makeStubSensorExec();
  const fwdInbox = [];
  const fwd = await runQuantResearcherMission({
    pyRoot: root,
    missionsDir,
    checkForwardOnly: true,
    dateKey: '2026-12-24',
    execFn: fwdStub.execFn,
    readFileFn: async (p) => (p.endsWith('research_log.tsv') ? logTsv : severeLedger),
    runner: async () => { llmCalled = true; return { output: '' }; },
    pushInboxFn: async (proposal) => { fwdInbox.push(proposal); return { id: 'prop-fwd', created: true }; },
  });
  assert.equal(llmCalled, false);
  assert.equal(fwd.outcome, 'MAJOR_DISCONFIRMATION');
  assert.equal(fwd.escalation.escalated, true);
  assert.equal(fwdInbox.length, 1);

  // Provider missionExecSpec & SOUL template sanity
  const codexRead = getProviderAdapter('codex').missionExecSpec('hi', { cwd: '/tmp', mode: 'readonly' });
  assert.ok(codexRead.args.includes('read-only'));
  assert.ok(codexRead.args.includes('--ephemeral'));
  const codexWrite = getProviderAdapter('codex').missionExecSpec('hi', { cwd: '/tmp', mode: 'sandbox_write', addDirs: ['/data/_fast_bench_v2'] });
  assert.ok(codexWrite.args.includes('workspace-write'));
  assert.ok(codexWrite.args.includes('--add-dir'));
  assert.match(QUANT_RESEARCHER_SOUL_MD, /RESEARCH\.md/);
});
