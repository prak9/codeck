import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveAgentSessionMtime } from '../src/agents.js';
import { sessionInteractionTime, sortSessionsByCreated, sortSessionsByInteraction as sortBackendSessions } from '../src/tmux.js';
import {
  defaultSessionInteractionTime,
  groupSessionsByPrefix,
  sortSessionsByInteraction as sortFrontendSessions,
  sortSessionsStable,
} from '../public/session-visibility.js';

test('resolveAgentSessionMtime reads mtime across AGY, Codex, Claude, and Qoder while ignoring empty WAL and shm files', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-mtime-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const env = {
    HOME: root,
    CODEX_HOME: path.join(root, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(root, '.claude'),
    QODER_CONFIG_DIR: path.join(root, '.qoder'),
  };

  // 1. AGY: .db + 0-byte .db-wal + newer .db-shm -> must use .db mtime, NOT .db-shm or 0-byte .db-wal
  const agyId = '11111111-2222-3333-4444-555555555555';
  const agyDir = path.join(root, '.gemini/antigravity-cli/conversations');
  await fs.mkdir(agyDir, { recursive: true });
  const agyDb = path.join(agyDir, `${agyId}.db`);
  await fs.writeFile(agyDb, 'db-content');
  await fs.writeFile(`${agyDb}-wal`, '');
  await fs.writeFile(`${agyDb}-shm`, 'shm-bytes');
  const tDb = 1_700_000_100_000;
  const tWalEmpty = 1_700_000_500_000;
  const tShm = 1_700_000_900_000;
  await fs.utimes(agyDb, tDb / 1000, tDb / 1000);
  await fs.utimes(`${agyDb}-wal`, tWalEmpty / 1000, tWalEmpty / 1000);
  await fs.utimes(`${agyDb}-shm`, tShm / 1000, tShm / 1000);
  assert.equal(resolveAgentSessionMtime({ kind: 'agy', id: agyId }, env), tDb);

  // When .db-wal actually contains uncommitted bytes, use newer .db-wal mtime
  const tWalActive = 1_700_000_700_000;
  await fs.writeFile(`${agyDb}-wal`, 'wal-frame-bytes');
  await fs.utimes(`${agyDb}-wal`, tWalActive / 1000, tWalActive / 1000);
  assert.equal(resolveAgentSessionMtime({ kind: 'agy', id: agyId }, env), tWalActive);

  // Path traversal / invalid UUID rejected
  assert.equal(resolveAgentSessionMtime({ kind: 'agy', id: '../evil' }, env), null);

  // 2. Codex rollout file
  const codexId = '22222222-3333-4444-5555-666666666666';
  const codexDir = path.join(env.CODEX_HOME, 'sessions/2026/12/20');
  await fs.mkdir(codexDir, { recursive: true });
  const codexFile = path.join(codexDir, `rollout-2026-12-20T14-00-00-${codexId}.jsonl`);
  await fs.writeFile(codexFile, '{}\n');
  const tCodex1 = 1_700_000_200_000;
  await fs.utimes(codexFile, tCodex1 / 1000, tCodex1 / 1000);
  assert.equal(resolveAgentSessionMtime({ kind: 'codex', id: codexId }, env), tCodex1);

  // Subsequent write updates mtime immediately without stale cache
  const tCodex2 = 1_700_000_800_000;
  await fs.appendFile(codexFile, '{"next":1}\n');
  await fs.utimes(codexFile, tCodex2 / 1000, tCodex2 / 1000);
  assert.equal(resolveAgentSessionMtime({ kind: 'codex', id: codexId }, env), tCodex2);

  // 3. Claude Code transcript file
  const claudeId = '33333333-4444-5555-6666-777777777777';
  const claudeDir = path.join(env.CLAUDE_CONFIG_DIR, 'projects/-data-code-codeck');
  await fs.mkdir(claudeDir, { recursive: true });
  const claudeFile = path.join(claudeDir, `${claudeId}.jsonl`);
  await fs.writeFile(claudeFile, '{}\n');
  const tClaude = 1_700_000_300_000;
  await fs.utimes(claudeFile, tClaude / 1000, tClaude / 1000);
  assert.equal(resolveAgentSessionMtime({ kind: 'claude', id: claudeId }, env), tClaude);

  // 4. QoderCLI transcript file
  const qoderId = '44444444-5555-6666-7777-888888888888';
  const qoderDir = path.join(env.QODER_CONFIG_DIR, 'projects/-data-code-codeck');
  await fs.mkdir(qoderDir, { recursive: true });
  const qoderFile = path.join(qoderDir, `${qoderId}.jsonl`);
  await fs.writeFile(qoderFile, '{}\n');
  const tQoder = 1_700_000_400_000;
  await fs.utimes(qoderFile, tQoder / 1000, tQoder / 1000);
  assert.equal(resolveAgentSessionMtime({ kind: 'qodercli', id: qoderId }, env), tQoder);
});

