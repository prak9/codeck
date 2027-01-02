import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
  TRUST_MODES,
  createInitialTrustMode,
  evaluateTrustGate,
  normalizeTrustModeState,
  transitionTrustMode,
} from '../src/trust-mode.js';
import {
  buildPackMiseSnapshot,
  createMissionPackStateStore,
  evaluateUnchangedSilence,
} from '../src/mission-mise.js';
import { listMissionPacks, loadMissionPack, runMissionPack, sanitizeSlug } from '../src/mission-pack.js';
import { createMissionLoop, mountMissionLoopRoutes } from '../src/mission-loop.js';
import { formatClientResult, normalizeCliArgv, runCodeck } from '../src/codeck-client.js';

const execFileAsync = promisify(execFile);

test('trust-mode enforces unified gate matrix across schedule, dispatch, and auto_merge with monotonic epoch', () => {
  assert.deepEqual(TRUST_MODES, ['manual', 'supervised', 'auto']);
  const m0 = createInitialTrustMode('supervised');
  assert.equal(m0.epoch, 1);
  assert.equal(evaluateTrustGate(m0, 'schedule').allowed, true);
  assert.equal(evaluateTrustGate(m0, 'dispatch', 1).allowed, true);
  assert.equal(evaluateTrustGate(m0, 'auto_merge', 1).allowed, false);
  assert.equal(evaluateTrustGate(m0, 'auto_merge', 1).code, 'SUPERVISED_MODE_GATE');

  const m1 = transitionTrustMode(m0, 'manual', { requestedBy: 'owner', reason: 'pause' });
  assert.equal(m1.epoch, 2);
  assert.equal(evaluateTrustGate(m1, 'schedule').code, 'MANUAL_MODE_GATE');
  assert.equal(evaluateTrustGate(m1, 'dispatch', 2).code, 'MANUAL_MODE_GATE');
  assert.equal(evaluateTrustGate(m1, 'dispatch', 1).code, 'STALE_EPOCH');

  const m2 = transitionTrustMode(m1, 'auto', { requestedBy: 'owner', reason: 'resume' });
  assert.equal(m2.epoch, 3);
  assert.equal(evaluateTrustGate(m2, 'auto_merge', 3).allowed, true);
  assert.equal(evaluateTrustGate(m2, 'auto_merge', 2).code, 'STALE_EPOCH');

  assert.throws(() => transitionTrustMode(m2, 'invalid'), (e) => e.status === 400);
});

test('mise.json hashes world state deterministically ignoring timestamps and silence guard respects safety overrides', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-mise-unit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const fakeInspect = async () => ({
    repoRoot: '/tmp/demo',
    branch: 'main',
    head: 'abc1234',
    linkedWorktrees: 0,
    pollutionCount: 0,
    warnings: [],
  });

  const m1 = await buildPackMiseSnapshot({
    packId: 'quant-pack',
    cwd: '/tmp/demo',
    sensorResult: { status: 'ok', summary: '态势与 3.2 小时前一致（2027-01-01T12:00:00Z），无新信号', data: { fingerprint: 'fp-1' } },
    now: () => Date.parse('2027-01-01T12:00:00Z'),
    inspectRepo: fakeInspect,
  });
  const m2 = await buildPackMiseSnapshot({
    packId: 'quant-pack',
    cwd: '/tmp/demo',
    sensorResult: { status: 'ok', summary: '态势与 6.5 小时前一致（2027-01-01T15:30:00Z），无新信号', data: { fingerprint: 'fp-1' } },
    now: () => Date.parse('2027-01-01T15:30:00Z'),
    inspectRepo: fakeInspect,
  });
  assert.equal(m1.contentHash, m2.contentHash, 'identical state must hash identically regardless of generatedAt');

  const store = createMissionPackStateStore({ missionsDir: dir, now: () => Date.parse('2027-01-01T12:00:00Z') });
  const w1 = await store.writeMiseIfChanged('quant-pack', m1);
  const w2 = await store.writeMiseIfChanged('quant-pack', m2);
  assert.equal(w1.changed, true);
  assert.equal(w2.changed, false, 'unchanged mise.json must not rewrite disk');

  await store.recordRunSilence('quant-pack', { contentHash: m1.contentHash, outcome: 'SKIPPED', unchangedSkip: false });
  const silenceState = await store.getSilenceState('quant-pack');

  // 10h later within 24h cap -> silence skip!
  const s10 = evaluateUnchangedSilence({
    mise: m2,
    silenceState,
    maxSilentHours: 24,
    now: () => Date.parse('2027-01-01T22:00:00Z'),
  });
  assert.equal(s10.skip, true);

  // 25h later past 24h cap -> wake heartbeat!
  const s25 = evaluateUnchangedSilence({
    mise: m2,
    silenceState,
    maxSilentHours: 24,
    now: () => Date.parse('2027-01-02T13:00:00Z'),
  });
  assert.equal(s25.skip, false);

  // maxSilentHours=0 -> indefinite silence even after 72h!
  const sIndef = evaluateUnchangedSilence({
    mise: m2,
    silenceState,
    maxSilentHours: 0,
    now: () => Date.parse('2027-01-04T12:00:00Z'),
  });
  assert.equal(sIndef.skip, true);

  // Safety override: promoteReady=true NEVER silence-skips
  const mPromote = await buildPackMiseSnapshot({
    packId: 'quant-pack',
    cwd: '/tmp/demo',
    sensorResult: { status: 'ok', summary: '晋级就绪', data: { fingerprint: 'fp-1', promoteReady: true } },
    inspectRepo: fakeInspect,
  });
  assert.equal(evaluateUnchangedSilence({ mise: mPromote, silenceState, maxSilentHours: 0 }).skip, false);
});

