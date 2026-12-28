import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { sessionExecutionState } from '../public/execution-status.js';

const identity = s => JSON.stringify([s.createdAt, s.agent?.kind, s.agent?.id]);
const isPendingIdentity = (recordIdentity, session) => Boolean(
  session?.agent?.kind && session?.agent?.id
  && recordIdentity === JSON.stringify([session.createdAt, session.agent.kind, null]),
);
const sameSession = (value, session) => {
  try { const [created, provider] = JSON.parse(value.identity); return created === (session.createdAt ?? null) && provider === (session.agent?.kind ?? null); }
  catch { return false; }
};
function progressRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('任务进度需要对象');
  const result = {};
  for (const key of ['goal', 'verified', 'current', 'next', 'needsUser', 'constraints']) {
    if (value[key] == null) continue;
    if (typeof value[key] !== 'string' || value[key].length > 4000) throw new TypeError('进度字段需为不超过4000字的文本');
    result[key] = value[key].trim();
  }
  if (result.needsUser && value.sourceTurnId != null) {
    if (typeof value.sourceTurnId !== 'string' || !value.sourceTurnId.trim() || value.sourceTurnId.length > 256) {
      throw new TypeError('来源轮次需要不超过256字的有效ID');
    }
    result.sourceTurnId = value.sourceTurnId.trim();
  }
  if (value.evidence != null) {
    if (!Array.isArray(value.evidence) || value.evidence.length > 30) throw new TypeError('成果链接格式无效');
    result.evidence = value.evidence.map(item => {
      if (typeof item?.label !== 'string' || !item.label.trim() || item.label.length > 200
        || typeof item.url !== 'string' || item.url.length > 2000 || !/^(?:https:\/\/|\/pages\/|\/blackboards\/)/u.test(item.url)
        || /[\s\\]/u.test(item.url)) throw new TypeError('成果链接仅支持HTTPS或本站发布页');
      let cleanUrl = item.url;
      if (cleanUrl.startsWith('https://')) {
        try {
          const parsed = new URL(cleanUrl);
          const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
          const isLocal = host === 'localhost' || host === '::1'
            || /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[0-1])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/u.test(host)
            || /\.(?:local|lan|internal|home\.arpa)$/u.test(host)
            || /^\/pages\/source-[a-f0-9]{16,}(?:\/|$)/u.test(parsed.pathname);
          if (isLocal && /^\/(?:pages|blackboards)\/[a-zA-Z0-9._-]+(?:\/|$)/u.test(parsed.pathname)) {
            cleanUrl = `${parsed.pathname}${parsed.search}${parsed.hash}`;
          }
        } catch {}
      }
      return { label: item.label.trim(), url: cleanUrl, ...(typeof item.version === 'string' ? { version: item.version.slice(0, 256) } : {}) };
    });
  }
  return result;
}
const MAX_ARCHIVES_PER_SESSION = 5;
const MAX_INACTIVE_SESSIONS = 200;
const INACTIVE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function trimArchives(list) {
  if (!Array.isArray(list) || list.length <= MAX_ARCHIVES_PER_SESSION) return Array.isArray(list) ? list : [];
  return list.slice(-MAX_ARCHIVES_PER_SESSION);
}

