import { userMessageText, turnErrorText } from '../public/agent-model.js';

const TERMINAL_TURN_STATUSES = new Set(['completed', 'failed', 'errored', 'interrupted', 'cancelled']);
const ERROR_TURN_STATUSES = new Set(['failed', 'errored', 'interrupted', 'cancelled']);
const DEFAULT_POLL_INTERVAL_MS = 2_500;
const DEFAULT_SLOW_POLL_INTERVAL_MS = 5_000;
const FAST_POLL_WINDOW_MS = 2 * 60_000;
const POST_SEND_GRACE_MS = 2_000;
const MAX_MISSED_SESSION_POLLS = 3;
const DEFAULT_MAX_TRACK_MS = 20 * 60_000;
const DEFAULT_SYNC_RECOVERY_WINDOW_MS = 24 * 60 * 60_000;
export const MAX_FEEDBACK_REPLY_CHARS = 12_000;

/**
 * Extracts the Agent's reply for a specific page-feedback `commandId` from a normalized thread snapshot.
 * Works uniformly across Codex, Claude Code, Antigravity (AGY), and QoderCLI.
 */
export function extractFeedbackReplyFromThread(thread, commandId, { fallbackMatch = null } = {}) {
  if (!thread || !commandId || thread.historyLoading || thread.historyError) {
    return { found: false };
  }
  const turns = (Array.isArray(thread.turns) ? thread.turns : []).filter((t) => !t?.deliveryOnly);
  if (!turns.length) return { found: false };

  let matchedIdx = -1;
  const confirmation = (Array.isArray(thread.deliveryConfirmations) ? thread.deliveryConfirmations : [])
    .find((entry) => entry?.commandId === commandId && typeof entry.itemId === 'string' && entry.itemId);
  if (confirmation) {
    matchedIdx = turns.findIndex((turn) => (turn?.items || []).some((item) => item?.id === confirmation.itemId));
  }
  if (matchedIdx < 0) {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const items = turns[i]?.items || [];
      const hit = items.some((item) => (
        item?.type === 'userMessage'
        && !item.delivery
        && !String(item.id || '').startsWith('delivery:')
        && userMessageText(item).includes(commandId)
      ));
      if (hit) {
        matchedIdx = i;
        break;
      }
    }
  }
  // Legacy fallback for annotations dispatched before commandId was embedded in the prompt:
  // strictly requires the exact page title header AND every comment's `反馈：<text>` in the batch.
  if (matchedIdx < 0 && fallbackMatch?.pageTitle && Array.isArray(fallbackMatch.commentTexts) && fallbackMatch.commentTexts.length) {
    const titleMarker = `请处理页面“${fallbackMatch.pageTitle}”`;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const items = turns[i]?.items || [];
      const hit = items.some((item) => {
        if (item?.type !== 'userMessage' || item.delivery || String(item.id || '').startsWith('delivery:')) return false;
        const txt = userMessageText(item);
        return txt.includes(titleMarker) && fallbackMatch.commentTexts.every((cText) => txt.includes(`反馈：${cText}`));
      });
      if (hit) {
        matchedIdx = i;
        break;
      }
    }
  }
  if (matchedIdx < 0) return { found: false };

  const turn = turns[matchedIdx];
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const hasInProgressItem = items.some((i) => (
    i && i.type !== 'userMessage' && (i.status === 'inProgress' || i.status === 'running')
  ));

  const agentItems = items.filter((i) => i?.type === 'agentMessage' && typeof i.text === 'string' && i.text.trim());
  const finals = agentItems.filter((i) => i.phase === 'final_answer');
  let chosen;
  if (finals.length) {
    chosen = finals;
  } else {
    // On providers without `phase: 'final_answer'` (Claude/AGY/Qoder), prefer agent messages
    // emitted AFTER the last tool/action item so pre-tool commentary never pollutes the final reply.
    // Ignore `reasoning` items so extended thinking between multi-part answers never drops earlier parts.
    let lastNonMessageIdx = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const t = items[i]?.type;
      if (t && t !== 'agentMessage' && t !== 'userMessage' && t !== 'agentError' && t !== 'reasoning') {
        lastNonMessageIdx = i;
        break;
      }
    }
    const trailingAgentItems = lastNonMessageIdx >= 0
      ? items.slice(lastNonMessageIdx + 1).filter((i) => i?.type === 'agentMessage' && typeof i.text === 'string' && i.text.trim())
      : [];
    chosen = trailingAgentItems.length ? trailingAgentItems : agentItems;
  }
  const text = chosen.map((i) => i.text.trim()).join('\n\n');

  const errorItems = items.filter((i) => i?.type === 'agentError' && typeof i.text === 'string' && i.text.trim());
  const errorText = errorItems.map((i) => i.text.trim()).join('\n\n') || turnErrorText(turn?.error) || '';
  const turnStatus = String(turn?.status || '');
  const isTerminalStatus = TERMINAL_TURN_STATUSES.has(turnStatus) && !hasInProgressItem;
  const hasLaterTurn = matchedIdx < turns.length - 1;
  const isErrorTurn = ERROR_TURN_STATUSES.has(turnStatus) || (!text && Boolean(errorText));

  return {
    found: true,
    turnId: turn?.id != null ? String(turn.id) : null,
    turnStatus,
    hasInProgressItem,
    isTerminalStatus,
    hasLaterTurn,
    isErrorTurn,
    text,
    errorText,
  };
}

