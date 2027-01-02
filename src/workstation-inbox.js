import crypto from 'node:crypto';
import path from 'node:path';
import { resolveSessionDirectory, validateSessionName } from './tmux.js';
import { workstationError, workstationTargetMatches } from './workstation-store.js';
import { sessionExecutionState, executionLabel } from '../public/execution-status.js';
import { AGENT_PROVIDER_IDS, DISPATCH_PROVIDER_IDS } from './provider-registry.js';
import { runWithExplicitFailover } from './provider-failover.js';

const DISPATCH_PROVIDERS = DISPATCH_PROVIDER_IDS;

function clip(value, max = 220) {
  const clean = String(value || '').replace(/\s+/gu, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function liveTargetOf(session) {
  if (!session?.name || !session.agent?.kind || !session.agent?.id
    || !Number.isSafeInteger(session.createdAt) || session.createdAt <= 0) return null;
  return {
    session: session.name,
    createdAt: session.createdAt,
    provider: session.agent.kind,
    threadId: session.agent.id,
  };
}

function sameTarget(a, b) {
  return Boolean(a && b
    && a.session === b.session
    && a.createdAt === b.createdAt
    && a.provider === b.provider
    && a.threadId === b.threadId);
}

function chooseAutoSessionName(proposalId, existingNames) {
  const existing = new Set(existingNames);
  const base = 'prop-' + String(proposalId || '').replace(/^prop-/, '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12);
  const safeBase = validateSessionName(base) ? base : 'prop-task';
  if (!existing.has(safeBase)) return safeBase;
  for (let i = 2; i <= 99; i++) {
    const candidate = `${safeBase}-${i}`;
    if (validateSessionName(candidate) && !existing.has(candidate)) return candidate;
  }
  throw workstationError(409, '独立会话名称冲突，请指定新的会话名');
}

function updatePriorityTier(update) {
  if (update.needsUser || update.attentionKind === 'question' || update.attentionKind === 'failed') return 0;
  if (update.executionState === 'working') return 1;
  if (update.executionState === 'background') return 2;
  if (update.attentionKind === 'review') return 3;
  return 4;
}

function normalizeOptionalLink(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw workstationError(400, '关联链接格式无效');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) throw workstationError(400, '关联链接格式无效');
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) throw workstationError(400, '关联链接不能以 // 开头');
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('protocol');
    if (/^\/(?:pages|blackboards)\/[a-zA-Z0-9._-]+(?:\/|$)/u.test(parsed.pathname)) {
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
      const localHost = host === 'localhost' || host === '::1'
        || /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[0-1])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/u.test(host)
        || /\.(?:local|lan|internal|home\.arpa)$/u.test(host)
        || /^\/pages\/source-[a-f0-9]{16,}(?:\/|$)/u.test(parsed.pathname);
      if (localHost) return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return parsed.href;
  } catch {
    throw workstationError(400, '关联链接仅支持站内路径（如 /pages/...）或 http/https 地址');
  }
}