function recordTimestampMs(value) {
  const iso = value?.updatedAt || value?.attention?.at || '';
  const parsed = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function isEmptyStub(value) {
  return Boolean(value && !value.text && !value.updatedAt && !value.progress && !value.attention && !(value.archives?.length));
}

function pruneInactiveEntries(stateObj, activeNames, now) {
  let changed = false;
  const inactive = [];
  for (const [name, value] of Object.entries(stateObj)) {
    if (Array.isArray(value?.archives) && value.archives.length > MAX_ARCHIVES_PER_SESSION) {
      value.archives = trimArchives(value.archives);
      changed = true;
    }
    if (activeNames.has(name)) continue;
    if (isEmptyStub(value)) {
      delete stateObj[name];
      changed = true;
      continue;
    }
    const ts = recordTimestampMs(value);
    if (ts > 0 && now - ts > INACTIVE_SESSION_TTL_MS && !value?.attention) {
      delete stateObj[name];
      changed = true;
      continue;
    }
    inactive.push([name, ts]);
  }
  if (inactive.length > MAX_INACTIVE_SESSIONS) {
    inactive.sort((a, b) => a[1] - b[1]);
    const excess = inactive.length - MAX_INACTIVE_SESSIONS;
    for (let i = 0; i < excess; i += 1) {
      delete stateObj[inactive[i][0]];
      changed = true;
    }
  }
  return changed;
}

export async function createCheckpoints(file, { now = Date.now } = {}) {
  let state = {};
  try { state = JSON.parse(await fs.readFile(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  let queue = Promise.resolve();
  let pendingChanges = 0;
  function change(update, { shouldRun = null } = {}) {
    if (shouldRun && pendingChanges === 0 && !shouldRun()) return Promise.resolve();
    pendingChanges += 1;
    const pending = queue.catch(() => {}).then(async () => {
      if (shouldRun && !shouldRun()) return;
      const next = structuredClone(state);
      update(next);
      if (JSON.stringify(next) === JSON.stringify(state)) return;
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      try { await fs.writeFile(temporary, JSON.stringify(next), { mode: 0o600 }); await fs.rename(temporary, file); state = next; }
      finally { await fs.rm(temporary, { force: true }); }
    }).finally(() => {
      pendingChanges -= 1;
    });
    queue = pending; return pending;
  }
  function entry(next, session, replace = false) {
    const previous = next[session.name], id = identity(session);
    if (previous && !replace && sameSession(previous, session) && isPendingIdentity(previous.identity, session)) {
      previous.identity = id;
      if (Array.isArray(previous.archives)) previous.archives = trimArchives(previous.archives);
      return previous;
    }
    if (!previous || !sameSession(previous, session) || replace) {
      const archives = trimArchives(previous
        ? [...(previous.archives || []), Object.fromEntries(Object.entries(previous).filter(([key]) => key !== 'archives'))]
        : []);
      Object.defineProperty(next, session.name, { enumerable: true, writable: true, configurable: true,
        value: { identity: id, text: '', updatedAt: null, attention: null, taskId: crypto.randomUUID(), archives, ...(previous?.identity === id && previous.failedTurn ? { failedTurn: previous.failedTurn } : {}) } });
    } else if (Array.isArray(previous.archives) && previous.archives.length > MAX_ARCHIVES_PER_SESSION) {
      previous.archives = trimArchives(previous.archives);
    }
    return next[session.name];
  }
  const notice = kind => ({ id: crypto.randomUUID(), kind, at: new Date(now()).toISOString() });
  function needsObserveUpdate(sessions) {
    const currentNow = now();
    const activeNames = new Set();
    for (const session of sessions) {
      activeNames.add(session.name);
      const item = state[session.name];
      if (!item || !sameSession(item, session)) return true;
      if (isPendingIdentity(item.identity, session)) return true;
      if (Array.isArray(item.archives) && item.archives.length > MAX_ARCHIVES_PER_SESSION) return true;
      const status = sessionExecutionState(session);
      const question = session.agent?.question?.id || session.pendingApprovalId;
      const questionStr = question ? String(question) : null;
      if (item.status !== status || item.question !== questionStr) return true;
      if (!question) {
        if (['working', 'background'].includes(status) && !item.progress?.needsUser && item.attention?.kind !== 'review') {
          if (item.attention !== null) return true;
        } else if (item.attention?.kind === 'question') {
          return true;
        }
      }
    }
    if (activeNames.size > 0) {
      let inactiveCount = 0;
      for (const [name, value] of Object.entries(state)) {
        if (Array.isArray(value?.archives) && value.archives.length > MAX_ARCHIVES_PER_SESSION) return true;
        if (activeNames.has(name)) continue;
        if (isEmptyStub(value)) return true;
        const ts = recordTimestampMs(value);
        if (ts > 0 && currentNow - ts > INACTIVE_SESSION_TTL_MS && !value?.attention) return true;
        inactiveCount += 1;
      }
      if (inactiveCount > MAX_INACTIVE_SESSIONS) return true;
    }
    return false;
  }
  return {
    get(session) {
      const value = state[session.name]; if (!value || !sameSession(value, session)) return null;
      const { archives, ...record } = structuredClone(value);
      const adopted = isPendingIdentity(record.identity, session);
      const stale = !adopted && record.identity !== identity(session);
      return { ...record, ...(adopted ? { identity: identity(session) } : {}), stale, ...(stale ? { attention: null } : {}) };
    },
    set(session, value) {
      if (typeof value?.text !== 'string' || value.text.length > 1000) throw new TypeError('进度需要不超过1000字的文本');
      const progress = value.progress == null ? undefined : progressRecord(value.progress);
      return change(next => {
        const prior = next[session.name];
        const pendingAdopt = prior && isPendingIdentity(prior.identity, session);
        const item = entry(next, session, value.newTask === true || (prior && !pendingAdopt && prior.identity !== identity(session)));
        if (progress) item.progress = progress;
        item.text = value.text.trim(); item.updatedAt = new Date(now()).toISOString();
        if (value.attention === true || item.progress?.needsUser) item.attention = notice('review');
        else if (item.attention?.kind === 'review') item.attention = null;
      });
    },
    observeTurn(session, turn) {
      if (!turn?.id) return Promise.resolve();
      const isFailure = Boolean(turn.error || ['failed', 'errored'].includes(turn.status));
      const shouldRun = () => {
        const existing = state[session.name];
        if (!existing || !sameSession(existing, session) || isPendingIdentity(existing.identity, session)) return true;
        if (Array.isArray(existing.archives) && existing.archives.length > MAX_ARCHIVES_PER_SESSION) return true;
        return isFailure && existing.failedTurn !== turn.id;
      };
      return change(next => {
        const item = entry(next, session);
        if (isFailure) {
          if (item.failedTurn !== turn.id) item.attention = notice('failed');
          item.failedTurn = turn.id;
        }
      }, { shouldRun });
    },
    ack(session, id) { return change(next => {
      const item = entry(next, session);
      if (item.attention?.id === id && item.attention.kind !== 'question') item.attention = null;
    }); },
    rename(oldName, newName, session = null) {
      if (!oldName || !newName || oldName === newName) return Promise.resolve();
      return change(next => {
        if (!Object.hasOwn(next, oldName)) return;
        const moving = next[oldName];
        if (session && !sameSession(moving, session)) return;
        if (Object.hasOwn(next, newName)) {
          const existing = next[newName];
          if (existing && existing.identity !== moving.identity) {
            const archivedExisting = Object.fromEntries(Object.entries(existing).filter(([key]) => key !== 'archives'));
            moving.archives = trimArchives([...(moving.archives || []), ...(existing.archives || []), archivedExisting]);
          }
        }
        moving.archives = trimArchives(moving.archives);
        next[newName] = moving;
        delete next[oldName];
      });
    },
    observe(sessions) {
      return change(next => {
        const activeNames = new Set();
        for (const session of sessions) {
          activeNames.add(session.name);
          const item = entry(next, session), status = sessionExecutionState(session);
          const question = session.agent?.question?.id || session.pendingApprovalId;
          if (question) {
            if (item.question !== String(question)) item.attention = notice('question');
          } else if (['working', 'background'].includes(status) && !item.progress?.needsUser && item.attention?.kind !== 'review') item.attention = null;

          else if (item.attention?.kind === 'question') item.attention = null;
          item.question = question ? String(question) : null;
          item.status = status;
        }
        if (activeNames.size > 0) pruneInactiveEntries(next, activeNames, now());
      }, { shouldRun: () => needsObserveUpdate(sessions) });
    },
  };
}