// Pass 1: explicit bracketed / labeled markers at column 0 (`[1]`, `批注 1：...`, `### [1]`, `**批注 1**：...`).
const EXPLICIT_HEADER_RE = /^(?:(?:#{1,4}\s*)?(?:\*\*)?(?:(?:批注|反馈|问题)\s*\[?(\d+)\]?|\[(\d+)\])(?:\*\*)?\s*(?:([.)、:：])\s*(.*)|\s+(.*)|\s*))$/u;
// Pass 2: Markdown heading numbered sections (`### 1. ...`, `## 2、...`) — ignores plain body lists `1. 2. 3.` inside sections!
const HEADING_NUMBERED_RE = /^(?:#{1,4}\s+(?:\*\*)?(\d+)(?:\*\*)?\s*(?:([.)、:：])(?:\*\*)?\s*(.*)))$/u;
// Pass 3: plain column-0 numbered headers (`1. `, `1、...`, `1) `) — zero leading spaces so sublists never match.
const NUMBERED_HEADER_RE = /^(?:(?:\*\*)?(\d+)(?:\*\*)?\s*(?:([.)、:：])(?:\*\*)?\s*(.*)))$/u;

function matchSectionsWithPattern(lines, regex, count) {
  let fenceChar = '';
  let fenceLen = 0;
  let expected = 1;
  const sections = [];
  let hasOverflowIndex = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/u.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
      } else if (fenceChar === ch && len >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;

    const match = regex.exec(line);
    if (!match) continue;
    const idx = Number(match[1] || match[2]);
    if (!Number.isInteger(idx) || idx < 1) continue;
    const rest = match.length >= 6 ? (match[4] ?? match[5] ?? '') : (match[3] ?? '');
    if (expected <= count && idx === expected) {
      sections.push({ index: idx, lineIndex: i, inlineRest: String(rest).trim() });
      expected += 1;
    } else if (expected > count && idx === count + 1) {
      hasOverflowIndex = true;
      break;
    }
  }

  if (sections.length !== count || hasOverflowIndex) return null;
  return sections;
}

/**
 * Splits a multi-comment batch reply into per-comment sections when the Agent structured its
 * answer cleanly for all items `1..count` in ascending order.
 * Prefers explicit `[1]..[N]` / `批注 1..N` markers over generic `1. .. N.` lists so numbered
 * preamble steps never hijack real `[1]..[N]` answers, ignores code fences (` ``` ` and `~~~`)
 * and indented sublists, and fails safe to `split: false` if extra contiguous items (`count + 1`)
 * exist in the same list.
 */
export function splitBatchReplyByIndex(replyText, count) {
  const full = String(replyText || '').trim();
  if (!full || !Number.isInteger(count) || count <= 1) {
    return { perItem: Array.from({ length: Math.max(1, count || 1) }, () => full), split: false };
  }

  const lines = full.split(/\r?\n/u);
  const sections = matchSectionsWithPattern(lines, EXPLICIT_HEADER_RE, count)
    || matchSectionsWithPattern(lines, HEADING_NUMBERED_RE, count)
    || matchSectionsWithPattern(lines, NUMBERED_HEADER_RE, count);

  if (!sections) {
    return { perItem: Array.from({ length: count }, () => full), split: false };
  }

  const perItem = sections.map((sec, pos) => {
    const nextStart = pos + 1 < sections.length ? sections[pos + 1].lineIndex : lines.length;
    const bodyLines = lines.slice(sec.lineIndex + 1, nextStart);
    const parts = [];
    if (sec.inlineRest) parts.push(sec.inlineRest);
    const body = bodyLines.join('\n').trim();
    if (body) parts.push(body);
    return parts.join('\n').trim() || full;
  });
  return { perItem, split: true };
}

export function isEntryAwaitingReply(entry, resolved = false) {
  if (!entry || resolved || !entry.delivery?.commandId) return false;
  const dStatus = entry.delivery.status;
  if (!['accepted', 'unknown', 'dispatching'].includes(dStatus)) return false;
  const rStatus = entry.reply?.status;
  return !rStatus || rStatus === 'running';
}

export function isCommentAwaitingReply(comment) {
  if (!comment || comment.resolved) return false;
  if (isEntryAwaitingReply(comment, false)) return true;
  return Array.isArray(comment.followUps) && comment.followUps.some((fu) => isEntryAwaitingReply(fu, false));
}

function targetKey(target) {
  return `${target?.provider || ''}:${target?.threadId || ''}`;
}

function trackingKey(pageId, commandId) {
  return `${pageId}::${commandId}`;
}

/**
 * Tracks dispatched Page annotation deliveries and automatically writes the Agent's reply
 * (and page-update status) back onto each annotation in `pageStore` once the turn settles.
 * Polls ONLY while at least one delivery is active (zero idle overhead).
 */
export function createPageFeedbackTracker({
  store,
  listSessions,
  openThread,
  isSessionBusy = () => false,
  now = () => Date.now(),
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  slowPollIntervalMs = DEFAULT_SLOW_POLL_INTERVAL_MS,
  postSendGraceMs = POST_SEND_GRACE_MS,
  maxTrackMs = DEFAULT_MAX_TRACK_MS,
  syncRecoveryWindowMs = DEFAULT_SYNC_RECOVERY_WINDOW_MS,
  maxReplyChars = MAX_FEEDBACK_REPLY_CHARS,
  schedule = setTimeout,
  cancel = clearTimeout,
} = {}) {
  const tracked = new Map();
  const keyLocks = new Map();
  let timer = null;
  let polling = false;
  let stopped = false;

  function withEntryLock(key, fn) {
    const prev = keyLocks.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(() => {}, () => {}).finally(() => {
      if (keyLocks.get(key) === tail) keyLocks.delete(key);
    });
    keyLocks.set(key, tail);
    return run;
  }

  function clearTimer() {
    if (timer) {
      cancel(timer);
      timer = null;
    }
  }

  function nextDelayMs() {
    const t = now();
    let anyFresh = false;
    for (const entry of tracked.values()) {
      if (t - entry.deliveryAtMs < FAST_POLL_WINDOW_MS) {
        anyFresh = true;
        break;
      }
    }
    return anyFresh ? pollIntervalMs : slowPollIntervalMs;
  }

  function wake() {
    if (stopped || !tracked.size || timer) return;
    timer = schedule(() => {
      timer = null;
      void tick().catch(() => {}).finally(() => {
        if (!stopped && tracked.size) wake();
      });
    }, nextDelayMs());
    timer?.unref?.();
  }

  function track(pageId, delivery, target, { fallbackMatch = null } = {}) {
    if (stopped || !pageId || !delivery?.commandId || !target?.provider || !target?.threadId || !target?.tmuxSession) {
      return false;
    }
    const key = trackingKey(pageId, delivery.commandId);
    const parsedAt = Date.parse(delivery.at || '');
    const deliveryAtMs = Number.isFinite(parsedAt) ? parsedAt : now();
    const trackUntilMs = Math.max(deliveryAtMs, now()) + maxTrackMs;
    if (!tracked.has(key)) {
      tracked.set(key, {
        pageId,
        commandId: delivery.commandId,
        target: {
          tmuxSession: target.tmuxSession,
          provider: target.provider,
          threadId: target.threadId,
        },
        deliveryAtMs,
        trackUntilMs,
        emptyTerminalPolls: 0,
        missedSessionPolls: 0,
        ...(fallbackMatch ? { fallbackMatch } : {}),
      });
    } else {
      const existing = tracked.get(key);
      existing.trackUntilMs = Math.max(existing.trackUntilMs || 0, trackUntilMs);
      existing.missedSessionPolls = 0;
    }
    wake();
    return true;
  }

  function untrack(pageId, commandId) {
    if (!pageId || !commandId) return false;
    const removed = tracked.delete(trackingKey(pageId, commandId));
    if (!tracked.size) clearTimer();
    return removed;
  }

  function findMatchingSession(sessions, target) {
    // Prefer exact tmuxSession + provider + threadId match; fall back to provider + threadId
    // so renaming a tmux session never strands an in-flight annotation reply.
    const exact = sessions.find((s) => (
      s.name === target.tmuxSession
      && s.agent?.kind === target.provider
      && s.agent?.id === target.threadId
    ));
    if (exact) return exact;
    return sessions.find((s) => (
      s.agent?.kind === target.provider
      && s.agent?.id === target.threadId
    )) || null;
  }

  async function applyThreadResult(entry, session, thread, { requireTracked = false, allowRetryTerminal = false } = {}) {
    const key = trackingKey(entry.pageId, entry.commandId);
    return withEntryLock(key, async () => {
      if (stopped) return { updated: false, settled: true };
      if (requireTracked && !tracked.has(key)) return { updated: false, settled: true };
      const liveEntry = tracked.get(key) || entry;
      liveEntry.missedSessionPolls = 0;

      const extracted = extractFeedbackReplyFromThread(thread, liveEntry.commandId, {
        fallbackMatch: liveEntry.fallbackMatch || null,
      });
      const busy = session ? Boolean(isSessionBusy(session)) : false;
      const nowMs = now();
      const timestamp = new Date(nowMs).toISOString();
      const expired = !allowRetryTerminal && nowMs >= (liveEntry.trackUntilMs ?? (liveEntry.deliveryAtMs + maxTrackMs));

      if (!extracted.found) {
        if (expired) {
          try {
            const res = await store.recordCommentReplies(liveEntry.pageId, liveEntry.commandId, {
              status: 'timeout',
              text: '',
              error: '等待回复超时，可点击“刷新回复”或前往来源会话查看',
              at: timestamp,
              maxReplyChars,
            });
            tracked.delete(key);
            return { updated: res.updated > 0, settled: true };
          } catch (err) {
            if (err?.status === 404) {
              tracked.delete(key);
              return { updated: false, settled: true };
            }
            throw err;
          }
        }
        return { updated: false, settled: false };
      }

      const withinGrace = !extracted.hasLaterTurn
        && !extracted.isErrorTurn
        && !busy
        && postSendGraceMs > 0
        && (nowMs - liveEntry.deliveryAtMs) < postSendGraceMs;
      const settled = extracted.hasLaterTurn || (extracted.isTerminalStatus && !busy && !withinGrace);

      if (!settled) {
        if (expired) {
          try {
            const res = await store.recordCommentReplies(liveEntry.pageId, liveEntry.commandId, {
              status: 'timeout',
              text: extracted.text,
              error: '等待 Agent 完成超时，可点击“刷新回复”或前往来源会话查看',
              turnId: extracted.turnId,
              at: timestamp,
              confirmDelivery: true,
              maxReplyChars,
            });
            tracked.delete(key);
            return { updated: res.updated > 0, settled: true };
          } catch (err) {
            if (err?.status === 404) {
              tracked.delete(key);
              return { updated: false, settled: true };
            }
            throw err;
          }
        }
        try {
          const res = await store.recordCommentReplies(liveEntry.pageId, liveEntry.commandId, {
            status: 'running',
            text: extracted.text,
            turnId: extracted.turnId,
            at: timestamp,
            confirmDelivery: true,
            allowRetryTerminal,
            maxReplyChars,
          });
          if (res.allSettled) {
            tracked.delete(key);
            return { updated: res.updated > 0, settled: true };
          }
          return { updated: res.updated > 0, settled: false };
        } catch (err) {
          if (err?.status === 404) {
            tracked.delete(key);
            return { updated: false, settled: true };
          }
          throw err;
        }
      }

      // Wait up to 2 poll cycles if turn just flipped completed before text flushed to transcript.
      if (!extracted.isErrorTurn && !extracted.text && !extracted.hasLaterTurn && liveEntry.emptyTerminalPolls < 2) {
        liveEntry.emptyTerminalPolls += 1;
        return { updated: false, settled: false };
      }

      const finalStatus = extracted.isErrorTurn ? 'error' : 'completed';
      try {
        const res = await store.recordCommentReplies(liveEntry.pageId, liveEntry.commandId, {
          status: finalStatus,
          text: extracted.text,
          error: extracted.isErrorTurn ? (extracted.errorText || 'Agent 执行出错或已中断，请查看原会话') : '',
          turnId: extracted.turnId,
          at: timestamp,
          confirmDelivery: true,
          allowRetryTerminal,
          splitBatch: true,
          maxReplyChars,
        });
        tracked.delete(key);
        return { updated: res.updated > 0, settled: true };
      } catch (err) {
        if (err?.status === 404) {
          tracked.delete(key);
          return { updated: false, settled: true };
        }
        throw err;
      }
    });
  }

  async function processEntries(entries, { isSync = false } = {}) {
    if (!entries.length) return { updated: 0, pending: tracked.size };
    let sessions = [];
    try {
      sessions = (await listSessions?.()) || [];
    } catch {
      return { updated: 0, pending: tracked.size };
    }

    const byTarget = new Map();
    for (const entry of entries) {
      const tKey = targetKey(entry.target);
      const list = byTarget.get(tKey) || [];
      list.push(entry);
      byTarget.set(tKey, list);
    }

    let updated = 0;
    for (const group of byTarget.values()) {
      const { target } = group[0];
      const live = findMatchingSession(sessions, target);
      if (!live) {
        const ts = new Date(now()).toISOString();
        for (const entry of group) {
          const key = trackingKey(entry.pageId, entry.commandId);
          await withEntryLock(key, async () => {
            if (stopped || (!isSync && !tracked.has(key))) return;
            const liveEntry = tracked.get(key) || entry;
            liveEntry.missedSessionPolls = (liveEntry.missedSessionPolls || 0) + 1;
            const shouldMarkGone = isSync || liveEntry.missedSessionPolls >= MAX_MISSED_SESSION_POLLS;
            if (!shouldMarkGone) return;
            try {
              const res = await store.recordCommentReplies(liveEntry.pageId, liveEntry.commandId, {
                status: 'session_gone',
                text: '',
                error: '来源会话已关闭或身份已切换，无法自动拉取回复',
                at: ts,
                maxReplyChars,
              });
              tracked.delete(key);
              if (res.updated > 0) updated += res.updated;
            } catch (err) {
              if (err?.status === 404) tracked.delete(key);
              else throw err;
            }
          });
        }
        continue;
      }

      let thread = null;
      try {
        const opened = await openThread(target.provider, target.threadId, {
          readOnly: true,
          turnLimit: isSync ? 40 : 20,
          deferCompactionRestore: !isSync,
          ...(isSync ? { waitForReady: true } : {}),
        });
        thread = opened?.thread || null;
      } catch {
        // Transient backend read failure; keep tracked until next tick or trackUntilMs.
        for (const entry of group) {
          const key = trackingKey(entry.pageId, entry.commandId);
          if (!isSync) {
            await withEntryLock(key, async () => {
              if (stopped || !tracked.has(key)) return;
              const liveEntry = tracked.get(key);
              if (now() < (liveEntry.trackUntilMs ?? (liveEntry.deliveryAtMs + maxTrackMs))) return;
              await store.recordCommentReplies(liveEntry.pageId, liveEntry.commandId, {
                status: 'timeout',
                text: '',
                error: '读取来源会话回复超时，请前往原会话查看',
                at: new Date(now()).toISOString(),
                maxReplyChars,
              }).then(() => { tracked.delete(key); }).catch((err) => {
                if (err?.status === 404) tracked.delete(key);
              });
            });
          }
        }
        continue;
      }

      if (!thread || thread.historyLoading || thread.historyError) continue;
      for (const entry of group) {
        const res = await applyThreadResult(entry, live, thread, {
          requireTracked: !isSync,
          allowRetryTerminal: isSync,
        });
        if (res.updated) updated += 1;
      }
    }

    return { updated, pending: tracked.size };
  }

  async function tick() {
    if (stopped || polling || !tracked.size) return { updated: 0, pending: tracked.size };
    polling = true;
    try {
      return await processEntries([...tracked.values()], { isSync: false });
    } finally {
      polling = false;
    }
  }

  async function observeThread(session, thread) {
    if (stopped || !tracked.size || !session?.agent?.id || !session?.agent?.kind || !thread) return;
    if (thread.id && thread.id !== session.agent.id) return;
    if (thread.historyLoading || thread.historyError) return;
    const matches = [...tracked.values()].filter((entry) => (
      entry.target.provider === session.agent.kind
      && entry.target.threadId === session.agent.id
    ));
    for (const entry of matches) {
      await applyThreadResult(entry, session, thread, { requireTracked: true }).catch(() => {});
    }
  }

  async function syncPage(pageId, { includeTimedOut = true } = {}) {
    const page = await store.get(pageId);
    const comments = Array.isArray(page.comments) ? page.comments : [];
    const seen = new Map();
    const cutoff = now() - syncRecoveryWindowMs;

    const collectSyncEntry = (item, parentComment, isFollowUp = false) => {
      if (!item?.delivery?.commandId) return;
      const itemTarget = item.target || parentComment?.target;
      if (!itemTarget?.threadId) return;
      const rStatus = item.reply?.status;
      const retryable = !rStatus || rStatus === 'running'
        || (includeTimedOut && (rStatus === 'timeout' || rStatus === 'error' || rStatus === 'session_gone'));
      if (!retryable) return;
      const deliveryAtMs = Date.parse(item.delivery.at || '') || 0;
      if (deliveryAtMs && deliveryAtMs < cutoff) return;
      if (!seen.has(item.delivery.commandId)) {
        const batchComments = !isFollowUp
          ? comments
            .filter((c2) => c2?.delivery?.commandId === item.delivery.commandId && typeof c2.text === 'string' && c2.text.trim())
            .map((c2) => c2.text.trim())
          : [];
        seen.set(item.delivery.commandId, {
          pageId,
          commandId: item.delivery.commandId,
          target: {
            tmuxSession: itemTarget.tmuxSession,
            provider: itemTarget.provider,
            threadId: itemTarget.threadId,
          },
          deliveryAtMs: deliveryAtMs || now(),
          trackUntilMs: now() + maxTrackMs,
          emptyTerminalPolls: 0,
          missedSessionPolls: 0,
          fallbackMatch: !isFollowUp && !item.delivery.batchSize && page.title && batchComments.length
            ? { pageTitle: page.title, commentTexts: batchComments }
            : null,
        });
      }
    };

    for (const c of comments) {
      if (c.resolved) continue;
      collectSyncEntry(c, c, false);
      for (const fu of (c.followUps || [])) {
        collectSyncEntry(fu, c, true);
      }
    }

    const entries = [...seen.values()];
    if (!entries.length) {
      return { synced: 0, pending: 0, page };
    }
    const { updated } = await processEntries(entries, { isSync: true });
    const fresh = await store.get(pageId);
    // Keep any still-running entries (within recovery window) actively tracked.
    let pending = 0;
    const retrackIfAwaiting = (item, parentComment) => {
      if (!isEntryAwaitingReply(item, parentComment.resolved)) return;
      const deliveryAtMs = Date.parse(item.delivery?.at || '') || 0;
      if (deliveryAtMs && deliveryAtMs < cutoff) return;
      pending += 1;
      track(pageId, item.delivery, item.target || parentComment.target);
    };
    for (const c of fresh.comments || []) {
      retrackIfAwaiting(c, c);
      for (const fu of (c.followUps || [])) {
        retrackIfAwaiting(fu, c);
      }
    }
    return { synced: updated, pending, page: fresh };
  }

  async function onCommentResolved(pageId, comment) {
    if (!pageId || !comment) return;
    const commandIds = new Set();
    if (comment.delivery?.commandId) commandIds.add(comment.delivery.commandId);
    for (const fu of (comment.followUps || [])) {
      if (fu?.delivery?.commandId) commandIds.add(fu.delivery.commandId);
    }
    const activeIds = [...commandIds].filter((cmdId) => tracked.has(trackingKey(pageId, cmdId)));
    if (!activeIds.length) return;
    try {
      const page = await store.get(pageId);
      for (const cmdId of activeIds) {
        const stillOpen = (page.comments || []).some((c) => !c.resolved && (
          c?.delivery?.commandId === cmdId
          || (c?.followUps || []).some((fu) => fu?.delivery?.commandId === cmdId)
        ));
        if (!stillOpen) untrack(pageId, cmdId);
      }
    } catch (err) {
      if (err?.status === 404) {
        for (const cmdId of activeIds) untrack(pageId, cmdId);
      }
    }
  }

  async function recover() {
    if (stopped) return 0;
    let recovered = 0;
    const pages = await store.list().catch(() => []);
    const cutoff = now() - maxTrackMs;
    for (const summary of pages) {
      let page;
      try { page = await store.get(summary.id); } catch { continue; }
      for (const c of page.comments || []) {
        if (c.resolved) continue;
        if (isEntryAwaitingReply(c, false)) {
          const deliveryAtMs = Date.parse(c.delivery.at || '') || 0;
          if (!deliveryAtMs || deliveryAtMs >= cutoff) {
            if (track(page.id, c.delivery, c.target)) recovered += 1;
          }
        }
        for (const fu of (c.followUps || [])) {
          if (!isEntryAwaitingReply(fu, false)) continue;
          const deliveryAtMs = Date.parse(fu.delivery.at || '') || 0;
          if (!deliveryAtMs || deliveryAtMs >= cutoff) {
            if (track(page.id, fu.delivery, fu.target || c.target)) recovered += 1;
          }
        }
      }
    }
    return recovered;
  }

  function stop() {
    stopped = true;
    clearTimer();
    tracked.clear();
  }

  return {
    track,
    untrack,
    onCommentResolved,
    tick,
    observeThread,
    syncPage,
    recover,
    stop,
    activeCount: () => tracked.size,
  };
}
