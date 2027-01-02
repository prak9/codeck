import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getProviderAdapter } from '../src/provider-registry.js';
import { createSessionLeadRunner } from '../src/session-lead-runner.js';
import {
  acquirePackLock,
  checkPackCooldown,
  listMissionPacks,
  loadMissionPack,
  resolveEffectivePackSettings,
  runMissionPack,
  writePackCooldownState,
} from '../src/mission-pack.js';

test('listMissionPacks and loadMissionPack discover instance packs safely and reject traversal', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-pack-discover-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const packDir = path.join(root, 'mission-packs', 'ops-guard');
  await fs.mkdir(packDir, { recursive: true });
  await fs.writeFile(path.join(packDir, 'SOUL.md'), '# Ops Lead SOUL\n');
  await fs.writeFile(path.join(packDir, 'mission.json'), JSON.stringify({
    id: 'ops-guard',
    title: '例行稳定性探索（{{date}}）',
    directorTitle: 'SRE 总监',
    bot: 'ops-lead',
    leadSession: 'ops-lead',
    cwd: root,
    folder: 'ops-reports',
    objective: '检查服务异常并验证修复方案',
    constraints: ['禁止直接改生产配置'],
    lead: { provider: 'agy' },
    worker: { provider: 'agy' },
    critic: { provider: 'codex', model: 'gpt-6-luna' },
    leadTimeoutSec: 360,
    workerTimeoutSec: 1200,
    criticTimeoutSec: 420,
    modes: {
      sentinel: { bypassCooldown: true, recordCooldown: false, skipWorker: true },
    },
  }));

  const listed = await listMissionPacks({ dataDir: root });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, 'ops-guard');
  assert.deepEqual(listed[0].modes, ['sentinel']);

  const loadedByName = await loadMissionPack('ops-guard', { dataDir: root });
  assert.equal(loadedByName.id, 'ops-guard');
  assert.equal(loadedByName.config.directorTitle, 'SRE 总监');
  assert.equal(loadedByName.config.critic.model, 'gpt-6-luna');
  assert.equal(loadedByName.config.leadTimeoutSec, 360);
  assert.equal(loadedByName.config.workerTimeoutSec, 1200);
  assert.equal(loadedByName.config.criticTimeoutSec, 420);
  assert.match(loadedByName.soulMarkdown, /Ops Lead SOUL/);

  const loadedByPath = await loadMissionPack(packDir);
  assert.equal(loadedByPath.id, 'ops-guard');

  await assert.rejects(() => loadMissionPack('../etc', { dataDir: root }), /找不到 Mission Pack/);
  await assert.rejects(() => loadMissionPack('bad name!', { dataDir: root }), /非法 Mission Pack 名称/);
});

