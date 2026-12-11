import { validateClient, validateSessionName } from './tmux.js';

const MAX_BRIEF_CHARS = 3_600;
const MAX_SNIPPET_CHARS = 240;

function trimBlock(value, max = MAX_SNIPPET_CHARS) {
  const clean = String(value || '').replace(/\s+/gu, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function extractTurnText(turn, type) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const parts = [];
  for (const item of items) {
    if (item?.type !== type) continue;
    if (typeof item.text === 'string' && item.text.trim()) parts.push(item.text.trim());
    else if (Array.isArray(item.content)) {
      for (const block of item.content) {
        if (typeof block?.text === 'string' && block.text.trim()) parts.push(block.text.trim());
      }
    }
  }
  return parts.join('\n').trim();
}

export function suggestHandoffName(sourceName, existingNames = [], now = new Date()) {
  const existing = new Set(existingNames);
  const base = String(sourceName || 'session')
    .replace(/-h\d+$/u, '')
    .replace(/[^a-zA-Z0-9_.-]/gu, '-')
    .replace(/^[^a-zA-Z0-9]+/u, '')
    .slice(0, 54) || 'session';
  for (let n = 2; n <= 99; n++) {
    const candidate = `${base}-h${n}`;
    if (validateSessionName(candidate) && !existing.has(candidate)) return candidate;
  }
  const stamp = now.toISOString().slice(11, 16).replace(':', '');
  const fallback = `${base.slice(0, 50)}-h${stamp}`;
  return validateSessionName(fallback) ? fallback : `handoff-${stamp}`;
}

export function buildHandoffBrief({
  sourceSession,
  checkpoint = null,
  workfiles = [],
  recentTurns = [],
  extraNote = '',
} = {}) {
  const lines = [`## 会话交接（来自 ${sourceSession?.name || '原会话'}）`, ''];
  const progress = checkpoint?.progress || null;
  if (progress) {
    lines.push('### 目标与当前状态');
    if (progress.goal) lines.push(`- **目标**：${trimBlock(progress.goal, 400)}`);
    if (progress.verified) lines.push(`- **已完成/已验证**：${trimBlock(progress.verified, 400)}`);
    if (progress.current) lines.push(`- **当前进展**：${trimBlock(progress.current, 400)}`);
    if (progress.next) lines.push(`- **下一步**：${trimBlock(progress.next, 400)}`);
    if (progress.constraints) lines.push(`- **约束/避坑**：${trimBlock(progress.constraints, 400)}`);
    if (progress.needsUser) lines.push(`- **待确认**：${trimBlock(progress.needsUser, 300)}`);
    lines.push('');
  } else if (checkpoint?.text) {
    lines.push('### 当前便签摘要', trimBlock(checkpoint.text, 600), '');
  }

  const turns = Array.isArray(recentTurns) ? recentTurns.slice(-4) : [];
  const turnLines = [];
  for (const turn of turns) {
    const user = trimBlock(extractTurnText(turn, 'userMessage'), 180);
    const agent = trimBlock(extractTurnText(turn, 'agentMessage'), 220);
    if (!user && !agent) continue;
    if (user) turnLines.push(`- 用户：${user}`);
    if (agent) turnLines.push(`  - 结论：${agent}`);
  }
  if (turnLines.length) {
    lines.push('### 近期关键对话', ...turnLines, '');
  }

  if (Array.isArray(workfiles) && workfiles.length) {
    lines.push('### 继承的工作文件');
    for (const item of workfiles.slice(0, 12)) {
      const latest = item.versions?.at(-1);
      const loc = latest?.sourcePath || latest?.url || item.key || '';
      const tag = item.kind === 'result' ? '成果' : '资料';
      lines.push(`- [${tag}] ${trimBlock(item.title, 100)}${loc ? `：\`${loc}\`` : ''}`);
    }
    lines.push('');
  }

  const note = trimBlock(extraNote, 600);
  if (note) {
    lines.push('### 补充说明', note, '');
  }

  lines.push(
    '### 交接要求',
    '请先基于以上交接单接手工作，不要重复已验证完成的步骤；如有不清楚之处，动手前先问我最多 3 个问题。',
  );

  const joined = lines.join('\n').trim();
  if (joined.length <= MAX_BRIEF_CHARS) return joined;
  return `${joined.slice(0, MAX_BRIEF_CHARS - 20).trimEnd()}\n\n…（已截断至单页上限）`;
}

export function isAgentPromptReady(screen, client) {
  const text = String(screen || '');
  if (!text.trim()) return false;
  if (client === 'agy') {
    return /^>\s*$/mu.test(text) && /(?:─{4,}|\? for shortcuts)/u.test(text);
  }
  if (client === 'codex') {
    return /^[›>❯](?:\s|$)/mu.test(text) && /(?:for shortcuts|context left|Ask Codex|gpt-|o\d)/iu.test(text);
  }
  if (client === 'claude') {
    return /^[❯>](?:\s|$)/mu.test(text) && /(?:for shortcuts|\? for|Claude|bypass permissions)/iu.test(text);
  }
  if (client === 'qodercli') {
    return /^[❯>](?:\s|$)/mu.test(text) && /(?:qoder|ctx|shortcuts)/iu.test(text);
  }
  return false;
}

export async function handoffSession({
  sourceName,
  targetName,
  client,
  cwd,
  note = '',
}, {
  listSessions,
  createSession,
  killSession,
  checkpoints,
  workfiles,
  openThread,
  invalidateSessions,
  capturePane,
  submitBrief,
  readyTimeoutMs = 20_000,
  readyPollMs = 500,
} = {}) {
  if (!validateSessionName(sourceName)) throw Object.assign(new Error('来源会话名无效'), { status: 400 });
  const sessions = await listSessions();
  const source = sessions.find((s) => s.name === sourceName);
  if (!source) throw Object.assign(new Error(`来源会话不存在：${sourceName}`), { status: 404 });

  const resolvedClient = client || source.agent?.kind || 'agy';
  if (!validateClient(resolvedClient)) throw Object.assign(new Error('不支持的会话类型'), { status: 400 });

  const resolvedTarget = targetName ? String(targetName).trim() : source.name;
  const inPlace = resolvedTarget === source.name;
  if (!validateSessionName(resolvedTarget)) throw Object.assign(new Error('目标会话名无效'), { status: 400 });
  if (!inPlace && sessions.some((s) => s.name === resolvedTarget)) {
    throw Object.assign(new Error(`目标会话已存在：${resolvedTarget}`), { status: 409 });
  }
  if (inPlace && typeof killSession !== 'function') {
    throw Object.assign(new Error('当前环境不支持原地重置会话'), { status: 500 });
  }

  const resolvedCwd = (typeof cwd === 'string' && cwd.trim())
    ? cwd.trim()
    : (source.agent?.cwd || source.cwd || undefined);

  const sourceCheckpoint = checkpoints?.get ? checkpoints.get(source) : null;
  const sourceWorkfiles = workfiles?.list ? await workfiles.list(source) : [];
  let recentTurns = [];
  if (openThread && source.agent?.kind && source.agent?.id) {
    try {
      const opened = await openThread(source.agent.kind, source.agent.id, { readOnly: true, turnLimit: 5 });
      recentTurns = opened?.thread?.turns || [];
    } catch {
      recentTurns = [];
    }
  }

  const brief = buildHandoffBrief({
    sourceSession: source,
    checkpoint: sourceCheckpoint,
    workfiles: sourceWorkfiles,
    recentTurns,
    extraNote: note,
  });

  if (inPlace) {
    await killSession(source.name);
  }
  await createSession({ name: resolvedTarget, client: resolvedClient, cwd: resolvedCwd, mode: 'new' });
  await invalidateSessions?.();

  let copiedWorkfiles = 0;
  const refreshed = await listSessions();
  const created = refreshed.find((s) => s.name === resolvedTarget)
    || { name: resolvedTarget, createdAt: Date.now(), agent: resolvedClient === 'shell' ? null : { kind: resolvedClient, id: null, cwd: resolvedCwd } };

  if (workfiles?.copy && sourceWorkfiles.length) {
    copiedWorkfiles = await workfiles.copy(source, created);
  }
  if (checkpoints?.set) {
    const summaryText = inPlace
      ? `已交接重置会话（继承 ${copiedWorkfiles} 份工作文件）`
      : `从 ${source.name} 交接新建（继承 ${copiedWorkfiles} 份工作文件）`;
    await checkpoints.set(created, {
      text: summaryText,
      ...(sourceCheckpoint?.progress ? { progress: sourceCheckpoint.progress } : {}),
    });
  }

  let briefSent = false;
  if (resolvedClient !== 'shell' && typeof submitBrief === 'function') {
    let ready = typeof capturePane !== 'function';
    if (!ready) {
      const deadline = Date.now() + readyTimeoutMs;
      while (Date.now() < deadline) {
        const screen = await capturePane(resolvedTarget).catch(() => '');
        if (isAgentPromptReady(screen, resolvedClient)) {
          ready = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, readyPollMs));
      }
    }
    if (ready) {
      await submitBrief(resolvedTarget, brief, { client: resolvedClient });
      briefSent = true;
      await invalidateSessions?.();
    }
  }

  return {
    sourceSession: source.name,
    session: resolvedTarget,
    reset: inPlace,
    client: resolvedClient,
    cwd: resolvedCwd || '',
    copiedWorkfiles,
    briefSent,
    brief,
  };
}