function normalizeFallbackProviders(raw, primary) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw workstationError(400, '备选 Agent 列表格式无效');
  const seen = new Set(primary ? [primary] : []);
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw workstationError(400, '备选 Agent 仅支持 codex、claude 或 qodercli');
    }
    const id = entry.trim();
    if (!DISPATCH_PROVIDERS.includes(id)) {
      throw workstationError(400, '备选 Agent 仅支持 codex、claude 或 qodercli');
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function createWorkstationInbox({
  workstation,
  alwaysOnStore = null,
  nightlyReviewStore = null,
  botSoulStore = null,
  worktreeQueue = null,
  interactions,
  send,
  create,
  clearCheckpoint = null,
  resolveDir = resolveSessionDirectory,
  now = Date.now,
}) {
  async function resolveProjectConfig(project) {
    if (!project || typeof project !== 'object') throw workstationError(400, '请提供项目目录与 Agent 类型');
    const provider = String(project.provider || '').trim();
    if (!DISPATCH_PROVIDERS.includes(provider)) throw workstationError(400, '独立派工仅支持 codex、claude 或 qodercli');
    const rawCwd = project.cwd;
    if (typeof rawCwd !== 'string' || !path.isAbsolute(rawCwd) || rawCwd.includes('\0')) {
      throw workstationError(400, '项目目录须为本机绝对路径');
    }
    let cwd;
    try {
      cwd = await resolveDir(rawCwd);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'ENAMETOOLONG'].includes(error.code)) {
        throw workstationError(400, '项目目录不存在或不可访问');
      }
      throw error;
    }
    const sessionName = project.sessionName ? String(project.sessionName).trim() : '';
    if (sessionName && !validateSessionName(sessionName)) throw workstationError(400, '指定会话名格式无效');
    const fallbackProviders = normalizeFallbackProviders(project.fallbackProviders, provider);
    return {
      provider,
      cwd,
      ...(sessionName ? { sessionName } : {}),
      ...(fallbackProviders.length ? { fallbackProviders } : {}),
    };
  }

  async function resolveSessionConfig({ target, sessionName }, sessionsList = null) {
    const sessions = sessionsList || await interactions.list();
    let live;
    if (target) {
      live = sessions.find(s => workstationTargetMatches(s, target));
      if (!live) throw workstationError(409, '目标会话身份已变化或已结束，请重新选择');
    } else if (sessionName) {
      live = sessions.find(s => s.name === String(sessionName).trim());
      if (!live) throw workstationError(409, `未找到运行中的会话「${sessionName}」`);
    } else {
      throw workstationError(400, '请指定目标会话');
    }
    if (!live.agent?.id || !AGENT_PROVIDER_IDS.includes(live.agent?.kind)) {
      throw workstationError(409, '所选会话不支持自动派工（仅支持已就绪的 Agent 会话）');
    }
    const liveTarget = liveTargetOf(live);
    if (!liveTarget) {
      throw workstationError(409, '目标会话身份不可用，请重新选择');
    }
    return { target: liveTarget };
  }

  function resolveBotId(botRef) {
    if (botRef == null || botRef === '') return null;
    if (typeof botRef !== 'string') throw workstationError(400, 'Bot 标识无效');
    const trimmed = botRef.trim();
    if (!trimmed) return null;
    const byId = workstation.bot(trimmed);
    if (byId) return byId.id;
    const byName = workstation.listBots().find(b => b.name === trimmed);
    if (byName) return byName.id;
    throw workstationError(404, '未找到对应的工作台 Bot');
  }

  async function createProposal(input = {}) {
    const kind = input.kind || 'task';
    let dispatchMode = input.dispatchMode;
    if (!dispatchMode) {
      if (input.project || (input.provider && input.cwd)) dispatchMode = 'project';
      else if (input.target || input.session) dispatchMode = 'session';
      else dispatchMode = 'none';
    }
    let dispatchConfig = {};
    if (dispatchMode === 'project') {
      const project = input.project !== undefined
        ? (input.project && typeof input.project === 'object' && !Array.isArray(input.project)
          ? {
            ...input.project,
            ...(input.project.fallbackProviders === undefined && input.fallbackProviders !== undefined
              ? { fallbackProviders: input.fallbackProviders }
              : {}),
          }
          : input.project)
        : {
          provider: input.provider,
          cwd: input.cwd,
          sessionName: input.sessionName,
          ...(input.fallbackProviders !== undefined ? { fallbackProviders: input.fallbackProviders } : {}),
        };
      dispatchConfig = await resolveProjectConfig(project);
    } else if (dispatchMode === 'session') {
      dispatchConfig = await resolveSessionConfig({ target: input.target, sessionName: input.session });
    } else if (dispatchMode !== 'none') {
      throw workstationError(400, '派工方式仅支持 project、session 或 none');
    }
    const linkUrl = normalizeOptionalLink(input.url ?? input.pageUrl);
    if (linkUrl) dispatchConfig = { ...dispatchConfig, url: linkUrl };
    if (input.sourceSession != null && input.sourceSession !== '') {
      const sourceSession = String(input.sourceSession).trim();
      if (!validateSessionName(sourceSession)) throw workstationError(400, '关联会话名格式无效');
      dispatchConfig = { ...dispatchConfig, sourceSession };
    }
    if (input.worktreeMerge && typeof input.worktreeMerge === 'object' && !Array.isArray(input.worktreeMerge)) {
      const wmId = String(input.worktreeMerge.id || '').trim();
      if (!/^wt-[a-z0-9-]+$/i.test(wmId)) throw workstationError(400, 'worktreeMerge.id 格式无效');
      dispatchConfig = {
        ...dispatchConfig,
        worktreeMerge: {
          id: wmId,
          repoKey: String(input.worktreeMerge.repoKey || '').trim().slice(0, 80),
          branch: String(input.worktreeMerge.branch || '').trim().slice(0, 120),
          baseBranch: String(input.worktreeMerge.baseBranch || '').trim().slice(0, 120),
          expectedHead: String(input.worktreeMerge.expectedHead || '').trim().slice(0, 64),
        },
      };
    }

    const botId = resolveBotId(input.botId ?? input.bot);
    return workstation.createProposal({
      dedupeKey: input.dedupeKey ?? null,
      kind,
      title: input.title,
      summary: input.summary ?? '',
      prompt: input.prompt ?? '',
      evidence: input.evidence ?? '',
      source: input.source || 'manual',
      botId,
      dispatchMode,
      dispatchConfig,
      now: now(),
    });
  }

  function buildDispatchPrompt(proposal, bot, soulExcerpt = '') {
    const parts = [proposal.prompt.trim()];
    if (soulExcerpt) {
      parts.push(`Bot SOUL 准则：\n${soulExcerpt}`);
    } else {
      if (bot?.purpose) parts.push(`Bot 职责：${bot.purpose}`);
      if (bot?.instructions) parts.push(`Bot 偏好：${bot.instructions}`);
    }
    parts.push(`提案派工标识：proposal-${proposal.id}`);
    return parts.join('\n');
  }

  async function acceptProposal(id, overrides = {}) {
    const claimed = workstation.claimProposalDispatch(id, { now: now() });
    const rollback = (error) => {
      workstation.finishProposal(id, { status: 'pending', dispatchResult: claimed.dispatchResult, now: now() });
      throw error;
    };

    let dispatchMode = overrides.dispatchMode ?? claimed.dispatchMode;
    let prompt = overrides.prompt !== undefined ? String(overrides.prompt).trim() : claimed.prompt;
    let dispatchConfig = claimed.dispatchConfig || {};
    const preservedUrl = claimed.dispatchConfig?.url || null;
    const preservedSourceSession = claimed.dispatchConfig?.sourceSession || null;
    const preservedWorktreeMerge = claimed.dispatchConfig?.worktreeMerge || null;
    const rawNote = overrides.note !== undefined ? overrides.note : null;
    let decisionNote = null;

    let liveSessions = null;
    let plannedSessionName = null;
    try {
      if (rawNote !== null) {
        if (typeof rawNote !== 'string') throw workstationError(400, '备注须为文本');
        if (rawNote.length > 2000 || rawNote.includes('\0')) {
          throw workstationError(400, '备注格式无效，最长 2000 字');
        }
        decisionNote = rawNote;
      }
      if (!['project', 'session', 'none'].includes(dispatchMode)) {
        throw workstationError(400, '派工方式仅支持 project、session 或 none');
      }
      if (dispatchMode !== 'none' && !prompt) {
        throw workstationError(400, '派工前请填写执行提示词');
      }
      if (prompt.length > 12000 || prompt.includes('\0')) {
        throw workstationError(400, '执行提示词格式无效，最长 12000 字');
      }
      if (dispatchMode === 'project') {
        const projectInput = overrides.project !== undefined
          ? (overrides.project && typeof overrides.project === 'object' && !Array.isArray(overrides.project)
            ? {
              ...overrides.project,
              ...(overrides.fallbackProviders !== undefined
                ? { fallbackProviders: overrides.fallbackProviders }
                : overrides.project.fallbackProviders === undefined && dispatchConfig.fallbackProviders
                  ? { fallbackProviders: dispatchConfig.fallbackProviders }
                  : {}),
            }
            : overrides.project)
          : (overrides.provider || overrides.cwd || overrides.sessionName || overrides.fallbackProviders !== undefined
            ? {
              provider: overrides.provider ?? dispatchConfig.provider,
              cwd: overrides.cwd ?? dispatchConfig.cwd,
              sessionName: overrides.sessionName ?? dispatchConfig.sessionName,
              fallbackProviders: overrides.fallbackProviders !== undefined ? overrides.fallbackProviders : dispatchConfig.fallbackProviders,
            }
            : dispatchConfig);
        dispatchConfig = await resolveProjectConfig(projectInput);
        liveSessions = await interactions.list();
        if (dispatchConfig.sessionName && liveSessions.some(s => s.name === dispatchConfig.sessionName)) {
          throw workstationError(409, `会话「${dispatchConfig.sessionName}」已存在，请更换会话名`);
        }
        plannedSessionName = dispatchConfig.sessionName || chooseAutoSessionName(id, liveSessions.map(s => s.name));
      } else if (dispatchMode === 'session') {
        liveSessions = await interactions.list();
        const sessionInput = overrides.target || overrides.session
          ? { target: overrides.target, sessionName: overrides.session }
          : { target: dispatchConfig.target };
        dispatchConfig = await resolveSessionConfig(sessionInput, liveSessions);
      } else {
        dispatchConfig = {};
      }
      if (preservedUrl) dispatchConfig = { ...dispatchConfig, url: preservedUrl };
      if (preservedSourceSession) dispatchConfig = { ...dispatchConfig, sourceSession: preservedSourceSession };
      if (preservedWorktreeMerge) dispatchConfig = { ...dispatchConfig, worktreeMerge: preservedWorktreeMerge };
      if (JSON.stringify(dispatchConfig).length > 8000) {
        throw workstationError(400, '派工配置过长');
      }
    } catch (error) {
      rollback(error);
    }

    if (dispatchMode === 'none') {
      const queue = typeof worktreeQueue === 'function' ? worktreeQueue() : worktreeQueue;
      if (preservedWorktreeMerge?.id && queue && typeof queue.mergeWorktree === 'function') {
        let finalized = false;
        try {
          const mergeRes = await queue.mergeWorktree(preservedWorktreeMerge.id, {
            approve: true,
            expectedHead: preservedWorktreeMerge.expectedHead || '',
          });
          if (mergeRes.status === 'merged' || mergeRes.status === 'already_merged') {
            const proposal = workstation.finishProposal(id, {
              status: 'accepted',
              decisionNote,
              dispatchMode: 'none',
              dispatchConfig,
              prompt,
              dispatchResult: {
                mode: 'worktree_merge',
                status: mergeRes.status,
                worktreeId: preservedWorktreeMerge.id,
                branch: mergeRes.branch || preservedWorktreeMerge.branch,
                mergedSha: mergeRes.mergedSha || mergeRes.worktree?.mergedSha || null,
              },
              now: now(),
            });
            finalized = true;
            return { proposal, mergeResult: mergeRes };
          }
          const failMsg = mergeRes.reason || `合并未完成（${mergeRes.status}）`;
          workstation.finishProposal(id, {
            status: 'failed',
            decisionNote,
            dispatchMode: 'none',
            dispatchConfig,
            prompt,
            dispatchResult: {
              mode: 'worktree_merge',
              status: mergeRes.status,
              worktreeId: preservedWorktreeMerge.id,
              error: failMsg,
            },
            now: now(),
          });
          finalized = true;
          throw workstationError(409, failMsg);
        } catch (error) {
          if (finalized) throw error;
          if (error?.code === 'HEAD_CHANGED' || error?.code === 'WORKTREE_WRONG_BRANCH' || error?.status === 404) {
            workstation.finishProposal(id, {
              status: 'failed',
              decisionNote,
              dispatchMode: 'none',
              dispatchConfig,
              prompt,
              dispatchResult: {
                mode: 'worktree_merge',
                status: 'failed',
                worktreeId: preservedWorktreeMerge.id,
                code: error?.code || '',
                error: error?.message || '合并审批失败',
              },
              now: now(),
            });
            throw error;
          }
          rollback(error);
        }
      }
      const proposal = workstation.finishProposal(id, {
        status: 'accepted',
        decisionNote,
        dispatchMode: 'none',
        dispatchConfig,
        prompt,
        dispatchResult: { mode: 'none', status: 'accepted' },
        now: now(),
      });
      return { proposal };
    }

    const bot = claimed.botId ? workstation.bot(claimed.botId) : null;
    const soulExcerpt = bot && botSoulStore ? await botSoulStore.promptExcerpt(bot.id).catch(() => '') : '';
    const text = buildDispatchPrompt({ ...claimed, prompt }, bot, soulExcerpt);
    const commandId = `proposal-${id}`;

    if (dispatchMode === 'project') {
      const sessionName = plannedSessionName;
      const launchedAfter = now();
      const explicitFallbacks = Array.isArray(dispatchConfig.fallbackProviders) ? dispatchConfig.fallbackProviders : [];
      try {
        let launched;
        let failoverMeta = null;
        if (explicitFallbacks.length) {
          failoverMeta = await runWithExplicitFailover({
            primary: dispatchConfig.provider,
            fallbacks: explicitFallbacks,
            allowDefault: false,
            dispatchOnly: true,
            requireNotStarted: true,
            attempt: (provider) => create({
              name: sessionName,
              provider,
              cwd: dispatchConfig.cwd,
              text,
            }),
            now,
          });
          launched = failoverMeta.value;
        } else {
          launched = await create({
            name: sessionName,
            provider: dispatchConfig.provider,
            cwd: dispatchConfig.cwd,
            text,
          });
        }
        const expectedProvider = failoverMeta ? failoverMeta.realizedProvider : dispatchConfig.provider;
        if (launched?.tmuxSession !== sessionName || !/^%\d+$/.test(launched?.paneId || '') || launched?.provider !== expectedProvider) {
          const proposal = workstation.finishProposal(id, {
            status: 'accepted',
            decisionNote,
            dispatchMode: 'project',
            dispatchConfig,
            prompt,
            dispatchResult: {
              mode: 'project',
              sessionName,
              provider: expectedProvider,
              requestedProvider: dispatchConfig.provider,
              realizedProvider: expectedProvider,
              ...(failoverMeta ? { fallbackUsed: failoverMeta.fallbackUsed, fallbackAttempts: failoverMeta.fallbackAttempts } : {}),
              cwd: dispatchConfig.cwd,
              commandId,
              status: 'unknown',
              error: '独立会话创建结果待核实，请检查会话列表，勿重复派发',
            },
            now: now(),
          });
          return { proposal };
        }
        const proposal = workstation.finishProposal(id, {
          status: 'accepted',
          decisionNote,
          dispatchMode: 'project',
          dispatchConfig,
          prompt,
          dispatchResult: {
            mode: 'project',
            sessionName,
            paneId: launched.paneId,
            provider: expectedProvider,
            requestedProvider: dispatchConfig.provider,
            realizedProvider: expectedProvider,
            ...(failoverMeta ? { fallbackUsed: failoverMeta.fallbackUsed, fallbackAttempts: failoverMeta.fallbackAttempts } : {}),
            cwd: dispatchConfig.cwd,
            commandId,
            launchedAfter,
            launchedBefore: now(),
            status: 'launched',
          },
          now: now(),
        });
        return { proposal };
      } catch (error) {
        if (error.notStarted) {
          workstation.finishProposal(id, {
            status: 'failed',
            decisionNote,
            dispatchMode: 'project',
            dispatchConfig,
            prompt,
            dispatchResult: {
              mode: 'project',
              provider: dispatchConfig.provider,
              requestedProvider: dispatchConfig.provider,
              realizedProvider: null,
              ...(Array.isArray(error.fallbackAttempts) ? { fallbackUsed: Boolean(error.fallbackUsed), fallbackAttempts: error.fallbackAttempts } : {}),
              cwd: dispatchConfig.cwd,
              commandId,
              status: 'failed',
              error: error.message || '启动独立会话失败',
            },
            now: now(),
          });
          throw workstationError(409, error.message || '启动独立会话失败');
        }
        const proposal = workstation.finishProposal(id, {
          status: 'accepted',
          decisionNote,
          dispatchMode: 'project',
          dispatchConfig,
          prompt,
          dispatchResult: {
            mode: 'project',
            sessionName,
            provider: dispatchConfig.provider,
            requestedProvider: dispatchConfig.provider,
            realizedProvider: null,
            ...(Array.isArray(error.fallbackAttempts) ? { fallbackUsed: Boolean(error.fallbackUsed), fallbackAttempts: error.fallbackAttempts } : {}),
            cwd: dispatchConfig.cwd,
            commandId,
            status: 'unknown',
            error: `派发结果未确认（${error.message}），请检查会话列表，勿重复派发`,
          },
          now: now(),
        });
        return { proposal };
      }
    }

    // dispatchMode === 'session'
    const target = dispatchConfig.target;
    const task = workstation.trackTask({
      title: claimed.title,
      target,
      anchor: `proposal:${id}`,
      botId: bot ? bot.id : null,
      status: 'active',
    });
    let dispatchStatus = 'unknown';
    let dispatchError = null;
    try {
      const result = await send({
        target: { provider: target.provider, threadId: target.threadId, tmuxSession: target.session },
        text,
        commandId,
      });
      dispatchStatus = (result?.submissionStatus === 'submitted' || result?.inputReceived === true) ? 'submitted' : 'unknown';
      if (dispatchStatus === 'unknown') dispatchError = '投递结果待核实，请检查目标会话，勿重复发送';
    } catch (error) {
      dispatchStatus = 'unknown';
      dispatchError = `投递结果未确认（${error.message}），请检查目标会话，勿重复发送`;
    }
    const safeError = dispatchError
      ? String(dispatchError).replace(/\0/gu, '').slice(0, 4000)
      : null;
    workstation.recordRun(task.id, {
      id: `proposal:${id}`,
      target,
      status: dispatchStatus,
      summary: safeError || '已批准提案并投递到目标会话',
    });
    const proposal = workstation.finishProposal(id, {
      status: 'accepted',
      decisionNote,
      dispatchMode: 'session',
      dispatchConfig,
      prompt,
      dispatchResult: {
        mode: 'session',
        sessionName: target.session,
        target,
        taskId: task.id,
        commandId,
        status: dispatchStatus,
        ...(safeError ? { error: safeError } : {}),
      },
      now: now(),
    });
    return { proposal, task };
  }

  function dismissProposal(id, { note = null } = {}) {
    return workstation.dismissProposal(id, { note, now: now() });
  }

  function reopenProposal(id) {
    return workstation.reopenProposal(id, { now: now() });
  }

  async function dismissAll({ note = 'Inbox 全部忽略' } = {}) {
    const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : 'Inbox 全部忽略';
    const ts = now();
    let dismissedProposals = 0;
    const pendingProposals = workstation.listProposals({ statuses: ['pending', 'failed'], limit: 200 });
    for (const item of pendingProposals) {
      try {
        workstation.dismissProposal(item.id, { note: cleanNote, now: ts });
        dismissedProposals += 1;
      } catch {}
    }

    let dismissedApprovals = 0;
    if (alwaysOnStore) {
      const pendingApprovals = alwaysOnStore.listApprovals({ status: 'pending', limit: 200 });
      for (const apr of pendingApprovals) {
        try {
          const resolved = alwaysOnStore.resolveApproval(apr.id, { status: 'rejected', decisionNote: cleanNote, now: ts });
          if (resolved) dismissedApprovals += 1;
        } catch {}
      }
    }

    let dismissedNightlyReviews = 0;
    if (nightlyReviewStore) {
      try {
        const summaries = await nightlyReviewStore.list();
        for (const entry of summaries) {
          if (!entry?.pendingCount) continue;
          if (typeof nightlyReviewStore.decideAll === 'function') {
            const res = await nightlyReviewStore.decideAll(entry.date, 'rejected');
            dismissedNightlyReviews += Number(res?.updated || 0);
          } else if (typeof nightlyReviewStore.decide === 'function') {
            const report = await nightlyReviewStore.get(entry.date);
            for (const item of (report?.proposals || [])) {
              if (item.status !== 'pending') continue;
              await nightlyReviewStore.decide(entry.date, item.id, 'rejected');
              dismissedNightlyReviews += 1;
            }
          }
        }
      } catch {}
    }

    return {
      dismissedProposals,
      dismissedApprovals,
      dismissedNightlyReviews,
      total: dismissedProposals + dismissedApprovals + dismissedNightlyReviews,
    };
  }

  function recoverInterruptedProposals() {
    const stuck = workstation.listProposals({ status: 'dispatching', limit: 200 });
    for (const item of stuck) {
      workstation.finishProposal(item.id, {
        status: 'accepted',
        dispatchResult: {
          mode: item.dispatchMode,
          status: 'unknown',
          error: '服务重启时派发状态未确认，请先检查会话列表，勿重复派发',
        },
        now: now(),
      });
    }
    return stuck.length;
  }

  async function loadNightlyPending() {
    if (!nightlyReviewStore) return [];
    try {
      const summaries = await nightlyReviewStore.list();
      // Only surface pending items from the most recent nightly review so
      // dismissing today's items never resurrects older historical dates.
      const latest = summaries[0];
      if (!latest || !latest.pendingCount) return [];
      const report = await nightlyReviewStore.get(latest.date);
      if (!report?.proposals?.length) return [];
      return report.proposals
        .filter(item => item.status === 'pending')
        .sort((a, b) => Number(Boolean(b.botId && b.soulDiff)) - Number(Boolean(a.botId && a.soulDiff)))
        .map(item => ({
          date: report.date,
          generatedAt: report.generatedAt,
          ...item,
        }));
    } catch {
      return [];
    }
  }

  async function loadNightlyDecided(limit = 30) {
    if (!nightlyReviewStore) return [];
    try {
      const summaries = await nightlyReviewStore.list();
      const decided = [];
      for (const entry of summaries.slice(0, 7)) {
        const report = await nightlyReviewStore.get(entry.date);
        for (const item of (report?.proposals || [])) {
          if (item.status === 'pending') continue;
          decided.push({
            date: report.date,
            generatedAt: report.generatedAt,
            ...item,
          });
          if (decided.length >= limit) return decided;
        }
      }
      return decided;
    } catch {
      return [];
    }
  }

  async function listRead({ limit = 100 } = {}) {
    const bounded = Math.max(1, Math.min(200, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 100));
    const proposals = workstation.listProposals({ statuses: ['accepted', 'dismissed'], limit: bounded });
    const approvals = alwaysOnStore
      ? alwaysOnStore.listApprovals({ limit: 50 }).filter(a => a.status !== 'pending').slice(0, 30)
      : [];
    const nightlyReviews = await loadNightlyDecided(30);
    return {
      generatedAt: now(),
      counts: {
        proposals: proposals.length,
        approvals: approvals.length,
        nightlyReviews: nightlyReviews.length,
        total: proposals.length + approvals.length + nightlyReviews.length,
      },
      proposals,
      approvals,
      nightlyReviews,
    };
  }

  async function snapshot() {
    const [sessions, rawPending, nightlyReviews] = await Promise.all([
      interactions.list(),
      interactions.pending(),
      loadNightlyPending(),
    ]);
    const overview = workstation.overview();
    const botByTarget = (session) => overview.bots.find(bot => workstationTargetMatches(session, bot.target)) || null;
    const taskForSession = (session) => overview.tasks.find(task =>
      ['active', 'planned'].includes(task.status)
      && (workstationTargetMatches(session, task.target)
        || (task.runs || []).some(run => workstationTargetMatches(session, run.target))),
    ) || null;

    const pendingItems = rawPending.map(({ text, ...item }) => ({
      ...item,
      text: item.label,
      label: item.kind === 'approval' ? '权限审批' : '待回答',
    }));

    // Merge non-stale checkpoint.progress.needsUser notes not already represented by native prompts.
    for (const session of sessions) {
      const target = liveTargetOf(session);
      const cp = session.checkpoint;
      if (!target || !cp || cp.stale || !cp.progress?.needsUser) continue;
      const covered = pendingItems.some(item => sameTarget(item.target, target));
      if (covered) continue;
      pendingItems.push({
        key: `checkpoint:${session.name}:${cp.taskId || cp.updatedAt || ''}`,
        kind: 'note',
        label: '待确认',
        text: cp.progress.needsUser,
        target,
        anchor: cp.progress.sourceTurnId ? `turn:${cp.progress.sourceTurnId}` : '',
        actionable: Boolean(clearCheckpoint || send),
      });
    }

    const approvals = alwaysOnStore ? alwaysOnStore.listApprovals({ status: 'pending', limit: 30 }) : [];
    const proposals = workstation.listProposals({ statuses: ['pending', 'failed', 'dispatching'], limit: 100 });
    const recentProposals = workstation.listProposals({ statuses: ['accepted', 'dismissed'], limit: 50 });

    const updates = sessions.map(session => {
      const target = liveTargetOf(session);
      const cp = session.checkpoint && !session.checkpoint.stale ? session.checkpoint : null;
      const bot = botByTarget(session);
      const task = taskForSession(session);
      const executionState = session.executionState || sessionExecutionState(session);
      const summary = clip(
        cp?.progress?.current
        || cp?.progress?.verified
        || cp?.text
        || task?.progress
        || session.agent?.activity
        || '',
        220,
      );
      return {
        session: session.name,
        createdAt: session.createdAt,
        provider: session.agent?.kind || 'shell',
        threadId: session.agent?.id || null,
        target,
        executionState,
        statusLabel: executionLabel(executionState),
        activityAt: session.activityAt || session.createdAt || 0,
        cwd: session.agent?.cwd || session.cwd || null,
        bot: bot ? { id: bot.id, name: bot.name } : null,
        task: task ? { id: task.id, title: task.title, status: task.status } : null,
        summary,
        nextStep: clip(cp?.progress?.next || '', 180),
        needsUser: clip(cp?.progress?.needsUser || '', 180),
        attentionKind: cp?.attention?.kind || null,
        sourceTurnId: cp?.progress?.sourceTurnId || null,
      };
    }).sort((a, b) => (updatePriorityTier(a) - updatePriorityTier(b)) || (b.activityAt - a.activityAt));

    const counts = {
      pending: pendingItems.length,
      approvals: approvals.length,
      proposals: proposals.length,
      nightlyReviews: nightlyReviews.length,
      todos: pendingItems.length + approvals.length + proposals.length + nightlyReviews.length,
      updates: updates.length,
      read: recentProposals.length,
    };

    const quickDecisions = [
      ...pendingItems.map((item) => ({
        key: `interaction:${item.key}`,
        kind: 'interaction',
        priority: 1,
        title: item.target?.session ? `${item.label} · ${item.target.session}` : item.label,
        summary: item.text || '',
        evidence: '',
        recommendedAction: item.kind === 'approval'
          ? { id: 'accept', label: '允许执行', reason: '阻塞中的会话权限请求' }
          : item.kind === 'note'
            ? { id: 'approve', label: '批准执行', reason: '会话请示待拍板' }
            : (item.options?.length ? { id: item.options[0], label: item.options[0], reason: '首个候选选项' } : { id: 'open', label: '打开原会话', reason: '需完整上下文作答' }),
        options: item.kind === 'approval'
          ? [{ id: 'accept', label: '允许', recommended: true }, { id: 'decline', label: '拒绝' }]
          : item.kind === 'note'
            ? [{ id: 'approve', label: '批准', recommended: true }, { id: 'dismiss', label: '忽略' }]
            : (item.options || []).map((opt, idx) => ({ id: opt, label: opt, recommended: idx === 0 })),
        supportsNote: item.kind === 'note',
        soulDiff: null,
        raw: { key: item.key, kind: item.kind, target: item.target, actionable: Boolean(item.actionable) },
      })),
      ...approvals.map((item) => ({
        key: `approval:${item.id}`,
        kind: 'approval',
        priority: 2,
        title: item.summary,
        summary: [item.sessionName || item.scopeKey, item.action?.kind].filter(Boolean).join(' · '),
        evidence: '',
        recommendedAction: { id: 'approved', label: '批准执行', reason: '待人工放行操作' },
        options: [
          { id: 'approved', label: '批准', recommended: true },
          { id: 'rejected', label: '拒绝' },
        ],
        supportsNote: true,
        soulDiff: null,
        raw: { id: item.id },
      })),
      ...proposals.map((item) => {
        const isWorktreeMerge = Boolean(item.dispatchConfig?.worktreeMerge?.id);
        const acceptLabel = isWorktreeMerge
          ? '批准合并'
          : (item.dispatchMode === 'none' ? '标为已读' : '批准并派工');
        return {
          key: `proposal:${item.id}`,
          kind: 'proposal',
          priority: isWorktreeMerge ? 2 : 3,
          title: item.title,
          summary: item.summary || item.prompt || '',
          evidence: item.evidence || '',
          recommendedAction: {
            id: 'accept',
            label: acceptLabel,
            reason: isWorktreeMerge
              ? `合并分支 ${item.dispatchConfig.worktreeMerge.branch || item.dispatchConfig.worktreeMerge.id}`
              : (item.dispatchMode === 'none' ? '确认收悉并归档' : `派发至 ${item.dispatchConfig?.provider || item.dispatchConfig?.target?.session || '目标'}`),
          },
          options: [
            { id: 'accept', label: acceptLabel, recommended: true },
            { id: 'dismiss', label: '忽略' },
          ],
          supportsNote: true,
          soulDiff: null,
          botId: item.botId || null,
          raw: { id: item.id, dispatchMode: item.dispatchMode, status: item.status },
        };
      }),
      ...nightlyReviews.map((item) => ({
        key: `nightly:${item.date}:${item.id}`,
        kind: 'nightly',
        priority: 4,
        title: item.botName ? `${item.botName} · SOUL.md 进化提案（${item.id}）` : `${item.date} · ${item.id} · ${item.target}`,
        summary: item.suggestion || '',
        evidence: item.evidence || '',
        recommendedAction: item.soulDiff
          ? { id: 'approve_soul', label: '批准写入 SOUL.md', reason: '将自动先备份旧版再追加规则' }
          : { id: 'approved', label: '批准沉淀', reason: '标记通过夜间复盘建议' },
        options: item.soulDiff
          ? [
            { id: 'approve_soul', label: '批准写入 SOUL.md', recommended: true },
            { id: 'approved', label: '仅标记通过' },
            { id: 'rejected', label: '忽略' },
          ]
          : [
            { id: 'approved', label: '批准', recommended: true },
            { id: 'rejected', label: '忽略' },
          ],
        supportsNote: true,
        soulDiff: item.soulDiff || null,
        botId: item.botId || null,
        botName: item.botName || null,
        raw: { id: item.id, date: item.date },
      })),
    ];

    return {
      generatedAt: now(),
      counts,
      todos: {
        interactions: pendingItems,
        approvals,
        proposals,
        nightlyReviews,
      },
      quickDecisions,
      updates,
      recentProposals,
    };
  }

  async function resolveCheckpointNote({ key, target, decision = 'approve', note = '' } = {}) {
    const cleanDecision = String(decision || 'approve').trim();
    if (!['approve', 'reply', 'dismiss'].includes(cleanDecision)) {
      throw workstationError(400, '不支持的处理动作（仅支持 approve、reply、dismiss）');
    }
    const cleanKey = String(key || '').trim();
    if (!cleanKey.startsWith('checkpoint:') || !target || typeof target !== 'object') {
      throw workstationError(400, '缺少有效的待确认请示标识');
    }
    const cleanNote = String(note || '').trim();
    if (cleanNote.length > 4000) throw workstationError(400, '批示或回复不能超过 4000 字');
    if (cleanDecision === 'reply' && !cleanNote) {
      throw workstationError(400, '请输入回复内容');
    }

    const sessions = await interactions.list();
    const live = sessions.find(s => sameTarget(liveTargetOf(s), target));
    const cp = live?.checkpoint;
    if (!live || !cp || cp.stale || !cp.progress?.needsUser) {
      throw workstationError(409, '会话或待确认请示已变化，请刷新收件箱');
    }
    const expectedKey = `checkpoint:${live.name}:${cp.taskId || cp.updatedAt || ''}`;
    if (expectedKey !== cleanKey) {
      throw workstationError(409, '该请示已更新，请刷新收件箱后确认');
    }

    let deliveryStatus = 'skipped';
    if (cleanDecision === 'approve' || cleanDecision === 'reply') {
      if (typeof send !== 'function') {
        throw workstationError(500, '当前服务未启用会话投递通道');
      }
      const messageText = cleanDecision === 'approve'
        ? (cleanNote
          ? `关于你的待确认请示，我已批准并补充批示：\n${cleanNote}`
          : '关于你的待确认请示，我已批准，请按建议方案继续推进。')
        : cleanNote;
      const commandId = `inbox-note-${crypto.randomUUID().slice(0, 12)}`;
      const res = await send({
        target: { provider: target.provider, threadId: target.threadId, tmuxSession: target.session },
        text: messageText,
        commandId,
      });
      deliveryStatus = res?.submissionStatus === 'submitted' || res?.inputReceived === true
        ? 'submitted'
        : (res?.submissionStatus === 'unconfirmed' ? 'unknown' : 'sent');
    }

    if (typeof clearCheckpoint === 'function') {
      await clearCheckpoint(live);
    }

    return {
      ok: true,
      decision: cleanDecision,
      session: live.name,
      deliveryStatus,
    };
  }

  return {
    snapshot,
    listRead,
    listProposals: (options) => workstation.listProposals(options),
    createProposal,
    acceptProposal,
    dismissProposal,
    reopenProposal,
    resolveCheckpointNote,
    dismissAll,
    recoverInterruptedProposals,
  };
}