test('runMissionPack integrates mise.json content-hash silence, manual schedule/dispatch gates, and mid-flight STALE_EPOCH guard', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-pack-mise-e2e-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const packDir = path.join(root, 'mission-packs', 'alpha-lab');
  await fs.mkdir(packDir, { recursive: true });
  await fs.writeFile(path.join(packDir, 'adapter.mjs'), `
export function createMissionAdapter(ctx) {
  return {
    async sensor({ options }) {
      const fp = options.fp || 'quiet-v1';
      return { status: 'ok', summary: '当前态势指纹 ' + fp, data: { fingerprint: fp } };
    },
  };
}
`);
  await fs.writeFile(path.join(packDir, 'mission.json'), JSON.stringify({
    id: 'alpha-lab',
    title: 'Alpha Lab（{{date}}）',
    cwd: root,
    objective: '验证内容哈希静默与 Trust Dial',
    lead: { provider: 'agy' },
    worker: { provider: 'agy' },
    critic: false,
    unchangedSilenceMaxHours: 24,
    adapter: './adapter.mjs',
  }));

  const missionsDir = path.join(root, 'missions');
  let clock = Date.parse('2027-01-01T08:00:00Z');
  const packStateStore = createMissionPackStateStore({ missionsDir, now: () => clock });
  const inboxPushes = [];
  const pushInboxFn = async (payload) => {
    inboxPushes.push(payload);
    return { id: `prop-${inboxPushes.length}`, created: true };
  };

  let leadCalls = 0;
  let workerCalls = 0;
  let leadAction = 'skip';
  let onLeadRun = null;

  const runner = async ({ role }) => {
    if (role === 'lead') {
      leadCalls += 1;
      if (onLeadRun) await onLeadRun();
      return {
        realizedProvider: 'agy',
        output: '```json\n' + JSON.stringify({
          action: leadAction,
          topic: 'hyp-1',
          executiveSummary: '测试计划',
          hypothesis: '假设 A',
          falsifier: '条件 B',
          editableSurface: 'module-x',
          workerBrief: '执行验证',
          criticChecklist: ['指标 1'],
          reason: '依据',
        }) + '\n```',
      };
    }
    workerCalls += 1;
    return {
      realizedProvider: 'agy',
      output: '```json\n' + JSON.stringify({
        status: 'completed',
        claimedVerdict: 'DIES',
        summary: '已证伪',
        artifacts: [],
      }) + '\n```',
    };
  };

  // 1. Run 1 wakes Lead -> SKIPPED -> writes mise.json + silence-state.json
  const r1 = await runMissionPack({
    pack: 'alpha-lab', dataDir: root, missionsDir, packStateStore, runner, pushInboxFn,
    scheduled: true, now: () => clock,
  });
  assert.equal(r1.outcome, 'SKIPPED');
  assert.equal(leadCalls, 1);
  assert.ok(r1.mise?.contentHash);
  assert.equal(r1.mise.changed, true);

  // 2. Run 2 & Run 2b (2h & 4h later, SAME sensor fingerprint) -> ZERO LLM calls AND ZERO extra mission JSON / ledger.tsv rows!
  const beforeFiles = (await fs.readdir(missionsDir)).filter((f) => f.endsWith('.json'));
  const beforeLedger = await fs.readFile(path.join(missionsDir, 'ledger.tsv'), 'utf8');
  clock += 2 * 3_600_000;
  const r2 = await runMissionPack({
    pack: 'alpha-lab', dataDir: root, missionsDir, packStateStore, runner, pushInboxFn,
    scheduled: true, now: () => clock,
  });
  clock += 2 * 3_600_000;
  const r2b = await runMissionPack({
    pack: 'alpha-lab', dataDir: root, missionsDir, packStateStore, runner, pushInboxFn,
    scheduled: true, now: () => clock,
  });
  assert.equal(r2.outcome, 'SKIPPED');
  assert.equal(r2.mise.unchangedSkip, true);
  assert.equal(r2b.mise.unchangedSkip, true);
  assert.equal(leadCalls, 1, 'identical mise contentHash must skip waking Lead');
  const afterFiles = (await fs.readdir(missionsDir)).filter((f) => f.endsWith('.json'));
  const afterLedger = await fs.readFile(path.join(missionsDir, 'ledger.tsv'), 'utf8');
  assert.equal(afterFiles.length, beforeFiles.length, 'unchangedSkip must not spam mission-*.json files');
  assert.equal(afterLedger, beforeLedger, 'unchangedSkip must not bloat ledger.tsv or evict recentLedger');
  const quietState = await packStateStore.getSilenceState('alpha-lab');
  assert.equal(quietState.consecutiveQuietSkips, 2);

  // 3. Run 3 (sensor fingerprint CHANGES) -> immediately wakes Lead!
  clock += 3_600_000;
  leadAction = 'explore';
  // Simulate mid-flight Trust Dial tighten (supervised e1 -> manual e2) WHILE Lead is running!
  onLeadRun = async () => {
    await packStateStore.setTrustMode('alpha-lab', 'manual', { reason: 'freeze before holiday' });
  };
  const r3 = await runMissionPack({
    pack: 'alpha-lab', dataDir: root, missionsDir, packStateStore, runner, pushInboxFn,
    adapterOptions: { fp: 'changed-v2' }, scheduled: true, now: () => clock,
  });
  onLeadRun = null;
  assert.equal(leadCalls, 2);
  assert.equal(workerCalls, 0, 'STALE_EPOCH mid-flight mode bump must block Worker dispatch');
  assert.equal(r3.outcome, 'DEFERRED');
  assert.equal(r3.trustGate.code, 'STALE_EPOCH');
  assert.ok(r3.inbox?.id);

  // 4. Now in `manual` mode (e2): scheduled run skips immediately without waking sensor or Lead!
  const r4 = await runMissionPack({
    pack: 'alpha-lab', dataDir: root, missionsDir, packStateStore, runner, pushInboxFn,
    adapterOptions: { fp: 'changed-v3' }, scheduled: true, now: () => clock,
  });
  assert.equal(r4.outcome, 'SKIPPED');
  assert.equal(r4.trustGate.code, 'MANUAL_MODE_GATE');
  assert.equal(leadCalls, 2);

  // 5. Force manual run in `manual` mode WITHOUT --approve-dispatch -> Lead plans, Worker gated to Inbox!
  const r5 = await runMissionPack({
    pack: 'alpha-lab', dataDir: root, missionsDir, packStateStore, runner, pushInboxFn,
    adapterOptions: { fp: 'changed-v3' }, force: true, now: () => clock,
  });
  assert.equal(leadCalls, 3);
  assert.equal(workerCalls, 0);
  assert.equal(r5.outcome, 'DEFERRED');
  assert.equal(r5.trustGate.code, 'MANUAL_MODE_GATE');

  // 6. Force manual run WITH approveDispatch=true -> Worker executes cleanly!
  const r6 = await runMissionPack({
    pack: 'alpha-lab', dataDir: root, missionsDir, packStateStore, runner, pushInboxFn,
    adapterOptions: { fp: 'changed-v3' }, force: true, approveDispatch: true, now: () => clock,
  });
  assert.equal(leadCalls, 4);
  assert.equal(workerCalls, 1);
  assert.equal(r6.outcome, 'DIES');
});

