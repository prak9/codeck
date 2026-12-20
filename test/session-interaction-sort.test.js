import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveAgentSessionMtime } from '../src/agents.js';
import { sessionInteractionTime, sortSessionsByInteraction as sortBackendSessions } from '../src/tmux.js';
import {
  groupSessionsByPrefix,
  sortSessionsByInteraction as sortFrontendSessions,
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

test('Plan A keeps folders on top and sorts folders, folder children, and ungrouped sessions by most recent interaction time', () => {
  const sessions = [
    { name: 'alpha-old', interactionAt: 1_000 },
    { name: 'misc-old', interactionAt: 2_000 },
    { name: 'beta-older', interactionAt: 3_000 },
    { name: 'misc-newest', interactionAt: 9_000 },
    { name: 'alpha-mid', interactionAt: 4_000 },
    { name: 'beta-hot', interactionAt: 8_000 },
  ];

  // Top-level flat sort puts misc-newest first
  assert.deepEqual(
    sortFrontendSessions(sessions).map((s) => s.name),
    ['misc-newest', 'beta-hot', 'alpha-mid', 'beta-older', 'misc-old', 'alpha-old'],
  );

  // Plan A folder grouping: folders stay on top sorted by folder max(interactionAt) (beta- 8000 > alpha- 4000),
  // children inside each folder sorted descending, ungrouped sessions below sorted descending.
  const grouped = groupSessionsByPrefix(sessions, ['alpha-', 'beta-']);
  assert.deepEqual(grouped.map((entry) => entry.type === 'folder'
    ? `${entry.prefix}[${entry.items.map((i) => i.name).join(',')}]`
    : entry.item.name), [
    'beta-[beta-hot,beta-older]',
    'alpha-[alpha-mid,alpha-old]',
    'misc-newest',
    'misc-old',
  ]);

  // Same behavior for Remote thread objects using tmux.interactionAt / tmux.activityAt
  const threads = [
    { id: '1', tmux: { name: 'invest-uber', activityAt: 1_000, interactionAt: 1_000 } },
    { id: '2', tmux: { name: 'invest-ceg', activityAt: 7_000, interactionAt: 7_000 } },
    { id: '3', tmux: { name: 'dev-old', activityAt: 2_000, interactionAt: 2_000 } },
    { id: '4', tmux: { name: 'dev-hot', activityAt: 9_000, interactionAt: 9_000 } },
    { id: '5', tmux: { name: 'standalone-1', activityAt: 500 } },
    { id: '6', tmux: { name: 'standalone-2', activityAt: 6_000 } },
  ];
  const remoteGrouped = groupSessionsByPrefix(threads, ['invest-', 'dev-'], (t) => t.tmux?.name);
  assert.deepEqual(remoteGrouped.map((entry) => entry.type === 'folder'
    ? `${entry.prefix}[${entry.items.map((i) => i.tmux.name).join(',')}]`
    : entry.item.tmux.name), [
    'dev-[dev-hot,dev-old]',
    'invest-[invest-ceg,invest-uber]',
    'standalone-2',
    'standalone-1',
  ]);
});