test('backend sortSessionsByInteraction orders by most recent interaction time with safe fallbacks', () => {
  const ordered = sortBackendSessions([
    { name: 'created-newest-but-old-chat', createdAt: 9_000, activityAt: 1_000, interactionAt: 1_000 },
    { name: 'old-session-fresh-chat', createdAt: 1_000, activityAt: 8_000, interactionAt: 8_000 },
    { name: 'shell-fallback', createdAt: 2_000, activityAt: 5_000 },
    { name: 'fresh-empty', createdAt: 6_000 },
  ]);
  assert.deepEqual(
    ordered.map((s) => s.name),
    ['old-session-fresh-chat', 'fresh-empty', 'shell-fallback', 'created-newest-but-old-chat'],
  );
  assert.equal(sessionInteractionTime({ createdAt: 6_000 }), 6_000);
});

test('default sidebar ordering stays stable by creation time and ignores interaction spikes', () => {
  const sessions = [
    { name: 'alpha-old', createdAt: 4_000, interactionAt: 1_000 },
    { name: 'misc-old', createdAt: 3_000, interactionAt: 2_000 },
    { name: 'beta-older', createdAt: 2_000, interactionAt: 3_000 },
    { name: 'misc-newest', createdAt: 1_000, interactionAt: 9_000 },
    { name: 'alpha-mid', createdAt: 5_000, interactionAt: 4_000 },
    { name: 'beta-hot', createdAt: 1_500, interactionAt: 8_000 },
  ];

  // Backend & frontend default sort: createdAt descending, then name ascending — never jumps on interactionAt.
  const backendStable = sortSessionsByCreated(sessions);
  const frontendStable = sortSessionsStable(sessions);
  assert.deepEqual(
    backendStable.map((s) => s.name),
    ['alpha-mid', 'alpha-old', 'misc-old', 'beta-older', 'beta-hot', 'misc-newest'],
  );
  assert.deepEqual(frontendStable.map((s) => s.name), backendStable.map((s) => s.name));

  // Default groupSessionsByPrefix keeps stable folder & child order even when interactionAt changes.
  const stableGrouped = groupSessionsByPrefix(frontendStable, ['alpha-', 'beta-']);
  assert.deepEqual(stableGrouped.map((entry) => entry.type === 'folder'
    ? `${entry.prefix}[${entry.items.map((i) => i.name).join(',')}]`
    : entry.item.name), [
    'alpha-[alpha-mid,alpha-old]',
    'beta-[beta-older,beta-hot]',
    'misc-old',
    'misc-newest',
  ]);

  // Explicit opt-in interaction sort remains available via defaultSessionInteractionTime.
  assert.deepEqual(
    sortFrontendSessions(sessions).map((s) => s.name),
    ['misc-newest', 'beta-hot', 'alpha-mid', 'beta-older', 'misc-old', 'alpha-old'],
  );
  const dynamicGrouped = groupSessionsByPrefix(sessions, ['alpha-', 'beta-'], (s) => s.name, defaultSessionInteractionTime);
  assert.deepEqual(dynamicGrouped.map((entry) => entry.type === 'folder'
    ? `${entry.prefix}[${entry.items.map((i) => i.name).join(',')}]`
    : entry.item.name), [
    'beta-[beta-hot,beta-older]',
    'alpha-[alpha-mid,alpha-old]',
    'misc-newest',
    'misc-old',
  ]);

  // Same stable default for Remote thread objects using tmux.createdAt / tmux.name
  const threads = [
    { id: '1', tmux: { name: 'invest-uber', createdAt: 4_000, activityAt: 1_000, interactionAt: 1_000 } },
    { id: '2', tmux: { name: 'invest-ceg', createdAt: 3_000, activityAt: 7_000, interactionAt: 9_900 } },
    { id: '3', tmux: { name: 'dev-old', createdAt: 2_000, activityAt: 2_000, interactionAt: 2_000 } },
    { id: '4', tmux: { name: 'dev-hot', createdAt: 1_000, activityAt: 9_000, interactionAt: 9_800 } },
    { id: '5', tmux: { name: 'standalone-1', createdAt: 5_000, activityAt: 500 } },
    { id: '6', tmux: { name: 'standalone-2', createdAt: 500, activityAt: 6_000 } },
  ];
  const remoteStable = sortSessionsStable(threads, (t) => t.tmux?.name);
  const remoteGrouped = groupSessionsByPrefix(remoteStable, ['invest-', 'dev-'], (t) => t.tmux?.name);
  assert.deepEqual(remoteGrouped.map((entry) => entry.type === 'folder'
    ? `${entry.prefix}[${entry.items.map((i) => i.tmux.name).join(',')}]`
    : entry.item.tmux.name), [
    'invest-[invest-uber,invest-ceg]',
    'dev-[dev-old,dev-hot]',
    'standalone-1',
    'standalone-2',
  ]);
});
