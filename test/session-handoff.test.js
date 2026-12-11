import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCheckpoints } from '../src/session-checkpoints.js';
import { createWorkfiles } from '../src/workfiles.js';
import { buildHandoffBrief, handoffSession, isAgentPromptReady, suggestHandoffName } from '../src/session-handoff.js';

test('suggestHandoffName increments cleanly and avoids collisions', () => {
  assert.equal(suggestHandoffName('research', ['research']), 'research-h2');
  assert.equal(suggestHandoffName('research-h2', ['research', 'research-h2']), 'research-h3');
  assert.equal(suggestHandoffName('research', ['research', 'research-h2', 'research-h3']), 'research-h4');
});

test('buildHandoffBrief composes structured progress, recent turns, workfiles, and enforces 1-page cap', () => {
  const brief = buildHandoffBrief({
    sourceSession: { name: 'codeck' },
    checkpoint: {
      text: 'fallback',
      progress: {
        goal: '实现一键 Handoff',
        verified: 'workfiles copy 完成',
        next: '补齐 UI 和测试',
        constraints: '不破坏现有会话',
      },
    },
    workfiles: [
      { kind: 'source', title: '架构笔记', key: '/docs/arch.md', versions: [{ sourcePath: '/data/code/codeck/docs/arch.md' }] },
      { kind: 'result', title: '发布报告', key: 'page:1', versions: [{ url: '/pages/report-1' }] },
    ],
    recentTurns: [
      {
        items: [
          { type: 'userMessage', content: [{ text: '请先检查 workfiles 怎么存的' }] },
          { type: 'agentMessage', text: '已确认 workfiles 按 session identity 分文件存储。' },
        ],
      },
    ],
    extraNote: '优先保证 AGY 为默认新建类型',
  });

  assert.match(brief, /## 会话交接（来自 codeck）/);
  assert.match(brief, /\*\*目标\*\*：实现一键 Handoff/);
  assert.match(brief, /\[资料\] 架构笔记/);
  assert.match(brief, /\[成果\] 发布报告/);
  assert.match(brief, /优先保证 AGY 为默认新建类型/);
  assert.match(brief, /最多 3 个问题/);

  const huge = buildHandoffBrief({
    sourceSession: { name: 'big' },
    checkpoint: { text: 'a'.repeat(5000) },
    recentTurns: Array.from({ length: 10 }, () => ({
      items: [
        { type: 'userMessage', text: 'u'.repeat(500) },
        { type: 'agentMessage', text: 'r'.repeat(500) },
      ],
    })),
    workfiles: Array.from({ length: 20 }, (_, i) => ({
      kind: 'source', title: `file-${i}`, key: `/tmp/${'x'.repeat(200)}-${i}`,
      versions: [{ sourcePath: `/tmp/${'x'.repeat(200)}-${i}` }],
    })),
  });
  assert.ok(huge.length <= 3600, `expected <= 3600 chars, got ${huge.length}`);
});

test('handoffSession resets the original session in place by default, preserving name, provider, workfiles, and checkpoint', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-handoff-'));
  try {
    const project = path.join(dir, 'project');
    await fs.mkdir(project, { recursive: true });
    const spec = path.join(project, 'spec.md');
    await fs.writeFile(spec, '# spec');

    const workfiles = createWorkfiles(path.join(dir, 'workfiles'));
    const checkpoints = await createCheckpoints(path.join(dir, 'checkpoints.json'));
    const source = { name: 'alpha', createdAt: 1000, agent: { kind: 'codex', id: 'thread-1', cwd: project } };
    let sessions = [source];

    await workfiles.put(source, { key: spec, kind: 'source', title: '规格说明', path: spec });
    await checkpoints.set(source, {
      text: '阶段 1 完成',
      progress: { goal: '重构引擎', current: '进入阶段 2', next: '运行全量回归' },
    });

    const killed = [];
    const createdCalls = [];
    const submitted = [];
    let captures = 0;
    const result = await handoffSession({ sourceName: 'alpha', note: '接着跑回归' }, {
      listSessions: async () => sessions,
      killSession: async (name) => {
        killed.push(name);
        sessions = sessions.filter((s) => s.name !== name);
      },
      createSession: async (opts) => {
        createdCalls.push(opts);
        sessions.push({ name: opts.name, createdAt: 2000, agent: { kind: opts.client, id: null, cwd: opts.cwd } });
      },
      checkpoints,
      workfiles,
      capturePane: async () => (++captures >= 2 ? '› Ask Codex to do anything\n? for shortcuts' : 'loading...'),
      submitBrief: async (name, text) => { submitted.push({ name, text }); },
      readyPollMs: 1,
      readyTimeoutMs: 500,
      openThread: async () => ({
        thread: {
          turns: [{
            items: [
              { type: 'userMessage', text: '先修核心 bug' },
              { type: 'agentMessage', text: '核心 bug 已修复并单测通过' },
            ],
          }],
        },
      }),
    });

    assert.equal(isAgentPromptReady('────────\n>\n────────\n? for shortcuts', 'agy'), true);
    assert.equal(isAgentPromptReady('bash-5.1$', 'agy'), false);
    assert.equal(result.session, 'alpha');
    assert.equal(result.reset, true);
    assert.equal(result.briefSent, true);
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].name, 'alpha');
    assert.match(submitted[0].text, /重构引擎/);
    assert.equal(result.client, 'codex');
    assert.equal(result.cwd, project);
    assert.equal(result.copiedWorkfiles, 1);
    assert.deepEqual(killed, ['alpha']);
    assert.deepEqual(createdCalls, [{ name: 'alpha', client: 'codex', cwd: project, mode: 'new' }]);
    assert.match(result.brief, /重构引擎/);
    assert.match(result.brief, /规格说明/);
    assert.match(result.brief, /接着跑回归/);

    const recreated = sessions.find((s) => s.name === 'alpha');
    const inherited = await workfiles.list(recreated);
    assert.equal(inherited.length, 1);
    assert.equal(inherited[0].title, '规格说明');

    const seededCheckpoint = checkpoints.get(recreated);
    assert.match(seededCheckpoint.text, /已交接重置会话/);
    assert.equal(seededCheckpoint.progress.goal, '重构引擎');

    // Explicit targetName still branches to a separate session without killing source.
    const branched = await handoffSession({ sourceName: 'alpha', targetName: 'alpha-v2', client: 'agy' }, {
      listSessions: async () => sessions,
      killSession: async (name) => { killed.push(name); },
      createSession: async (opts) => {
        createdCalls.push(opts);
        sessions.push({ name: opts.name, createdAt: 3000, agent: { kind: opts.client, id: null, cwd: opts.cwd } });
      },
      checkpoints,
      workfiles,
    });
    assert.equal(branched.session, 'alpha-v2');
    assert.equal(branched.reset, false);
    assert.equal(branched.client, 'agy');
    assert.deepEqual(killed, ['alpha']);

    await assert.rejects(
      handoffSession({ sourceName: 'missing' }, { listSessions: async () => sessions, createSession: async () => {} }),
      /来源会话不存在/,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
