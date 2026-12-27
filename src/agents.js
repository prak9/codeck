import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { detectAgentKindFromCommandLine } from './provider-registry.js';

const exec = promisify(execFile);
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const AGENT_SESSION_ENV = new Set(['CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'QODER_SESSION_ID']);
const CODEX_HISTORY_READ_LIMIT = 2 * 1024 * 1024;
const CODEX_METADATA_READ_LIMIT = 64 * 1024;
const CODEX_METADATA_CACHE_LIMIT = 256;
const QODER_TRANSCRIPT_READ_LIMIT = 128 * 1024;
const AGENT_IDENTITY_CACHE_TTL_MS = 5_000;
const DETACHED_PROCESS_CACHE_TTL_MS = 5_000;
const CLAUDE_TRANSCRIPT_MISS_TTL_MS = 5_000;
let codexCache = { expires: 0, names: new Map(), starts: [], writers: [], history: [], historySignature: '', cwds: new Map(), previews: new Map() };
const codexPaneSessions = new Map();
const codexRolloutMetadata = new Map();
const claudeTranscriptIndexes = new Map();
const qoderTranscriptIndexes = new Map();
const codexRolloutFileIndexes = new Map();
const codexHistoryIndexes = new WeakMap();
let clockTicksPromise;

// A cold scan populates every cache entry at once. Spread only their first safety
// audit across the normal TTL; later audits keep the full TTL from their last check.
function initialAuditDelay(key, ttlMs) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 1) return Math.max(0, ttlMs || 0);
  const ttl = Math.floor(ttlMs);
  const floor = Math.min(1_000, ttl - 1);
  let hash = 2_166_136_261;
  for (const character of String(key)) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16_777_619);
  }
  return floor + 1 + (hash >>> 0) % (ttl - floor);
}

function initialAuditDelayByIndex(index, count, ttlMs) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 1) return Math.max(0, ttlMs || 0);
  const ttl = Math.floor(ttlMs);
  const floor = Math.min(1_000, ttl - 1);
  return floor + Math.ceil((ttl - floor) * (index + 1) / Math.max(1, count));
}

export function parseCodexSessionIndex(content) {
  const names = new Map();
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (item.id && item.thread_name) names.set(item.id, item.thread_name);
    } catch { /* Ignore a partially written final line. */ }
  }
  return names;
}

export function parseCodexPreview(content) {
  for (const line of String(content).split('\n')) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      const payload = item?.type === 'response_item' ? item.payload : null;
      if (payload?.type !== 'message' || payload.role !== 'user' || !Array.isArray(payload.content)) continue;
      const text = payload.content.map((part) => typeof part?.text === 'string' ? part.text : '').join('').trim();
      if (!text || text.startsWith('# AGENTS.md instructions') || /^<environment_context>[\s\S]*<\/environment_context>$/.test(text)) continue;
      return text.split('\n').find((value) => value.trim())?.trim().slice(0, 160) || null;
    } catch { /* Ignore a partially written line. */ }
  }
  return null;
}

export function parseRolloutFilename(filename) {
  const match = filename.match(new RegExp(`rollout-(\\d{4}-\\d{2}-\\d{2}T\\d{2})-(\\d{2})-(\\d{2})-(${UUID})\\.jsonl$`));
  if (!match) return null;
  return { id: match[4], startedAt: new Date(`${match[1]}:${match[2]}:${match[3]}`).getTime() };
}

export function parseProcessList(output, now = Date.now()) {
  return output.trim().split('\n').flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), startedAt: now - Number(match[3]) * 1000, command: match[4] }] : [];
  });
}

// Exported so a regression test can assert the shape: one -o per field, never a single
// comma-joined header.
export const PS_ARGUMENTS = ['-eo', 'pid=', '-o', 'ppid=', '-o', 'etimes=', '-o', 'args='];

let warnedProcessListUnparsed = false;

function warnProcessListUnparsed() {
  if (warnedProcessListUnparsed) return;
  warnedProcessListUnparsed = true;
  console.warn('codeck: ps returned rows this build cannot parse; agent detection is disabled and sessions fall back to their foreground command');
}

export function agentKindFromCommand(command) {
  return detectAgentKindFromCommandLine(command);
}

export function parseResumedSessionId(command) {
  return command.match(new RegExp(`(?:--resume(?:=|\\s+)|-r\\s+|--session-id(?:=|\\s+))(${UUID})`, 'i'))?.[1] || null;
}

export function isQoderResumeCommand(command) {
  return /(?:^|\s)(?:--resume(?=$|[\s=])|-r(?=$|\s)|--continue(?=$|\s))/i.test(command);
}

export function parseRuntimeSessionRegistry(content) {
  try {
    const item = JSON.parse(content);
    if (!new RegExp(`^${UUID}$`, 'i').test(item?.sessionId)) return null;
    return {
      id: item.sessionId,
      cwd: typeof item.cwd === 'string' && item.cwd ? item.cwd : null,
    };
  } catch { return null; }
}

export function parseCodexRename(output) {
  const matches = [...output.matchAll(new RegExp(`Session renamed to (.+?)\\. To resume this session[\\s\\S]*?\\((${UUID})\\)`, 'g'))];
  return matches.length ? { name: matches.at(-1)[1].trim(), id: matches.at(-1)[2] } : null;
}

export function parseCodexHistory(content) {
  const sessionId = new RegExp(`^${UUID}$`, 'i');
  return String(content).split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const item = JSON.parse(line);
      const timestamp = Number(item?.ts) * 1000;
      if (!sessionId.test(item?.session_id || '') || !Number.isFinite(timestamp) || typeof item?.text !== 'string' || !item.text.trim()) return [];
      return [{ id: item.session_id, timestamp, text: item.text }];
    } catch { return []; }
  });
}

function stripCodexAnsi(value) {
  return String(value).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function compactCodexText(value) {
  return stripCodexAnsi(value).replace(/\s+/gu, '');
}

function codexPromptBlocks(output) {
  const lines = stripCodexAnsi(output).split('\n');
  const prompts = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^›(?:\s(.*)|$)/u);
    if (!match) continue;
    // Local command screens and their numbered cursor rows are not user turns.
    // Opening a model/skills menu must not invalidate the owning conversation.
    if (/^\s*(?:\d+\.\s|\/(?:model|skills|usage|status)(?:\s|$))/u.test(match[1] || '')) continue;
    const parts = [match[1] || ''];
    let cursor = index + 1;
    while (cursor < lines.length) {
      const continuation = lines[cursor].match(/^ {2,}(\S.*)$/u);
      if (!continuation) break;
      parts.push(continuation[1]);
      cursor += 1;
    }
    // The last › block can be the editable composer, including a draft whose
    // text already exists in another thread. Footer layout is not stable (narrow
    // panes truncate it). Require a later conversation marker before using it
    // as identity evidence; an unanswered send keeps the previous binding.
    if (!lines.slice(cursor).some(line => /^(?:[•■](?:\s|$)|›(?:\s|$))/u.test(line))) continue;
    let next = cursor;
    while (next < lines.length && !lines[next].trim()) next += 1;
    if (/^\s*(?:gpt-[\w.-]+|o\d[\w.-]*|codex[\w.-]*)\b.*\s·\s(?:~(?:\/|$)|\/)/i.test(lines[next] || '')) continue;
    const text = compactCodexText(parts.join('\n'));
    if (text) prompts.push({ position: index, text });
  }
  return prompts;
}

function latestCodexPrompt(output) {
  return codexPromptBlocks(output).at(-1)?.text || null;
}

function codexHistoryIndex(history) {
  if (!Array.isArray(history)) return { exact: new Map(), prefixes: new Map() };
  const cached = codexHistoryIndexes.get(history);
  if (cached) return cached;
  const index = { exact: new Map(), prefixes: new Map() };
  for (const item of history) {
    const value = compactCodexText(item?.text);
    if (!value || !item?.id) continue;
    const target = value.length > 320 ? index.prefixes : index.exact;
    const key = value.length > 320 ? value.slice(0, 320) : value;
    const ids = target.get(key) || new Set();
    ids.add(item.id);
    target.set(key, ids);
  }
  codexHistoryIndexes.set(history, index);
  return index;
}