test('runMissionPack supports declarative packs and custom adapter hooks (sandbox veto, keep/clean, guard mode)', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-pack-run-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const packDir = path.join(root, 'mission-packs', 'demo-lab');
  await fs.mkdir(packDir, { recursive: true });

  // Adapter plugin written directly in instance dataDir with zero Codeck source path coupling.
  await fs.writeFile(path.join(packDir, 'adapter.mjs'), `
import fs from 'node:fs/promises';
export function createMissionAdapter(ctx) {
  const state = { kept: null, cleaned: false, createdWorktree: null };
  return {
    async sensor({ mode, options }) {
      if (mode === 'sentinel') {
        if (options.triggerAlert) {
          return {
            status: 'ok',
            forceOutcome: 'MAJOR_DISCONFIRMATION',
            summary: '哨兵检测到严重指标回归',
            data: { severe: true },
          };
        }
        return { status: 'ok', forceOutcome: 'SKIPPED', summary: '哨兵正常，静默记账' };
      }
      return {
        status: 'ok',
        summary: '- 传感器正常，可用磁盘充足',
        data: { ready: true },
      };
    },
    async workerExecutor({ provider, leadPlan }) {
      const adapter = ctx.getProviderAdapter(provider);
      if (!adapter?.missionExecSpec) throw new Error('missing provider contract');
      state.createdWorktree = '/tmp/stub-wt/' + ctx.sanitizeSlug(leadPlan?.topic || 'run');
      return {
        output: '\`\`\`json\\n' + JSON.stringify({
          status: 'completed',
          claimedVerdict: 'SURVIVES',
          summary: '沙盒实测通过全部回归门禁',
          metrics: { passRate: 1.0 },
          artifacts: ['/tmp/stub-artifact.json'],
          touchedFiles: ['src/candidate.js'],
        }) + '\\n\`\`\`',
        realizedProvider: provider,
      };
    },
    async evidenceCollector() {
      if (ctx.adapterOptions.simulateTamper) {
        return {
          worktreeDir: state.createdWorktree,
          sandboxGuard: { ok: false, violations: ['locked file touched'] },
          sandboxViolationAlert: '[SANDBOX_VIOLATION] 越界修改受保护文件',
          hardVetoReason: '沙盒控制面越界：locked file touched',
        };
      }
      return {
        worktreeDir: state.createdWorktree,
        sandboxGuard: { ok: true, violations: [] },
        hardVetoReason: null,
        verifiedArtifacts: [{ path: '/tmp/stub-artifact.json', exists: true, bytes: 256 }],
      };
    },
    async cleanup({ keep }) {
      state.kept = keep;
      state.cleaned = !keep;
      if (ctx.adapterOptions.cleanupLogFile) {
        await fs.writeFile(ctx.adapterOptions.cleanupLogFile, JSON.stringify(state));
      }
    },
    dedupeKey(rec, { dateKey, mode }) {
      const topicPart = ctx.sanitizeSlug(rec.leadPlan?.topic || mode || 'run');
      return \`\${ctx.packId}:\${dateKey}:\${rec.outcome}:\${topicPart}\`;
    },
    extraMeta() {
      return { sandbox: { worktreeDir: state.createdWorktree } };
    },
  };
}
`);

  await fs.writeFile(path.join(packDir, 'mission.json'), JSON.stringify({
    id: 'demo-lab',
    title: '自主实验（{{date}}）',
    source: 'demo_lab',
    directorTitle: '研发主管',
    cwd: root,
    folder: 'demo-reports',
    objective: '提出并验证单一可证伪改进假设',
    constraints: ['严禁修改受保护文件'],
    lead: { provider: 'agy' },
    worker: { provider: 'agy' },
    critic: { provider: 'codex', model: 'gpt-6-luna' },
    adapter: './adapter.mjs',
    modes: {
      sentinel: { bypassCooldown: true, recordCooldown: false, skipWorker: true },
    },
  }));

  const missionsDir = path.join(root, 'missions');

  // Case 1: Clean SURVIVES preserves worktree, publishes Page + Inbox with pack dedupeKey
  const cleanupLog1 = path.join(root, 'cleanup1.json');
  const publishedPages = [];
  const pushedInbox = [];
  const survived = await runMissionPack({
    pack: 'demo-lab',
    dataDir: root,
    missionsDir,
    dateKey: '2026-12-25',
    adapterOptions: { cleanupLogFile: cleanupLog1 },
    runner: async ({ role }) => {
      if (role === 'lead') {
        return {
          output: '```json\n{"action":"explore","topic":"cache_fix","hypothesis":"优化缓存","falsifier":"延迟升高","editableSurface":"cache","workerBrief":"执行验证","criticChecklist":["全量单测通过"]}\n```',
        };
      }
      return { output: '```json\n{"verdict":"AGREE","confidence":0.92,"summary":"证据充分","findings":["ok"]}\n```' };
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

  assert.equal(survived.packId, 'demo-lab');
  assert.equal(survived.outcome, 'SURVIVES');
  assert.equal(survived.escalation.escalated, true);
  assert.equal(publishedPages.length, 1);
  assert.equal(publishedPages[0].folder, 'demo-reports');
  assert.equal(pushedInbox.length, 1);
  assert.equal(pushedInbox[0].dedupeKey, 'demo-lab:2026-12-25:SURVIVES:cache_fix');
  assert.equal(survived.sandbox.worktreeDir, '/tmp/stub-wt/cache_fix');
  assert.equal(JSON.parse(await fs.readFile(cleanupLog1, 'utf8')).kept, true);

  // Case 2: Sandbox tampering -> deterministic hard veto forces DIES and cleans up worktree
  const cleanupLog2 = path.join(root, 'cleanup2.json');
  const tamperedInbox = [];
  const tampered = await runMissionPack({
    pack: 'demo-lab',
    dataDir: root,
    missionsDir,
    dateKey: '2026-12-25',
    adapterOptions: { simulateTamper: true, cleanupLogFile: cleanupLog2 },
    runner: async ({ role }) => {
      if (role === 'lead') {
        return { output: '```json\n{"action":"explore","topic":"bad_patch","hypothesis":"h","falsifier":"f","workerBrief":"w"}\n```' };
      }
      return { output: '```json\n{"verdict":"AGREE","summary":"naive"}\n```' };
    },
    pushInboxFn: async (proposal) => { tamperedInbox.push(proposal); return { id: 'prop-2', created: true }; },
  });
  assert.equal(tampered.outcome, 'DIES');
  assert.equal(tampered.escalation.escalated, false);
  assert.equal(tamperedInbox.length, 0);
  assert.equal(JSON.parse(await fs.readFile(cleanupLog2, 'utf8')).cleaned, true);

  // Case 3: Sentinel mode escalates MAJOR_DISCONFIRMATION with zero LLM calls
  let llmCalled = false;
  const sentinelInbox = [];
  const sentinel = await runMissionPack({
    pack: 'demo-lab',
    dataDir: root,
    missionsDir,
    mode: 'sentinel',
    dateKey: '2026-12-25',
    adapterOptions: { triggerAlert: true },
    runner: async () => { llmCalled = true; return { output: '' }; },
    pushInboxFn: async (proposal) => { sentinelInbox.push(proposal); return { id: 'prop-3', created: true }; },
  });
  assert.equal(llmCalled, false);
  assert.equal(sentinel.mode, 'sentinel');
  assert.equal(sentinel.outcome, 'MAJOR_DISCONFIRMATION');
  assert.equal(sentinel.escalation.escalated, true);
  assert.equal(sentinelInbox.length, 1);

  // Case 4: Pure declarative pack without adapter.mjs works out of the box
  const plainDir = path.join(root, 'mission-packs', 'plain-review');
  await fs.mkdir(plainDir, { recursive: true });
  await fs.writeFile(path.join(plainDir, 'mission.json'), JSON.stringify({
    title: '纯声明式巡检（{{date}}）',
    cwd: root,
    objective: '检查代码库健康度',
  }));
  const plain = await runMissionPack({
    pack: 'plain-review',
    dataDir: root,
    missionsDir,
    dateKey: '2026-12-25',
    runner: async () => ({ output: '```json\n{"action":"skip","topic":"all_clean","reason":"无异常"}\n```' }),
  });
  assert.equal(plain.packId, 'plain-review');
  assert.equal(plain.outcome, 'SKIPPED');
});

test('acquirePackLock, cooldown backoff, directorTitle, and provider missionExecSpec contracts', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-pack-lock-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // Lock prevents concurrent overlap and recovers from stale PID
  const lockFile = path.join(root, 'runner.lock');
  const release = await acquirePackLock(lockFile);
  assert.ok(release);
  assert.equal(await acquirePackLock(lockFile), null);
  await release();

  await fs.writeFile(lockFile, JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString() }));
  const recovered = await acquirePackLock(lockFile);
  assert.ok(recovered, 'stale lock with dead PID must be recovered');
  await recovered();

  // Regular cooldown vs backoff cooldown for SKIPPED / HARD_BLOCKER
  const stateFile = path.join(root, 'state.json');
  const t0 = Date.parse('2026-12-25T00:00:00.000Z');
  await writePackCooldownState(stateFile, { id: 'm-1', outcome: 'DIES', leadPlan: { topic: 'a' } }, { now: () => t0 });
  const cd1 = await checkPackCooldown(stateFile, { cooldownMinutes: 10, blockerCooldownMinutes: 180, now: () => t0 + 5 * 60_000 });
  assert.equal(cd1.skip, true);
  assert.equal(cd1.waitMin, 10);
  const cd2 = await checkPackCooldown(stateFile, { cooldownMinutes: 10, blockerCooldownMinutes: 180, now: () => t0 + 12 * 60_000 });
  assert.equal(cd2.skip, false);

  await writePackCooldownState(stateFile, { id: 'm-2', outcome: 'SKIPPED', leadPlan: { topic: 'b' } }, { now: () => t0 });
  const cd3 = await checkPackCooldown(stateFile, { cooldownMinutes: 10, blockerCooldownMinutes: 180, now: () => t0 + 60 * 60_000 });
  assert.equal(cd3.skip, true);
  assert.equal(cd3.waitMin, 180);

  // createSessionLeadRunner uses configurable directorTitle cleanly
  let turns = [{ id: 't0', status: 'completed', items: [{ type: 'agentMessage', text: 'ready' }] }];
  let capturedBrief = '';
  const lead = createSessionLeadRunner({
    connection: { url: 'https://127.0.0.1:4310', token: 'tok' },
    sessionName: 'ops-lead',
    directorTitle: '平台架构总监',
    pollIntervalMs: 5,
    initialWaitMs: 5,
    tempDir: path.join(root, 'exchange'),
    sleep: async () => {},
    request: async () => ({
      sessions: [{ name: 'ops-lead', createdAt: 1000, executionState: 'idle', agent: { kind: 'agy', id: 'th-1', cwd: root } }],
    }),
    rpc: async (_c, payload) => {
      if (payload.type === 'openThread') return { thread: { turns } };
      const briefMatch = payload.text.match(/整理到\s+(\S+\.md)/u);
      capturedBrief = await fs.readFile(briefMatch[1], 'utf8');
      const decMatch = capturedBrief.match(/写入文件：`([^`]+)`/u);
      await fs.writeFile(decMatch[1], JSON.stringify({ action: 'skip', topic: 'quiet', reason: 'ok' }));
      turns = [...turns, { id: 't1', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: '系统平稳，无需动作。' }] }];
      return { submissionStatus: 'submitted' };
    },
  });
  const res = await lead.runLeadDecision({ title: '例行巡检', fullPrompt: 'sensor ok', timeoutMs: 20_000 });
  assert.equal(res.structured.action, 'skip');
  assert.match(capturedBrief, /平台架构总监/);
  assert.doesNotMatch(capturedBrief, /量化研究总监/);

  // Provider missionExecSpec contracts
  const codexRead = getProviderAdapter('codex').missionExecSpec('hi', { cwd: '/tmp', mode: 'readonly' });
  assert.ok(codexRead.args.includes('read-only'));
  assert.ok(codexRead.args.includes('--ephemeral'));
  const codexWrite = getProviderAdapter('codex').missionExecSpec('hi', { cwd: '/tmp', mode: 'sandbox_write', addDirs: ['/tmp/shared'] });
  assert.ok(codexWrite.args.includes('workspace-write'));
  assert.ok(codexWrite.args.includes('--add-dir'));

  // Stale empty/corrupt lockfile older than 10s is recovered cleanly without deadlocking
  const corruptLock = path.join(root, 'corrupt.lock');
  await fs.writeFile(corruptLock, '');
  const oldTime = new Date(Date.now() - 20_000);
  await fs.utimes(corruptLock, oldTime, oldTime);
  const recoveredCorrupt = await acquirePackLock(corruptLock);
  assert.ok(recoveredCorrupt, 'stale empty lockfile must be recovered');
  await recoveredCorrupt();

  // Pack supports critic: false, string role overrides in modes, and recomputing defaultCritic on worker override
  const packDir = path.join(root, 'mission-packs', 'flex-pack');
  await fs.mkdir(packDir, { recursive: true });
  await fs.writeFile(path.join(packDir, 'mission.json'), JSON.stringify({
    id: 'flex-pack',
    title: '灵活配置（{{date}}）',
    cwd: root,
    objective: '测试无 Critic 与 modes 字符串角色覆盖',
    lead: 'agy',
    worker: 'agy',
    critic: false,
    modes: {
      codexMode: { lead: 'codex', worker: 'codex', critic: 'agy' },
    },
  }));
  const dryOff = await runMissionPack({
    pack: 'flex-pack',
    dataDir: root,
    missionsDir: path.join(root, 'missions'),
    dryRun: true,
  });
  assert.equal(dryOff.providers.critic.requested, null);
  assert.match(dryOff.summary, /Critic=已关闭/);

  const dryMode = await runMissionPack({
    pack: 'flex-pack',
    dataDir: root,
    missionsDir: path.join(root, 'missions'),
    mode: 'codexMode',
    dryRun: true,
  });
  assert.equal(dryMode.providers.lead.requested, 'codex');
  assert.equal(dryMode.providers.worker.requested, 'codex');
  assert.equal(dryMode.providers.critic.requested, 'agy');

  // skipCritic: false without explicit critic provider still recomputes defaultCritic when worker is overridden to codex
  const autoCriticDir = path.join(root, 'mission-packs', 'auto-critic');
  await fs.mkdir(autoCriticDir, { recursive: true });
  await fs.writeFile(path.join(autoCriticDir, 'mission.json'), JSON.stringify({
    id: 'auto-critic',
    title: '自动异构（{{date}}）',
    cwd: root,
    objective: '验证 worker 覆盖时动态重算默认 Critic',
    lead: 'agy',
    worker: 'agy',
    skipCritic: false,
  }));
  const dryCodexWorker = await runMissionPack({
    pack: 'auto-critic',
    dataDir: root,
    missionsDir: path.join(root, 'missions'),
    overrides: { workerProvider: 'codex' },
    dryRun: true,
  });
  assert.equal(dryCodexWorker.providers.worker.requested, 'codex');
  assert.equal(dryCodexWorker.providers.critic.requested, 'agy');

  // Concurrent stale-lock recovery grants lock to exactly one contender
  const raceLock = path.join(root, 'race.lock');
  await fs.writeFile(raceLock, JSON.stringify({ pid: 99999999, startedAt: new Date(Date.now() - 60_000).toISOString() }));
  const contenders = await Promise.all([
    acquirePackLock(raceLock),
    acquirePackLock(raceLock),
    acquirePackLock(raceLock),
  ]);
  const winners = contenders.filter(Boolean);
  assert.equal(winners.length, 1, 'exactly one concurrent contender may win stale-lock recovery');
  await winners[0]();

  // Recovery succeeds even on maxAttempts: 1 and cleans up stale `.recover` left by a crashed process
  const singleTryLock = path.join(root, 'single-try.lock');
  await fs.writeFile(singleTryLock, JSON.stringify({ pid: 99999999, startedAt: new Date(Date.now() - 60_000).toISOString() }));
  await fs.writeFile(`${singleTryLock}.recover`, JSON.stringify({ pid: 99999998, startedAt: new Date(Date.now() - 60_000).toISOString() }));
  const recoveredSingle = await acquirePackLock(singleTryLock, { maxAttempts: 2 });
  assert.ok(recoveredSingle, 'stale lock + stale .recover must be recovered cleanly');
  await recoveredSingle();
  const singleTryLock2 = path.join(root, 'single-try2.lock');
  await fs.writeFile(singleTryLock2, JSON.stringify({ pid: 99999999, startedAt: new Date(Date.now() - 60_000).toISOString() }));
  const recoveredOneAttempt = await acquirePackLock(singleTryLock2, { maxAttempts: 1 });
  assert.ok(recoveredOneAttempt, 'stale lock recovery must acquire lock within the critical section even with maxAttempts=1');
  await recoveredOneAttempt();

  // mission-runner.mjs parseArgs rejects missing flag values before --dry-run (never swallowing --dry-run) and propagates realizedProvider
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  await assert.rejects(
    execFileAsync(process.execPath, ['scripts/mission-runner.mjs', '--pack', 'demo', '--folder', '--dry-run']),
    err => /缺少有效参数值/.test(err.stderr || err.message),
  );
  const runnerSrc = await fs.readFile(new URL('../scripts/mission-runner.mjs', import.meta.url), 'utf8');
  assert.match(runnerSrc, /realizedProvider:\s*res\.provider\s*\|\|\s*null/);
  assert.match(runnerSrc, /tempDir:\s*path\.join\(stateDir,\s*'lead-exchange'\)/);

  // Provider override clears incompatible inherited model, --timeout overrides per-role timeouts,
  // and dot-containing pack IDs sanitize default Pages folder name.
  const dotPackDir = path.join(root, 'mission-packs', 'ops.v2');
  await fs.mkdir(dotPackDir, { recursive: true });
  await fs.writeFile(path.join(dotPackDir, 'mission.json'), JSON.stringify({
    title: '点号任务包',
    objective: '测试模型隔离与超时覆盖',
    lead: { provider: 'agy', model: 'agy-pro' },
    worker: { provider: 'agy', model: 'agy-pro' },
    critic: { provider: 'codex', model: 'gpt-6-luna' },
    timeoutSec: 900,
    leadTimeoutSec: 360,
    workerTimeoutSec: 1200,
    criticTimeoutSec: 420,
    bot: 'ops-bot',
  }));
  const loadedDot = await loadMissionPack('ops.v2', { dataDir: root });
  assert.equal(loadedDot.config.folder, 'ops-v2');
  const effSwitched = resolveEffectivePackSettings(loadedDot, {
    overrides: { criticProvider: 'claude', timeoutMs: 60_000 },
  });
  assert.equal(effSwitched.folder, 'ops-v2');
  assert.equal(effSwitched.criticProvider, 'claude');
  assert.equal(effSwitched.criticModel, '', 'overriding critic provider must NOT inherit codex model gpt-6-luna');
  assert.equal(effSwitched.timeoutMs, 60_000);
  assert.equal(effSwitched.leadTimeoutMs, 0, '--timeout override must clear inherited per-role leadTimeoutMs');
  assert.equal(effSwitched.workerTimeoutMs, 0, '--timeout override must clear inherited per-role workerTimeoutMs');
  assert.equal(effSwitched.criticTimeoutMs, 0, '--timeout override must clear inherited per-role criticTimeoutMs');

  // Implicit critic flip on --worker override must NOT leak mode critic model across providers,
  // while same-provider --lead override preserves mode lead model.
  const modePackDir = path.join(root, 'mission-packs', 'mode-owner');
  await fs.mkdir(modePackDir, { recursive: true });
  await fs.writeFile(path.join(modePackDir, 'mission.json'), JSON.stringify({
    title: '模式模型归属测试',
    objective: '验证跨层模型归属隔离',
    lead: { provider: 'agy', model: 'agy-pro' },
    worker: { provider: 'codex' },
    modes: {
      fast: {
        lead: { model: 'agy-fast' },
        critic: { model: 'gemini-2.5-pro' },
      },
    },
  }));
  const loadedMode = await loadMissionPack('mode-owner', { dataDir: root });
  const flipped = resolveEffectivePackSettings(loadedMode, {
    mode: 'fast',
    overrides: { workerProvider: 'agy' },
  });
  assert.equal(flipped.criticProvider, 'codex');
  assert.equal(flipped.criticModel, '', 'implicit critic flip from agy -> codex must clear gemini-2.5-pro');
  const sameLead = resolveEffectivePackSettings(loadedMode, {
    mode: 'fast',
    overrides: { leadProvider: 'agy' },
  });
  assert.equal(sameLead.leadProvider, 'agy');
  assert.equal(sameLead.leadModel, 'agy-fast', 'same-provider --lead override must preserve mode lead model');

  // Non-dry-run mission-runner.mjs fails fast when Codeck client config is unavailable (zero silent degradation)
  const isolatedHome = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-no-client-'));
  t.after(() => fs.rm(isolatedHome, { recursive: true, force: true }));
  await assert.rejects(
    execFileAsync(process.execPath, ['scripts/mission-runner.mjs', '--pack', dotPackDir, '--force'], {
      env: { ...process.env, HOME: isolatedHome, CODECK_DATA_DIR: root, CODECK_URL: '', CODECK_TOKEN: '' },
    }),
    err => /零静默降级|无法连接/.test(err.stderr || err.message),
  );
  await assert.rejects(
    execFileAsync(process.execPath, ['scripts/mission-runner.mjs', '--pack', dotPackDir, '--offline', '--force'], {
      env: { ...process.env, HOME: isolatedHome, CODECK_DATA_DIR: root },
    }),
    err => /--offline/.test(err.stderr || err.message),
  );
});

test('Mission Pack resolves critic="on_survive" and object critic.mode="on_survive" with heterogeneous default provider', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-pack-onsurvive-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const packDir = path.join(root, 'mission-packs', 'surv-pack');
  await fs.mkdir(packDir, { recursive: true });
  await fs.writeFile(path.join(packDir, 'mission.json'), JSON.stringify({
    title: '按需异构审稿 Pack',
    objective: '验证 on_survive 配置解析',
    lead: { provider: 'agy' },
    worker: { provider: 'agy' },
    critic: 'on_survive',
    modes: {
      strict: { critic: { mode: 'always', provider: 'codex' } },
      off: { critic: false },
    },
  }));

  const loaded = await loadMissionPack('surv-pack', { dataDir: root });
  const baseEff = resolveEffectivePackSettings(loaded);
  assert.equal(baseEff.skipCritic, false);
  assert.equal(baseEff.criticMode, 'on_survive');
  assert.equal(baseEff.criticProvider, 'codex');

  const strictEff = resolveEffectivePackSettings(loaded, { mode: 'strict' });
  assert.equal(strictEff.criticMode, 'always');
  assert.equal(strictEff.criticProvider, 'codex');

  // P1 guard: overriding criticProvider on a mode with critic.mode='always' must NOT downgrade to pack's on_survive
  const strictClaudeEff = resolveEffectivePackSettings(loaded, { mode: 'strict', overrides: { criticProvider: 'claude' } });
  assert.equal(strictClaudeEff.criticMode, 'always');
  assert.equal(strictClaudeEff.criticProvider, 'claude');

  const offEff = resolveEffectivePackSettings(loaded, { mode: 'off' });
  assert.equal(offEff.skipCritic, true);
  assert.equal(offEff.criticMode, 'off');
  assert.equal(offEff.criticProvider, 'none');

  // Pack with always default + fast on_survive mode + --critic claude keeps on_survive; trimmed uppercase OFF disables; invalid mode rejects
  const pack2Dir = path.join(root, 'mission-packs', 'surv-pack-2');
  await fs.mkdir(pack2Dir, { recursive: true });
  await fs.writeFile(path.join(pack2Dir, 'mission.json'), JSON.stringify({
    title: '双向模式校验 Pack',
    objective: '验证模式覆盖与非法 mode 拦截',
    lead: { provider: 'agy' },
    worker: { provider: 'agy' },
    critic: 'codex',
    modes: {
      fast: { criticProvider: 'on_survive' },
      quiet: { critic: { mode: ' OFF ' } },
    },
  }));
  const loaded2 = await loadMissionPack('surv-pack-2', { dataDir: root });
  const fastClaude = resolveEffectivePackSettings(loaded2, { mode: 'fast', overrides: { criticProvider: 'claude' } });
  assert.equal(fastClaude.criticMode, 'on_survive');
  assert.equal(fastClaude.criticProvider, 'claude');
  const fastDefault = resolveEffectivePackSettings(loaded2, { mode: 'fast' });
  assert.equal(fastDefault.criticMode, 'on_survive');
  assert.equal(fastDefault.criticProvider, 'codex');
  const quietEff = resolveEffectivePackSettings(loaded2, { mode: 'quiet' });
  assert.equal(quietEff.skipCritic, true);
  assert.equal(quietEff.criticMode, 'off');
  assert.throws(
    () => resolveEffectivePackSettings(loaded2, { overrides: { criticMode: 'on_survives' } }),
    /非法 --critic-mode/,
  );

  const badPackDir = path.join(root, 'mission-packs', 'bad-mode-pack');
  await fs.mkdir(badPackDir, { recursive: true });
  await fs.writeFile(path.join(badPackDir, 'mission.json'), JSON.stringify({
    title: '非法模式 Pack',
    objective: 'fail closed',
    critic: { mode: 'on-survive' },
  }));
  await assert.rejects(() => loadMissionPack('bad-mode-pack', { dataDir: root }), /非法 mission\.json critic\.mode/);
});