test('HTTP routes and CLI for mission pack status/mise/mode enforce ownerOnly and round-trip cleanly', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-pack-api-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const packDir = path.join(root, 'mission-packs', 'demo-pack');
  await fs.mkdir(packDir, { recursive: true });
  await fs.writeFile(path.join(packDir, 'mission.json'), JSON.stringify({
    id: 'demo-pack',
    title: 'Demo Pack',
    cwd: root,
    objective: 'demo',
  }));

  const missionsDir = path.join(root, 'missions');
  const missionLoop = createMissionLoop({ directory: missionsDir });
  const packStateStore = createMissionPackStateStore({ missionsDir });
  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => {
    if (req.get('Authorization') !== 'Bearer tok') return res.status(401).json({ error: 'unauthorized' });
    next();
  };
  mountMissionLoopRoutes(app, {
    ownerOnly,
    missionLoop,
    listPacks: () => listMissionPacks({ dataDir: root }),
    packStateStore,
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Unauthenticated blocked
  const unauth = await fetch(`${baseUrl}/api/missions/packs`);
  assert.equal(unauth.status, 401);

  const req = async (_conn, endpoint, method = 'GET', body) => {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  };

  assert.deepEqual(normalizeCliArgv(['mission', 'pack', 'status']), ['mission-pack', 'status']);
  assert.deepEqual(normalizeCliArgv(['mission', 'pack', 'mise', 'demo-pack']), ['mission-pack', 'mise', 'demo-pack']);

  const statusRes = await runCodeck(['mission', 'pack', 'status'], {}, { request: req });
  assert.equal(statusRes.packs.length, 1);
  assert.equal(statusRes.packs[0].trustMode.effectiveMode, 'supervised');
  assert.match(formatClientResult(statusRes), /demo-pack\tsupervised\(e1\)/);

  const modeRes = await runCodeck(['mission', 'pack', 'mode', 'demo-pack', '--set', 'auto', '--reason', 'verified'], {}, { request: req });
  assert.equal(modeRes.trustMode.effectiveMode, 'auto');
  assert.equal(modeRes.trustMode.epoch, 2);

  const miseRes = await runCodeck(['mission', 'pack', 'mise', 'demo-pack'], {}, { request: req });
  assert.equal(miseRes.packId, 'demo-pack');
  assert.equal(miseRes.trustMode.effectiveMode, 'auto');
  assert.match(formatClientResult(miseRes), /Mission Pack demo-pack · mode=auto\(e2\)/);

  await assert.rejects(
    () => runCodeck(['mission', 'pack', 'mode', 'unknown-pack', '--set', 'manual'], {}, { request: req }),
    /未找到已安装的 Mission Pack/,
  );
});

test('red-team regressions: approveDispatch STALE_EPOCH, multi-round gate, corrupt state, symlink guard, >6 skips, and pack defaultTrustMode', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-mise-redteam-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 1. P2#2: Corrupt-schema trust-mode.json fails closed instead of falling back to supervised/auto
  const missionsDir = path.join(root, 'missions');
  const store = createMissionPackStateStore({ missionsDir });
  const corruptDir = path.join(missionsDir, 'packs', 'corrupt-pack');
  await fs.mkdir(corruptDir, { recursive: true });
  await fs.writeFile(path.join(corruptDir, 'trust-mode.json'), JSON.stringify({ effectiveMode: 'typo', epoch: -1 }));
  await assert.rejects(
    () => store.getTrustMode('corrupt-pack'),
    (e) => e.code === 'CORRUPT_TRUST_MODE_STATE' && e.message.includes('corrupt-pack'),
  );
  // Literal JSON `null` in trust-mode.json or silence-state.json must fail closed (never treated as ENOENT)
  const nullDir = path.join(missionsDir, 'packs', 'null-pack');
  await fs.mkdir(nullDir, { recursive: true });
  await fs.writeFile(path.join(nullDir, 'trust-mode.json'), 'null\n');
  await fs.writeFile(path.join(nullDir, 'silence-state.json'), 'null\n');
  await assert.rejects(
    () => store.getTrustMode('null-pack'),
    (e) => e.code === 'CORRUPT_TRUST_MODE_STATE' && e.message.includes('null-pack'),
  );
  await assert.rejects(
    () => store.getSilenceState('null-pack'),
    (e) => e.code === 'CORRUPT_SILENCE_STATE' && e.message.includes('null-pack'),
  );
  // Invalid mode on setTrustMode must fail 400 BEFORE creating pack state directory
  await assert.rejects(
    () => store.setTrustMode('never-created-pack', 'invalid-mode'),
    (e) => e.status === 400,
  );
  await assert.rejects(() => fs.stat(path.join(missionsDir, 'packs', 'never-created-pack')), /ENOENT/);
  assert.throws(
    () => normalizeTrustModeState({}, 'auto', { strict: true }),
    (e) => e.code === 'CORRUPT_TRUST_MODE_STATE',
  );

  // 2. P2#4: Symlink pack state dir is blocked by lstat/realpath guard, and sanitizeSlug removes `..`
  assert.equal(sanitizeSlug('foo..bar'), 'foo-bar');
  const outsideDir = path.join(root, 'outside');
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.symlink(outsideDir, path.join(missionsDir, 'packs', 'sym-pack'));
  await assert.rejects(
    () => store.setTrustMode('sym-pack', 'manual'),
    (e) => e.status === 400,
  );
  await assert.rejects(
    () => store.getTrustMode('sym-pack'),
    (e) => e.status === 400,
  );

  // 3. P2#1 & P2#6 & P3#3 & P3#5: >4000-char summary diff, repoState branch/warnings diff, >6 SKIPPED cliff gone,
  //    top-level severeDisconfirmation override, invalid negative/NaN maxSilentHours -> 24h default, mode-isolated mise files
  const inspectA = async () => ({ repoRoot: root, branch: 'main', head: '111111', linkedWorktrees: 0, pollutionCount: 0, warnings: [] });
  const inspectB = async () => ({ repoRoot: root, branch: 'feat-x', head: '111111', linkedWorktrees: 1, pollutionCount: 0, warnings: ['orphaned_worktree'] });
  const longPrefix = 'A'.repeat(4100);
  const mLong1 = await buildPackMiseSnapshot({
    packId: 'hash-pack', cwd: root,
    sensorResult: { status: 'ok', summary: `${longPrefix}tail-1` },
    recentLedger: [{ outcome: 'DIES', topic: 'old' }],
    inspectRepo: inspectA,
  });
  const mLong2 = await buildPackMiseSnapshot({
    packId: 'hash-pack', cwd: root,
    sensorResult: { status: 'ok', summary: `${longPrefix}tail-2` },
    recentLedger: [{ outcome: 'DIES', topic: 'old' }],
    inspectRepo: inspectA,
  });
  assert.notEqual(mLong1.contentHash, mLong2.contentHash, 'changes past 4000 chars must change contentHash');

  // >6 SKIPPED rows pushing old outcome out of recentLedger must NOT change contentHash
  const mSixSkips = await buildPackMiseSnapshot({
    packId: 'hash-pack', cwd: root,
    sensorResult: { status: 'ok', summary: `${longPrefix}tail-1` },
    recentLedger: Array.from({ length: 8 }, () => ({ outcome: 'SKIPPED', topic: 'quiet' })),
    inspectRepo: inspectA,
  });
  assert.equal(mLong1.contentHash, mSixSkips.contentHash, 'rolling ledger SKIPPED rows must not trigger 6-skip cliff');

  const mRepoChanged = await buildPackMiseSnapshot({
    packId: 'hash-pack', cwd: root,
    sensorResult: { status: 'ok', summary: `${longPrefix}tail-1` },
    inspectRepo: inspectB,
  });
  assert.notEqual(mLong1.contentHash, mRepoChanged.contentHash, 'repoState branch/worktrees/warnings must affect contentHash');

  // Top-level severeDisconfirmation override + negative/NaN maxSilentHours safety
  const silenceStub = { lastQuietHash: mLong1.contentHash, lastQuietOutcome: 'SKIPPED', lastQuietAt: '2027-01-01T00:00:00Z' };
  const negPast24h = evaluateUnchangedSilence({
    mise: mLong1, silenceState: silenceStub, maxSilentHours: -5,
    now: () => Date.parse('2027-01-02T02:00:00Z'),
  });
  assert.equal(negPast24h.skip, false, 'negative maxSilentHours must NOT enable indefinite silence');
  const boolPast24h = evaluateUnchangedSilence({
    mise: mLong1, silenceState: silenceStub, maxSilentHours: false,
    now: () => Date.parse('2027-01-02T02:00:00Z'),
  });
  assert.equal(boolPast24h.skip, false, 'boolean false maxSilentHours must NOT coerce to 0 (indefinite silence)');
  const wsPast24h = evaluateUnchangedSilence({
    mise: mLong1, silenceState: silenceStub, maxSilentHours: '   ',
    now: () => Date.parse('2027-01-02T02:00:00Z'),
  });
  assert.equal(wsPast24h.skip, false, 'whitespace maxSilentHours must NOT coerce to 0');
  const mSevere = await buildPackMiseSnapshot({
    packId: 'hash-pack', cwd: root,
    sensorResult: { status: 'ok', summary: 'ok', data: { fingerprint: 'fp', severeDisconfirmation: true } },
    inspectRepo: inspectA,
  });
  assert.equal(mSevere.sensor.signals.severeDisconfirmation, true);
  assert.equal(
    evaluateUnchangedSilence({ mise: mSevere, silenceState: { ...silenceStub, lastQuietHash: mSevere.contentHash }, maxSilentHours: 0 }).skip,
    false,
  );

  // Per-mode mise isolation: writing mode='guard' does NOT clobber default mise.json
  const mDefault = await buildPackMiseSnapshot({ packId: 'mode-pack', mode: '', cwd: root, sensorResult: { status: 'ok', summary: 'def' }, inspectRepo: inspectA });
  const mGuard = await buildPackMiseSnapshot({ packId: 'mode-pack', mode: 'forward-guard', cwd: root, sensorResult: { status: 'ok', summary: 'guard' }, inspectRepo: inspectA });
  const wd1 = await store.writeMiseIfChanged('mode-pack', mDefault);
  const wg1 = await store.writeMiseIfChanged('mode-pack', mGuard);
  const wd2 = await store.writeMiseIfChanged('mode-pack', mDefault);
  assert.equal(wd1.changed, true);
  assert.equal(wg1.changed, true);
  assert.equal(wd2.changed, false, 'guard mode mise must not clobber default mise.json');
  assert.match(wg1.path, /mise\.forward-guard\.json$/);

  // 4. P1#5: Invalid trustMode rejected strictly by loadMissionPack, and pack mission.json trustMode='manual' honored on HTTP routes
  const badPackDir = path.join(root, 'mission-packs', 'bad-trust');
  await fs.mkdir(badPackDir, { recursive: true });
  await fs.writeFile(path.join(badPackDir, 'mission.json'), JSON.stringify({
    id: 'bad-trust', cwd: root, objective: 'x', trustMode: 'manul',
  }));
  await assert.rejects(() => loadMissionPack('bad-trust', { dataDir: root }), (e) => e.status === 400);

  const manualPackDir = path.join(root, 'mission-packs', 'manual-pack');
  await fs.mkdir(manualPackDir, { recursive: true });
  await fs.writeFile(path.join(manualPackDir, 'mission.json'), JSON.stringify({
    id: 'manual-pack', cwd: root, objective: 'x', trustMode: 'manual', critic: 'codex', maxRounds: 2,
  }));
  const app = express();
  app.use(express.json());
  mountMissionLoopRoutes(app, {
    ownerOnly: (_req, _res, next) => next(),
    missionLoop: createMissionLoop({ directory: missionsDir }),
    listPacks: () => listMissionPacks({ dataDir: root }),
    packStateStore: store,
  });
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const apiUrl = `http://127.0.0.1:${srv.address().port}`;
  const listResp = await (await fetch(`${apiUrl}/api/missions/packs`)).json();
  const manualEntry = listResp.packs.find((p) => p.id === 'manual-pack');
  assert.equal(manualEntry.trustMode.effectiveMode, 'manual', 'HTTP /packs must respect mission.json trustMode');
  const setResp = await (await fetch(`${apiUrl}/api/missions/packs/manual-pack/mode`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'supervised', reason: 'enable' }),
  })).json();
  assert.equal(setResp.trustMode.transitions[0].fromMode, 'manual');
  assert.equal(setResp.trustMode.epoch, 2);

  // 5. P1#1, P1#2, P2#3, P2#5, P3#1, P3#4:
  //    a) approveDispatch STILL blocked by mid-flight STALE_EPOCH, oversized leadPlan sliced safely, latestTrust returned
  //    b) multi-round beforeWorkerDispatch blocks Round 2 after mode bump during Round 1
  //    c) dryRun writes ZERO files to pack state dir
  const multiDir = path.join(root, 'mission-packs', 'multi-pack');
  await fs.mkdir(multiDir, { recursive: true });
  await fs.writeFile(path.join(multiDir, 'mission.json'), JSON.stringify({
    id: 'multi-pack', cwd: root, objective: 'multi', lead: { provider: 'agy' }, worker: { provider: 'agy' }, critic: { provider: 'codex' }, maxRounds: 2,
  }));

  // Dry-run must write zero state files
  const dryRec = await runMissionPack({
    pack: 'multi-pack', dataDir: root, missionsDir, packStateStore: store, dryRun: true,
  });
  assert.equal(dryRec.outcome, 'DRY_RUN');
  await assert.rejects(() => fs.stat(path.join(missionsDir, 'packs', 'multi-pack')), /ENOENT/);

  // Test P1#1 + P2#3 + P2#5: approveDispatch=true MUST still fail closed on mid-flight STALE_EPOCH!
  await store.setTrustMode('multi-pack', 'manual', { reason: 'start manual' });
  let capturedInboxPayload = null;
  let workerCalls = 0;
  const staleApproveRec = await runMissionPack({
    pack: 'multi-pack', dataDir: root, missionsDir, packStateStore: store,
    force: true, approveDispatch: true,
    pushInboxFn: async (payload) => {
      capturedInboxPayload = payload;
      return { id: 'prop-dedup', created: false };
    },
    runner: async ({ role }) => {
      if (role === 'lead') {
        // Operator bumps epoch mid-Lead!
        await store.setTrustMode('multi-pack', 'manual', { reason: 'emergency bump' });
        return {
          realizedProvider: 'agy',
          output: '```json\n' + JSON.stringify({
            action: 'explore',
            topic: 'T'.repeat(400),
            executiveSummary: 'S'.repeat(4500),
            hypothesis: 'H'.repeat(4500),
            falsifier: 'F',
            workerBrief: 'run',
            criticChecklist: ['c1'],
          }) + '\n```',
        };
      }
      workerCalls += 1;
      return { realizedProvider: 'agy', output: '{}' };
    },
  });
  assert.equal(workerCalls, 0, 'approveDispatch must NEVER bypass STALE_EPOCH');
  assert.equal(staleApproveRec.outcome, 'DEFERRED');
  assert.equal(staleApproveRec.trustGate.code, 'STALE_EPOCH');
  assert.equal(staleApproveRec.trustMode.epoch, 3, 'runMissionPack must return latestTrust');
  assert.equal(staleApproveRec.inbox.created, false, 'deduplicated inbox push preserves created=false');
  assert.match(staleApproveRec.escalation.reason, /信任门禁拦截/);
  assert.ok(capturedInboxPayload.title.length <= 250);
  assert.ok(capturedInboxPayload.summary.length <= 3800);

  // Test P1#2: Multi-round beforeWorkerDispatch blocks Round 2 after Round 1 Critic asks REVISE and mode changes mid-run
  await store.setTrustMode('multi-pack', 'supervised', { reason: 'allow round 1' });
  let roundWorkerCalls = 0;
  let inboxErrorRec = null;
  inboxErrorRec = await runMissionPack({
    pack: 'multi-pack', dataDir: root, missionsDir, packStateStore: store,
    force: true,
    pushInboxFn: async () => { throw new Error('inbox down'); },
    runner: async ({ role }) => {
      if (role === 'lead') {
        return {
          realizedProvider: 'agy',
          output: '```json\n' + JSON.stringify({
            action: 'explore', topic: 'round-test', executiveSummary: 'ok',
            hypothesis: 'h', falsifier: 'f', workerBrief: 'w', criticChecklist: ['c1'],
          }) + '\n```',
        };
      }
      if (role === 'worker') {
        roundWorkerCalls += 1;
        return {
          realizedProvider: 'agy',
          output: '```json\n' + JSON.stringify({ status: 'completed', claimedVerdict: 'SURVIVES', summary: 'r1', artifacts: [] }) + '\n```',
        };
      }
      // Critic returns REVISE on round 1 AND operator flips pack to manual before round 2!
      await store.setTrustMode('multi-pack', 'manual', { reason: 'halt before round 2' });
      return {
        realizedProvider: 'codex',
        output: '```json\n' + JSON.stringify({
          verdict: 'REVISE', confidence: 0.5, summary: 'fix metric',
          checklistResults: [{ item: 'c1', status: 'FAIL', note: 'redo' }],
          fatalFlaws: [], findings: ['redo'], revisionInstructions: 'fix',
        }) + '\n```',
      };
    },
  });
  assert.equal(roundWorkerCalls, 1, 'round 2 Worker must be blocked by mid-run mode bump');
  assert.equal(inboxErrorRec.rounds.length, 1, 'completed round 1 must be preserved');
  assert.equal(inboxErrorRec.outcome, 'DEFERRED');
  assert.equal(inboxErrorRec.trustGate.round, 2);
  assert.equal(inboxErrorRec.trustGate.code, 'STALE_EPOCH');
  assert.equal(inboxErrorRec.trustGate.inboxError, 'inbox down');
  assert.equal(inboxErrorRec.inbox.error, 'inbox down');

  // 6. P1#4: Real cross-process concurrent setTrustMode maintains monotonic epochs without lost updates
  const workerScript = `
    import { createMissionPackStateStore } from ${JSON.stringify(path.resolve('src/mission-mise.js'))};
    const store = createMissionPackStateStore({ missionsDir: ${JSON.stringify(missionsDir)} });
    const modes = ['manual', 'supervised', 'auto'];
    for (let i = 0; i < 3; i++) {
      await store.setTrustMode('race-pack', modes[(Number(process.argv[1]) + i) % 3], { reason: 'p' + process.argv[1] + '-' + i });
    }
  `;
  await Promise.all([0, 1, 2].map((idx) => execFileAsync(process.execPath, ['--input-type=module', '-e', workerScript, String(idx)])));
  const finalRace = await store.getTrustMode('race-pack');
  assert.equal(finalRace.epoch, 10, '1 initial + 9 cross-process transitions must yield exact epoch 10');
  assert.equal(finalRace.transitions.length, 9);
  assert.deepEqual(finalRace.transitions.map((tr) => tr.epoch), [2, 3, 4, 5, 6, 7, 8, 9, 10]);

  // 7. P1#3 & P2#6: mission-runner.mjs skips writing cooldown state on manual schedule skip & rejects negative --max-silent-hours
  const fakeHome = path.join(root, 'fake-home');
  await fs.mkdir(fakeHome, { recursive: true });
  const runnerEnv = { ...process.env, HOME: fakeHome, CODECK_DATA_DIR: root };
  delete runnerEnv.NODE_TEST_CONTEXT;

  // Invalid boolean/whitespace unchangedSilenceMaxHours rejected in mission.json & CLI
  const badBoolPackDir = path.join(root, 'mission-packs', 'bad-bool-hours');
  await fs.mkdir(badBoolPackDir, { recursive: true });
  await fs.writeFile(path.join(badBoolPackDir, 'mission.json'), JSON.stringify({
    id: 'bad-bool-hours', cwd: root, objective: 'x', unchangedSilenceMaxHours: false,
  }));
  await assert.rejects(() => loadMissionPack('bad-bool-hours', { dataDir: root }), (e) => e.status === 400);

  // Invalid --max-silent-hours rejected (negative & whitespace-only)
  await assert.rejects(
    () => execFileAsync(process.execPath, ['scripts/mission-runner.mjs', '--pack', 'manual-pack', '--max-silent-hours', '-1', '--offline'], { env: runnerEnv }),
    /--max-silent-hours/,
  );
  await assert.rejects(
    () => execFileAsync(process.execPath, ['scripts/mission-runner.mjs', '--pack', 'manual-pack', '--max-silent-hours', '   ', '--offline'], { env: runnerEnv }),
    /--max-silent-hours/,
  );

  // Manual pack scheduled run skips via Gate 1 WITHOUT creating cooldown state.json!
  const manualOnlyDir = path.join(root, 'mission-packs', 'manual-sched');
  await fs.mkdir(manualOnlyDir, { recursive: true });
  await fs.writeFile(path.join(manualOnlyDir, 'mission.json'), JSON.stringify({
    id: 'manual-sched', cwd: root, objective: 'x', trustMode: 'manual',
  }));
  const { stdout } = await execFileAsync(
    process.execPath,
    ['scripts/mission-runner.mjs', '--pack', 'manual-sched', '--offline', '--json'],
    { env: runnerEnv },
  );
  const parsedOut = JSON.parse(stdout);
  assert.equal(parsedOut.outcome, 'SKIPPED');
  assert.equal(parsedOut.trustGate.code, 'MANUAL_MODE_GATE');
  const cooldownStatePath = path.join(fakeHome, '.local', 'state', 'codeck-missions', 'manual-sched', 'state.json');
  await assert.rejects(() => fs.stat(cooldownStatePath), /ENOENT/, 'manual Gate 1 skip must NOT write 180m cooldown state');
});