function matchCodexHistorySession(output, history, acceptId = () => true) {
  // Scrollback can cross /new, /resume and fork boundaries. Older prompts
  // cannot narrow the identity of the latest submitted conversation.
  const prompt = codexPromptBlocks(output).at(-1);
  const candidates = new Set();
  // Codex replaces submitted messages with ellipsized summaries while working.
  // Missing text is not contradictory evidence and cannot narrow candidates.
  if (!prompt || prompt.text.endsWith('…')) return { id: null, matched: false, observed: false, candidates };
  const historyIndex = codexHistoryIndex(history);
  const ids = new Set(historyIndex.exact.get(prompt.text) || []);
  if (prompt.text.length >= 320) {
    for (const id of historyIndex.prefixes.get(prompt.text.slice(0, 320)) || []) ids.add(id);
  }
  for (const id of ids) if (acceptId(id)) candidates.add(id);
  return { id: candidates.size === 1 ? candidates.values().next().value : null,
    matched: ids.size > 0, observed: true, candidates };
}

export function findCodexHistorySessionId(output, history, acceptId = () => true) {
  return matchCodexHistorySession(output, history, acceptId).id;
}

function walkFiles(root, accept, results = []) {
  if (!fs.existsSync(root)) return results;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) walkFiles(target, accept, results);
    else if (accept(entry.name)) results.push(target);
  }
  return results;
}

function readTextTail(file, limit) {
  const descriptor = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(descriptor).size;
    const length = Math.min(size, limit);
    const buffer = Buffer.alloc(length);
    fs.readSync(descriptor, buffer, 0, length, size - length);
    const content = buffer.toString('utf8');
    if (length === size) return content;
    const firstNewline = content.indexOf('\n');
    return firstNewline < 0 ? '' : content.slice(firstNewline + 1);
  } finally { fs.closeSync(descriptor); }
}

// Generic progress prompts are shared across threads. A cold daemon client has
// no rollout FD, and its resume argument may predate several thread switches.
// Compare a complete visible reply against bounded tails of every candidate;
// never infer identity from file recency or from the absence of an unreadable file.
function matchCodexReply(output, candidates, codex) {
  const lines = stripCodexAnsi(output).split('\n');
  const prompt = codexPromptBlocks(output).at(-1);
  const absent = { id: null, present: false };
  if (!prompt || !candidates.size || candidates.size > 32) return absent;
  const normalize = value => value.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, '$1 ($2)')
    .replace(/^[ \t]*[-*•]\s+/gm, '').replace(/[\s*`#]/gu, '');
  const replies = [];
  // Tool calls, compaction and queued-input notices also start with •. They are
  // not negative identity evidence. Only a block actually found as an assistant
  // message in a candidate transcript can participate in identity resolution.
  for (let index = prompt.position + 1; index < lines.length; index++) {
    if (/^›(?:\s|$)/u.test(lines[index])) break;
    if (!/^• /.test(lines[index])) continue;
    const parts = [lines[index].slice(2)];
    for (const line of lines.slice(index + 1)) {
      if (/^\s*Worked for\b/.test(line) || (line.trim() && !/^ {2}/.test(line))) break;
      parts.push(line);
    }
    const reply = normalize(parts.join('\n'));
    if (reply.length >= 80) replies.push(reply);
  }
  if (!replies.length) return absent;
  const matches = new Map(replies.map(reply => [reply, []]));
  for (const id of candidates) {
    const file = codex.starts.find(item => item.id === id)?.file;
    if (!file) return absent;
    try {
      // Large tool results can push a valid reply past 256 KiB. Keep this bounded,
      // and skip tool records before JSON parsing rather than materializing them.
      const tail = readTextTail(file, 1024 * 1024);
      const found = new Set();
      for (const line of tail.split('\n')) {
        if (!/"role"\s*:\s*"assistant"/.test(line)) continue;
        let item;
        try { item = JSON.parse(line); } catch { continue; }
        const payload = item?.type === 'response_item' ? item.payload : null;
        if (payload?.role !== 'assistant' || !Array.isArray(payload.content)) continue;
        const text = payload.content.filter(part => part?.type === 'output_text' || part?.type === 'text')
          .map(part => part.text || '').join('');
        const reply = normalize(text);
        if (matches.has(reply)) found.add(reply);
      }
      for (const reply of found) matches.get(reply).push(id);
    } catch { return absent; }
  }
  for (const reply of replies.reverse()) {
    const ids = matches.get(reply);
    if (ids.length) return { id: ids.length === 1 ? ids[0] : null, present: true, matches: ids };
  }
  return absent;
}

function loadCodexSessions(codexHome) {
  const historyFile = path.join(codexHome, 'history.jsonl');
  let historySignature = '';
  try {
    const stat = fs.statSync(historyFile);
    historySignature = `${stat.size}:${stat.mtimeMs}`;
  } catch { /* No history yet. */ }
  if (codexCache.expires > Date.now() && codexCache.historySignature === historySignature) return codexCache;
  let names = new Map();
  try { names = parseCodexSessionIndex(fs.readFileSync(path.join(codexHome, 'session_index.jsonl'), 'utf8')); } catch { /* No index yet. */ }
  const starts = walkFiles(path.join(codexHome, 'sessions'), (name) => name.startsWith('rollout-') && name.endsWith('.jsonl'))
    .flatMap((file) => {
      const parsed = parseRolloutFilename(file);
      return parsed ? [{ ...parsed, file }] : [];
    });
  const writers = walkFiles(path.join(codexHome, 'thread-writer-locks'), (name) => name.endsWith('.lock'))
    .flatMap((file) => {
      const id = path.basename(file).match(new RegExp(`^(${UUID})\\.lock$`, 'i'))?.[1];
      if (!id) return [];
      try { return [{ id, startedAt: fs.statSync(file).mtimeMs }]; }
      catch { return []; }
    });
  let history = [];
  try { history = parseCodexHistory(readTextTail(historyFile, CODEX_HISTORY_READ_LIMIT)); } catch { /* No history yet. */ }
  codexCache = {
    expires: Date.now() + 15_000, names, starts, writers, history, historySignature,
    cwds: codexCache.cwds, previews: codexCache.previews,
  };
  return codexCache;
}

function codexSessionCwd(id, codex) {
  if (!id) return null;
  if (codex.cwds.has(id)) return codex.cwds.get(id);
  const file = codex.starts.find((item) => item.id === id)?.file;
  let cwd = null;
  if (file) {
    try {
      const descriptor = fs.openSync(file, 'r');
      try {
        const size = Math.min(fs.fstatSync(descriptor).size, 64 * 1024);
        const buffer = Buffer.alloc(size);
        fs.readSync(descriptor, buffer, 0, size, 0);
        for (const line of buffer.toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          const item = JSON.parse(line);
          if (item?.type === 'session_meta' && typeof item.payload?.cwd === 'string') {
            cwd = item.payload.cwd;
            break;
          }
        }
      } finally { fs.closeSync(descriptor); }
    } catch { /* The rollout may rotate or contain a partial line. */ }
  }
  if (cwd) codex.cwds.set(id, cwd);
  return cwd;
}

function codexPreview(id, codex) {
  if (!id) return null;
  if (codex.previews.has(id)) return codex.previews.get(id);
  const file = codex.starts.find((item) => item.id === id)?.file;
  let preview = null;
  if (file) {
    try {
      const descriptor = fs.openSync(file, 'r');
      try {
        const size = Math.min(fs.fstatSync(descriptor).size, 512 * 1024);
        const buffer = Buffer.alloc(size);
        fs.readSync(descriptor, buffer, 0, size, 0);
        preview = parseCodexPreview(buffer.toString('utf8'));
      } finally { fs.closeSync(descriptor); }
    } catch { /* The rollout may rotate while sessions are being listed. */ }
  }
  if (preview) codex.previews.set(id, preview);
  return preview;
}

export function paneProcessTree(rootPid, processes) {
  const result = processes.filter((process) => process.pid === rootPid);
  const queue = [rootPid];
  while (queue.length) {
    const parent = queue.shift();
    for (const process of processes) {
      if (process.ppid === parent) {
        result.push(process);
        queue.push(process.pid);
      }
    }
  }
  return result;
}

function isIndependentProcessLeader(process, procRoot) {
  if (Number.isFinite(process?.pgrp) && Number.isFinite(process?.session)) {
    return process.pgrp === process.pid && process.session === process.pid;
  }
  try {
    const stat = parseProcStat(fs.readFileSync(path.join(procRoot, String(process.pid), 'stat'), 'utf8'));
    return stat?.pgrp === process.pid && stat.session === process.pid;
  } catch { return false; }
}

function parseProcStat(content) {
  const open = content.indexOf('(');
  const close = content.lastIndexOf(')');
  if (open < 0 || close <= open) return null;
  const pid = Number(content.slice(0, open).trim());
  const fields = content.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const session = Number(fields[3]);
  const startTicks = Number(fields[19] || 0);
  if (![pid, ppid, pgrp, session, startTicks].every(Number.isFinite)) return null;
  return { pid, ppid, pgrp, session, startTicks, name: content.slice(open + 1, close) };
}

function procPidList(content) {
  return String(content || '').trim().split(/\s+/).map(Number).filter(Number.isInteger);
}

function readProcChildren(procRoot, pid) {
  try { return procPidList(fs.readFileSync(path.join(procRoot, String(pid), 'task', String(pid), 'children'), 'utf8')); }
  catch { return []; }
}

function readProcThreadChildren(procRoot, pid) {
  const taskRoot = path.join(procRoot, String(pid), 'task');
  let threads;
  try { threads = fs.readdirSync(taskRoot).filter((entry) => /^\d+$/.test(entry)); }
  catch { return []; }
  const children = new Set();
  for (const thread of threads) {
    let content;
    try { content = fs.readFileSync(path.join(taskRoot, thread, 'children'), 'utf8'); }
    catch { continue; }
    for (const child of procPidList(content)) children.add(child);
  }
  return [...children];
}

function readProcProcess(procRoot, pid, { clockTicks, now, uptimeMs }) {
  let stat;
  try { stat = parseProcStat(fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8')); }
  catch { return null; }
  if (!stat) return null;
  let command = '';
  try {
    command = fs.readFileSync(path.join(procRoot, String(pid), 'cmdline'), 'utf8')
      .split('\0').filter(Boolean).join(' ').trim();
  } catch { /* Process may exit between the stat and cmdline reads. */ }
  return {
    pid: stat.pid,
    ppid: stat.ppid,
    startTicks: stat.startTicks,
    startedAt: now - Math.max(0, uptimeMs - stat.startTicks / clockTicks * 1000),
    command: command || stat.name,
  };
}

export function readPaneProcessTrees(panes, {
  procRoot = '/proc', clockTicks = 100, now = Date.now(), uptimeMs = 0,
  processTreeCache = null, processTreeCacheTtlMs = AGENT_IDENTITY_CACHE_TTL_MS,
} = {}) {
  const cache = processTreeCache instanceof Map ? processTreeCache : null;
  const cacheTtlMs = Number.isFinite(processTreeCacheTtlMs)
    ? Math.max(0, processTreeCacheTtlMs)
    : AGENT_IDENTITY_CACHE_TTL_MS;
  const byRoot = new Map();
  const trees = new Map();
  for (const pane of panes || []) {
    const cached = cache?.get(pane.session);
    const cacheMatchesPaneIdentity = cached
      && cached.paneId === pane.paneId
      && cached.pid === pane.pid
      && cached.currentCommand === (pane.currentCommand || '');
    const cacheMatchesPane = cacheMatchesPaneIdentity && cached.expiresAt > now;
    if (cacheMatchesPane) {
      const topologyMatches = [...cached.childrenByPid].every(([pid, expected]) => {
        const current = readProcChildren(procRoot, pid);
        return current.length === expected.length
          && current.every((child, index) => child === expected[index]);
      });
      const agentCommandsMatch = topologyMatches && cached.tree.every((process) => (
        !agentKindFromCommand(process.command)
        || readProcCommand(procRoot, process.pid) === process.command
      ));
      if (agentCommandsMatch) {
        trees.set(pane.session, cached.tree);
        continue;
      }
    }

    let observation = byRoot.get(pane.pid);
    if (!observation) {
      const tree = [];
      const childrenByPid = new Map();
      const seen = new Set();
      const queue = [pane.pid];
      while (queue.length) {
        const pid = queue.shift();
        if (!Number.isInteger(pid) || seen.has(pid)) continue;
        seen.add(pid);
        const process = readProcProcess(procRoot, pid, { clockTicks, now, uptimeMs });
        if (!process) continue;
        tree.push(process);
        const children = readProcChildren(procRoot, pid);
        childrenByPid.set(pid, children);
        for (const child of children) {
          if (!seen.has(child)) queue.push(child);
        }
      }
      observation = { tree, childrenByPid };
      byRoot.set(pane.pid, observation);
    }
    trees.set(pane.session, observation.tree);
    if (cache && observation.tree.length) {
      const auditDelay = cacheMatchesPaneIdentity
        ? cacheTtlMs
        : initialAuditDelay(`${pane.session}\0${pane.paneId}\0${pane.pid}`, cacheTtlMs);
      cache.set(pane.session, {
        paneId: pane.paneId,
        pid: pane.pid,
        currentCommand: pane.currentCommand || '',
        expiresAt: now + auditDelay,
        ...observation,
      });
    } else {
      cache?.delete(pane.session);
    }
  }
  if (cache) {
    const activeSessions = new Set((panes || []).map((pane) => pane.session));
    for (const session of cache.keys()) {
      if (!activeSessions.has(session)) cache.delete(session);
    }
  }
  return trees;
}

function readProcCommand(procRoot, pid, fallback = '') {
  try {
    return fs.readFileSync(path.join(procRoot, String(pid), 'cmdline'), 'utf8')
      .split('\0').filter(Boolean).join(' ') || fallback;
  } catch { return fallback; }
}

function readAgentSessionId(procRoot, pid) {
  let entries;
  try { entries = fs.readFileSync(path.join(procRoot, String(pid), 'environ'), 'utf8').split('\0'); }
  catch { return null; }
  for (const entry of entries) {
    const separator = entry.indexOf('=');
    if (separator < 0 || !AGENT_SESSION_ENV.has(entry.slice(0, separator))) continue;
    const id = entry.slice(separator + 1);
    if (new RegExp(`^${UUID}$`, 'i').test(id)) return id;
  }
  return null;
}

export function findDetachedAgentSessionIdsFromProc(attachedPids, {
  procRoot = '/proc',
  codexPids = [],
  observationCache = null,
  observationCacheTtlMs = DETACHED_PROCESS_CACHE_TTL_MS,
  now = Date.now(),
} = {}) {
  const cache = observationCache instanceof Map ? observationCache : null;
  const candidatePids = new Set([
    ...readProcChildren(procRoot, 1), ...codexPids,
    // The service-owned app-server is not necessarily reparented to PID 1.
    ...readProcThreadChildren(procRoot, process.pid),
  ]);
  const queue = [...candidatePids];
  const processes = [];
  const codexChildren = new Set();
  const codexRoots = new Set();
  while (queue.length) {
    const pid = queue.shift();
    let stat;
    try { stat = parseProcStat(fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8')); }
    catch { continue; }
    if (!stat) continue;
    const cached = cache?.get(pid);
    const cacheMatchesProcess = cached?.startTicks === stat.startTicks
      && cached.name === stat.name;
    const reusable = cacheMatchesProcess && cached.expiresAt > now;
    const auditDelay = cacheMatchesProcess
      ? Math.max(0, observationCacheTtlMs)
      : initialAuditDelay(`${stat.pid}\0${stat.startTicks}\0${stat.name}`, observationCacheTtlMs);
    const process = reusable
      ? { ...cached, ...stat }
      : {
          ...stat,
          command: readProcCommand(procRoot, pid, stat.name),
          environmentLoaded: false,
          agentSessionId: null,
          expiresAt: now + auditDelay,
        };
    processes.push(process);
    cache?.set(pid, process);
    if (!/(?:^|[ /])codex(?:\s|$)/i.test(process.command)) continue;
    codexRoots.add(pid);
    // Both the CLI and app-server spawn unified-exec from worker threads. Follow
    // only these known owners, not unrelated services or every process on the host.
    for (const child of readProcThreadChildren(procRoot, pid)) {
      codexChildren.add(child);
      if (candidatePids.has(child)) continue;
      candidatePids.add(child);
      queue.push(child);
    }
  }
  const excluded = new Set(attachedPids);
  // A task can retain its CLI parent and still own an independent terminal. The
  // session-leader and exact thread-id checks below still exclude ordinary helpers.
  for (const pid of codexChildren) excluded.delete(pid);
  for (const pid of codexRoots) excluded.add(pid);
  if (cache) {
    for (const pid of cache.keys()) {
      if (!candidatePids.has(pid)) cache.delete(pid);
    }
  }
  for (const process of processes) {
    if (excluded.has(process.pid) || !isIndependentProcessLeader(process, procRoot)) continue;
    if (!process.environmentLoaded) {
      process.agentSessionId = readAgentSessionId(procRoot, process.pid);
      process.environmentLoaded = true;
      cache?.set(process.pid, process);
    }
  }
  return findDetachedAgentSessionIds(processes, excluded, { procRoot });
}

function readProcUptimeMs(procRoot) {
  try { return Number(fs.readFileSync(path.join(procRoot, 'uptime'), 'utf8').trim().split(/\s+/)[0]) * 1000 || 0; }
  catch { return 0; }
}

function processClockTicks() {
  clockTicksPromise ||= exec('getconf', ['CLK_TCK'])
    .then(({ stdout }) => Number(stdout.trim()) || 100)
    .catch(() => 100);
  return clockTicksPromise;
}

export function findDetachedAgentSessionIds(processes, attachedPids, { procRoot = '/proc' } = {}) {
  const ids = new Set();
  const sessionId = new RegExp(`^${UUID}$`, 'i');
  for (const process of processes || []) {
    // Every tool subprocess inherits the Agent session id. Count only independent
    // terminal session leaders. Unified-exec leaders remain below the app-server
    // parent, while helpers stay in their parent's terminal session.
    if (attachedPids?.has(process.pid) || !isIndependentProcessLeader(process, procRoot)) continue;
    if (Object.hasOwn(process, 'agentSessionId')) {
      if (sessionId.test(process.agentSessionId || '')) ids.add(process.agentSessionId);
      continue;
    }
    let entries;
    try { entries = fs.readFileSync(path.join(procRoot, String(process.pid), 'environ'), 'utf8').split('\0'); }
    catch { continue; }
    for (const entry of entries) {
      const separator = entry.indexOf('=');
      if (separator < 0 || !AGENT_SESSION_ENV.has(entry.slice(0, separator))) continue;
      const id = entry.slice(separator + 1);
      if (sessionId.test(id)) ids.add(id);
    }
  }
  return ids;
}

function nearestCodexCandidate(startedAt, starts) {
  const candidate = starts.reduce((best, item) => {
    const distance = Math.abs(item.startedAt - startedAt);
    return !best || distance < best.distance ? { id: item.id, distance } : best;
  }, null);
  return candidate?.distance <= 120_000 ? candidate : null;
}

// 可见文本去不掉歧义时的兜底: 进程启动时刻与 rollout 创建时刻是秒级吻合的强信号,
// 但原来只要 visibleMatch.matched 为真就被整个丢弃 —— 现场表现是同一个 cwd 下开了
// 两个 codex 会话 (research 与 report 都在 /home/x/py), 两边都拿不到身份, 正文与
// 历史全空。只有"窗口内唯一、且没被别的 pane 认领"时才采用: 猜错的后果是把另一个
// 会话的对话显示到这边, 所以宁可继续放弃。
const UNIQUE_START_MATCH_WINDOW_MS = 30_000;

export function uniqueCodexStartMatch(process, codex, claimed = new Set()) {
  const startedAt = process?.startedAt;
  if (!Number.isFinite(startedAt)) return null;
  const within = (list) => (list || []).filter((item) => (
    Math.abs(item.startedAt - startedAt) <= UNIQUE_START_MATCH_WINDOW_MS
  ));
  // 唯一性必须在剔除"已认领"之前判断: 否则别的 pane 认领掉其余候选后, 会把本来
  // 有歧义的情形伪装成唯一。
  const rollouts = within(codex?.starts);
  if (rollouts.length !== 1 || claimed.has(rollouts[0].id)) return null;
  // 只有启动时刻还不够: 一个早已结束的旧会话也可能恰好落在窗口里 (测试
  // "Codex rollout cwd disambiguates identical prompts" 就是这种情形, 它会把陈旧
  // 会话安到别的 pane 上)。writer lock 是活着的进程才会持有的, 用它做第二重证据。
  const locks = within(codex?.writers);
  if (locks.length !== 1 || locks[0].id !== rollouts[0].id) return null;
  return rollouts[0].id;
}

// A bare resume reopens an old rollout, so its filename time cannot match this process.
// The newly acquired writer lock can, but only when the ambiguous visible text and cwd
// already include that thread and no second matching writer started alongside it.
function uniqueCodexResumeWriterMatch(process, codex, candidates, claimed = new Set()) {
  const startedAt = process?.startedAt;
  if (!Number.isFinite(startedAt)
    || !/\bresume(?:\s|$)/i.test(process?.command || '')
    || !candidates?.size) return null;
  const rolloutIds = new Set((codex?.starts || []).map((item) => item.id));
  const locks = (codex?.writers || []).filter((item) => (
    Math.abs(item.startedAt - startedAt) <= UNIQUE_START_MATCH_WINDOW_MS
    && candidates.has(item.id)
    && rolloutIds.has(item.id)
  ));
  // Count before removing claimed ids: another pane claiming one candidate must not
  // turn two simultaneous resumes into an apparently unique match.
  if (locks.length !== 1 || claimed.has(locks[0].id)) return null;
  return locks[0].id;
}

export function resolveCodexSessionId(process, codex) {
  const resumed = process.command.match(new RegExp(`\\bresume\\s+(${UUID})`, 'i'))?.[1];
  if (resumed) return resumed;
  const starts = codex.starts || [];
  const writer = nearestCodexCandidate(process.startedAt, codex.writers || []);
  const rollout = nearestCodexCandidate(process.startedAt, starts);
  if (/\bresume(?:\s|$)/i.test(process.command)) {
    return writer?.id || rollout?.id || null;
  }
  // A new Codex process creates its writer lock before the first prompt creates a
  // rollout. Until that rollout exists, app-server cannot read the thread, so keep
  // the tmux session on the directly manageable pending path.
  if (writer && !starts.some((item) => item.id === writer.id)) return null;
  if (rollout && (!writer || rollout.distance <= writer.distance)) return rollout.id;
  return writer?.id || rollout?.id || null;
}

function claudeTranscriptIndex(claudeHome) {
  let index = claudeTranscriptIndexes.get(claudeHome);
  if (!index) {
    index = { files: new Map(), slugs: new Map(), nextScanAt: 0 };
    claudeTranscriptIndexes.set(claudeHome, index);
  }
  return index;
}

function refreshClaudeTranscriptIndex(index, claudeHome, now) {
  const files = new Map(walkFiles(
    path.join(claudeHome, 'projects'),
    (name) => new RegExp(`^${UUID}\\.jsonl$`, 'i').test(name),
  ).map((file) => [path.basename(file, '.jsonl').toLowerCase(), file]));
  index.files = files;
  index.nextScanAt = now + CLAUDE_TRANSCRIPT_MISS_TTL_MS;
  for (const id of index.slugs.keys()) {
    if (!files.has(id)) index.slugs.delete(id);
  }
}

function statMtimeMs(file) {
  try {
    const stat = fs.statSync(file);
    return Number.isFinite(stat.mtimeMs) && stat.mtimeMs > 0 ? Math.floor(stat.mtimeMs) : null;
  } catch {
    return null;
  }
}

function cachedTranscriptFile(indexes, home, id, now, scan) {
  let index = indexes.get(home);
  if (!index) {
    index = { files: new Map(), nextScanAt: 0 };
    indexes.set(home, index);
  }
  let file = index.files.get(id);
  if (!file && now >= index.nextScanAt) {
    index.files = scan(home);
    index.nextScanAt = now + CLAUDE_TRANSCRIPT_MISS_TTL_MS;
    file = index.files.get(id);
  }
  if (!file) return null;
  const mtime = statMtimeMs(file);
  if (mtime == null) {
    index.files.delete(id);
    if (now >= index.nextScanAt) {
      index.files = scan(home);
      index.nextScanAt = now + CLAUDE_TRANSCRIPT_MISS_TTL_MS;
      const refreshed = index.files.get(id);
      return refreshed ? statMtimeMs(refreshed) : null;
    }
    return null;
  }
  return mtime;
}

export function resolveAgentSessionMtime(agent, env = process.env, now = Date.now()) {
  const kind = agent?.kind;
  const rawId = typeof agent?.id === 'string' ? agent.id.trim() : '';
  if (!kind || !rawId || !new RegExp(`^${UUID}$`, 'i').test(rawId)) return null;
  const id = rawId.toLowerCase();

  if (kind === 'agy') {
    const conversationsDir = env.AGY_CONVERSATIONS_DIR
      || path.join(env.HOME || os.homedir(), '.gemini/antigravity-cli/conversations');
    const dbFile = path.join(conversationsDir, `${rawId}.db`);
    const dbMtime = statMtimeMs(dbFile);
    let walMtime = null;
    try {
      const walStat = fs.statSync(`${dbFile}-wal`);
      // Only treat WAL mtime as an active interaction when WAL holds uncommitted bytes;
      // 0-byte WAL files and -shm files are touched by read-only readers.
      if (walStat.size > 0 && Number.isFinite(walStat.mtimeMs) && walStat.mtimeMs > 0) {
        walMtime = Math.floor(walStat.mtimeMs);
      }
    } catch { /* No active WAL file. */ }
    if (dbMtime == null && walMtime == null) return null;
    return Math.max(dbMtime || 0, walMtime || 0);
  }

  if (kind === 'codex') {
    const codexHome = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
    return cachedTranscriptFile(codexRolloutFileIndexes, codexHome, id, now, (home) => {
      const map = new Map();
      const files = walkFiles(path.join(home, 'sessions'), (name) => name.startsWith('rollout-') && name.endsWith('.jsonl'));
      for (const file of files) {
        const parsed = parseRolloutFilename(path.basename(file));
        if (parsed?.id) map.set(parsed.id.toLowerCase(), file);
      }
      return map;
    });
  }

  if (kind === 'claude') {
    const claudeHome = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
    const index = claudeTranscriptIndex(claudeHome);
    let file = index.files.get(id);
    if (!file && now >= index.nextScanAt) {
      refreshClaudeTranscriptIndex(index, claudeHome, now);
      file = index.files.get(id);
    }
    if (!file) return null;
    const mtime = statMtimeMs(file);
    if (mtime == null) {
      index.files.delete(id);
      index.slugs.delete(id);
    }
    return mtime;
  }

  if (kind === 'qodercli') {
    const qoderHome = env.QODER_CONFIG_DIR || path.join(env.HOME || os.homedir(), env.QODER_CONFIG_DIR_NAME || '.qoder');
    return cachedTranscriptFile(qoderTranscriptIndexes, qoderHome, id, now, (home) => new Map(
      walkFiles(path.join(home, 'projects'), (name) => new RegExp(`^${UUID}\\.jsonl$`, 'i').test(name))
        .map((file) => [path.basename(file, '.jsonl').toLowerCase(), file]),
    ));
  }

  return null;
}

function findClaudeSlug(sessionId, claudeHome, now = Date.now()) {
  if (!sessionId) return null;
  const id = sessionId.toLowerCase();
  const index = claudeTranscriptIndex(claudeHome);
  let file = index.files.get(id);
  if (!file && now >= index.nextScanAt) {
    refreshClaudeTranscriptIndex(index, claudeHome, now);
    file = index.files.get(id);
  }
  if (!file) return null;
  let stat;
  try { stat = fs.statSync(file); }
  catch {
    index.files.delete(id);
    index.slugs.delete(id);
    return null;
  }
  const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const cached = index.slugs.get(id);
  if (cached?.file === file && cached.signature === signature) return cached.slug;
  const length = Math.min(stat.size, 128 * 1024);
  const buffer = Buffer.alloc(length);
  try {
    const descriptor = fs.openSync(file, 'r');
    try { fs.readSync(descriptor, buffer, 0, length, stat.size - length); } finally { fs.closeSync(descriptor); }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      index.files.delete(id);
      index.slugs.delete(id);
    }
    return null;
  }
  const slugs = [...buffer.toString('utf8').matchAll(/"slug"\s*:\s*"([^"]+)"/g)];
  const slug = slugs.at(-1)?.[1] || null;
  index.slugs.set(id, { file, signature, slug });
  return slug;
}

async function readCodexPaneOutput(session) {
  try {
    const { stdout } = await exec('tmux', ['capture-pane', '-p', '-t', `=${session}:`, '-S', '-2000'], { timeout: 3000 });
    return stdout;
  } catch { return ''; }
}

function processCwd(pid, procRoot = '/proc') {
  try { return fs.readlinkSync(path.join(procRoot, String(pid), 'cwd')); } catch { return null; }
}

function normalizedPath(value) {
  if (!value) return null;
  try { return fs.realpathSync(value); }
  catch { return path.resolve(value); }
}

function pathPartsWithin(root, target) {
  if (!root) return null;
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return relative.split(path.sep);
}

function codexRolloutIsSubagent(file, id) {
  let descriptor;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const cached = codexRolloutMetadata.get(file);
    if (cached?.signature === signature) return cached.subagent;
    descriptor = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(Math.min(stat.size, CODEX_METADATA_READ_LIMIT));
    const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    const entry = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8').split('\n', 1)[0]);
    const metadata = entry?.type === 'session_meta' ? entry.payload : null;
    if ((metadata?.id || metadata?.session_id) !== id) return false;
    const subagent = metadata.thread_source != null
      ? metadata.thread_source === 'subagent'
      : Boolean(metadata.source?.subagent);
    if (codexRolloutMetadata.size >= CODEX_METADATA_CACHE_LIMIT) {
      codexRolloutMetadata.delete(codexRolloutMetadata.keys().next().value);
    }
    codexRolloutMetadata.set(file, { signature, subagent });
    return subagent;
  } catch {
    // An unreadable or partial header remains a candidate; never guess its role.
    codexRolloutMetadata.delete(file);
    return false;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function resolveAgyPresenceRoot(home) {
  try { return fs.realpathSync.native(path.join(home, '.gemini/antigravity-cli/presence')); }
  catch { return null; }
}

function agyPresenceObservation(pid, procRoot, home, { locksRoot = undefined, cachedHint = null } = {}) {
  const locks = locksRoot !== undefined ? locksRoot : resolveAgyPresenceRoot(home);
  if (!locks) return { id: null, fdHint: null };
  const directory = path.join(procRoot, String(pid), 'fd');
  if (cachedHint?.kind === 'agy' && cachedHint.fd && cachedHint.id) {
    try {
      const target = fs.readlinkSync(path.join(directory, cachedHint.fd));
      if (path.dirname(target) === locks) {
        const match = path.basename(target).match(new RegExp(`^(${UUID})\\.lock$`, 'i'));
        if (match && match[1] === cachedHint.id) return { id: match[1], fdHint: cachedHint };
      }
    } catch { /* Cached presence FD was closed or replaced; fall back to full scan. */ }
  }
  let entries;
  try { entries = fs.readdirSync(directory); }
  catch { return { id: null, fdHint: null }; }
  const ids = new Map();
  for (const entry of entries) {
    let target;
    try { target = fs.readlinkSync(path.join(directory, entry)); } catch { continue; }
    if (path.dirname(target) !== locks) continue;
    const match = path.basename(target).match(new RegExp(`^(${UUID})\\.lock$`, 'i'));
    if (match && !ids.has(match[1])) ids.set(match[1], entry);
  }
  if (ids.size !== 1) return { id: null, fdHint: null };
  const [[id, fd]] = ids;
  return { id, fdHint: { kind: 'agy', fd, id } };
}

function resolveCodexOpenSessionRoots(codexHome) {
  if (!codexHome) return null;
  try {
    return {
      locksRoot: fs.realpathSync.native(path.join(codexHome, 'thread-writer-locks')),
      sessionsRoot: fs.realpathSync.native(path.join(codexHome, 'sessions')),
    };
  } catch { return null; }
}

function codexOpenSessionObservation(processes, codexHome, { procRoot = '/proc', roots = undefined, cachedHint = null } = {}) {
  if (!processes?.length || !codexHome) return { id: null, fdHint: null };
  const resolvedRoots = roots !== undefined ? roots : resolveCodexOpenSessionRoots(codexHome);
  if (!resolvedRoots) return { id: null, fdHint: null };
  const { locksRoot, sessionsRoot } = resolvedRoots;

  if (cachedHint?.kind === 'codex') {
    const lockProc = processes.find((p) => p.pid === cachedHint.lockPid && p.startTicks === cachedHint.lockStartTicks);
    const rolloutProc = processes.find((p) => p.pid === cachedHint.rolloutPid && p.startTicks === cachedHint.rolloutStartTicks);
    if (lockProc && rolloutProc) {
      try {
        const lockLink = fs.readlinkSync(path.join(procRoot, String(lockProc.pid), 'fd', cachedHint.lockFd));
        const rolloutLink = fs.readlinkSync(path.join(procRoot, String(rolloutProc.pid), 'fd', cachedHint.rolloutFd));
        if (lockLink === cachedHint.lockLink
          && rolloutLink === cachedHint.rolloutLink
          && !codexRolloutIsSubagent(cachedHint.rolloutTarget, cachedHint.id)) {
          return { id: cachedHint.id, fdHint: cachedHint };
        }
      } catch { /* Cached FD closed or reassigned; fall back to full scan. */ }
    }
  }

  const lockIds = new Map();
  const rollouts = new Map();
  for (const process of processes) {
    const fdRoot = path.join(procRoot, String(process.pid), 'fd');
    let descriptors;
    try { descriptors = fs.readdirSync(fdRoot); }
    catch { continue; }
    for (const descriptor of descriptors) {
      let link;
      let target;
      try {
        link = fs.readlinkSync(path.join(fdRoot, descriptor));
        if (/^(?:pipe|socket):\[|^anon_inode:/.test(link)) continue;
        target = fs.realpathSync.native(path.isAbsolute(link) ? link : path.resolve(fdRoot, link));
      } catch { continue; }

      const lockParts = pathPartsWithin(locksRoot, target);
      const lockMatch = lockParts?.length === 1
        ? lockParts[0].match(new RegExp(`^(${UUID})\\.lock$`, 'i'))
        : null;
      if (lockMatch && !lockIds.has(lockMatch[1])) {
        lockIds.set(lockMatch[1], { pid: process.pid, startTicks: process.startTicks, fd: descriptor, link });
      }

      if (!pathPartsWithin(sessionsRoot, target)) continue;
      const rollout = parseRolloutFilename(target);
      if (rollout) {
        rollouts.set(rollout.id, { target, pid: process.pid, startTicks: process.startTicks, fd: descriptor, link });
      }
    }
  }

  // The writer lock identifies ownership and the rollout confirms app-server can
  // already open the thread. During a fork both descriptors move to the child,
  // while the original `codex resume <id>` argument necessarily stays unchanged.
  // Parallel subagents share the CLI process and own their own pairs. Only exclude
  // roles confirmed by metadata; unknown headers and multiple roots stay ambiguous.
  const ids = [...lockIds.keys()].filter((id) => (
    rollouts.has(id) && !codexRolloutIsSubagent(rollouts.get(id).target, id)
  ));
  if (ids.length !== 1) return { id: null, fdHint: null };
  const id = ids[0];
  const lockInfo = lockIds.get(id);
  const rolloutInfo = rollouts.get(id);
  return {
    id,
    fdHint: {
      kind: 'codex',
      id,
      lockPid: lockInfo.pid,
      lockStartTicks: lockInfo.startTicks,
      lockFd: lockInfo.fd,
      lockLink: lockInfo.link,
      rolloutPid: rolloutInfo.pid,
      rolloutStartTicks: rolloutInfo.startTicks,
      rolloutFd: rolloutInfo.fd,
      rolloutLink: rolloutInfo.link,
      rolloutTarget: rolloutInfo.target,
    },
  };
}

export function findCodexOpenSessionId(processes, codexHome, { procRoot = '/proc' } = {}) {
  return codexOpenSessionObservation(processes, codexHome, { procRoot }).id;
}

function qoderTranscriptMatches(file, id, cwd) {
  let descriptor;
  try {
    descriptor = fs.openSync(file, 'r');
    const length = Math.min(fs.fstatSync(descriptor).size, QODER_TRANSCRIPT_READ_LIMIT);
    const buffer = Buffer.alloc(length);
    fs.readSync(descriptor, buffer, 0, length, 0);
    const expectedId = id.toLowerCase();
    const expectedCwd = normalizedPath(cwd);
    let idFound = false;
    let cwdFound = false;
    for (const line of buffer.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); }
      catch { continue; }
      if (String(entry?.sessionId || '').toLowerCase() !== expectedId) continue;
      idFound = true;
      const directories = Array.isArray(entry.directories) ? entry.directories : [];
      const candidates = [entry.cwd, ...directories].filter((value) => typeof value === 'string' && value);
      if (candidates.some((candidate) => normalizedPath(candidate) === expectedCwd)) cwdFound = true;
    }
    return idFound && cwdFound;
  } catch { return false; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

function resolveQoderOpenSessionRoots(qoderHome) {
  if (!qoderHome) return null;
  let projectsRoot;
  let sessionLogsRoot = null;
  try { projectsRoot = fs.realpathSync(path.join(qoderHome, 'projects')); }
  catch { return null; }
  try { sessionLogsRoot = fs.realpathSync(path.join(qoderHome, 'logs', 'sessions')); }
  catch { /* Older Qoder versions may open the project transcript directly. */ }
  return { projectsRoot, sessionLogsRoot };
}

function qoderOpenSessionObservation(processes, qoderHome, cwd, { procRoot = '/proc', roots = undefined, cachedHint = null } = {}) {
  if (!processes?.length || !qoderHome || !cwd) return { id: null, fdHint: null };
  const resolvedRoots = roots !== undefined ? roots : resolveQoderOpenSessionRoots(qoderHome);
  if (!resolvedRoots) return { id: null, fdHint: null };
  const { projectsRoot, sessionLogsRoot } = resolvedRoots;

  if (cachedHint?.kind === 'qodercli' && cachedHint.cwd === cwd) {
    const proc = processes.find((p) => p.pid === cachedHint.pid && p.startTicks === cachedHint.startTicks);
    if (proc) {
      try {
        const link = fs.readlinkSync(path.join(procRoot, String(proc.pid), 'fd', cachedHint.fd));
        if (link === cachedHint.link) return { id: cachedHint.id, fdHint: cachedHint };
      } catch { /* Cached FD closed or replaced; fall back to full scan. */ }
    }
  }

  const ids = new Map();
  for (const process of processes) {
    const fdRoot = path.join(procRoot, String(process.pid), 'fd');
    let descriptors;
    try { descriptors = fs.readdirSync(fdRoot); }
    catch { continue; }
    for (const descriptor of descriptors) {
      let link;
      let target;
      try {
        link = fs.readlinkSync(path.join(fdRoot, descriptor));
        if (/^(?:pipe|socket):\[|^anon_inode:/.test(link)) continue;
        target = fs.realpathSync(path.isAbsolute(link) ? link : path.resolve(fdRoot, link));
      } catch { continue; }
      const projectParts = pathPartsWithin(projectsRoot, target);
      const directMatch = projectParts?.length === 2
        ? projectParts[1].match(new RegExp(`^(${UUID})\\.jsonl$`, 'i'))
        : null;
      let id = directMatch?.[1] || null;
      let transcript = directMatch ? target : null;

      if (!transcript) {
        const logParts = pathPartsWithin(sessionLogsRoot, target);
        const segmentMatch = logParts?.length === 4
          && logParts[2] === 'segments'
          && logParts[3].endsWith('.jsonl')
          ? logParts[1].match(new RegExp(`^(${UUID})$`, 'i'))
          : null;
        if (!segmentMatch) continue;
        id = segmentMatch[1];
        try { transcript = fs.realpathSync(path.join(projectsRoot, logParts[0], `${id}.jsonl`)); }
        catch { continue; }
        const transcriptParts = pathPartsWithin(projectsRoot, transcript);
        if (transcriptParts?.length !== 2
          || transcriptParts[0] !== logParts[0]
          || transcriptParts[1].toLowerCase() !== `${id}.jsonl`.toLowerCase()) continue;
      }

      if (!qoderTranscriptMatches(transcript, id, cwd)) continue;
      if (!ids.has(id)) ids.set(id, { pid: process.pid, startTicks: process.startTicks, fd: descriptor, link });
    }
  }
  if (ids.size !== 1) return { id: null, fdHint: null };
  const [[id, info]] = ids;
  return { id, fdHint: { kind: 'qodercli', id, cwd, ...info } };
}

export function findQoderOpenSessionId(processes, qoderHome, cwd, { procRoot = '/proc' } = {}) {
  return qoderOpenSessionObservation(processes, qoderHome, cwd, { procRoot }).id;
}

function readRuntimeSession(processes, configHome) {
  for (const process of processes) {
    try {
      const registry = parseRuntimeSessionRegistry(fs.readFileSync(path.join(configHome, 'sessions', `${process.pid}.json`), 'utf8'));
      if (registry) return { ...registry, pid: process.pid, startedAt: process.startedAt };
    } catch { /* This descendant is not the Agent CLI process. */ }
  }
  return null;
}

function agentIdentityFingerprint(pane, process, cwd, configSignature, providerIdentity) {
  return JSON.stringify([
    configSignature,
    pane.paneId,
    pane.pid,
    process.pid,
    process.startTicks,
    process.command,
    String(pane.title || '').replace(/^[\u2800-\u28ff]\s*/u, ''),
    cwd,
    providerIdentity,
  ]);
}

export async function detectPaneAgents(panes, env = process.env, options = {}) {
  const identityCache = options.identityCache instanceof Map ? options.identityCache : null;
  if (!panes.length) {
    identityCache?.clear();
    return new Map();
  }
  const procRoot = options.procRoot || '/proc';
  const clockTicks = options.clockTicks || await processClockTicks();
  const now = options.now ?? Date.now();
  const uptimeMs = options.uptimeMs ?? readProcUptimeMs(procRoot);
  const codexHome = env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const claudeHome = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const qoderHome = env.QODER_CONFIG_DIR || path.join(os.homedir(), env.QODER_CONFIG_DIR_NAME || '.qoder');
  const identityCacheTtlMs = Number.isFinite(options.identityCacheTtlMs)
    ? Math.max(0, options.identityCacheTtlMs)
    : AGENT_IDENTITY_CACHE_TTL_MS;
  const configSignature = [procRoot, codexHome, claudeHome, qoderHome].join('\0');
  const agents = new Map();
  const processTreeCache = options.processTreeCache instanceof Map ? options.processTreeCache : null;
  if (options.refreshIdentityCache) processTreeCache?.clear();
  const trees = readPaneProcessTrees(panes, {
    procRoot, clockTicks, now, uptimeMs,
    processTreeCache,
    processTreeCacheTtlMs: options.processTreeCacheTtlMs,
  });
  const suppliedPaneOutputs = await Promise.resolve(options.paneOutputs || null);
  const paneOutputs = suppliedPaneOutputs instanceof Map
    ? suppliedPaneOutputs
    : Array.isArray(suppliedPaneOutputs) ? new Map(suppliedPaneOutputs) : null;
  const detections = new Map();

  if (identityCache) {
    const activeSessions = new Set(panes.map((pane) => pane.session));
    for (const session of identityCache.keys()) {
      if (!activeSessions.has(session)) identityCache.delete(session);
    }
  }

  let agyPresenceRoot;
  let codexOpenRoots;
  let qoderOpenRoots;

  for (const pane of panes) {
    const tree = trees.get(pane.session) || [];
    const agentProcess = tree.find((item) => agentKindFromCommand(item.command));
    if (!agentProcess) {
      identityCache?.delete(pane.session);
      continue;
    }
    const kind = agentKindFromCommand(agentProcess.command);
    const cwd = processCwd(agentProcess.pid, procRoot);
    const registered = kind === 'claude'
      ? readRuntimeSession(tree, claudeHome)
      : kind === 'qodercli' ? readRuntimeSession(tree, qoderHome) : null;
    const explicitId = kind === 'claude' || kind === 'qodercli'
      ? parseResumedSessionId(agentProcess.command)
      : null;
    const cached = identityCache?.get(pane.session);
    const canUseFdHint = !options.refreshIdentityCache
      && Boolean(cached && cached.expiresAt > now && cached.pid === agentProcess.pid && cached.startTicks === agentProcess.startTicks);
    let openSessionId = null;
    let fdHint = null;
    if (kind === 'agy') {
      if (agyPresenceRoot === undefined) agyPresenceRoot = resolveAgyPresenceRoot(env.HOME || os.homedir());
      const obs = agyPresenceObservation(agentProcess.pid, procRoot, env.HOME || os.homedir(), {
        locksRoot: agyPresenceRoot,
        cachedHint: canUseFdHint && cached.fdHint?.kind === 'agy' ? cached.fdHint : null,
      });
      openSessionId = obs.id;
      fdHint = obs.fdHint;
    } else if (kind === 'codex') {
      if (codexOpenRoots === undefined) codexOpenRoots = resolveCodexOpenSessionRoots(codexHome);
      const obs = codexOpenSessionObservation(tree, codexHome, {
        procRoot,
        roots: codexOpenRoots,
        cachedHint: canUseFdHint && cached.fdHint?.kind === 'codex' ? cached.fdHint : null,
      });
      openSessionId = obs.id;
      fdHint = obs.fdHint;
    } else if (kind === 'qodercli' && !registered?.id && !explicitId) {
      if (qoderOpenRoots === undefined) qoderOpenRoots = resolveQoderOpenSessionRoots(qoderHome);
      const obs = qoderOpenSessionObservation(tree, qoderHome, registered?.cwd || cwd, {
        procRoot,
        roots: qoderOpenRoots,
        cachedHint: canUseFdHint && cached.fdHint?.kind === 'qodercli' ? cached.fdHint : null,
      });
      openSessionId = obs.id;
      fdHint = obs.fdHint;
    }
    const providerIdentity = registered
      ? ['registry', registered.pid, registered.id, registered.cwd]
      : explicitId
        ? ['command', explicitId]
        : openSessionId ? [`${kind}-fd`, openSessionId] : null;
    const fingerprint = agentIdentityFingerprint(
      pane, agentProcess, cwd, configSignature, providerIdentity,
    );
    const visiblePrompt = kind === 'codex' ? latestCodexPrompt(paneOutputs?.get(pane.session)) : null;
    const promptChanged = Boolean(cached && visiblePrompt && visiblePrompt !== cached.prompt);
    if (!options.refreshIdentityCache
      && !promptChanged
      && cached?.fingerprint === fingerprint
      && cached.expiresAt > now) {
      if (fdHint) cached.fdHint = fdHint;
      agents.set(pane.session, { ...cached.agent });
      continue;
    }
    identityCache?.delete(pane.session);
    detections.set(pane.session, {
      pane, tree, process: agentProcess, kind, cwd, fingerprint, visiblePrompt, promptChanged,
      registered, explicitId, openSessionId, fdHint,
      identityAuditDelay: cached ? identityCacheTtlMs : null,
    });
  }

  const coldDetectionsByKind = new Map();
  for (const detection of detections.values()) {
    if (detection.identityAuditDelay != null) continue;
    const group = coldDetectionsByKind.get(detection.kind) || [];
    group.push(detection);
    coldDetectionsByKind.set(detection.kind, group);
  }
  for (const group of coldDetectionsByKind.values()) {
    group.sort((a, b) => a.pane.session.localeCompare(b.pane.session));
    for (const [index, detection] of group.entries()) {
      detection.identityAuditDelay = initialAuditDelayByIndex(
        index, group.length, identityCacheTtlMs,
      );
    }
  }

  const needsCodexMetadata = [...detections.values()].some((item) => item.kind === 'codex');
  const codex = needsCodexMetadata ? loadCodexSessions(codexHome) : null;
  const readPaneOutput = options.readCodexPaneOutput || readCodexPaneOutput;
  const codexPaneOutputs = new Map(await Promise.all([...detections.values()].flatMap(({ pane, kind }) => (
    kind === 'codex'
      ? [Promise.resolve().then(() => readPaneOutput(pane.session)).then((output) => [pane.session, output]).catch(() => [pane.session, ''])]
      : []
  ))));

  // 同一轮里已经被确定归属的 rollout, 不再作为其它 pane 的兜底候选。
  const claimedCodexIds = new Set();
  for (const agent of agents.values()) if (agent?.kind === 'codex' && agent.id) claimedCodexIds.add(agent.id);
  for (const {
    pane, process, kind, cwd, fingerprint, visiblePrompt, promptChanged,
    registered, explicitId: providerExplicitId, openSessionId, fdHint, identityAuditDelay,
  } of detections.values()) {
    const runtime = {
      startedAt: registered?.startedAt || process.startedAt,
      cwd: registered?.cwd || cwd,
      paneId: pane.paneId,
    };

    let agent;
    let cacheable = true;
    let cachePrompt = null;
    if (kind === 'codex') {
      const paneOutput = codexPaneOutputs.get(pane.session) || '';
      cachePrompt = visiblePrompt || latestCodexPrompt(paneOutput);
      const explicitId = process.command.match(new RegExp(`\\bresume\\s+(${UUID})`, 'i'))?.[1] || null;
      const remembered = codexPaneSessions.get(pane.session);
      const sameProcess = remembered?.pid === process.pid && remembered.startTicks === process.startTicks;
      // Managed-daemon clients can stay in their launch directory while the
      // active thread uses another workspace. Only trust the final TUI footer.
      const footer = stripCodexAnsi(paneOutput).trimEnd().split('\n').at(-1)
        ?.match(/^\s*(?:gpt-[\w.-]+|o\d[\w.-]*|codex[\w.-]*)\b.*?\s·\s(~(?:\/[^·]*|)|\/[^·]*)(?:\s·\s(.*))?$/i);
      const footerCwd = footer?.[1]?.trim();
      const paneCwd = normalizedPath(footerCwd?.startsWith('~')
        ? path.join(env.HOME || os.homedir(), footerCwd.slice(1))
        : footerCwd || (sameProcess && remembered.cwd) || runtime.cwd);
      const cwdMatches = new Map();
      // A daemon-backed CLI owns no rollout FDs; its startup resume argument
      // survives /new and thread switches. Reconcile the live conversation too.
      const visibleMatch = openSessionId ? { id: null, matched: false } : matchCodexHistorySession(paneOutput, codex.history, (id) => {
        if (!paneCwd) return true;
        if (!cwdMatches.has(id)) cwdMatches.set(id, normalizedPath(codexSessionCwd(id, codex)) === paneCwd);
        return cwdMatches.get(id);
      });
      // After a service restart, generic prompts may be all that remain in the
      // bounded capture. An exact title can disambiguate those cwd-checked
      // candidates, but a duplicate/truncated title is not an identity.
      const footerTitle = footer?.[2]?.split(' · ')[0]?.trim();
      const titledCandidates = !openSessionId && !visibleMatch.id && footerTitle
        ? [...visibleMatch.candidates].filter((id) => codex.names.get(id) === footerTitle)
        : [];
      // OSC pane titles survive scrollback truncation and compaction. They are
      // useful only as an exact, cwd-checked unique name, never a prefix or a
      // newest-file guess. The spinner is presentation, not part of the name.
      const nativeTitle = stripCodexAnsi(pane.title || '').replace(/^[\u2800-\u28ff]\s*/u, '')
        .match(/^(.+) \| ([^|]+)$/u);
      const nativeCandidates = nativeTitle && paneCwd && path.basename(paneCwd) === nativeTitle[2]
        ? [...codex.names].filter(([id, name]) => name === nativeTitle[1]
          && normalizedPath(codexSessionCwd(id, codex)) === paneCwd
          && (!visibleMatch.matched || visibleMatch.candidates.has(id))).map(([id]) => id) : [];
      const nativeId = nativeCandidates.length === 1 ? nativeCandidates[0] : null;
      const replyMatch = !openSessionId && !visibleMatch.id && visibleMatch.candidates.size > 1
        ? matchCodexReply(paneOutput, visibleMatch.candidates, codex) : { id: null, present: false };
      const visibleId = visibleMatch.id || replyMatch.id || nativeId
        || (!replyMatch.present && titledCandidates.length === 1 ? titledCandidates[0] : null);
      const verifiedVisibleId = codex.starts.some((item) => item.id === visibleId) ? visibleId : null;
      if (promptChanged && !explicitId && !visibleMatch.matched) cacheable = false;
      const rememberedId = (!replyMatch.present || replyMatch.matches?.includes(remembered?.id))
        && (!visibleMatch.observed || visibleMatch.candidates.has(remembered?.id))
        && (!nativeTitle || nativeCandidates.includes(remembered?.id))
        && sameProcess
        && codex.starts.some((item) => item.id === remembered.id)
        ? remembered.id : null;
      const startedId = !openSessionId && !verifiedVisibleId && !rememberedId && visibleMatch.matched
        ? uniqueCodexStartMatch(process, codex, claimedCodexIds) : null;
      let id = openSessionId || verifiedVisibleId || rememberedId
        || (replyMatch.present || (nativeTitle && !nativeId) || (visibleMatch.observed && !visibleMatch.candidates.size) ? null : visibleMatch.matched
          ? (visibleMatch.candidates.has(startedId) ? startedId : null)
            || uniqueCodexResumeWriterMatch(
              process, codex, visibleMatch.candidates, claimedCodexIds,
            )
          : sameProcess ? null : explicitId || resolveCodexSessionId(process, codex));
      if (openSessionId || verifiedVisibleId) codexPaneSessions.set(pane.session, { pid: process.pid, startTicks: process.startTicks, id, cwd: paneCwd });
      // Remember invalidation too: a subsequent blank screen must not resurrect
      // the startup resume id. A new process gets its own initial binding.
      if ((visibleMatch.observed || nativeTitle) && !id) codexPaneSessions.set(pane.session, { pid: process.pid, startTicks: process.startTicks, id: null, cwd: paneCwd });
      let name = codex.names.get(id) || codexPreview(id, codex);
      if (!name && !visibleMatch.observed && !nativeTitle && (!sameProcess || id)) {
        const paneIdentity = parseCodexRename(paneOutput);
        if (paneIdentity && (!id || paneIdentity.id === id)) {
          id = paneIdentity.id;
          name = paneIdentity.name || codex.names.get(id) || codexPreview(id, codex);
        }
      }
      if (id) claimedCodexIds.add(id);
      agent = { kind: 'codex', id, name, ...runtime };
    } else if (kind === 'agy') {
      agent = { kind: 'agy', id: openSessionId, name: pane.session, ...runtime };
    } else if (kind === 'claude') {
      const id = registered?.id || providerExplicitId;
      const name = findClaudeSlug(id, claudeHome, now) || pane.session;
      agent = { kind: 'claude', id, name, ...runtime };
    } else {
      // A bare --resume selects a transcript inside Qoder's TUI, so its start time is
      // not an identity. Prefer the runtime registry and explicit UUID, then the main
      // transcript the live process has actually opened.
      const id = registered?.id || providerExplicitId || openSessionId;
      agent = {
        kind: 'qodercli',
        id,
        name: pane.session,
        matchByStart: !isQoderResumeCommand(process.command),
        ...runtime,
      };
    }
    agents.set(pane.session, agent);
    if (identityCache && identityCacheTtlMs > 0 && agent.id && cacheable) {
      identityCache.set(pane.session, {
        fingerprint,
        pid: process.pid,
        startTicks: process.startTicks,
        fdHint,
        expiresAt: now + identityAuditDelay,
        agent: { ...agent },
        prompt: cachePrompt,
      });
    }
  }
  const attachedPids = new Set([...trees.values()].flat().map((process) => process.pid));
  const detachedSessionIds = findDetachedAgentSessionIdsFromProc(attachedPids, {
    procRoot,
    codexPids: [...trees.values()].flat().filter(process => (
      /(?:^|[ /])codex(?:\s|$)/i.test(process.command)
    )).map(process => process.pid),
    observationCache: options.detachedProcessObservationCache,
  });
  for (const agent of agents.values()) {
    if (agent.id && detachedSessionIds.has(agent.id)) agent.hasBackgroundProcess = true;
  }
  return agents;
}
