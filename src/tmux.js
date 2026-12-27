import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, constants, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { detectPaneAgents, resolveAgentSessionMtime } from './agents.js';
import { clampTerminalGrid } from '../public/terminal-utils.js';
import { parseQoderQuestion, QoderQuestionTracker } from './qoder-question.js';
import { agyCommandMenu } from './agy-command-menu.js';
import { agyInputCursor, observedAgyInput } from './agy-input-history.js';
import { parseCodexQuestion } from './codex-question.js';
import { qoderTaskPanel, stopQoderTasks } from './qoder-stop.js';
import { redrawTerminalPane } from './terminal-redraw.js';
import { terminalDiagnostics } from './terminal-diagnostics.js';
import { parseSessionCommandMenu } from '../public/remote-command-output.js';
import {
  AGENT_PROVIDER_IDS,
  CLIENT_IDS,
  buildClientLaunchCommand,
  isValidClient,
} from './provider-registry.js';
export { parseQoderQuestion } from './qoder-question.js';

const exec = promisify(execFile);
const qoderQuestions = new QoderQuestionTracker();
const SESSION_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const THREAD_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const PANE_ID = /^%\d+$/;
const CLIENTS = [...CLIENT_IDS];
const AGENT_CLIENTS = new Set(AGENT_PROVIDER_IDS);
const SHELL_COMMANDS = new Set([
  'bash',
  'sh',
  'zsh',
  'fish',
  'dash',
  'ash',
  'ksh',
  'csh',
  'tcsh',
  'tmux',
]);
const CODEX_BACKGROUND_WAIT = {
  test(line) {
    const label = /^(?:[•◦·]\s+)?(waiting for back.*)$/iu.exec(line)?.[1].toLowerCase();
    if (!label) return false;
    const full = 'waiting for background terminal';
    // Narrow panes ellipsize the status label before its timer/interrupt hint.
    // Reduced motion hides the bullet. Require the exact label/timer or a clipped
    // prefix, not explanatory prose that happens to begin with the same words.
    return label === full || (label.startsWith(`${full} (`)
      && /^\((?:\d[^()\n]*(?:\)|…)|…)(?:\s+·.*)?$/u.test(label.slice(full.length + 1)))
      || (label.endsWith('…') && full.startsWith(label.slice(0, -1).trimEnd()));
  },
};

const AGY_RUNNING_SUBAGENT = {
  test(line) {
    const detail = /^●\s+Agent\([^)]+\)\s+(.+)$/u.exec(line)?.[1];
    if (!detail) return false;
    const fields = detail.split(/\s*[·›]\s*|\s{2,}/u);
    // Completed rows can retain the last tool action alongside “worked 12s”.
    if (fields.some(field => /^(?:done|completed|failed|killed|cancelled|blocked|error)\b|^worked\s+\d/iu.test(field))) return false;
    return fields.some(field => /^(?:reading files?|editing files?|finding files|reading page|sending input|searching web|using browser|running command)\b|^(?:thinking|processing|running)(?:…|\.\.\.)?$/iu.test(field)
      || /^\d+(?:\.\d+)?(?:ms|[hms])(?:\s*\d+(?:\.\d+)?[hms])*$/u.test(field));
  },
};
// An agent waiting on the model sleeps on a socket at 0% CPU, so the process tree cannot
// tell working from idle. Each agent does render its own busy affordance, so read that
// instead. `lines` is how many trailing non-empty lines of the visible pane a marker may
// appear on, counted separately per marker because the two sit at different heights.
//
// Claude Code's spinner is the dependable busy signal, and it is structural rather than
// lexical: a gerund, an ellipsis, then an elapsed timer in parentheses ("Gesticulating…
// (1m 58s · ↓ 6.1k tokens)"). The finished turn keeps the same glyph but drops both the
// ellipsis and the parentheses ("Worked for 45s"), so the shape separates them while the
// randomised verb cannot.
//
// "esc to interrupt" used to be a usable second source, because the older footer only
// carried it while a turn was in flight. Newer builds keep it in the permanent shortcut
// hint, so an idle pane matched it and the session sat on "working" forever. There is no
// lexical way to tell the old busy footer from the new idle one, so the spinner is now
// the only busy marker; both live busy captures in the tests carry it.
//
// Background footer markers are kept narrow so a transcript line like "Ran 1 shell
// command" cannot pin the indicator on. Codex can retain a completed terminal count in
// its footer, so resolveAgentBackgroundState verifies it against a live owned process.
export const AGENT_SCREEN_MARKERS = {
  agy: {
    busy: { patterns: [/…\s*\((?:[^()]+ · )?esc to cancel\)$/iu] },
    background: { patterns: [/^●\s+\[\d{2}:\d{2}:\d{2}\]\s+.+\s+running$/u, AGY_RUNNING_SUBAGENT] },
  },
  claude: {
    busy: { lines: 12, patterns: [/^[^\p{L}\n]{0,4}\p{L}+…\s*\(\d/u] },
    background: { lines: 1, patterns: [/\b\d+\s+(?:shell|monitor|task)s?\b/i] },
  },
  codex: {
    busy: { lines: 6, patterns: [/esc to interrupt/i, /^[\s•·]*(?:working|thinking)\b/i, CODEX_BACKGROUND_WAIT] },
    background: { lines: 6, patterns: [/\b\d+\s+background\s+terminals?\s+running\b/i] },
  },
  // qodercli's footer reads "⠋ Generating... (esc to cancel, 25s)" while a turn runs.
  // Its composer and status details are rendered below that row, so the marker can sit
  // farther from the bottom than it does in Codex or Claude. Anchor on the elapsed timer
  // inside the parentheses: a modal offering "esc to cancel" carries no timer, and the
  // bare spinner glyph shows up in other widgets too.
  qodercli: {
    busy: { lines: 16, patterns: [/\(esc to cancel,\s*\d/i] },
    // Background waits and context-summary task counts are checked structurally below.
    background: { lines: 16, patterns: [] },
  },
};

// Identity, not activity. The process tree is authoritative, but it does not cross an ssh
// hop: an agent running on the far side of a jump host leaves no local descendant, so
// detectPaneAgents sees nothing and the session falls back to its foreground command.
// These markers name the agent from what it draws instead. Keep them narrow: Codex must
// own the final pane footer, so a completed transcript followed by a shell prompt does not
// keep the pane classified as an Agent.
export const AGENT_SCREEN_IDENTITY = {
  codex: [/^(?:gpt-[\w.-]+|o\d[\w.-]*|codex[\w.-]*)\b.*\s·\s(?:~(?:\/|$)|\/)/i],
  qodercli: [/·\s*ctx\s*[\u2580-\u259f]+\s*\d+%\s*·/],
};

export function identifyAgentFromScreen(output) {
  const lines = screenLines(output).slice(-6);
  for (const [kind, patterns] of Object.entries(AGENT_SCREEN_IDENTITY)) {
    const candidates = kind === 'codex' ? [lines[codexComposerFooterRow(lines)] || ''] : lines;
    if (candidates.some((line) => patterns.some((pattern) => pattern.test(line)))) return kind;
  }
  return null;
}

export function resolvePaneAgent(detectedAgent, output, pane) {
  if (detectedAgent) return detectedAgent;
  const kind = identifyAgentFromScreen(output);
  if (!kind || !pane?.session || !PANE_ID.test(pane.paneId || '')) return null;
  return { kind, id: null, name: pane.session, paneId: pane.paneId };
}
// A working pane repaints at least once a second; allow a missed poll before going idle.
const SCREEN_ACTIVITY_WINDOW_MS = 6_000;
const PANE_ACTIVITY_GRACE_MS = 2_000;
const PANE_SCREEN_AUDIT_MS = 30_000;
const PANE_SCREEN_AUDIT_LIMIT = 8;
const screenActivity = new Map();
const agentIdentityCache = new Map();
const paneProcessTreeCache = new Map();
const detachedProcessObservationCache = new Map();
const paneScreenCache = new Map();
let supportsWindowSizePromise;

export function validateSessionName(name) {
  return typeof name === 'string' && SESSION_NAME.test(name);
}

export function validateClient(client) {
  return isValidClient(client);
}

export function resolveSessionClientCommand(client, mode = 'new') {
  return buildClientLaunchCommand(client, mode);
}

export function supportsWindowSizeOption(version) {
  const match = /tmux\s+(\d+)\.(\d+)/.exec(version);
  return Boolean(match && (Number(match[1]) > 2 || Number(match[1]) === 2 && Number(match[2]) >= 9));
}

export function detectWindowSizeSupport() {
  supportsWindowSizePromise ||= exec('tmux', ['-V']).then(({ stdout }) => supportsWindowSizeOption(stdout));
  return supportsWindowSizePromise;
}

export function withoutTmuxEnvironment(environment) {
  const { TMUX: _tmux, TMUX_PANE: _tmuxPane, ...clean } = environment;
  return clean;
}

function tmuxStatusRows(status) {
  if (status === 'on') return 1;
  if (status === 'off') return 0;
  const rows = Number(status);
  return Number.isInteger(rows) && rows > 0 ? rows : 0;
}

export function parseSessions(output) {
  if (!output.trim()) return [];
  return output.trim().split('\n').map((line) => {
    const [name, windows, attached, created, activity, width, height, status] = line.split('\t');
    return {
      name,
      windows: Number(windows),
      attached: Number(attached),
      createdAt: Number(created) * 1000,
      activityAt: Number(activity) * 1000,
      width: Number(width),
      height: Number(height) + tmuxStatusRows(status),
    };
  });
}

export function findLinkedWindowSessions(output, session) {
  if (!output.trim()) return [];
  const windows = output.trim().split('\n').map((line) => {
    const [name, windowId, active] = line.split('\t');
    return { name, windowId, active: active === '1' };
  });
  const target = windows.find((window) => window.name === session && window.active);
  if (!target) return [];
  return [...new Set(windows
    .filter((window) => window.windowId === target.windowId && window.name !== session)
    .map((window) => window.name))];
}

export async function getLinkedWindowSessions(name) {
  if (!validateSessionName(name)) throw new Error('无效的会话名');
  const { stdout } = await exec('tmux', ['list-windows', '-a', '-F', '#{session_name}\t#{window_id}\t#{window_active}']);
  return findLinkedWindowSessions(stdout, name);
}

export function parsePanes(output) {
  if (!output.trim()) return [];
  return output.trim().split('\n').map((line) => {
    const [session, windowActive, paneActive, pid, paneId, currentCommand, windowActivity, title] = line.split('\t');
    return {
      session,
      pid: Number(pid),
      paneId,
      score: Number(windowActive) + Number(paneActive),
      currentCommand: (currentCommand || 'bash').trim().toLowerCase(),
      windowActivityAt: Number(windowActivity || 0) * 1000,
      ...(title ? { title } : {}),
    };
    }).filter((pane) => pane.session);
}

export function mergeWindowActivity(sessions, panes) {
  const latestBySession = new Map();
  for (const pane of panes) {
    latestBySession.set(pane.session, Math.max(
      latestBySession.get(pane.session) || 0,
      pane.windowActivityAt || 0,
    ));
  }
  return sessions.map((session) => ({
    ...session,
    activityAt: Math.max(session.activityAt, latestBySession.get(session.name) || 0),
  }));
}

function stripAnsi(input) {
  return String(input).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function normalizeCommand(command) {
  const first = stripAnsi(command).trim().split(/\s+/)[0] || '';
  const unquoted = first.replace(/^["']|["']$/g, '');
  const normalized = unquoted.includes('/') ? unquoted : unquoted.replaceAll('\\', '/');
  return (normalized.split('/').at(-1) || '').toLowerCase();
}

function isShellCommand(command) {
  return SHELL_COMMANDS.has(normalizeCommand(command));
}

function screenLines(output) {
  return String(output || '')
    .split('\n')
    .map((line) => stripAnsi(line).trim())
    .filter((line) => line.length > 0);
}

function hasQoderBackgroundWait(lines) {
  const tail = lines.slice(-AGENT_SCREEN_MARKERS.qodercli.background.lines);
  // Qoder's transient wait item has a star spinner, not the ordinary info icon.
  // It exists while the main turn is idle and in-process background agents run.
  const start = tail.findLastIndex(line => /^[✶-✺]\s+Waiting for\b/u.test(line));
  if (start < 0) return false;
  const composer = tail.findLastIndex(line => /^>(?:\s|$)/u.test(line));
  if (composer >= 0 && composer < start) return false;
  const boundary = tail.findIndex((line, index) => index > start && SCREEN_SEPARATOR.test(line));
  const label = tail.slice(start, boundary < 0 ? tail.length : boundary).join(' ');
  // Join wrapped lines, but require the whole live label immediately above the
  // controls. Later output, quoted prose and a zero count must not keep it alive.
  return /^[✶-✺]\s+Waiting for [1-9]\d* background agents? to finish$/u.test(label);
}

function hasQoderBackgroundTasks(lines) {
  const tail = lines.slice(-AGENT_SCREEN_MARKERS.qodercli.background.lines);
  const end = tail.findLastIndex(line => SCREEN_SEPARATOR.test(line));
  // Only the live context summary above the composer owns this count. A quoted
  // badge, a draft, or a retired Qoder screen followed by a shell prompt does not.
  if (end < 0 || tail.length !== end + 2 || !/^.+ Model(?:\s*·|$)/u.test(tail[end + 1])) return false;
  const composer = tail.slice(0, end).findLastIndex(line => SCREEN_SEPARATOR.test(line));
  if (composer < 0 || !/^[>*](?:\s|$)/u.test(tail[composer + 1] || '')) return false;
  const start = tail.slice(0, composer).findLastIndex(line => SCREEN_SEPARATOR.test(line));
  if (start < 0) return false;
  const summary = tail.slice(start + 1, composer).join(' ');
  return /(?:^|[·|])\s*[1-9]\d*\s+Background tasks?\s*(?:[·|]|$)/iu.test(summary);
}

export function resolveScreenSignals(output, markers) {
  if (!markers) return { busy: false, background: false };
  const rows = cleanScreenRows(output);
  return {
    busy: markerRow(rows, markers.busy) >= 0,
    background: markers === AGENT_SCREEN_MARKERS.qodercli
      ? hasQoderBackgroundWait(screenLines(output)) || hasQoderBackgroundTasks(screenLines(output))
      : markerRow(rows, markers.background) >= 0,
  };
}

function elapsedActivityText(lines, markers) {
  const activeLine = lines[markerRow(lines, markers.busy)];
  const match = activeLine?.match(/\((?:esc to cancel,\s*)?(?:(\d+)m\s*)?(\d+)s\b/i)
    || (markers === AGENT_SCREEN_MARKERS.agy && activeLine?.match(/(?:\.\.\.|…)\s*(?:(\d+)m\s*)?(\d+)s\s*$/iu));
  if (!match) return '';
  if (!match[1]) return `${Number(match[2])}秒`;
  return `${Number(match[1])}分${String(Number(match[2])).padStart(2, '0')}秒`;
}

function activityLabel(kind, lines) {
  if (kind === 'qodercli') return '正在生成';
  if (kind === 'agy') {
    const spinner = lines[markerRow(lines, AGENT_SCREEN_MARKERS.agy.busy)]?.trim() || '';
    if (/Running command(?:\.\.\.|…)/iu.test(spinner)) return '正在运行命令';
    if (/(?:Reading|Exploring)(?:\s+files?)?(?:\.\.\.|…)/iu.test(spinner)) return '正在查看文件';
    if (/Editing(?:\s+files?)?(?:\.\.\.|…)/iu.test(spinner)) return '正在修改文件';
    if (/Searching(?:\.\.\.|…)/iu.test(spinner)) return '正在搜索';
    if (/Thinking(?:\.\.\.|…)/iu.test(spinner)) return '正在思考';
  }
  if (kind === 'codex' && CODEX_BACKGROUND_WAIT.test(
    lines[markerRow(lines, AGENT_SCREEN_MARKERS.codex.busy)]?.trim() || '',
  )) return '等待后台进程';
  const action = [...lines].reverse()
    .map((line) => /^[•●]\s*(.+)$/.exec(line.trim())?.[1] || '')
    .find((line) => line && !/^(?:working|thinking)\b/i.test(line));
  if (!action) return '正在处理';
  if (/^(?:ran|running|run|executed|executing)\b/i.test(action)) return '正在运行命令';
  if (/^(?:explored|exploring|read|reading|opened|opening|inspected|inspecting|viewed|viewing)\b/i.test(action)) return '正在查看文件';
  if (/^(?:updated|updating)\s+(?:the\s+)?plan\b/i.test(action)) return '正在更新计划';
  if (/^(?:edited|editing|modified|modifying|applied|applying|wrote|writing|added|adding|deleted|deleting|patched|patching|created|creating)\b/i.test(action)) return '正在修改文件';
  if (/^(?:searched|searching|search)\b/i.test(action)) return '正在搜索';
  if (/\b(?:tool|mcp)\b/i.test(action)) return '正在调用工具';
  return '正在处理';
}

// Only fixed labels and elapsed time leave the server; pane text itself never reaches
// the browser. Requiring a live marker also prevents a completed transcript item such
// as "Ran npm test" from remaining visible as current activity.
export function resolveAgentActivityText(kind, output) {
  const markers = AGENT_SCREEN_MARKERS[kind];
  if (!markers) return '';
  const lines = cleanScreenRows(output);
  const signals = resolveScreenSignals(output, markers);
  if (!signals.busy && !signals.background) return '';
  if (!signals.busy) return '后台任务运行中';
  const label = activityLabel(kind, lines);
  const elapsed = elapsedActivityText(lines, markers);
  return elapsed ? `${label} · ${elapsed}` : label;
}

const LIVE_OUTPUT_MAX_LINES = 12;
const LIVE_OUTPUT_MAX_LINE_LENGTH = 320;
const SLASH_OUTPUT_MAX_LINES = 30;
const SCREEN_SEPARATOR = /^[─━═-]{8,}$/u;

function cleanScreenRows(output) {
  return String(output || '').split('\n').map((line) => stripAnsi(line)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\s+$/, ''));
}

function codexStatusEnd(rows) {
  const last = codexComposerFooterRow(rows);
  if (last < 0) return rows.length;
  const composer = rows.findLastIndex(line => /^[»›>❯](?:\s|$)/u.test(line));
  if (composer < 0 || !rows.slice(composer + 1, last).every(line => !line || /^ {2}/u.test(line))) return rows.length;
  // Measure from the live composer's top, not the pane bottom: wrapped drafts and
  // their text are neither status rows nor evidence that an Agent is running.
  return composer;
}

const AGY_ACTIVE_FOOTER = /^(?:esc to cancel|Press up to edit queued messages)(?:\s|$)/iu;

function agyChecklistEnd(rows, busyRow, limit = rows.length) {
  let end = busyRow;
  if (busyRow < 0 || busyRow + 1 >= limit || !/^\s*⎿\s+\S/u.test(rows[busyRow + 1] || '')) return end;
  end = busyRow + 1;
  while (end + 1 < limit && /^\s{4,}\S/u.test(rows[end + 1] || '')) end += 1;
  return end;
}

function agySpinnerAboveComposer(above, matches, queuedFooter) {
  let index = above.findLastIndex(line => line.trim());
  if (index < 0 || matches(above[index])) return index;
  if (queuedFooter) {
    let boundary = index;
    while (boundary >= 0) {
      const raw = above[boundary];
      const trimmed = raw.trim();
      if (SCREEN_SEPARATOR.test(trimmed) || /^>(?:\s|$)/u.test(trimmed)
        || /^[●○]\s/u.test(raw) || /^[\u2801-\u28FF]\s+\S/u.test(trimmed)
        || /^\s*└\s*Tip:/iu.test(raw) || /^\s*⎿\s+\S/u.test(raw)) break;
      boundary -= 1;
    }
    let firstQueued = -1;
    for (let cursor = boundary + 1; cursor <= index; cursor += 1) {
      if (/^\s*▸(?:\s|$)/u.test(above[cursor])) {
        firstQueued = cursor;
        break;
      }
    }
    if (firstQueued >= 0) index = firstQueued - 1;
  }
  while (index >= 0 && !above[index].trim()) index -= 1;
  if (index >= 0 && /^\s*└\s*Tip:/iu.test(above[index])) {
    index -= 1;
    while (index >= 0 && !above[index].trim()) index -= 1;
  }
  if (index >= 0) {
    let check = index;
    while (check >= 0 && /^\s{4,}\S/u.test(above[check])) check -= 1;
    if (check >= 0 && /^\s*⎿\s+\S/u.test(above[check])) {
      index = check - 1;
      while (index >= 0 && !above[index].trim()) index -= 1;
    }
  }
  if (index < 0) return -1;
  const candidate = above[index].trim();
  return /^[\u2801-\u28FF]\s+\S/u.test(candidate) || matches(candidate) ? index : -1;
}

function agyMarkerRow(rows, marker) {
  const composer = rows.findLastIndex((line, i) => /^>(?:\s|$)/u.test(line.trim())
    && SCREEN_SEPARATOR.test(rows[i - 1]?.trim() || ''));
  if (composer < 0) return -1;
  const matches = line => marker.patterns.some(pattern => pattern.test(line.trim()));
  if (marker === AGENT_SCREEN_MARKERS.agy.busy) {
    const above = rows.slice(0, composer - 1);
    const last = above.findLastIndex(line => line.trim());
    if (last < 0 || matches(above[last])) return last;
    const footer = rows.findLast(line => line.trim())?.trim() || '';
    if (!AGY_ACTIVE_FOOTER.test(footer) || !rows.slice(composer + 1).some(line => SCREEN_SEPARATOR.test(line.trim()))) return -1;
    return agySpinnerAboveComposer(above, matches, /^Press up to edit queued messages(?:\s|$)/iu.test(footer));
  }
  // AGY lists tasks between separators below the input. The /tasks count alone
  // doesn't identify which tasks are running, and the transcript can quote either.
  const start = rows.findIndex((line, i) => i > composer && SCREEN_SEPARATOR.test(line.trim()));
  const end = rows.findLastIndex(line => SCREEN_SEPARATOR.test(line.trim()));
  if (start < 0 || end <= start) return -1;
  const footer = rows.slice(end + 1).map(line => line.trim()).filter(Boolean);
  if (footer.length > 1 || (footer.length && !/^(?:\? for shortcuts|esc to cancel|Press up to edit queued messages)\b|(?:^|·\s*)\d+ (?:task\(s\) · \/tasks|subagent\(s\)(?: · \/(?:tasks|agents))?)$/iu.test(footer[0]))) return -1;
  return rows.findIndex((line, i) => i > start && i < end && matches(line));
}

function markerRow(rows, marker) {
  if (marker === AGENT_SCREEN_MARKERS.agy.busy || marker === AGENT_SCREEN_MARKERS.agy.background) {
    return agyMarkerRow(rows, marker);
  }
  const codex = marker === AGENT_SCREEN_MARKERS.codex.busy || marker === AGENT_SCREEN_MARKERS.codex.background;
  const candidates = (codex ? rows.slice(0, codexStatusEnd(rows)) : rows)
    .map((line, index) => ({ index, text: line.trim() }))
    .filter(({ text }) => text)
    .slice(-marker.lines)
    .filter(({ text }) => marker.patterns.some((pattern) => pattern.test(text)));
  return [...candidates].reverse().find(({ text }) => (
    /\((?:esc to cancel,\s*)?(?:\d+m\s*)?\d+s\b/i.test(text)
  ))?.index ?? candidates.at(-1)?.index ?? -1;
}

function compactLiveOutput(rows, maxLines = LIVE_OUTPUT_MAX_LINES) {
  const compact = [];
  for (const line of rows) {
    if (SCREEN_SEPARATOR.test(line.trim())) continue;
    const clipped = line.length > LIVE_OUTPUT_MAX_LINE_LENGTH
      ? `${line.slice(0, LIVE_OUTPUT_MAX_LINE_LENGTH - 1)}…`
      : line;
    if (!clipped && !compact.at(-1)) continue;
    compact.push(clipped);
  }
  while (compact.length && !compact[0]) compact.shift();
  while (compact.length && !compact.at(-1)) compact.pop();
  if (compact.length <= maxLines) return compact;
  return [compact[0], '  …', ...compact.slice(-(maxLines - 2))];
}

function qoderLiveOutput(rows, end) {
  const searchStart = Math.max(0, end - 32);
  const history = rows.slice(searchStart, end);
  const userRow = history.findLastIndex((line) => /^>\s/.test(line.trimStart()));
  const thinkingRow = history.findLastIndex((line) => line.trim() === 'Thinking');
  const activityRow = history.findIndex((line) => /^(?:[│▫▪▸◎◉]\s|Thinking$)/u.test(line.trimStart()));
  const start = thinkingRow > userRow
    ? searchStart + thinkingRow
    : userRow >= 0
      ? searchStart + userRow + 1
      : activityRow >= 0
        ? searchStart + activityRow
        : Math.max(searchStart, end - 12);
  return compactLiveOutput(rows.slice(start, end + 1), 18).join('\n');
}

function qoderIdleOutput(rows) {
  const composerRow = rows.findLastIndex((line, index) => {
    if (/Type your message or @path\/to\/file/i.test(line)) return true;
    // Narrow Qoder panes wrap the placeholder. Require the complete widget text
    // between separators so wrapped explanation text is not a composer boundary.
    if (!/^\s*[>*]\s+Type(?:\s|$)/u.test(line)) return false;
    const previous = rows.slice(0, index).findLast(row => row.trim());
    if (!previous || !SCREEN_SEPARATOR.test(previous.trim())) return false;
    const end = rows.findIndex((row, offset) => offset > index && SCREEN_SEPARATOR.test(row.trim()));
    return end > index && rows.slice(index, end).map(row => row.trim()).join(' ')
      .replace(/^[>*]\s+/u, '') === 'Type your message or @path/to/file';
  });
  let end = composerRow >= 0 ? composerRow - 1 : rows.findLastIndex((line) => line.trim());
  if (composerRow >= 0) {
    const boundary = rows.slice(0, composerRow)
      .findLastIndex((line) => SCREEN_SEPARATOR.test(line.trim()));
    if (boundary >= 0) {
      end = boundary - 1;
      const priorBoundary = rows.slice(0, boundary)
        .findLastIndex((line) => SCREEN_SEPARATOR.test(line.trim()));
      const footerHints = rows.slice(priorBoundary + 1, boundary).filter((line) => line.trim());
      if (priorBoundary >= 0 && footerHints.length && footerHints.every((line) => (
        /Shift\+Tab|accept edits|plan mode|bypass permissions|\bskills?\b/i.test(line)
      ))) end = priorBoundary - 1;
    }
  }
  while (end >= 0 && !rows[end].trim()) end -= 1;
  if (end < 0) return '';
  const visible = rows.slice(0, end + 1);
  const hasUserMessage = visible.some((line) => /^>\s+\S/.test(line.trimStart()));
  const isWelcomeScreen = visible.some((line) => /\bQoder CLI\b/i.test(line))
    && visible.some((line) => /Tips for getting started|Signed in/i.test(line));
  if (!hasUserMessage && isWelcomeScreen) return '';
  return qoderLiveOutput(rows, end);
}

function claudeIdleOutput(rows) {
  // A full disk can drop a completed transcript record even though Claude rendered the
  // answer. Keep only the visible answer ending at Claude's explicit completion row;
  // recap, composer and status rows below it are interface state, not model output.
  const end = rows.findLastIndex((line) => (
    /^[^\p{L}\d\n]{1,4}\p{L}+\s+for\s+(?:(?:\d+h|\d+m)\s*)*\d+s\b/iu.test(line.trim())
  ));
  if (end < 0) return '';
  const searchStart = Math.max(0, end - 24);
  const promptRow = rows.slice(searchStart, end)
    .findLastIndex((line) => /^[❯>]\s+\S/u.test(line.trimStart()));
  const start = promptRow >= 0 ? searchStart + promptRow + 1 : searchStart;
  return compactLiveOutput(rows.slice(start, end + 1), 18).join('\n');
}

// Return the current action block exactly as it appears in the visible tmux pane. The
// block is bounded to keep polling cheap and rendered with textContent in the browser.
// `allowTail` covers a repainting modal that temporarily hides the normal busy marker.
export function resolveAgentLiveOutput(kind, output, { allowTail = false } = {}) {
  const markers = AGENT_SCREEN_MARKERS[kind];
  if (!markers) return '';
  const rows = cleanScreenRows(output);
  const busyRow = markerRow(rows, markers.busy);
  const backgroundRow = markerRow(rows, markers.background);
  const anchorRow = busyRow >= 0 ? busyRow : backgroundRow;
  let end = kind === 'agy' && busyRow >= 0 ? agyChecklistEnd(rows, busyRow) : anchorRow;
  if (end < 0) {
    if (!allowTail) return '';
    end = rows.findLastIndex((line) => line.trim());
  }
  if (end < 0) return '';

  // Qoder's pending history uses a different visual grammar from Codex and Claude:
  // "Thinking" and │ rails for reasoning, then ▫/▪/▸ rows for tool calls. Its
  // loading row sits above the composer and status bar. Treat that row as the lower
  // boundary and keep the current visible history above it instead of looking for the
  // •/● bullets used by the other Agent TUIs.
  if (kind === 'qodercli') {
    if (busyRow >= 0) return qoderLiveOutput(rows, end);
    if (allowTail) return qoderIdleOutput(rows);
  }

  const searchEnd = anchorRow >= 0 ? anchorRow : end;
  const searchStart = Math.max(0, searchEnd - 18);
  let start = -1;
  for (let index = searchEnd - 1; index >= searchStart; index -= 1) {
    if (/^[•●]\s/.test(rows[index].trimStart())) {
      start = index;
      break;
    }
  }
  if (start < 0) {
    const separator = rows.slice(searchStart, searchEnd).findLastIndex((line) => SCREEN_SEPARATOR.test(line.trim()));
    start = separator >= 0 ? searchStart + separator + 1 : Math.max(searchStart, searchEnd - 4);
  }
  return compactLiveOutput(rows.slice(start, end + 1)).join('\n');
}

export function resolveAgentSessionLiveOutput(agent, hasRunningProcess, screenSignals, output) {
  if (!agent) return '';
  if (agent.kind === 'claude' && !hasRunningProcess) {
    const completed = claudeIdleOutput(cleanScreenRows(output));
    if (completed) return completed;
  }
  // Qoder history can lag or be unavailable when the CLI runs behind ssh, so keep its
  // bounded pane result after the spinner disappears instead of trusting the SDK alone.
  const keepVisible = agent.kind === 'qodercli';
  if (!keepVisible && !hasRunningProcess && agent.id) return '';
  return resolveAgentLiveOutput(agent.kind, output, {
    allowTail: keepVisible || !agent.id || Boolean(
      screenSignals?.animating && !screenSignals.busy && !screenSignals.background,
    ),
  });
}

// Shell sessions have no structured turn boundary, so expose only the bounded tail of
// the currently visible pane. This is the same screen a tmux client sees, not scrollback.
export function resolveShellLiveOutput(output) {
  const rows = cleanScreenRows(output);
  while (rows.length && !rows[0]) rows.shift();
  while (rows.length && !rows.at(-1)) rows.pop();
  return rows.slice(-LIVE_OUTPUT_MAX_LINES).map((line) => (
    line.length > LIVE_OUTPUT_MAX_LINE_LENGTH
      ? `${line.slice(0, LIVE_OUTPUT_MAX_LINE_LENGTH - 1)}…`
      : line
  )).join('\n');
}

export function resolveSlashCommandOutput(output, maxLines = SLASH_OUTPUT_MAX_LINES) {
  const rows = cleanScreenRows(output);
  while (rows.length && !rows[0]) rows.shift();
  while (rows.length && !rows.at(-1)) rows.pop();
  const modalEnd = rows.findLastIndex((line) => /^\s*[╰└╚].*[╯┘╝]\s*$/u.test(line));
  const modalStart = modalEnd < 0 ? -1 : rows.slice(0, modalEnd)
    .findLastIndex((line) => /^\s*[╭┌╔].*[╮┐╗]\s*$/u.test(line));
  const visible = modalStart >= 0
    ? rows.slice(modalStart + 1, modalEnd).map((line) => {
      const content = /^\s*[│║](.*)[│║]\s*$/u.exec(line)?.[1];
      return content == null ? line.trim() : content.trim();
    })
    : rows.slice(-maxLines);
  while (visible.length && !visible[0]) visible.shift();
  while (visible.length && !visible.at(-1)) visible.pop();
  return visible.slice(-maxLines).map((line) => (
    line.length > LIVE_OUTPUT_MAX_LINE_LENGTH
      ? `${line.slice(0, LIVE_OUTPUT_MAX_LINE_LENGTH - 1)}…`
      : line
  )).join('\n');
}

function resolveCodexUsageOutput(output) {
  const rows = cleanScreenRows(output);
  const start = rows.findLastIndex((line) => /^\s*\/usage(?:\s+daily)?\s*$/iu.test(line));
  if (start < 0) return '';
  const promptOffset = rows.slice(start + 1)
    .findIndex((line) => /^\s*[»›>❯]\s+Ask Codex to do anything\s*$/iu.test(line));
  const visible = rows.slice(start + 1, promptOffset < 0 ? rows.length : start + 1 + promptOffset);
  while (visible.length && !visible[0]) visible.shift();
  while (visible.length && !visible.at(-1)) visible.pop();
  return visible.slice(-SLASH_OUTPUT_MAX_LINES).map((line) => (
    line.length > LIVE_OUTPUT_MAX_LINE_LENGTH
      ? `${line.slice(0, LIVE_OUTPUT_MAX_LINE_LENGTH - 1)}…`
      : line
  )).join('\n');
}

function resolveCodexLocalCommandOutput(output, initialScreen, text) {
  if (output === initialScreen) return '';
  const picker = codexPickerRows(output);
  if (picker?.some(line => /^[›>❯]\s*\d+\./u.test(line))) {
    const heading = picker.findLastIndex(line => /^(?:Skills|Usage)$/u.test(line));
    return [...picker.slice(Math.max(0, heading)), CODEX_PICKER_HINT].join('\n');
  }
  const rows = cleanScreenRows(output);
  const start = rows.findLastIndex(line => line.trim() === text.trim());
  if (start < 0 || agentComposerState(output, '') !== 'empty') return '';
  const prompt = rows.findLastIndex(line => /^[»›>❯](?:\s|$)/u.test(line));
  if (prompt <= start) return '';
  const body = rows.slice(start + 1, prompt);
  // Async commands may show Loading before echoing their command. Do not mistake
  // an earlier invocation (and its following status box) for the current result.
  if (body.some(line => /^\s*\/[a-z][\w-]*(?:\s|$)/iu.test(line) || /\bLoading\b/iu.test(line))) return '';
  return resolveSlashCommandOutput(body.join('\n'), 256);
}

// Where a marker sits on screen keeps moving: queued messages replace the interrupt hint,
// a custom statusline adds a row, and a modal such as /usage hides the footer outright.
// Whether the pane is repainting at all survives every one of those, and it needs no
// knowledge of the agent's interface, so it also covers agents we have never inspected.
// A working agent always animates something, at minimum the elapsed seconds in its
// spinner, while an idle pane is byte for byte identical between polls.
export function resolveScreenActivity(previous, output, now) {
  const hash = screenHash(output);
  if (!previous) return { hash, changedAt: 0 };
  return { hash, changedAt: previous.hash === hash ? previous.changedAt : now };
}

function screenHash(output) {
  return createHash('sha1').update(String(output || '')).digest('hex');
}

function capturePane(paneId, execTmux = exec, joinWrapped = false, preserveStyles = false) {
  if (!paneId) return Promise.resolve('');
  return execTmux('tmux', ['capture-pane', '-p', ...(joinWrapped ? ['-J'] : []), ...(preserveStyles ? ['-e'] : []), '-t', paneId])
    .then(({ stdout }) => stdout).catch(() => '');
}

function capturePaneHistory(paneId, execTmux = exec) {
  if (!paneId) return Promise.resolve('');
  return execTmux('tmux', [
    'capture-pane', '-p', '-S', `-${SLASH_OUTPUT_HISTORY_LINES}`, '-t', paneId,
  ]).then(({ stdout }) => stdout).catch(() => '');
}

function parsePaneCaptureBatch(output, markers) {
  const captures = [];
  let cursor = 0;
  for (const { begin, end } of markers) {
    const startMarker = `${begin}\n`;
    const start = output.indexOf(startMarker, cursor);
    const finish = output.indexOf(end, start + startMarker.length);
    if (start < 0 || finish < 0) return null;
    captures.push(output.slice(start + startMarker.length, finish));
    cursor = finish + end.length;
  }
  return captures;
}

export async function capturePanes(panes, execTmux = exec) {
  if (!panes.length) return [];
  const token = randomUUID();
  const markers = panes.map((_, index) => ({
    begin: `CODECK_CAPTURE:${token}:BEGIN:${index}`,
    end: `CODECK_CAPTURE:${token}:END:${index}`,
  }));
  const args = [];
  for (const [index, pane] of panes.entries()) {
    if (args.length) args.push(';');
    args.push(
      'display-message', '-p', markers[index].begin,
      ';', 'capture-pane', '-p', '-t', pane.paneId,
      ';', 'display-message', '-p', markers[index].end,
    );
  }
  try {
    const { stdout } = await execTmux('tmux', args, { maxBuffer: 8 * 1024 * 1024 });
    const captures = parsePaneCaptureBatch(stdout, markers);
    if (!captures) throw new Error('tmux batch capture was incomplete');
    return panes.map((pane, index) => [pane.session, captures[index]]);
  } catch {
    return Promise.all(panes.map(async (pane) => [
      pane.session, await capturePane(pane.paneId, execTmux),
    ]));
  }
}

export async function capturePaneSnapshots(panes, {
  cache = null,
  capture = capturePanes,
  now = Date.now(),
  force = false,
  forceSessions = null,
  auditAfterMs = PANE_SCREEN_AUDIT_MS,
  auditLimit = PANE_SCREEN_AUDIT_LIMIT,
} = {}) {
  if (!(cache instanceof Map)) return capture(panes);
  const safeAuditAfterMs = Number.isFinite(auditAfterMs) ? Math.max(0, auditAfterMs) : PANE_SCREEN_AUDIT_MS;
  const safeAuditLimit = Number.isFinite(auditLimit) ? Math.max(0, Math.floor(auditLimit)) : PANE_SCREEN_AUDIT_LIMIT;
  const selected = [];
  let audits = 0;
  for (const pane of panes) {
    const cached = cache.get(pane.session);
    const forced = force || (forceSessions instanceof Set && forceSessions.has(pane.session));
    const recentActivity = cached?.recentActivityUntil > now;
    const changed = cached
      && (cached.paneId !== pane.paneId
        || cached.pid !== pane.pid
        || cached.currentCommand !== pane.currentCommand
        || cached.windowActivityAt !== pane.windowActivityAt);
    const audit = cached && now - cached.capturedAt >= safeAuditAfterMs && audits < safeAuditLimit;
    if (!cached || forced || changed || cached.working || recentActivity || audit) {
      selected.push(pane);
      if (audit && !forced && !changed && !cached.working && !recentActivity) audits += 1;
    }
  }

  const captured = new Map(selected.length ? await capture(selected) : []);
  for (const pane of selected) {
    if (!captured.has(pane.session)) continue;
    const previous = cache.get(pane.session);
    const activityAge = now - pane.windowActivityAt;
    const recentActivityUntil = activityAge >= 0 && activityAge <= PANE_ACTIVITY_GRACE_MS
      ? pane.windowActivityAt + PANE_ACTIVITY_GRACE_MS
      : previous?.recentActivityUntil || 0;
    cache.set(pane.session, {
      paneId: pane.paneId,
      pid: pane.pid,
      currentCommand: pane.currentCommand,
      windowActivityAt: pane.windowActivityAt,
      capturedAt: now,
      recentActivityUntil,
      working: Boolean(previous?.working),
      screen: captured.get(pane.session),
    });
  }
  const activeSessions = new Set(panes.map((pane) => pane.session));
  for (const session of cache.keys()) {
    if (!activeSessions.has(session)) cache.delete(session);
  }
  return panes.map((pane) => [pane.session, cache.get(pane.session)?.screen || '']);
}

function readScreenSignals(session, screen, markers, now) {
  const activity = resolveScreenActivity(screenActivity.get(session), screen, now);
  screenActivity.set(session, activity);
  const animating = now - activity.changedAt < SCREEN_ACTIVITY_WINDOW_MS;
  if (!markers) return { busy: false, background: false, animating };
  return { ...resolveScreenSignals(screen, markers), animating };
}

export function resolveWorkingState({ agentKind, screenSignals, paneCommands }) {
  if (agentKind) {
    // A detached task can outlive the turn that started it. It only keeps the Agent
    // foreground-busy while the Agent still renders a running turn; background-only
    // work is represented separately so it cannot enable the stop action.
    return Boolean(screenSignals?.busy || (screenSignals?.animating && !screenSignals?.background));
  }
  return (paneCommands || []).some((command) => !isShellCommand(command));
}

export function resolveAgentBackgroundState({ agent, screenSignals }) {
  if (!agent) return false;
  if (agent.hasBackgroundProcess) return true;
  return (agent.kind === 'claude' || agent.kind === 'qodercli' || agent.kind === 'agy') && Boolean(screenSignals?.background);
}

export function sessionInteractionTime(session) {
  return Number(session?.interactionAt) || Number(session?.activityAt) || Number(session?.createdAt) || 0;
}

export function sortSessionsByCreated(sessions) {
  return [...(sessions || [])].sort((a, b) => (
    Number(b?.createdAt || 0) - Number(a?.createdAt || 0)
    || String(a?.name || '').localeCompare(String(b?.name || ''))
  ));
}

export function sortSessionsByInteraction(sessions) {
  return [...(sessions || [])].sort((a, b) => (
    sessionInteractionTime(b) - sessionInteractionTime(a)
    || Number(b?.createdAt || 0) - Number(a?.createdAt || 0)
    || String(a?.name || '').localeCompare(String(b?.name || ''))
  ));
}

export async function listSessions({ refreshAgentIdentities = false, refreshPaneSession = null } = {}) {
  try {
    const [{ stdout }, { stdout: paneOutput }] = await Promise.all([
      exec('tmux', ['list-sessions', '-F', '#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_created}\t#{session_activity}\t#{window_width}\t#{window_height}\t#{status}']),
      exec('tmux', ['list-panes', '-a', '-F', '#{session_name}\t#{window_active}\t#{pane_active}\t#{pane_pid}\t#{pane_id}\t#{pane_current_command}\t#{window_activity}\t#{pane_title}']),
    ]);
    const allPanes = parsePanes(paneOutput);
    const parsedSessions = mergeWindowActivity(parseSessions(stdout), allPanes);
    const panes = [...allPanes]
      .sort((a, b) => b.score - a.score)
      .filter((pane, index, all) => all.findIndex((item) => item.session === pane.session) === index);

    const paneCommandBySession = new Map();
    for (const pane of panes) paneCommandBySession.set(pane.session, pane.currentCommand);
    const paneBySession = new Map(panes.map((pane) => [pane.session, pane]));

    const paneCommandsBySession = new Map();
    for (const pane of allPanes) {
      const list = paneCommandsBySession.get(pane.session) || [];
      list.push(pane.currentCommand);
      paneCommandsBySession.set(pane.session, list);
    }

    const now = Date.now();
    const screensPromise = capturePaneSnapshots(panes, {
      cache: paneScreenCache,
      force: refreshAgentIdentities && !refreshPaneSession,
      forceSessions: refreshPaneSession ? new Set([refreshPaneSession]) : null,
    });
    const agentsPromise = detectPaneAgents(panes, process.env, {
      identityCache: agentIdentityCache,
      refreshIdentityCache: refreshAgentIdentities,
      processTreeCache: paneProcessTreeCache,
      detachedProcessObservationCache,
      paneOutputs: screensPromise.then((screens) => new Map(screens)),
    });
    const [agents, screens] = await Promise.all([agentsPromise, screensPromise]);
    const screenBySession = new Map(screens);

    // The process tree wins; the screen supplies a pending Agent when ssh hides it.
    const resolvedAgents = new Map();
    for (const pane of panes) {
      const agent = resolvePaneAgent(agents.get(pane.session), screenBySession.get(pane.session), pane);
      if (agent) resolvedAgents.set(pane.session, agent);
    }
    const agentKindBySession = new Map(
      [...resolvedAgents].map(([sessionName, agent]) => [sessionName, agent.kind]),
    );

    const screenSignalsBySession = new Map(
      [...screenBySession].map(([sessionName, screen]) => [
        sessionName,
        readScreenSignals(sessionName, screen, AGENT_SCREEN_MARKERS[agentKindBySession.get(sessionName)], now),
      ]),
    );
    for (const session of screenActivity.keys()) {
      if (!screenBySession.has(session)) screenActivity.delete(session);
    }

    const entries = parsedSessions
      .map((session) => {
        const detectedAgent = resolvedAgents.get(session.name) || null;
        const agentKind = agentKindBySession.get(session.name) || null;
        const screenSignals = screenSignalsBySession.get(session.name);
        const hasRunningProcess = resolveWorkingState({
          agentKind,
          screenSignals,
          paneCommands: paneCommandsBySession.get(session.name) || [],
        });
        const hasBackgroundProcess = resolveAgentBackgroundState({
          agent: detectedAgent,
          screenSignals,
        });
        const activity = detectedAgent && hasRunningProcess
          ? resolveAgentActivityText(agentKind, screenBySession.get(session.name))
            || (screenSignals?.background ? '后台任务运行中' : '正在处理')
          : '';
        const liveOutput = resolveAgentSessionLiveOutput(
          detectedAgent, hasRunningProcess, screenSignals, screenBySession.get(session.name),
        );
        const question = qoderQuestions.observe(session.name, detectedAgent, screenBySession.get(session.name));
        const commandMenu = agentKind === 'agy' && agyCommandMenu(screenBySession.get(session.name));
        const agent = detectedAgent ? {
          ...(commandMenu ? { commandMenu } : {}),
          ...detectedAgent,
          ...(question ? { question } : {}),
          ...(hasBackgroundProcess ? { hasBackgroundProcess: true } : {}),
          ...(activity ? { activity } : {}),
          ...(liveOutput ? { liveOutput } : {}),
        } : null;
        const shellLiveOutput = !agent ? resolveShellLiveOutput(screenBySession.get(session.name)) : '';
        const paneScreen = paneScreenCache.get(session.name);
        if (paneScreen) paneScreen.working = Boolean(detectedAgent && (hasRunningProcess || question || commandMenu
          || (agentKind === 'agy' && hasBackgroundProcess)));
        const fileMtime = agent?.id ? resolveAgentSessionMtime(agent, process.env, now) : null;
        const interactionAt = fileMtime ?? Math.max(Number(session.activityAt) || 0, Number(session.createdAt) || 0);
        const activityAt = fileMtime ?? session.activityAt;
        return {
          ...session,
          activityAt,
          interactionAt,
          agent,
          paneId: paneBySession.get(session.name)?.paneId,
          ...(shellLiveOutput ? { liveOutput: shellLiveOutput } : {}),
          currentCommand: paneCommandBySession.get(session.name) || 'bash',
          hasRunningProcess,
        };
      });
    return sortSessionsByCreated(entries);
  } catch (error) {
    if (error.code === 1) return [];
    throw error;
  }
}

function loadTmuxBuffer(bufferName, text) {
  return new Promise((resolve, reject) => {
    const child = execFile('tmux', ['load-buffer', '-b', bufferName, '-'], (error) => {
      if (error) reject(error);
      else resolve();
    });
    child.stdin.on('error', reject);
    child.stdin.end(text);
  });
}

async function verifiedSessionTarget({ provider, sessionName, threadId }, listTmuxSessions) {
  if (!validateClient(provider) || !validateSessionName(sessionName) || !THREAD_ID.test(threadId || '')) {
    throw new Error('会话信息无效，请刷新后重试');
  }
  const sessions = await listTmuxSessions({
    refreshAgentIdentities: true,
    refreshPaneSession: sessionName,
  });
  const session = sessions.find((candidate) => candidate.name === sessionName);
  if (!session) throw new Error('tmux 会话已不存在，请刷新后重试');

  if (provider === 'shell') {
    if (session.agent || threadId !== `tmux:shell:${sessionName}`) {
      throw new Error('tmux 会话与 Shell 对话不匹配，请刷新后重试');
    }
    if (!PANE_ID.test(session.paneId || '')) {
      throw new Error('无法安全确认 Shell pane，请刷新后重试');
    }
    return { paneId: session.paneId, session };
  }

  if (!AGENT_CLIENTS.has(provider)) throw new Error('会话信息无效，请刷新后重试');
  const expectedThreadId = session.agent?.id || `tmux:${provider}:${sessionName}`;
  if (session.agent?.kind !== provider || expectedThreadId !== threadId) {
    throw new Error('tmux 会话与 Agent 对话不匹配，请刷新后重试');
  }
  if (!PANE_ID.test(session.agent.paneId || '')) {
    throw new Error('无法安全确认 Agent pane，请刷新后重试');
  }
  return { paneId: session.agent.paneId, session };
}

let inputBufferSequence = 0;
const sessionInputQueues = new Map();
const sessionModeDirty = new Set();
const scrollShellCache = new Map();
const SCROLL_SHELL_CACHE_MS = 120;
const PASTE_SUBMIT_DELAY_MS = 80;
// Codex 0.153.2 treats Enter within its 120 ms paste-burst window as a newline.
const CODEX_PASTE_SUBMIT_DELAY_MS = 200;
const LITERAL_AGENT_INPUT_MAX_BYTES = 64 * 1024;
const SLASH_OUTPUT_DELAY_MS = 150;
const SLASH_OUTPUT_CAPTURE_ATTEMPTS = 12;
const USAGE_OUTPUT_CAPTURE_ATTEMPTS = 40;
const SLASH_OUTPUT_HISTORY_LINES = 120;
const QUEUED_INPUT_DELAY_MS = 60;
const QUEUED_INPUT_CAPTURE_ATTEMPTS = 5;
const MODEL_PICKER_CAPTURE_ATTEMPTS = 12;
const SLASH_COMMAND_OUTPUT_COMMANDS = new Set(['/status', '/model', '/usage', '/clear']);
const CODEX_MODEL_PICKER_TITLE = /^(?:select model and effort|select reasoning level for .+|advanced reasoning)$/iu;
const CODEX_PICKER_HINT = 'Press enter to confirm or esc to go back';
const CODEX_USAGE_PICKER_TITLE = /^Usage$/iu;
const CODEX_SKILLS_PICKER_TITLE = /^Skills$/iu;
const CODEX_QUEUED_INPUT_NOTICE = /Messages to be submitted after next tool call/iu;
const CODEX_QUEUED_INPUT_ACTION = /press esc to interrupt and send immediately/iu;

function hasCodexQueuedInput(output) {
  const text = screenLines(output).join(' ');
  return CODEX_QUEUED_INPUT_NOTICE.test(text) && CODEX_QUEUED_INPUT_ACTION.test(text);
}

function hasCodexActiveTurn(output) {
  const rows = screenLines(output).slice(-12);
  const activeRow = rows.findLastIndex((line) => (
    AGENT_SCREEN_MARKERS.codex.busy.patterns.some((pattern) => pattern.test(line))
      || CODEX_QUEUED_INPUT_NOTICE.test(line)
  ));
  if (activeRow < 0) return false;
  const composerRow = rows.findLastIndex((line) => /^[»›>❯](?:\s|$)/u.test(line));
  return composerRow <= activeRow;
}

async function releaseCodexQueuedInput({ paneId, execTmux, captureSessionPane, waitForQueuedInput }) {
  try {
    for (let attempt = 0; attempt < QUEUED_INPUT_CAPTURE_ATTEMPTS; attempt += 1) {
      await waitForQueuedInput();
      const screen = await captureSessionPane(paneId);
      if (hasCodexQueuedInput(screen)) {
        await execTmux(['send-keys', '-t', paneId, 'Escape']);
        return true;
      }
      // Waiting is busy for session status, but it is still the old turn. Keep
      // polling for Codex's queued-message notice before deciding to interrupt.
      const rows = screenLines(screen);
      const busyRow = markerRow(rows, AGENT_SCREEN_MARKERS.codex.busy);
      if (busyRow >= 0 && !CODEX_BACKGROUND_WAIT.test(rows[busyRow])) return false;
    }
  } catch { /* Input was delivered; a best-effort queue check must not report failure. */ }
  return false;
}

const SUBMIT_CONFIRM_ATTEMPTS = 3;
const SUBMIT_CONFIRM_DELAY_MS = 200;
const CODEX_PLACEHOLDER = 'Ask Codex to do anything';
// The goal badge can remain visible to the right of a clipped model/path.
const CODEX_CLIPPED_FOOTER = /^(?:gpt-[\w.-]+|o\d[\w.-]*|codex[\w.-]*)\b.*…(?:\s+Goal (?:achieved \([^()\n]+\)|(?:paused|stalled) \(\/goal resume\)))?$/iu;

function codexComposerFooterRow(rows) {
  const index = rows.findLastIndex(line => AGENT_SCREEN_IDENTITY.codex.some(pattern => pattern.test(line.trim()))
    || CODEX_CLIPPED_FOOTER.test(line.trim()));
  if (index < 0) return -1;
  // The model/path row bounds the composer; newer Codex versions put shortcuts
  // and warnings below it. Accept only this known chrome, not arbitrary tail text
  // from an overlay or a transcript. Join wrapped hints without changing draft rows.
  const tail = rows.slice(index + 1).join(' ').trim().replace(/\s+/gu, ' ');
  const hints = /^(?:(?:(?:← for agents · )?\? for shortcuts|enter\/esc latest · \? shortcuts|tab to queue(?: message)?)(?: ⚠\uFE0F? \d+ warnings? · f2 to view)?|⚠\uFE0F? \d+ warnings? · f2 to view)$/iu;
  const warningAt = tail.indexOf('⚠');
  const shortcut = (warningAt < 0 ? tail : tail.slice(0, warningAt)).trim().replace(/…$/u, '');
  const warning = warningAt < 0 ? '' : tail.slice(warningAt);
  const clippedHints = shortcut.length >= 10 && [
    '← for agents · ? for shortcuts', '? for shortcuts',
    'enter/esc latest · ? shortcuts', 'tab to queue message',
  ].some(hint => hint.startsWith(shortcut))
    && (!warning || /^⚠\uFE0F? \d+(?: warnings?)?(?: · f2(?: to view)?)?$/u.test(warning));
  return !tail || hints.test(tail) || clippedHints ? index : -1;
}

function hasDimComposerText(line, prefixLength) {
  let dim = false;
  let column = 0;
  let found = false;
  for (const part of line.split(/(\x1b\[[\d;]*m)/u)) {
    if (part.startsWith('\x1b[')) {
      const codes = part.slice(2, -1).split(';').map(Number);
      for (let index = 0; index < codes.length; index += 1) {
        const code = codes[index];
        // RGB/palette arguments can contain 0, 2 and 22; they are not attributes.
        if ([38, 48, 58].includes(code)) index += codes[index + 1] === 2 ? 4 : 2;
        else if (code === 0 || code === 22) dim = false;
        else if (code === 2) dim = true;
      }
    } else {
      for (const character of part) {
        if (column >= prefixLength && character.trim()) {
          if (!dim) return false;
          found = true;
        }
        column += 1;
      }
    }
  }
  return found;
}

function agentComposerState(output, text, provider = 'codex') {
  const rows = cleanScreenRows(output);
  const prompt = /^(\s*)[»›>❯](?: (.*))?$/u;
  const start = rows.findLastIndex((line) => prompt.test(line) && (text !== '' || /^\S/u.test(line)));
  if (start < 0) return 'unknown';
  if (rows.slice(Math.max(0, start - 2)).some((line) => (
    CODEX_MODEL_PICKER_TITLE.test(line) || /press enter to confirm/iu.test(line)
  ))) return 'other';
  const lastRow = codexComposerFooterRow(rows);
  // Codex clips its footer (including the path) on small terminals. Both preflight
  // and confirmation must still include every draft row above that final footer.
  const codexFooter = lastRow >= 0;
  const endOffset = codexFooter ? lastRow - start - 1
    : text === '' && provider === 'codex' ? -1 : rows.slice(start + 1).findIndex((line) => (
      SCREEN_SEPARATOR.test(line.trim()) || /^\s*⏵⏵/u.test(line)
    ));
  // A transcript prompt, clipped composer, or collapsed paste is not enough evidence
  // to press Enter. Require its visible lower boundary and the entire matching draft.
  if (endOffset < 0) return 'unknown';
  const match = prompt.exec(rows[start]);
  const indent = ' '.repeat(match[1].length + 2);
  const content = [match[2] || ''];
  for (const row of rows.slice(start + 1, start + 1 + endOffset)) {
    if (!row) content.push('');
    else if (row.startsWith(indent)) content.push(row.slice(indent.length));
    else return 'unknown';
  }
  const composer = content.join('\n').trimEnd();
  if (!composer) return 'empty';
  // A clipped placeholder looks exactly like a possible user draft. Only Codex's
  // faint rendering proves it is a placeholder, including after sending that text.
  if (CODEX_PLACEHOLDER.startsWith(composer)
    && hasDimComposerText(String(output).split('\n')[start], indent.length)) return 'empty';
  if (composer === CODEX_PLACEHOLDER && composer !== text.trimEnd()) return 'empty';
  if (/^\[Pasted (?:Content|content)\b/u.test(composer)) return 'unknown';
  return composer === text.replace(/\r\n?/gu, '\n').trimEnd() ? 'draft' : 'other';
}

function hasQoderPlaceholderCursor(line) {
  let inverse = false;
  let background = '';
  let column = 0;
  const cells = [];
  for (const part of line.split(/(\x1b\[[\d;]*m)/u)) {
    if (part.startsWith('\x1b[')) {
      const codes = part.slice(2, -1).split(';').map(Number);
      for (let index = 0; index < codes.length; index += 1) {
        const code = codes[index];
        if ([38, 48, 58].includes(code)) {
          const length = codes[index + 1] === 2 ? 4 : codes[index + 1] === 5 ? 2 : 0;
          if (!length) return false;
          if (code === 48) background = codes.slice(index, index + length + 1).join(';');
          index += length; // Color values are not SGR attributes, even if they are 7 or 27.
        } else if (code === 0) { inverse = false; background = ''; }
        else if (code === 7) inverse = true;
        else if (code === 27) inverse = false;
        else if (code === 49) background = '';
        else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) background = String(code);
      }
    } else {
      for (const character of part) {
        if (column >= 2) cells.push({ character, style: `${inverse}:${background}` });
        column += 1;
        if (column === 5) {
          // The cursor is the first placeholder space after " > " or " * ".
          // Require a single highlighted blank, not a selected/dimmed whole widget.
          return cells.every(cell => cell.character === ' ')
            && cells[0].style === cells[2].style && cells[1].style !== cells[0].style;
        }
      }
    }
  }
  return false;
}

function qoderComposerState(output, text, allowPasteSummary = false) {
  const rows = cleanScreenRows(output);
  const end = rows.findLastIndex(line => SCREEN_SEPARATOR.test(line.trim()));
  const footer = rows.slice(end + 1).filter(line => line.trim());
  // The model footer also carries effort, context-window and function-switch
  // settings. Those display fields are not evidence of a draft or modal.
  if (end < 0 || footer.length !== 1
    || !/^.+ (?:Model|模型)(?: · .+)?$/u.test(footer[0].trim())) return 'unknown';
  // Qoder can embed the session title in the composer's top border. The
  // environment/mode hints above that border are not part of the input.
  const start = rows.slice(0, end).findLastIndex(line => SCREEN_SEPARATOR.test(line.trim())
    || /^[─━═-]+ .+ [─━═-]+$/u.test(line.trim()));
  // Qoder's YOLO chat mode uses '*'; '!' and '(r:)' belong to shell/search.
  if (start < 0 || !/^ [>*](?: |$)/u.test(rows[start + 1] || '')) return 'unknown';
  const content = [rows[start + 1].slice(3)];
  for (const row of rows.slice(start + 2, end)) {
    if (!row) content.push('');
    else if (row.startsWith('   ')) content.push(row.slice(3));
    else return 'unknown';
  }
  const composer = content.join('\n').trimEnd();
  if (!composer) return 'empty';
  // A real draft can contain the placeholder too. Only the cursor BEFORE the
  // placeholder proves this is the empty widget, not user-authored text.
  const raw = String(output).split('\n')[start + 1];
  if (hasQoderPlaceholderCursor(raw)
    && ['Type your message or @path/to/file', '输入消息或 @path/to/file'].includes(content.map(line => line.trim()).join(' '))) {
    return 'empty';
  }
  // Qoder folds large pastes. This is readiness evidence only, and is accepted
  // solely after this transaction observed an empty composer before its paste.
  if (allowPasteSummary) {
    const summary = /^\[PastedText:(\d+)(lines|chars)(?:#\d+)?\]$/u.exec(composer.replace(/\s/gu, ''));
    if (summary && Number(summary[1]) === (summary[2] === 'lines' ? text.split('\n').length : text.length)) return 'draft';
  }
  return composer === text.replace(/\r\n?/gu, '\n').trimEnd() ? 'draft' : 'other';
}

function hasCodexSlashCompletionDraft(output, command) {
  const rows = cleanScreenRows(output);
  const prompt = /^\s*[»›>❯]\s+(\/\S+)\s*$/u;
  const start = rows.findLastIndex((line) => prompt.test(line));
  if (start < 0 || prompt.exec(rows[start])?.[1] !== command) return false;
  const menuRows = rows.slice(start + 1);
  while (menuRows.length && !menuRows.at(-1)) menuRows.pop();
  return menuRows.length === 2 && !menuRows[0]
    && menuRows[1].startsWith(`  ${command}  `);
}

// Only retry Enter, never the message text. Screen confirmation means the TUI no
// longer holds the draft, not that the Agent has executed it or persisted a turn.
export async function ensureAgentInputSubmitted({
  paneId, text, provider = 'codex', allowBusy = true,
  execTmux, capturePane, waitForSubmit, verifyPane, allowPasteSummary = false,
}) {
  if (!PANE_ID.test(paneId || '') || typeof text !== 'string' || !text.trim()) return 'unconfirmed';
  let retries = 0;
  let emptyCaptures = 0;
  const composerState = provider === 'qodercli'
    ? (screen, value) => qoderComposerState(screen, value, allowPasteSummary) : agentComposerState;
  try {
    for (let attempt = 0; attempt < SUBMIT_CONFIRM_ATTEMPTS + 2; attempt += 1) {
      await waitForSubmit(SUBMIT_CONFIRM_DELAY_MS);
      const screen = await capturePane(paneId, { joinWrapped: true });
      if (!String(screen || '').trim()) {
        if (provider === 'qodercli') continue;
        return 'unconfirmed';
      }
      const state = composerState(screen, text);
      if (state === 'other') return 'unconfirmed';
      if (provider === 'qodercli' && state === 'unknown') continue;
      if (provider !== 'qodercli' && state !== 'draft' && ((provider === 'codex' && hasCodexQueuedInput(screen))
        || (allowBusy && resolveScreenSignals(screen, AGENT_SCREEN_MARKERS[provider]).busy))) {
        return await verifyPane?.() ? 'submitted' : 'unconfirmed';
      }
      // A slow asynchronous paste may not have rendered during the first capture.
      if (state === 'empty') {
        emptyCaptures += 1;
        if (emptyCaptures >= 2) return await verifyPane?.()
          ? provider === 'qodercli' ? 'attempted' : 'submitted' : 'unconfirmed';
        continue;
      }
      emptyCaptures = 0;
      if (state !== 'draft' || retries >= SUBMIT_CONFIRM_ATTEMPTS) return 'unconfirmed';
      if (!await verifyPane?.()) return 'unconfirmed';
      if (composerState(await capturePane(paneId, { joinWrapped: true }), text) !== 'draft') return 'unconfirmed';
      await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, 'Enter']));
      retries += 1;
    }
  } catch { /* Text may already have arrived; never invite an automatic resend. */ }
  return 'unconfirmed';
}

function codexPickerRows(output) {
  const rows = cleanScreenRows(output).map((line) => {
    const content = /^\s*[│║](.*)[│║]\s*$/u.exec(line)?.[1];
    return (content == null ? line : content).trim();
  }).filter((line) => line && !/^[╭┌╔╰└╚].*[╮┐╗╯┘╝]$/u.test(line));
  const end = rows.findLastIndex((line) => /^(?:Press enter to |enter (?:select|open|confirm|default)\s*[·•])/iu.test(line));
  const hint = rows.slice(end).join(' ');
  // Require the hint to own the final pane rows. Old pickers in scrollback must
  // never authorize a selection in a later composer or approval dialog.
  if (end < 0 || !(hint.length >= 17 && CODEX_PICKER_HINT.startsWith(hint))
    && !/^enter (?:(?:select|open|confirm)\s*[·•]|default\s*[·•]\s*s session\s*[·•])\s*esc (?:back|cancel|close)$/iu.test(hint)) return null;
  const prompt = rows.slice(0, end).findLastIndex((line) => /^[»›>❯](?!\s*\d+\.)(?:\s|$)/u.test(line));
  return rows.slice(prompt + 1, end);
}

function hasCodexInputModal(output) {
  if (parseSessionCommandMenu('/usage', output)?.dashboard) return true;
  if (codexPickerRows(output)) return true;
  const rows = cleanScreenRows(output).map((line) => line.trim()).filter(Boolean);
  if (rows.at(-1) === 'Press enter to continue' && rows.some((line) => /^›\s+\d+\./u.test(line))) return true;
  const end = rows.findLastIndex((line) => line.startsWith('Press enter to confirm'));
  return end >= 0 && /^Press enter to confirm or esc to cancel(?: or .*|\.)?$/iu.test(rows.slice(end).join(' '));
}

function codexModelPicker(output) {
  const rows = codexPickerRows(output);
  if (!rows) return null;
  const titleRow = rows.findLastIndex((line) => CODEX_MODEL_PICKER_TITLE.test(line));
  const options = [];
  for (const rawLine of rows.slice(titleRow + 1)) {
    // At 37 columns, Medium (default)'s entire (current) badge becomes “…”.
    // Normalize only known reasoning labels, not arbitrary clipped menu text.
    const line = rawLine.replace(
      /^([›>❯]?\s*\d+\.\s+(?:Low|Medium|High|Extra high|Max|Ultra)(?: \(default\))?)\s+…(?=\s|$)/u,
      '$1 (current) ',
    );
    const match = /^([›>❯])?\s*\d+\.\s+(.+)$/u.exec(line.trim());
    if (!match) {
      if (options.length) options.at(-1).display += ` ${line}`;
      continue;
    }
    const current = /^(.*?)\s+\((current\)|cur[a-z]*…)(?:\s+(.*))?$/iu.exec(match[2]);
    if (current && current[2] !== 'current)' && !'current'.startsWith(current[2].slice(0, -1))) return null;
    const parts = current
      ? [current[1], current[3] || '']
      : match[2].split(/\s{2,}/u);
    const label = parts[0]?.trim();
    if (label) options.push({
      label, cursor: Boolean(match[1]),
      display: current && current[2] !== 'current)'
        ? line.replace(match[2], `${label} (current)${current[3] ? `  ${current[3]}` : ''}`)
        : line,
    });
  }
  if (!options.length || options.filter(option => option.cursor).length !== 1) return null;
  let title = rows[titleRow];
  if (!title) {
    if (options.every(option => /^(?:gpt-|o\d|codex)[\w.-]+(?:…)?$/iu.test(option.label))) title = 'Select Model and Effort';
    else if (options.length >= 2 && options.every(option => (
      /^(?:Low|Medium|High|Extra high|More reasoning…|Max|Ultra)(?: \(default\))?$/u.test(option.label)
    ))) title = 'Select Reasoning Level for current model';
    else return null;
  }
  if (new Set(options.map(option => option.label)).size !== options.length) return null;
  const terminalOutput = [
    title,
    ...(titleRow >= 0 ? rows.slice(titleRow + 1, rows.findIndex((line, index) => index > titleRow && /^[›>❯]?\s*\d+\./u.test(line))) : []),
    ...options.map(option => option.display),
    /enter default\s*[·•]\s*s session/iu.test(output) ? 'enter default · s session · esc back' : CODEX_PICKER_HINT,
  ].join('\n');
  return { terminalOutput, options, scopeSelection: /enter default\s*[·•]\s*s session/iu.test(output) };
}

function hasCodexUsagePicker(output) {
  const rows = codexPickerRows(output);
  if (!rows) return false;
  const start = rows.findLastIndex((line) => CODEX_USAGE_PICKER_TITLE.test(line));
  if (start < 0) return false;
  return rows.slice(start).some((line) => /^›\s*1\.\s+Show usage\b/iu.test(line));
}

function codexLocalCommandPicker(output) {
  if (codexModelPicker(output)) return 'model';
  const rows = codexPickerRows(output);
  if (!rows) return '';
  const candidates = [
    ['usage', rows.findLastIndex((line) => CODEX_USAGE_PICKER_TITLE.test(line))],
    ['skills', rows.findLastIndex((line) => CODEX_SKILLS_PICKER_TITLE.test(line))],
  ].filter(([, index]) => index >= 0).sort((left, right) => right[1] - left[1]);
  const [kind, start] = candidates[0] || [];
  if (start == null) return '';
  const choices = rows.slice(start + 1).filter(line => /^[›>❯]?\s*\d+\./u.test(line));
  const knownChoice = kind === 'usage'
    ? /^[›>❯]?\s*\d+\.\s+(?:Show usage|Redeem usage limit reset|View analytics|Redeem reset)\b/iu
    : /^[›>❯]?\s*\d+\.\s+(?:List skills|Enable\/Disable Sk)/iu;
  if (!choices.length || !choices.every(line => knownChoice.test(line))) return '';
  return kind;
}

function queueSessionInput(sessionName, operation) {
  const previous = sessionInputQueues.get(sessionName) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  sessionInputQueues.set(sessionName, current);
  return current.then(
    (result) => {
      if (sessionInputQueues.get(sessionName) === current) sessionInputQueues.delete(sessionName);
      return result;
    },
    (error) => {
      if (sessionInputQueues.get(sessionName) === current) sessionInputQueues.delete(sessionName);
      throw error;
    },
  );
}

function exitPaneModeThen(paneId, args) {
  return ['copy-mode', '-q', '-t', paneId, ';', ...args];
}

export function canWriteTerminalInputDirectly(sessionName) {
  return validateSessionName(sessionName)
    && !sessionInputQueues.has(sessionName)
    && !sessionModeDirty.has(sessionName);
}

export function markTerminalInputActivity(sessionName) {
  scrollShellCache.delete(sessionName);
}

// Raw CLI keys use the same transaction lane as autonomous sends and scrolling.
// Capability replies deliberately bypass this API to avoid blocking TUI redraws.
export function writeTerminalInput(sessionName, data, {
  write,
  isCurrent,
  skipCopyModeExit = false,
  execTmux = args => exec('tmux', args),
}) {
  if (!validateSessionName(sessionName)) throw new Error('无效的会话名');
  scrollShellCache.delete(sessionName);
  const canSkipCopyMode = skipCopyModeExit === true && !sessionModeDirty.has(sessionName);
  if (canSkipCopyMode && !sessionInputQueues.has(sessionName)) {
    if (!isCurrent()) return Promise.reject(new Error('终端连接或会话已切换，输入未发送'));
    try {
      write(data);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }
  return queueSessionInput(sessionName, async () => {
    if (!isCurrent()) throw new Error('终端连接或会话已切换，输入未发送');
    if (!skipCopyModeExit || sessionModeDirty.has(sessionName)) {
      await execTmux(['copy-mode', '-q', '-t', `=${sessionName}:`]);
      sessionModeDirty.delete(sessionName);
      if (!isCurrent()) throw new Error('终端连接或会话已切换，输入未发送');
    }
    write(data);
  });
}

const SAFE_TMUX_KEY_NAME = /^(?:[CMS]-){0,3}(?:Up|Down|Left|Right|Home|End|PPage|NPage|IC|DC|F(?:[1-9]|1[0-2]))$/u;

// Local textarea submissions are raw terminal bytes, including their final Enter.
// Unlike individual keys, they must not be interpreted by tmux's copy-mode key table.
export async function submitTerminalInput(sessionName, data, overrides = {}) {
  if (!validateSessionName(sessionName)) throw new Error('无效的会话名');
  const keyName = typeof overrides.keyName === 'string' && overrides.keyName ? overrides.keyName : null;
  if (keyName && !SAFE_TMUX_KEY_NAME.test(keyName)) {
    throw new Error('无效的终端按键序列');
  }
  const bracketedPaste = !keyName && overrides.bracketedPaste === true && typeof data === 'string'
    && data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~');
  // Native clipboard input is not constrained by the local textarea's size limit.
  if (!keyName && (typeof data !== 'string' || !data.length || (!bracketedPaste && data.length > 100_001))) {
    throw new Error('输入内容为空或过长');
  }
  return queueSessionInput(sessionName, async () => {
    const execTmux = overrides.execTmux || ((args) => exec('tmux', args));
    const isCurrent = overrides.isCurrent || (() => true);
    const checkConnection = () => {
      if (!isCurrent()) throw new Error('终端连接或会话已切换，输入未发送');
    };
    const currentPane = async () => {
      checkConnection();
      const { stdout } = await execTmux([
        'display-message', '-p', '-t', `=${sessionName}:`, overrides.requireAgy ? '#{session_name}\t#{pane_id}\t#{pane_current_command}' : '#{session_name}\t#{pane_id}',
      ]);
      const [name, paneId, ...extra] = stdout.trim().split('\t');
      if (overrides.requireAgy && extra.shift() !== 'agy') throw new Error('AGY 已退出或终端已切换，快捷消息未提交');
      if (name !== sessionName || !PANE_ID.test(paneId) || extra.length) {
        throw new Error('终端会话 pane 已变化，请重新连接后再发送');
      }
      checkConnection();
      return paneId;
    };
    const paneId = await currentPane();
    if (keyName) {
      await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, keyName]));
      sessionModeDirty.delete(sessionName);
      scrollShellCache.delete(sessionName);
      return;
    }
    const replaceCurrentDraft = async () => {
      if (overrides.replaceDraft !== true) return;
      const sessions = await (overrides.listTmuxSessions || listSessions)();
      const session = sessions.find(item => item.name === sessionName);
      const provider = session?.agent?.kind;
      if (['codex', 'claude', 'qodercli'].includes(provider) && !session.agent.question) {
        const capture = overrides.capturePane || (pane => capturePane(pane, exec, true, true));
        const screen = await capture(paneId);
        const state = provider === 'qodercli' ? qoderComposerState(screen, '') : agentComposerState(screen, '', provider);
        // This raw-input path also handles answers to native dialogs. Only replace
        // positively identified text drafts; ordinary keys/answers stay raw.
        if (state === 'other' && !hasCodexInputModal(screen)) await replaceComposerDraft({ provider, paneId,
          read: () => capture(paneId), verify: async () => await currentPane() === paneId, execTmux,
          wait: overrides.waitForInputSettle || (() => new Promise(resolve => setTimeout(resolve, PASTE_SUBMIT_DELAY_MS))) });
      }
    };
    const separateFinalEnter = overrides.separateFinalEnter === true && data.length > 1
      && !/[\r\n]/u.test(data.slice(0, -1)) && data.endsWith('\r');
    // xterm brackets a native paste for the outer tmux client. When bypassing that
    // client through paste-buffer, unwrap once and let tmux consult the pane's mode.
    const bufferData = bracketedPaste ? data.slice(6, -6) : separateFinalEnter ? data.slice(0, -1) : data;
    const bufferName = overrides.bufferName || `codeck_local_${process.pid}_${++inputBufferSequence}`;
    const loadBuffer = overrides.loadBuffer || loadTmuxBuffer;
    const waitForInputSettle = overrides.waitForInputSettle
      || (() => new Promise((resolve) => setTimeout(resolve, PASTE_SUBMIT_DELAY_MS)));
    try {
      await loadBuffer(bufferName, bufferData);
      if (await currentPane() !== paneId) throw new Error('终端会话 pane 已变化，输入未发送');
      // Buffer loading may yield while the CLI restores a leftover draft. Replace
      // the latest visible text immediately before this explicit owner's paste.
      await replaceCurrentDraft();
      checkConnection();
      await execTmux(exitPaneModeThen(paneId, [
        'paste-buffer', ...(bracketedPaste ? ['-p'] : []), '-r', '-d', '-b', bufferName, '-t', paneId,
      ]));
      sessionModeDirty.delete(sessionName);
      scrollShellCache.delete(sessionName);
      if (separateFinalEnter) {
        await waitForInputSettle();
        if (await currentPane() !== paneId) throw new Error('终端会话 pane 已变化，输入未发送');
        await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, 'Enter']));
      }
    } catch (error) {
      await execTmux(['delete-buffer', '-b', bufferName]).catch(() => {});
      throw error;
    }
  });
}

async function replaceComposerDraft({ provider, paneId, read, verify, execTmux, wait, question }) {
  const state = screen => provider === 'qodercli'
    ? qoderComposerState(screen, '') : agentComposerState(screen, '', provider);
  let screen = await read();
  for (let attempt = 0; state(screen) !== 'empty'; attempt++) {
    if (question || hasCodexInputModal(screen) || state(screen) !== 'other') {
      throw new Error('终端当前不是文本输入框，消息未发送；请先关闭或处理弹窗');
    }
    if (attempt >= 16) throw new Error('终端未响应草稿替换，消息未发送');
    if (!await verify()) throw new Error('终端会话已变化，消息未发送');
    await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId,
      ...Array.from({ length: 32 }, () => ['C-u', 'C-k']).flat()]));
    await wait();
    screen = await read();
  }
}

export async function sendSessionMessage({ provider, sessionName, threadId, text, isCurrent, expectedPaneId, requireIdle = false, nonInterrupting = false, replaceDraft = false, deferDraft = false }, overrides = {}) {
  if (typeof text !== 'string' || !text.trim() || text.length > 100_000) throw new Error('消息内容无效');
  if (!validateSessionName(sessionName)) throw new Error('会话信息无效，请刷新后重试');
  return queueSessionInput(sessionName, async () => {
    if (isCurrent && !isCurrent()) throw new Error('自主任务已暂停，消息未发送');
    const listTmuxSessions = overrides.listTmuxSessions || listSessions;
    const { paneId, session } = await verifiedSessionTarget(
      { provider, sessionName, threadId }, listTmuxSessions,
    );
    if ((isCurrent && !isCurrent()) || (expectedPaneId && paneId !== expectedPaneId)) {
      throw new Error('自主任务或会话已变化，消息未发送');
    }
    if (requireIdle && (session.hasRunningProcess || session.agent?.hasBackgroundProcess || session.agent?.question)) {
      throw new Error('终端正在工作或等待确认，自主消息未发送');
    }
    const invalidatePaneSnapshot = overrides.invalidatePaneSnapshot
      || ((name) => paneScreenCache.delete(name));
    invalidatePaneSnapshot(sessionName);
    const execTmux = overrides.execTmux || ((args) => exec('tmux', args));
    const command = text.startsWith('/') ? text.trim().match(/^\/\S+/)?.[0] || '' : '';
    const pasteDelay = provider === 'codex' && !command ? CODEX_PASTE_SUBMIT_DELAY_MS : PASTE_SUBMIT_DELAY_MS;
    const waitForPaste = overrides.waitForPaste
      || ((delay) => new Promise((resolve) => setTimeout(resolve, delay)));
    const verifyPane = async () => {
      try {
        const current = await verifiedSessionTarget({ provider, sessionName, threadId }, listTmuxSessions);
        return current.paneId === paneId && (!isCurrent || isCurrent());
      } catch { return false; }
    };
    if (provider === 'agy') {
      const capture = overrides.capturePane || capturePane;
      const liveCapture = Boolean(overrides.capturePane || !overrides.listTmuxSessions);
      const menu = session.agent?.commandMenu || ((command || liveCapture) && agyCommandMenu(await capture(paneId)));
      if (menu && !command) throw new Error('请先完成或关闭当前 AGY 菜单，再发送消息');
      if (menu) return { terminalOutput: menu.text, commandOutput: menu };
      const buffer = `codeck_agy_${process.pid}_${++inputBufferSequence}`;
      await (overrides.loadBuffer || loadTmuxBuffer)(buffer, text);
      let attempted = false;
      try {
        if (!await verifyPane()) throw new Error('AGY 对话已切换，消息未发送');
        attempted = true;
        await execTmux(exitPaneModeThen(paneId, ['paste-buffer', '-p', '-r', '-d', '-b', buffer, '-t', paneId]));
        await waitForPaste(PASTE_SUBMIT_DELAY_MS);
        if (!await verifyPane()) return { submissionStatus: 'unconfirmed' };
        const cursor = !command && await agyInputCursor(overrides.agyHistoryFile ?? `${homedir()}/.gemini/antigravity-cli/history.jsonl`);
        await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, 'Enter']));
        if (cursor && await observedAgyInput(cursor, threadId, text)) return { inputReceived: true, submissionStatus: 'submitted' };
        if (command) {
          const wait = overrides.waitForSlashOutput || (() => waitForPaste(SLASH_OUTPUT_DELAY_MS));
          for (let attempt = 0; attempt < MODEL_PICKER_CAPTURE_ATTEMPTS; attempt++) {
            await wait();
            const next = agyCommandMenu(await capture(paneId));
            if (next && await verifyPane()) return { terminalOutput: next.text, commandOutput: next };
          }
        }
        return {};
      } catch (error) {
        await execTmux(['delete-buffer', '-b', buffer]).catch(() => {});
        if (attempted) return { submissionStatus: 'unconfirmed' };
        throw error;
      }
    }
    const captureInputPane = overrides.capturePane
      || ((pane, { joinWrapped } = {}) => capturePane(pane, exec, joinWrapped, provider === 'codex' || provider === 'qodercli'));
    const checkWriter = screen => {
      if (provider === 'codex') {
        const footer = cleanScreenRows(screen).slice(-16).join(' ').replace(/\s+/gu, ' ').trim();
        if (/This conversation is open in another app.*\br retry\s+f fork\s+esc\/\^c\/q exit(?:\s+\^t transcript)?$/iu.test(footer)) {
          throw new Error('此对话正由其他客户端占用，消息未发送。请在原客户端关闭该对话，然后在普通终端按 R 重试。');
        }
      }
      return screen;
    };
    const captureCommandPane = overrides.captureSlashPane || overrides.capturePane
      || ((pane) => capturePaneHistory(pane, exec));
    if (provider === 'codex' && nonInterrupting && replaceDraft && !requireIdle && !session.agent?.question) {
      const screen = checkWriter(await captureInputPane(paneId, { joinWrapped: true }));
      if (agentComposerState(screen, '') === 'unknown' && !hasCodexInputModal(screen)) {
        if (!await verifyPane()) throw new Error('终端会话已变化，消息未发送');
        // Capture the events preceding recovery: the redraw itself destroys the
        // stale-layout evidence. Deliberately exclude conversation text.
        console.warn('[terminal-layout-recovery]', JSON.stringify({ sessionName, paneId,
          events: terminalDiagnostics.read(sessionName) }));
        const redraw = overrides.redrawCodexPane || (() => redrawTerminalPane(paneId, {
          execTmux, execStty: args => exec('stty', args, { timeout: 1000 }), wait: () => waitForPaste(pasteDelay),
        }));
        try { await redraw(); } catch {
          throw new Error('终端输入区域恢复失败，消息未发送；请重新连接终端后重试');
        }
        if (!await verifyPane()) throw new Error('终端会话已变化，消息未发送');
        if (agentComposerState(checkWriter(await captureInputPane(paneId, { joinWrapped: true })), '') === 'unknown') {
          throw new Error('终端输入区域尚未恢复，消息未发送；请重新连接终端后重试');
        }
      }
    }
    // An explicit submission owns the composer: replace its old draft, never append
    // to it. Keep this in the same pane queue as paste/Enter and scrolling. Automated
    // follow-up rounds do not inherit permission to erase later human input.
    if (replaceDraft && provider !== 'shell' && (provider !== 'codex' || requireIdle || nonInterrupting)) {
      await replaceComposerDraft({ provider, paneId, execTmux, question: session.agent?.question,
        read: async () => checkWriter(await captureInputPane(paneId, { joinWrapped: true })), verify: verifyPane, wait: () => waitForPaste(pasteDelay) });
    }
    if (requireIdle || nonInterrupting) {
      const screen = checkWriter(await captureInputPane(paneId, { joinWrapped: true }));
      const signals = resolveScreenSignals(screen, AGENT_SCREEN_MARKERS[provider]);
      const composer = provider === 'qodercli' ? qoderComposerState(screen, '') : agentComposerState(screen, '', provider);
      const empty = composer === 'empty';
      if (deferDraft && !replaceDraft && composer === 'other' && !session.agent?.question && !hasCodexInputModal(screen)) {
        return { submissionStatus: 'deferred' };
      }
      if (!empty || (requireIdle && (signals.busy || signals.background)) || session.agent?.question
        || hasCodexInputModal(screen) || !await verifyPane()) {
        if (provider === 'qodercli') return { submissionStatus: 'not-sent' };
        throw new Error('终端输入框未就绪，请先处理草稿或弹窗；未打断当前任务');
      }
    }
    let activeCodexInput = false;
    let qoderPasteReady = false;
    const prepareCodexComposer = async (matchingDraft = '') => {
      let screen = '';
      try {
        screen = await captureInputPane(paneId, { joinWrapped: true });
      } catch { /* Screen recognition is not an authorization gate for input. */ }
      checkWriter(screen);
      if (!await verifyPane()) throw new Error('终端会话 pane 已变化，请重新连接后再发送');
      if ((requireIdle || nonInterrupting) && agentComposerState(screen, '') !== 'empty') {
        throw new Error('终端出现草稿或弹窗，自主消息未发送');
      }
      activeCodexInput = !command && hasCodexActiveTurn(screen);
      if (parseSessionCommandMenu(matchingDraft, screen)) return 'command-picker';
      if (matchingDraft === '/usage' && hasCodexUsagePicker(screen)) return 'command-picker';
      const localPicker = codexLocalCommandPicker(screen);
      if (matchingDraft === '/model' && localPicker === 'model' && codexModelPicker(screen)) {
        return 'model-picker';
      }
      if (hasCodexInputModal(screen)) {
        if (!await verifyPane()) throw new Error('终端会话 pane 已变化，请重新连接后再发送');
        await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, 'Escape']));
        await waitForPaste(pasteDelay);
        if (!await verifyPane()) throw new Error('终端会话 pane 已变化，请重新连接后再发送');
        screen = checkWriter(await captureInputPane(paneId, { joinWrapped: true }));
        if (hasCodexInputModal(screen)) throw new Error('终端弹窗尚未关闭，消息未发送，请先取消弹窗后重试');
      }
      if (matchingDraft && (agentComposerState(screen, matchingDraft) === 'draft'
        || hasCodexSlashCompletionDraft(screen, matchingDraft))) return true;
      const initialRows = cleanScreenRows(screen);
      const lastPrompt = initialRows.findLastIndex((line) => /^[»›>❯](?:\s|$)/u.test(line));
      // An undimmed literal placeholder can itself be a user-authored draft.
      if (agentComposerState(screen, '') === 'empty'
        && (initialRows[lastPrompt]?.slice(2) !== CODEX_PLACEHOLDER
          || hasDimComposerText(String(screen).split('\n')[lastPrompt] || '', 2))) return false;
      if (activeCodexInput && (lastPrompt < 0 || hasCodexActiveTurn(initialRows.slice(lastPrompt + 1).join('\n')))) return false;
      // Ctrl+U/K delete towards both ends, including hard newlines at a line
      // boundary. Unlike Ctrl+C or a blind Escape they do not interrupt a turn.
      // Repeat for multi-line drafts; never depend on recognizing a model footer.
      for (let attempt = 0; attempt < 16; attempt += 1) {
        if (!await verifyPane()) throw new Error('终端会话 pane 已变化，请重新连接后再发送');
        const keys = Array.from({ length: 32 }, () => ['C-u', 'C-k']).flat();
        await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, ...keys]));
        await waitForPaste(pasteDelay);
        let next = '';
        try { next = await captureInputPane(paneId, { joinWrapped: true }); } catch { /* Best effort. */ }
        checkWriter(next);
        if (hasCodexInputModal(next)) throw new Error('终端弹窗尚未关闭，消息未发送，请先取消弹窗后重试');
        const state = agentComposerState(next, '');
        const rows = cleanScreenRows(next);
        const promptIndex = rows.findLastIndex((line) => /^[»›>❯](?:\s|$)/u.test(line));
        const promptText = rows[promptIndex]?.slice(1).trim() || '';
        const placeholder = CODEX_PLACEHOLDER.startsWith(promptText)
          && hasDimComposerText(String(next).split('\n')[promptIndex] || '', 2);
        const visibleDraft = state === 'other' || (promptText && !placeholder && promptText !== CODEX_PLACEHOLDER);
        if (!visibleDraft) return false;
      }
      throw new Error('终端草稿未能清除，消息未发送，请检查终端后重试');
    };
    const inputWasQueued = () => provider !== 'shell'
      && Boolean(session.hasRunningProcess || activeCodexInput);
    const shouldCheckQueuedInput = () => provider === 'codex' && !command
      && Boolean(session.hasRunningProcess || session.agent?.hasBackgroundProcess || activeCodexInput);
    const finishAgentInput = async () => {
      let terminalWorking = false;
      let submissionStatus = 'submitted';
      if (!nonInterrupting && shouldCheckQueuedInput()) {
        terminalWorking = await releaseCodexQueuedInput({
          paneId,
          execTmux,
          captureSessionPane: overrides.capturePane || capturePane,
          waitForQueuedInput: overrides.waitForQueuedInput
            || (() => new Promise((resolve) => setTimeout(resolve, QUEUED_INPUT_DELAY_MS))),
        });
      }
      // Codex 自己排队了就别再补 Enter; 否则确认那次 Enter 真被受理了 —— TUI 忙时
      // 它可能整个丢掉, 消息留在输入框里, 任务结束后也没人再按一次。
      if (provider !== 'shell' && !terminalWorking) {
        submissionStatus = await ensureAgentInputSubmitted({
          paneId,
          text,
          provider,
          allowBusy: !inputWasQueued(),
          allowPasteSummary: qoderPasteReady,
          execTmux,
          verifyPane,
          capturePane: captureInputPane,
          waitForSubmit: overrides.waitForSubmit
            || ((delay) => new Promise((resolve) => setTimeout(resolve, delay))),
        });
      }
      return {
        ...(provider === 'codex' || provider === 'qodercli'
          ? { submissionStatus }
          : (provider === 'claude' && submissionStatus === 'submitted' ? { submissionStatus } : {})),
        ...(terminalWorking ? { terminalWorking: true } : {}),
        ...(inputWasQueued() ? { inputWasQueued: true } : {}),
      };
    };
    // Literal key events keep ordinary single-line input ordered with Enter even when
    // an Agent TUI is too busy to apply an asynchronous bracketed-paste event promptly.
    const literalAgentInput = provider !== 'shell'
      && Buffer.byteLength(text, 'utf8') <= LITERAL_AGENT_INPUT_MAX_BYTES
      && !/[\u0000-\u001f\u007f]/u.test(text);
    const bufferName = overrides.bufferName || `codeck_remote_${process.pid}_${++inputBufferSequence}`;
    const loadBuffer = overrides.loadBuffer || loadTmuxBuffer;
    if (provider === 'qodercli' && literalAgentInput && !command
      && !text.endsWith('\\') && !/[\u0080-\u009f]/u.test(text)) {
      // Qoder handles a plain line ending in CR as one submit, even when its event
      // loop reads both together. Bracketed paste + a timed Enter can instead be
      // consumed in its paste-protection window after a busy redraw and add a newline.
      await loadBuffer(bufferName, `${text}\r`);
      let writing = false;
      try {
        if (!await verifyPane()) throw new Error('终端会话 pane 已变化，请重新连接后再发送');
        writing = true;
        await execTmux(exitPaneModeThen(paneId, [
          'paste-buffer', '-r', '-d', '-b', bufferName, '-t', paneId,
        ]));
      } catch (error) {
        await execTmux(['delete-buffer', '-b', bufferName]).catch(() => {});
        if (writing) return { submissionStatus: 'unconfirmed' };
        throw error;
      }
      return finishAgentInput();
    }
    if (literalAgentInput && !command && provider !== 'codex' && provider !== 'qodercli') {
      await loadBuffer(bufferName, text);
      try {
        if (isCurrent && !await verifyPane()) throw new Error('自主任务已暂停，消息未发送');
        // A normal line is raw terminal input, not an asynchronous bracketed paste.
        // Paste its bytes and Enter in one tmux command queue so another attached
        // terminal cannot insert a capability reply between the text and submission.
        await execTmux(exitPaneModeThen(paneId, [
          'paste-buffer', '-d', '-b', bufferName, '-t', paneId,
          ';', 'send-keys', '-t', paneId, 'Enter',
        ]));
      } catch (error) {
        await execTmux(['delete-buffer', '-b', bufferName]).catch(() => {});
        throw error;
      }
      return finishAgentInput();
    }
    if (literalAgentInput && command) {
      const bareCodexModel = provider === 'codex' && command === '/model' && text.trim() === command;
      const codexUsage = provider === 'codex' && command === '/usage';
      const bareCodexUsage = codexUsage && text.trim() === command;
      const bareCodexCommand = provider === 'codex' && text.trim() === command;
      const otherCodexCommand = provider === 'codex' && !SLASH_COMMAND_OUTPUT_COMMANDS.has(command);
      const composerRecovery = provider === 'codex'
        ? await prepareCodexComposer(bareCodexCommand ? command : '')
        : false;
      const existingCommand = composerRecovery === true;
      const existingCommandPicker = composerRecovery === 'command-picker';
      const existingModelPicker = composerRecovery === 'model-picker';
      const initialScreen = await captureCommandPane(paneId).catch(() => '');
      if ((provider === 'codex' || provider === 'qodercli' || isCurrent) && !await verifyPane()) {
        throw new Error('终端会话 pane 已变化，请重新连接后再发送');
      }
      if (existingCommandPicker && parseSessionCommandMenu(command, initialScreen)) return { terminalOutput: initialScreen };
      if (!existingModelPicker && !existingCommandPicker) {
        await execTmux(exitPaneModeThen(
          paneId,
          ['send-keys', '-l', '-t', paneId, '--', existingCommand ? ' '
            : bareCodexCommand ? `${command} ` : text],
        ));
        await waitForPaste(pasteDelay);
        if ((provider === 'codex' || provider === 'qodercli') && !await verifyPane()) return { submissionStatus: 'unconfirmed' };
        await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, 'Enter']));
      }
      if (!SLASH_COMMAND_OUTPUT_COMMANDS.has(command) && !otherCodexCommand) return {};
      const waitForSlashOutput = overrides.waitForSlashOutput
        || (() => new Promise((resolve) => setTimeout(resolve, SLASH_OUTPUT_DELAY_MS)));
      try {
        let screen = '';
        let modelPicker = null;
        let terminalOutput = '';
        const attempts = Math.max(
          bareCodexModel ? MODEL_PICKER_CAPTURE_ATTEMPTS : 1,
          bareCodexUsage || otherCodexCommand ? USAGE_OUTPUT_CAPTURE_ATTEMPTS : 1,
          SLASH_OUTPUT_CAPTURE_ATTEMPTS,
        );
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          await waitForSlashOutput();
          screen = await (bareCodexModel ? captureInputPane(paneId) : captureCommandPane(paneId));
          const commandPicker = provider === 'codex' && parseSessionCommandMenu(command, screen);
          if (commandPicker) { terminalOutput = commandPicker.raw; break; }
          modelPicker = bareCodexModel ? codexModelPicker(screen) : null;
          // Menus own the visible pane, not the scrollback that can still contain
          // older menus, status boxes, or loading notices.
          const localScreen = otherCodexCommand && codexPickerRows(screen)
            ? await captureInputPane(paneId) : screen;
          terminalOutput = modelPicker?.terminalOutput
            || (codexUsage ? resolveCodexUsageOutput(screen)
              : otherCodexCommand || provider === 'codex' && ['/status', '/clear'].includes(command)
                ? resolveCodexLocalCommandOutput(localScreen, initialScreen, text)
              : resolveSlashCommandOutput(screen));
          if (provider === 'codex' && command === '/clear' && screen !== initialScreen
            && agentComposerState(screen, '') === 'empty' && /OpenAI Codex/u.test(screen)
            && !cleanScreenRows(screen).some(line => line.trim() === '/clear')) {
            const reset = (await listTmuxSessions()).find(item => item.name === sessionName);
            if (reset?.agent?.kind === provider && reset.agent.paneId === paneId
              && reset.agent.id && reset.agent.id !== threadId) {
              return { completed: true, terminalOutput: '已清空当前对话。' };
            }
          }
          if (modelPicker) break;
          if (otherCodexCommand && terminalOutput && codexPickerRows(screen)) break;
          if (otherCodexCommand && !terminalOutput
            && hasCodexActiveTurn(screen) && !hasCodexActiveTurn(initialScreen)) return { terminalWorking: true };
          if (screen !== initialScreen && terminalOutput
            && !((bareCodexUsage || otherCodexCommand) && /\bLoading\b/iu.test(terminalOutput))
            && (provider !== 'codex' || agentComposerState(screen, '') === 'empty')) break;
        }
        if (bareCodexModel && !modelPicker) return {};
        if (bareCodexUsage && /\bLoading\.\.\./iu.test(terminalOutput)) return {};
        if (otherCodexCommand && /\bLoading\b/iu.test(terminalOutput)) return {};
        const signals = resolveScreenSignals(screen, AGENT_SCREEN_MARKERS[provider]);
        if (!signals.busy && !signals.background) {
          // A local command redraw (for example /status or /model) is complete work, not Agent
          // animation. Seed that exact frame as the new idle baseline so the next
          // session poll does not turn the ready indicator yellow for six seconds.
          screenActivity.set(sessionName, { hash: screenHash(screen), changedAt: 0 });
        }
        return terminalOutput ? {
          terminalOutput,
          ...(signals.busy || signals.background ? { terminalWorking: true } : {}),
        } : {};
      } catch {
        // The command was already delivered. A failed best-effort capture must not turn
        // a successful local CLI action into a send error.
        return {};
      }
    }
    if (provider === 'qodercli') {
      // A delayed Enter is only safe when we own a previously empty composer.
      if (qoderComposerState(await captureInputPane(paneId, { joinWrapped: true }), '') !== 'empty') {
        return { submissionStatus: 'not-sent' };
      }
    }
    await loadBuffer(bufferName, text);
    let pasted = false;
    try {
      if (provider === 'codex') await prepareCodexComposer();
      if ((provider === 'codex' || provider === 'qodercli' || isCurrent) && !await verifyPane()) {
        throw new Error('终端会话 pane 已变化，请重新连接后再发送');
      }
      // Agent TUIs handle bracketed paste asynchronously. If Enter arrives in the same
      // tmux command, it can be consumed before the composer finishes applying the paste,
      // leaving the text visible but unsent. Leave any pane mode atomically before each
      // input operation, and give the TUI one short processing window before submitting.
      await execTmux(exitPaneModeThen(
        paneId,
        ['paste-buffer', '-p', '-d', '-b', bufferName, '-t', paneId],
      ));
      pasted = true;
      if (provider === 'qodercli') {
        let ready = false;
        for (let attempt = 0; attempt < 25; attempt++) {
          await waitForPaste(SUBMIT_CONFIRM_DELAY_MS);
          if (!await verifyPane()) break;
          const state = qoderComposerState(await captureInputPane(paneId, { joinWrapped: true }), text, true);
          if (state === 'draft') { ready = true; qoderPasteReady = true; break; }
          if (state === 'other') break;
        }
        if (!ready) return { submissionStatus: 'unconfirmed' };
      } else await waitForPaste(pasteDelay);
      if ((provider === 'codex' || provider === 'qodercli' || isCurrent) && !await verifyPane()) {
        return { submissionStatus: 'unconfirmed', ...(inputWasQueued() ? { inputWasQueued: true } : {}) };
      }
      await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, 'Enter']));
    } catch (error) {
      await execTmux(['delete-buffer', '-b', bufferName]).catch(() => {});
      if ((provider === 'codex' || provider === 'qodercli') && pasted) {
        return { submissionStatus: 'unconfirmed', ...(inputWasQueued() ? { inputWasQueued: true } : {}) };
      }
      throw error;
    }
    return finishAgentInput();
  });
}

export async function answerSessionQuestion({ provider, sessionName, threadId, questionId, answer }, overrides = {}) {
  if (!['qodercli', 'codex'].includes(provider) || !validateSessionName(sessionName)
    || typeof questionId !== 'string' || !questionId || typeof answer !== 'string' || !answer || answer.length > 4_000) {
    throw new Error('无效的终端询问回答');
  }
  return queueSessionInput(sessionName, async () => {
    const listTmuxSessions = overrides.listTmuxSessions || listSessions;
    const tracker = overrides.questionTracker || qoderQuestions;
    const parseQuestion = provider === 'codex' ? parseCodexQuestion : parseQoderQuestion;
    const capture = overrides.capturePane || capturePane;
    const target = { provider, sessionName, threadId };
    const first = await verifiedSessionTarget(target, listTmuxSessions);
    // Refresh both identity and the actual visible screen immediately before input.
    const latest = await verifiedSessionTarget(target, listTmuxSessions);
    if (latest.paneId !== first.paneId) throw new Error('终端 pane 已变化，回答未发送');
    const screen = await capture(latest.paneId);
    const active = tracker.observe(sessionName, latest.session.agent, screen);
    const picker = parseQuestion(screen);
    if (!active || active.id !== questionId || !picker) throw new Error('询问已变化或已回答，回答未发送');
    const selectedOption = picker.options.findIndex(option => option.label === answer);
    if (selectedOption < 0) throw new Error('回答选项已变化，回答未发送');
    const selected = picker.options[selectedOption].index ?? selectedOption;
    // Qoder approval numeric keys select immediately. Do not traverse its feedback
    // editor: highlighting that row changes the visible plan and captures input.
    const selectionKey = picker.selectByNumber ? String(selected + 1) : 'Enter';
    const execTmux = overrides.execTmux || ((args) => exec('tmux', args));
    const waitForQuestion = overrides.waitForQuestion || (() => new Promise(resolve => setTimeout(resolve, 50)));
    const verifyPicker = async () => {
      const current = await verifiedSessionTarget(target, listTmuxSessions);
      if (current.paneId !== latest.paneId) throw new Error('终端 pane 已变化，回答未发送');
      const visible = await capture(current.paneId);
      const observed = tracker.observe(sessionName, current.session.agent, visible);
      if (observed?.id !== questionId) throw new Error('询问已变化或已回答，回答未发送');
      return parseQuestion(visible);
    };
    let cursor = picker.cursor;
    while (!picker.selectByNumber && cursor !== selected) {
      const direction = selected > cursor ? 'Down' : 'Up';
      const expected = cursor + (direction === 'Down' ? 1 : -1);
      await execTmux(exitPaneModeThen(latest.paneId, ['send-keys', '-t', latest.paneId, direction]));
      let moved = false;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await waitForQuestion();
        const frame = await verifyPicker();
        if (frame.cursor === expected) { moved = true; break; }
        if (frame.cursor !== cursor) throw new Error('终端选项位置已变化，回答未发送');
      }
      if (!moved) throw new Error('终端选项尚未更新，回答未发送，请重试');
      cursor = expected;
    }
    if ((await verifyPicker()).cursor !== cursor) throw new Error('终端选项位置已变化，回答未发送');
    // Consume before the write: an ambiguous tmux failure must never replay selection.
    tracker.consume(sessionName, questionId);
    try { await execTmux(exitPaneModeThen(latest.paneId, ['send-keys', '-t', latest.paneId, selectionKey])); }
    catch { throw new Error('回答送达状态未知，请检查普通终端，勿重复提交'); }
    paneScreenCache.delete(sessionName);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await waitForQuestion();
      const after = await capture(latest.paneId);
      const next = parseQuestion(after);
      if (after.trim() && (next ? next.fingerprint !== picker.fingerprint
        : !/^\s*(?:Approaching rate limits|Asking User|Permission Required(?: \(\d+ of \d+\))?)\s*$|Would\s+you\s+like\s+to\s+proceed\?|Exit\s+plan\s+mode\?/mu.test(after))) {
        return { submitted: true };
      }
    }
    throw new Error('选择已发送但终端未确认，请检查普通终端，勿重复提交');
  });
}

// All AGY command dialogs use the same native menu. Select only keys advertised
// in its current footer, or move the highlight to a visible model before applying.
function interactWithAgyMenu(target, { command, menuText, option, input, dismiss }, overrides) {
  return queueSessionInput(target.sessionName, async () => {
    const list = overrides.listTmuxSessions || listSessions;
    const { paneId } = await verifiedSessionTarget(target, list);
    const capture = overrides.capturePane || capturePane;
    const run = overrides.execTmux || (args => exec('tmux', args));
    const wait = overrides.waitForSlashOutput || (() => new Promise(resolve => setTimeout(resolve, 75)));
    const read = async () => agyCommandMenu(await capture(paneId));
    let menu = await read();
    if (dismiss && !menu) return { dismissed: false };
    if (!menu || menu.command !== command || (menuText !== undefined && menu.text !== menuText)) {
      throw new Error('终端菜单已变化，请查看当前菜单后重试');
    }
    const press = async (args) => {
      const latest = await verifiedSessionTarget(target, list);
      if (latest.paneId !== paneId || (await read())?.text !== menu.text) throw new Error('终端菜单已变化，操作未发送');
      await run(exitPaneModeThen(paneId, args));
      paneScreenCache.delete(target.sessionName);
      for (let i = 0; i < 10; i++) {
        await wait();
        const screen = await capture(paneId);
        if (!screen.trim()) continue;
        const next = agyCommandMenu(screen);
        if (next && next.text !== menu.text) return next;
        if (!next && /^>[^\n]*\n─{4,}\n(?:(?:[ \t]*●\s+[^\n]+\n)+─{4,}\n)?(?:\s*\n)*[^\n]*(?:for shortcuts|esc to (?:cancel|interrupt)|Press up to edit queued messages|\b(?:low|medium|high|xhigh|max)\s*·\s*\d+\s+(?:task|subagent)\(s\))[^\n]*\s*$/mu.test(screen)) return null;
      }
      const remaining = await read();
      if (!remaining) throw new Error('菜单操作已发送，终端尚未显示结果，请检查后再操作');
      return remaining;
    };
    if (menu.parsed.models?.includes(option) && !dismiss && input === undefined) {
      const models = menu.parsed.models;
      let index = models.indexOf(menu.parsed.highlighted);
      const end = models.indexOf(option);
      const step = end > index ? 1 : -1;
      while (index !== end) {
        menu = await press(['send-keys', '-t', paneId, step > 0 ? 'Down' : 'Up']);
        index += step;
        if (menu?.parsed.highlighted !== models[index]) throw new Error('终端模型列表已变化，请重新选择');
      }
    } else {
      if (input !== undefined && !dismiss) {
        if (!menu.parsed.textEntry || typeof input !== 'string' || !input || input.length > 512 || /[\x00-\x1f\x7f]/u.test(input)) {
          throw new Error('当前菜单不接受此文本');
        }
        const buffer = `codeck_agy_${process.pid}_${++inputBufferSequence}`;
        await (overrides.loadBuffer || loadTmuxBuffer)(buffer, input);
        try {
          menu = await press(['paste-buffer', '-p', '-r', '-d', '-b', buffer, '-t', paneId]);
        } catch (error) {
          await run(['delete-buffer', '-b', buffer]).catch(() => {});
          throw error;
        }
      } else {
        const item = menu.parsed.items.find(item => item.label === option);
        if (!dismiss && !item) throw new Error('当前菜单没有此操作');
        menu = await press(['send-keys', '-t', paneId, dismiss ? 'Escape' : item.key]);
      }
    }
    if (menu) {
      const latest = await verifiedSessionTarget(target, list);
      if (latest.paneId !== paneId) throw new Error('终端 pane 已变化，请重新打开');
      return { terminalOutput: menu.text, commandOutput: menu };
    }
    return dismiss ? { dismissed: true } : { completed: true };
  });
}

export async function dismissSessionCommand({ provider, sessionName, threadId, command, menuText }, overrides = {}) {
  if (provider === 'agy') return interactWithAgyMenu({ provider, sessionName, threadId }, { command, menuText, dismiss: true }, overrides);
  if (provider !== 'codex' || !['/model', '/skills', '/usage', '/status', '/clear'].includes(command)
    || !validateSessionName(sessionName)) throw new Error('无效的命令弹窗');
  return queueSessionInput(sessionName, async () => {
    const listTmuxSessions = overrides.listTmuxSessions || listSessions;
    const target = { provider, sessionName, threadId };
    const { paneId } = await verifiedSessionTarget(target, listTmuxSessions);
    const captureSessionPane = overrides.capturePane || capturePane;
    const matches = screen => Boolean(parseSessionCommandMenu(command, screen)) || codexLocalCommandPicker(screen) === command.slice(1);
    if (!matches(await captureSessionPane(paneId))) return { dismissed: false };
    const execTmux = overrides.execTmux || ((args) => exec('tmux', args));
    const wait = overrides.waitForSlashOutput || (() => new Promise(resolve => setTimeout(resolve, 50)));
    const identity = screen => parseSessionCommandMenu(command, screen)?.signature
      || codexModelPicker(screen)?.terminalOutput || screen;
    for (let depth = 0; depth < 8; depth++) {
      const current = await verifiedSessionTarget(target, listTmuxSessions);
      const before = await captureSessionPane(paneId);
      if (current.paneId !== paneId || !matches(before)) return { dismissed: depth > 0 };
      await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, 'Escape']));
      paneScreenCache.delete(sessionName);
      let changed = false;
      for (let attempt = 0; attempt < 12; attempt++) {
        await wait();
        const next = await captureSessionPane(paneId);
        if (!next.trim()) continue;
        if (!matches(next)) return { dismissed: true };
        if (identity(next) !== identity(before)) { changed = true; break; }
      }
      if (!changed) throw new Error('原生菜单尚未确认关闭，请重试关闭');
    }
    throw new Error('原生菜单仍打开，请重试关闭');
  });
}

export async function selectSessionCommand({ provider, sessionName, threadId, command, option, menuText, input }, overrides = {}) {
  if (provider === 'agy') {
    if (typeof menuText !== 'string' || menuText.length > 64_000) throw new Error('无效的命令菜单');
    return interactWithAgyMenu({ provider, sessionName, threadId }, { command, menuText, option, input }, overrides);
  }
  if (provider !== 'codex' || !validateSessionName(sessionName) || typeof option !== 'string'
    || !option || option.length > 256 || /[\u0000-\u001f\u007f]/u.test(option)
    || typeof menuText !== 'string' || menuText.length > 64_000) throw new Error('无效的命令选项');
  const expected = parseSessionCommandMenu(command, menuText);
  if (!expected) throw new Error('命令菜单已变化，请重新打开');
  return queueSessionInput(sessionName, async () => {
    const list = overrides.listTmuxSessions || listSessions;
    const target = { provider, sessionName, threadId };
    const { paneId } = await verifiedSessionTarget(target, list);
    const capture = overrides.capturePane || capturePane;
    const run = overrides.execTmux || (args => exec('tmux', args));
    const wait = overrides.waitForSlashOutput || (() => new Promise(resolve => setTimeout(resolve, SLASH_OUTPUT_DELAY_MS)));
    const read = async () => {
      const latest = await verifiedSessionTarget(target, list);
      if (latest.paneId !== paneId) throw new Error('终端 pane 已变化，选择未发送');
      const screen = await capture(paneId);
      const picker = parseSessionCommandMenu(command, screen);
      if (!picker || picker.signature !== expected.signature) throw new Error('命令菜单已变化，请重新打开');
      return picker;
    };
    let picker = await read();
    const selected = picker.items.findIndex(item => item.label === option);
    if (selected < 0) throw new Error('命令选项已变化，请重新打开');
    if (picker.dashboard) {
      await read();
      try {
        await run(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, picker.items[selected].key]));
        paneScreenCache.delete(sessionName);
        for (let attempt = 0; attempt < USAGE_OUTPUT_CAPTURE_ATTEMPTS; attempt++) {
          await wait();
          const latest = await verifiedSessionTarget(target, list);
          if (latest.paneId !== paneId) return { unconfirmed: true };
          const screen = await capture(paneId);
          const dashboard = parseSessionCommandMenu(command, screen);
          if (dashboard?.dashboard && !/\bLoading\b/iu.test(screen)) return { terminalOutput: screen };
        }
      } catch { /* A dashboard key is not replayed after ambiguous delivery. */ }
      return { unconfirmed: true };
    }
    while (picker.cursor !== selected) {
      const cursor = picker.cursor;
      const step = selected > cursor ? 1 : -1;
      await run(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, step > 0 ? 'Down' : 'Up']));
      for (let attempt = 0; attempt < 10; attempt++) {
        await wait(); picker = await read();
        if (picker.cursor === cursor + step) break;
        if (picker.cursor !== cursor) throw new Error('命令选项位置已变化，请重新打开');
      }
      if (picker.cursor === cursor) throw new Error('终端选项尚未更新，请重试');
    }
    if ((await read()).cursor !== selected) throw new Error('命令选项位置已变化，请重试');
    try {
      await run(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, 'Enter']));
      paneScreenCache.delete(sessionName);
      for (let attempt = 0; attempt < USAGE_OUTPUT_CAPTURE_ATTEMPTS; attempt++) {
        await wait();
        const latest = await verifiedSessionTarget(target, list);
        if (latest.paneId !== paneId) throw new Error('终端 pane 已变化，请检查选择结果，勿重复提交');
        const screen = await capture(paneId);
        const next = parseSessionCommandMenu(command, screen);
        if (next?.info) return { terminalOutput: screen };
        if (next?.dashboard && !/\bLoading\b/iu.test(screen)) return { terminalOutput: screen };
        if (next && next.signature !== expected.signature) return { terminalOutput: screen };
        if (next) continue;
        const output = command === '/usage' ? resolveCodexUsageOutput(screen) : resolveSlashCommandOutput(screen);
        if (output && !/\bLoading\b/iu.test(output) && agentComposerState(screen, '') === 'empty') {
          return { completed: true, terminalOutput: output };
        }
      }
    } catch { /* Enter may have reached the CLI; never offer an automatic replay. */ }
    return { unconfirmed: true };
  });
}

export async function selectSessionModel({ provider, sessionName, threadId, option, scope, menuText }, overrides = {}) {
  const selectedOption = typeof option === 'string' ? option.trim() : '';
  if (provider !== 'codex' || !selectedOption || selectedOption.length > 128
    || /[\u0000-\u001f\u007f]/u.test(selectedOption) || scope != null && !['session', 'default'].includes(scope)) {
    throw new Error('模型选项无效，请重新打开 /model');
  }
  if (!validateSessionName(sessionName)) throw new Error('会话信息无效，请刷新后重试');
  return queueSessionInput(sessionName, async () => {
    const listTmuxSessions = overrides.listTmuxSessions || listSessions;
    const { paneId } = await verifiedSessionTarget({ provider, sessionName, threadId }, listTmuxSessions);
    const invalidatePaneSnapshot = overrides.invalidatePaneSnapshot
      || ((name) => paneScreenCache.delete(name));
    invalidatePaneSnapshot(sessionName);
    const captureSessionPane = overrides.capturePane || capturePane;
    const initialScreen = await captureSessionPane(paneId);
    const picker = codexModelPicker(initialScreen);
    if (!picker) throw new Error('模型选择器已关闭，请重新输入 /model');
    if (menuText != null) {
      if (typeof menuText !== 'string' || menuText.length > 64_000) throw new Error('无效的模型菜单');
      const expected = codexModelPicker(menuText);
      const identity = value => value && JSON.stringify([value.terminalOutput.split('\n')[0], value.options.map(item => item.label)]);
      if (!expected || identity(expected) !== identity(picker)) throw new Error('模型菜单已变化，请重新打开 /model');
    }
    if (scope === 'session' && !picker.scopeSelection) throw new Error('当前菜单不支持会话范围，请重新打开 /model');
    const cursor = picker.options.findIndex((candidate) => candidate.cursor);
    const target = picker.options.findIndex((candidate) => candidate.label === selectedOption);
    if (cursor < 0 || target < 0) throw new Error('模型选项已变化，请重新输入 /model');

    const execTmux = overrides.execTmux || ((args) => exec('tmux', args));
    const direction = target > cursor ? 'Down' : 'Up';
    const movement = Array.from({ length: Math.abs(target - cursor) }, () => direction);
    await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, ...movement, scope === 'session' ? 's' : 'Enter']));

    const waitForSlashOutput = overrides.waitForSlashOutput
      || (() => new Promise((resolve) => setTimeout(resolve, SLASH_OUTPUT_DELAY_MS)));
    const initialOptions = picker.options.map((candidate) => candidate.label).join('\n');
    let latestPicker = picker;
    for (let attempt = 0; attempt < MODEL_PICKER_CAPTURE_ATTEMPTS; attempt += 1) {
      await waitForSlashOutput();
      const screen = await captureSessionPane(paneId);
      if (screen === initialScreen) continue;
      const nextPicker = codexModelPicker(screen);
      const signals = resolveScreenSignals(screen, AGENT_SCREEN_MARKERS.codex);
      if (!signals.busy && !signals.background) {
        screenActivity.set(sessionName, { hash: screenHash(screen), changedAt: 0 });
      }
      if (!nextPicker) {
        if (agentComposerState(screen, '') === 'empty') return { completed: true };
        continue;
      }
      latestPicker = nextPicker;
      const nextOptions = nextPicker.options.map((candidate) => candidate.label).join('\n');
      if (nextOptions !== initialOptions) return { terminalOutput: nextPicker.terminalOutput };
    }
    return { terminalOutput: latestPicker.terminalOutput };
  });
}

export async function interruptSession({ provider, sessionName, threadId, expectedPaneId, isCurrent, waitForIdle = false, stopBackground = false, stopGoal = false, allowBackground = false, replaceDraft = false, onlyIfIdle = false }, overrides = {}) {
  if (!validateSessionName(sessionName)) throw new Error('会话信息无效，请刷新后重试');
  return queueSessionInput(sessionName, async () => {
    if (isCurrent && !isCurrent()) throw new Error('自主任务已暂停，未取消旧任务');
    const listTmuxSessions = overrides.listTmuxSessions || listSessions;
    const { paneId, session } = await verifiedSessionTarget({ provider, sessionName, threadId }, listTmuxSessions);
    const check = (currentPane, currentSession) => {
      if ((isCurrent && !isCurrent()) || currentPane !== paneId || (expectedPaneId && currentPane !== expectedPaneId)) {
        throw new Error('自主任务或会话已变化，已停止切换');
      }
      if (waitForIdle && currentSession.agent?.hasBackgroundProcess && !(allowBackground && !stopBackground) && !(stopBackground && ['codex', 'qodercli'].includes(provider))) {
        throw new Error('旧任务仍有后台执行，新目标未启动；请先停止后台任务后再次确认');
      }
      return !currentSession.hasRunningProcess && !currentSession.agent?.question;
    };
    const idle = check(paneId, session);
    if (onlyIfIdle && !idle) return { deferred: true };
    if (replaceDraft && provider !== 'shell') {
      const capture = overrides.capturePane || (pane => capturePane(pane, exec, true, true));
      await replaceComposerDraft({ provider, paneId, question: session.agent?.question,
        read: () => capture(paneId), execTmux: overrides.execTmux || (args => exec('tmux', args)),
        wait: overrides.waitForStop || (() => new Promise(resolve => setTimeout(resolve, PASTE_SUBMIT_DELAY_MS))),
        verify: async () => {
          const current = await verifiedSessionTarget({ provider, sessionName, threadId }, listTmuxSessions);
          check(current.paneId, current.session); return true;
        } });
    }
    let interruptForeground = !waitForIdle || !idle;
    if (waitForIdle && provider === 'codex') {
      const capture = overrides.capturePane || (pane => capturePane(pane, exec, true, true));
      const current = await verifiedSessionTarget({ provider, sessionName, threadId }, listTmuxSessions);
      check(current.paneId, current.session);
      const screen = await capture(paneId);
      if (isCurrent && !isCurrent()) throw new Error('自主任务已暂停，未发送中断键');
      // Activity caches include repaint/scrolling. Escape on an idle Codex composer
      // navigates history instead of cancelling work; require live busy evidence.
      const tail = cleanScreenRows(screen).filter(line => line.trim()).slice(-5).join(' ');
      if (hasCodexInputModal(screen) || /(?:q to quit|esc\/← to edit prev|enter to edit message)/iu.test(tail)) {
        throw new Error('终端处于历史浏览或弹窗，请先返回正常输入框；未发送中断键');
      }
      interruptForeground = resolveScreenSignals(screen, AGENT_SCREEN_MARKERS.codex).busy || hasCodexQueuedInput(screen);
      if (!interruptForeground && !['empty', 'other'].includes(agentComposerState(screen, ''))) {
        throw new Error('终端输入框未就绪，请先处理草稿或弹窗；未发送中断键');
      }
    }
    if (onlyIfIdle && interruptForeground) return { deferred: true };
    if (waitForIdle && idle && !interruptForeground && !(stopBackground && ['codex', 'qodercli'].includes(provider)) && !(stopGoal && provider === 'codex')) return;
    const invalidatePaneSnapshot = overrides.invalidatePaneSnapshot
      || ((name) => paneScreenCache.delete(name));
    invalidatePaneSnapshot(sessionName);
    const execTmux = overrides.execTmux || ((args) => exec('tmux', args));
    if (interruptForeground) {
      await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, provider === 'shell' ? 'C-c' : 'Escape']));
      sessionModeDirty.delete(sessionName);
    }
    if (!waitForIdle) return;
    const waitForStop = overrides.waitForStop || (() => new Promise(resolve => setTimeout(resolve, 250)));
    let foregroundStopped = idle && !interruptForeground;
    // The activity heuristic retains a repaint for six seconds on every provider.
    // Verification must outlast it, including Qoder foreground cancellation.
    const stopChecks = 40;
    for (let attempt = 0; !foregroundStopped && attempt < stopChecks; attempt++) {
      await waitForStop();
      const current = await verifiedSessionTarget({ provider, sessionName, threadId }, listTmuxSessions);
      foregroundStopped = check(current.paneId, current.session);
    }
    if (!foregroundStopped) throw new Error('无法确认旧任务已停止，新目标未启动；请检查终端后重试');
    if (stopBackground && provider === 'qodercli') {
      const capture = overrides.capturePane || (pane => capturePane(pane, exec, true, true));
      const read = async () => {
        const current = await verifiedSessionTarget({ provider, sessionName, threadId }, listTmuxSessions);
        check(current.paneId, current.session);
        const screen = await capture(paneId);
        if (isCurrent && !isCurrent()) throw new Error('自主任务已暂停，停止操作已取消');
        return { current: current.session, screen };
      };
      const before = await read();
      let opened = Boolean(qoderTaskPanel(before.screen));
      if (!opened && !before.current.agent?.hasBackgroundProcess && !resolveScreenSignals(before.screen, AGENT_SCREEN_MARKERS.qodercli).background) return;
      if (!opened && (qoderComposerState(before.screen, '') !== 'empty' || before.current.agent?.question)) {
        throw new Error('Qoder 输入框有草稿或弹窗，后台任务未停止');
      }
      if (!opened) {
        await execTmux(exitPaneModeThen(paneId, ['send-keys', '-l', '-t', paneId, '--', '/tasks ']));
        await waitForStop();
        const draft = await read();
        if (qoderComposerState(draft.screen, '/tasks') !== 'draft'
          || resolveScreenSignals(draft.screen, AGENT_SCREEN_MARKERS.qodercli).busy) throw new Error('Qoder 停止命令已变化，未提交');
        await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, 'Enter']));
        for (let attempt = 0; attempt < 20; attempt++) {
          await waitForStop();
          if (qoderTaskPanel((await read()).screen)) { opened = true; break; }
        }
        if (!opened) throw new Error('Qoder /tasks 面板未打开，后台停止未确认');
      }
      await stopQoderTasks({ read: async () => (await read()).screen, wait: waitForStop,
        key: async (key, expected) => {
          // Recheck identity and the visible panel immediately before each key.
          const current = await read();
          if (JSON.stringify(qoderTaskPanel(current.screen)) !== JSON.stringify(expected)) throw new Error('Qoder 任务面板已变化，已停止操作');
          await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, key]));
        } });
      for (let attempt = 0; attempt < 40; attempt++) {
        await waitForStop(); const after = await read();
        if (!after.current.hasRunningProcess && !after.current.agent?.hasBackgroundProcess
          && !after.current.agent?.question && qoderComposerState(after.screen, '') === 'empty'
          && !resolveScreenSignals(after.screen, AGENT_SCREEN_MARKERS.qodercli).background) return;
      }
      throw new Error('Qoder 后台任务仍未停止，新目标未启动');
    }
    if ((!stopBackground && !stopGoal) || provider !== 'codex') return;

    // Native commands scope cancellation to this Codex session. Never kill process
    // trees, clear drafts, replay a command, or approve an unexpected native dialog.
    const capture = overrides.capturePane || (pane => capturePane(pane, exec, true, true));
    const readState = async () => {
      const current = await verifiedSessionTarget({ provider, sessionName, threadId }, listTmuxSessions);
      const idle = check(current.paneId, current.session);
      const screen = await capture(paneId);
      if (isCurrent && !isCurrent()) throw new Error('自主任务已暂停，已停止切换');
      const rows = cleanScreenRows(screen);
      const footer = rows[codexComposerFooterRow(rows)] || '';
      return { idle, screen, background: Boolean(current.session.agent?.hasBackgroundProcess)
        || resolveScreenSignals(screen, AGENT_SCREEN_MARKERS.codex).background,
        goal: AGENT_SCREEN_IDENTITY.codex.some(pattern => pattern.test(footer.trim())) && /\bGoal\b/u.test(footer) };
    };
    const command = async text => {
      const before = await readState();
      if (!before.idle || agentComposerState(before.screen, '') !== 'empty' || hasCodexInputModal(before.screen)) {
        throw new Error('终端有草稿或弹窗，旧任务未停止；请先处理后再次确认');
      }
      const current = await verifiedSessionTarget({ provider, sessionName, threadId }, listTmuxSessions);
      if (!check(current.paneId, current.session)) throw new Error('旧任务状态已变化，已停止切换');
      await execTmux(exitPaneModeThen(paneId, ['send-keys', '-l', '-t', paneId, '--', `${text} `]));
      const waitForPaste = overrides.waitForPaste || (delay => new Promise(resolve => setTimeout(resolve, delay)));
      await waitForPaste(CODEX_PASTE_SUBMIT_DELAY_MS);
      const draft = await readState();
      // Typing repaints the composer and can set the heuristic working flag.
      // At this boundary the matching draft and live busy marker are authoritative.
      if (resolveScreenSignals(draft.screen, AGENT_SCREEN_MARKERS.codex).busy
        || agentComposerState(draft.screen, text) !== 'draft' || hasCodexInputModal(draft.screen)) {
        throw new Error('停止命令或终端草稿已变化，未提交；请检查终端后再次确认');
      }
      const verified = await verifiedSessionTarget({ provider, sessionName, threadId }, listTmuxSessions);
      check(verified.paneId, verified.session);
      if (verified.session.agent?.question) throw new Error('终端弹窗已变化，已停止切换');
      await execTmux(exitPaneModeThen(paneId, ['send-keys', '-t', paneId, 'Enter']));
      invalidatePaneSnapshot(sessionName);
    };
    const waitUntil = async predicate => {
      // Process observations can be cached for five seconds. Allow their expiry
      // as well as the CLI redraw, but never resend to make the check pass.
      for (let attempt = 0; attempt < 40; attempt++) {
        await waitForStop();
        const state = await readState();
        if (state.idle && agentComposerState(state.screen, '') === 'empty' && predicate(state)) return;
      }
      throw new Error('无法确认旧目标或后台任务已停止，新目标未启动；请检查终端后重试');
    };
    if ((await readState()).goal) {
      await command('/goal clear');
      await waitUntil(state => !state.goal);
    }
    if (stopBackground && (await readState()).background) {
      await command('/stop');
      await waitUntil(state => !state.background);
    }
  });
}

export async function resolveSessionDirectory(cwd) {
  if (typeof cwd !== 'string' || !cwd || cwd.includes('\0')) throw new Error('工作目录无效');
  const requested = cwd === '~' || cwd.startsWith('~/') ? homedir() + cwd.slice(1) : cwd;
  // tmux silently falls back to HOME on chdir failure. '/.' also rejects files.
  const directory = await realpath(requested + '/.');
  await access(directory, constants.X_OK);
  return directory;
}

export async function createSession({ name, client = 'shell', cwd, mode = 'new' }, execCommand = exec) {
  if (!validateSessionName(name)) throw new Error('会话名只能包含字母、数字、点、短横线或下划线，最长 64 个字符');
  if (!validateClient(client)) throw new Error('未知的终端类型');
  const command = resolveSessionClientCommand(client, mode);

  const args = ['new-session', '-d', '-s', name, '-P', '-F', '#{pane_id}'];
  if (cwd != null && cwd !== '') {
    try {
      const directory = await resolveSessionDirectory(cwd);
      args.push('-c', directory.replaceAll('#', '##'));
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'ENAMETOOLONG'].includes(error.code)) throw error;
      throw new Error(`工作目录无效，请确认目录存在且可进入：${cwd}`, { cause: error });
    }
  }
  const created = await execCommand('tmux', args);
  if (client !== 'shell') {
    try {
      const target = created?.stdout?.trim();
      if (!PANE_ID.test(target)) throw new Error('tmux 未返回有效的 pane');
      await execCommand('tmux', ['send-keys', '-l', '-t', target, command]);
      await execCommand('tmux', ['send-keys', '-t', target, 'Enter']);
    } catch (error) {
      throw Object.assign(
        new Error(`会话 ${name} 已创建，但 Agent 启动失败；请从会话列表连接后手动启动，勿重复新建。${error.message}`),
        { cause: error, notStarted: false },
      );
    }
  }
}

export async function killSession(name) {
  if (!validateSessionName(name)) throw new Error('无效的会话名');
  sessionModeDirty.delete(name);
  scrollShellCache.delete(name);
  await exec('tmux', ['kill-session', '-t', `=${name}`]);
}

export async function renameSession(name, newName) {
  if (!validateSessionName(name) || !validateSessionName(newName)) throw new Error('无效的会话名');
  await exec('tmux', ['rename-session', '-t', `=${name}`, newName]);
}

// "largest" sizes the window to the biggest attached client and clips every smaller one,
// so a browser tab viewing a session that is also open in a wider or taller terminal loses
// the rows off the bottom. That only shows when content reaches the last row, which is why
// popups like Claude Code's model picker appear cut off while ordinary output looks fine.
// "latest" follows whichever client is active, so the terminal being typed into always fits.
export async function preferLatestClientSize(sessionName, overrides = {}) {
  if (!validateSessionName(sessionName)) throw new Error('无效的会话名');
  if (!await (overrides.supportsWindowSize || detectWindowSizeSupport)()) return false;
  const execTmux = overrides.execTmux || (args => exec('tmux', args));
  // resize-window leaves a window-local "manual" override. A global default
  // cannot clear it, so a desktop attach would keep the previous phone width.
  await execTmux(['set-option', '-w', '-t', `=${sessionName}:`, 'window-size', 'latest']);
  return true;
}

export async function switchTerminalClient({
  clientTty,
  targetSession,
  detachOtherClients = true,
  execTmux = args => exec('tmux', args),
} = {}) {
  if (typeof clientTty !== 'string' || !/^\/dev\/pts\/\d+$/u.test(clientTty) || !validateSessionName(targetSession)) {
    throw new Error('无效的终端客户端切换参数');
  }
  if (detachOtherClients) {
    try {
      const { stdout } = await execTmux([
        'list-clients', '-t', `=${targetSession}`, '-F', '#{client_tty}\t#{client_flags}',
      ]);
      for (const line of String(stdout || '').split('\n')) {
        if (!line.trim()) continue;
        const [tty, flags = ''] = line.split('\t');
        if (tty && tty !== clientTty && !flags.includes('control-mode')) {
          await execTmux(['detach-client', '-t', tty]).catch(() => {});
        }
      }
    } catch { /* Best-effort stale client cleanup before switching. */ }
  }
  await execTmux(['switch-client', '-c', clientTty, '-t', `=${targetSession}`]);
  return true;
}

export async function refreshTerminalClient(clientTty, { execTmux = args => exec('tmux', args) } = {}) {
  if (typeof clientTty !== 'string' || !/^\/dev\/pts\/\d+$/u.test(clientTty)) return false;
  await execTmux(['refresh-client', '-t', clientTty]);
  return true;
}

// Collapse linked-window inspection, optional size lookup and window-size verification
// into a single tmux round-trip so switching sessions avoids back-to-back subprocesses.
export async function prepareTerminalAttach(sessionName, {
  needSize = false,
  execTmux = args => exec('tmux', args),
  supportsWindowSize = detectWindowSizeSupport,
} = {}) {
  if (!validateSessionName(sessionName)) throw new Error('无效的会话名');
  const args = [
    'list-windows', '-a', '-F', 'W\t#{session_name}\t#{window_id}\t#{window_active}',
  ];
  if (needSize) {
    args.push(';', 'display-message', '-p', '-t', `=${sessionName}:`, 'M\t#{window_width}\t#{window_height}\t#{status}');
  }
  args.push(';', 'show-options', '-w', '-v', '-q', '-t', `=${sessionName}:`, 'window-size');
  try {
    const { stdout } = await execTmux(args);
    const windowRows = [];
    let detectedSize = null;
    let windowSizeOption = '';
    for (const rawLine of String(stdout || '').split('\n')) {
      if (rawLine.startsWith('W\t')) windowRows.push(rawLine.slice(2));
      else if (rawLine.startsWith('M\t')) {
        const [, rawWidth, rawHeight, status] = rawLine.split('\t');
        detectedSize = { width: Number(rawWidth), height: Number(rawHeight) + tmuxStatusRows(status) };
      } else if (rawLine.trim()) {
        windowSizeOption = rawLine.trim();
      }
    }
    const linkedSessions = findLinkedWindowSessions(windowRows.join('\n'), sessionName);
    if (linkedSessions.length) return { linkedSessions, detectedSize, usesLatestClientSize: false };
    if (windowSizeOption === 'latest') return { linkedSessions, detectedSize, usesLatestClientSize: true };
    const usesLatestClientSize = await preferLatestClientSize(sessionName, { execTmux, supportsWindowSize });
    return { linkedSessions, detectedSize, usesLatestClientSize };
  } catch {
    const setup = [getLinkedWindowSessions(sessionName)];
    if (needSize) setup.push(getSessionSize(sessionName));
    const [linkedSessions, detectedSize] = await Promise.all(setup);
    if (linkedSessions.length) return { linkedSessions, detectedSize: detectedSize || null, usesLatestClientSize: false };
    const usesLatestClientSize = await preferLatestClientSize(sessionName, { execTmux, supportsWindowSize });
    return { linkedSessions, detectedSize: detectedSize || null, usesLatestClientSize };
  }
}

// A single gesture should never be able to ask tmux for an unbounded scroll.
const MAX_SCROLL_LINES = 500;

export function createSessionScrollQueue(runScroll) {
  const queues = new Map();

  const startDrain = (name, state) => {
    const drain = async () => {
      // Yield once so state.running is assigned before the injected runner can settle.
      await Promise.resolve();
      try {
        while (state.pending) {
          const lines = state.pending;
          state.pending = 0;
          try { await runScroll(name, lines); }
          catch { /* A later gesture must still be able to scroll this session. */ }
        }
      } finally {
        state.running = null;
        if (queues.get(name) === state) queues.delete(name);
      }
    };
    state.running = drain();
  };

  return (name, lines) => {
    const delta = Number.isFinite(lines) ? Math.trunc(lines) : 0;
    if (!delta) return queues.get(name)?.running || Promise.resolve();
    let state = queues.get(name);
    if (!state) {
      state = { pending: 0, running: null };
      queues.set(name, state);
    }
    state.pending = Math.max(-MAX_SCROLL_LINES, Math.min(MAX_SCROLL_LINES, state.pending + delta));
    if (!state.running) startDrain(name, state);
    return state.running;
  };
}

export function clampViewport(cols, rows) {
  const viewport = clampTerminalGrid(cols, rows);
  return [viewport.cols, viewport.rows];
}

export function parseViewport(searchParams) {
  const width = Number(searchParams.get('cols'));
  const height = Number(searchParams.get('rows'));
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
  if (width <= 0 || height <= 0) return null;
  const [clampedWidth, clampedHeight] = clampViewport(width, height);
  return { width: clampedWidth, height: clampedHeight };
}

// tmux drives the outer terminal's alternate screen (verified: it emits ESC[?1049h on
// attach), and the alternate screen has no scrollback by definition — xterm's viewport
// has nothing to scroll, so scrollTop is inert no matter who handles the gesture.
// Inline history lives in tmux; Codex's fullscreen transcript owns its own history.
// Positive `lines` moves back into history.
export function scrollSession(name, lines, overrides = {}) {
  // One session-wide lane: a different WebSocket must not re-enter copy-mode
  // between an autonomous paste and its delayed Enter/confirmation.
  return queueSessionInput(name, () => runSessionScroll(name, lines, overrides));
}

function codexHistoryControl(line) {
  // Codex centers this control in its transcript area. It can overwrite part of
  // a CJK row, leaving transcript text on either side; it is not a right-edge label.
  const banner = /(?:New activity\s*·\s*)?↓\s*Back to bottom(?:\s*·\s*esc)?|(?:New activity|New)\s*·\s*↓\s*Bottom|↓\s*Bottom(?:\s*·\s*esc)?/iu.exec(line);
  if (!banner) return null;
  const prefix = line.slice(0, banner.index);
  const suffix = line.slice(banner.index + banner[0].length);
  if ((prefix.trim() && !/\S {2,}$/u.test(prefix)) || (suffix.trim() && !/^ {2,}/u.test(suffix))) return null;
  return { prefix, label: banner[0] };
}

async function inspectScrollPane(name, execTmux, isCurrent) {
  const pane = await execTmux([
    'display-message', '-p', '-t', `=${name}:`,
    '#{pane_id}\t#{alternate_on}\t#{pane_width}\t#{mouse_any_flag}\t#{mouse_sgr_flag}',
  ]);
  const [paneId, alternate, , mouseAny, mouseSgr] = (pane?.stdout || '').trim().split('\t');
  if (!isCurrent() || !PANE_ID.test(paneId || '')) return null;
  return {
    paneId,
    alternate: alternate === '1',
    mouseAny: mouseAny === '1',
    mouseSgr: mouseSgr === '1',
  };
}

async function codexFullscreenPane(name, execTmux, isCurrent, preloadedPane = null) {
  const info = preloadedPane || await inspectScrollPane(name, execTmux, isCurrent);
  if (!info || !info.alternate) return null;
  const { paneId } = info;
  const screen = await execTmux(['capture-pane', '-p', '-e', '-t', paneId]);
  const rows = cleanScreenRows(screen?.stdout);
  // Full-height native history can replace the composer/footer entirely. Its
  // bottom return control still identifies the viewport and must remain usable.
  const historyRow = rows.findLastIndex(line => line.trim());
  const historyOnly = codexHistoryControl(rows[historyRow] || '');
  return isCurrent() && (codexComposerFooterRow(rows) >= 0 || historyOnly)
    ? { paneId, rows } : null;
}

function sendCodexPointer(execTmux, paneId, bytes) {
  // Only generated SGR reports reach here. Recheck alternate-screen atomically;
  // a CLI exit during capture must not turn a pointer event into a shell draft.
  return execTmux(['if-shell', '-F', '-t', paneId, '#{alternate_on}',
    `copy-mode -q -t ${paneId} ; send-keys -l -t ${paneId} '${bytes}'`]);
}

function sendMouseAppWheel(execTmux, paneId, lines, count, mouseSgr) {
  const ticks = Math.max(1, Math.min(20, Math.ceil(count / 3)));
  if (mouseSgr) {
    const wheel = `\x1b[<${lines > 0 ? 64 : 65};2;2M`.repeat(ticks);
    return execTmux(['if-shell', '-F', '-t', paneId, '#{mouse_any_flag}',
      `copy-mode -q -t ${paneId} ; send-keys -l -t ${paneId} '${wheel}'`]);
  }
  const buttonHex = lines > 0 ? '60' : '61';
  const hexBytes = Array.from({ length: ticks }, () => `1b 5b 4d ${buttonHex} 21 21`).join(' ');
  return execTmux(['if-shell', '-F', '-t', paneId, '#{mouse_any_flag}',
    `copy-mode -q -t ${paneId} ; send-keys -H -t ${paneId} ${hexBytes}`]);
}

export function clickSessionTranscript(name, column, row, overrides = {}) {
  if (!validateSessionName(name)) throw new Error('无效的会话名');
  if (!Number.isSafeInteger(column) || !Number.isSafeInteger(row) || column < 1 || row < 1
    || column > 1000 || row > 1000 || overrides.readOnly) return Promise.resolve();
  return queueSessionInput(name, async () => {
    const execTmux = overrides.execTmux || (args => exec('tmux', args));
    const isCurrent = overrides.isCurrent || (() => true);
    if (!isCurrent()) return;
    const pane = await codexFullscreenPane(name, execTmux, isCurrent);
    // Browser selection/link handling stays local. Only disclosure controls need
    // a native click; the history banner also returns to live output without Escape.
    // Never let this fallback approve a dialog or move a draft.
    if (!pane) return;
    const composer = pane.rows.findLastIndex(line => /^[»›>❯](?:\s|$)/u.test(line));
    const line = pane.rows[row - 1] || '';
    const control = codexHistoryControl(line);
    let historyClick = false;
    if (control) {
      // Ask tmux for its own cell width, including CJK, combining marks and emoji.
      // Literal-format escaping prevents transcript text from expanding formats
      // or executing tmux's #(command) substitutions.
      const literal = control.prefix.replaceAll('#', '##').replaceAll('}', '#}');
      const measured = await execTmux(['display-message', '-p', '-t', pane.paneId, `#{w:#{l:${literal}}}`]);
      const measuredWidth = measured.stdout.trim();
      const start = /^\d+$/u.test(measuredWidth) ? Number(measuredWidth) + 1 : NaN;
      if (!isCurrent()) return;
      historyClick = Number.isSafeInteger(start) && start > 0
        && column >= start && column < start + control.label.length;
    }
    if (!historyClick && (composer < 0 || row - 1 >= composer
      || !/Show (?:details|less|more)|Hide details/iu.test(line))) return;
    terminalDiagnostics.record(name, historyClick ? 'native-history-return' : 'native-history-disclosure', { column, row });
    if (historyClick) console.info('[terminal-history-return]', JSON.stringify({
      sessionName: name, events: terminalDiagnostics.read(name),
    }));
    await sendCodexPointer(execTmux, pane.paneId, `\x1b[<0;${column};${row}M\x1b[<0;${column};${row}m`);
  });
}

async function runSessionScroll(name, lines, overrides) {
  if (!validateSessionName(name)) throw new Error('无效的会话名');
  const count = Math.min(Math.trunc(Math.abs(lines)), MAX_SCROLL_LINES);
  if (!count) return;
  const execTmux = overrides.execTmux || (args => exec('tmux', args));
  const isCurrent = overrides.isCurrent || (() => true);
  if (!isCurrent()) return;
  const useCache = (!overrides.execTmux || overrides.allowScrollCache === true) && !overrides.readOnly;
  const cachedShell = useCache ? scrollShellCache.get(name) : null;
  const skipPaneProbe = Boolean(cachedShell && Date.now() - cachedShell.at < SCROLL_SHELL_CACHE_MS);
  if (!overrides.readOnly && !skipPaneProbe) {
    const info = await inspectScrollPane(name, execTmux, isCurrent);
    if (!isCurrent()) return;
    if (info?.mouseAny) {
      // Native mouse-enabled TUIs (vim, nvim, htop, lazygit, btop, less --mouse)
      // handle wheel reports directly without capturing pane text or entering copy-mode.
      terminalDiagnostics.record(name, 'native-mouse-scroll', { lines, sgr: info.mouseSgr });
      await sendMouseAppWheel(execTmux, info.paneId, lines, count, info.mouseSgr);
      return;
    }
    if (info?.alternate) {
      const pane = await codexFullscreenPane(name, execTmux, isCurrent, info);
      if (pane) {
        // Codex disables mouse capture when tmux mouse is off, but still handles
        // SGR wheel events. Send directly to the pane, never through paste-buffer
        // or cursor keys (which would edit the composer/history). Each tick is 3 rows.
        terminalDiagnostics.record(name, 'native-history-scroll', {
          lines, historyVisible: pane.rows.some(line => codexHistoryControl(line)),
        });
        const wheel = `\x1b[<${lines > 0 ? 64 : 65};2;2M`.repeat(Math.ceil(count / 3));
        await sendCodexPointer(execTmux, pane.paneId, wheel);
        return;
      }
    } else if (useCache && info) {
      scrollShellCache.set(name, { at: Date.now() });
    }
  }
  if (!isCurrent()) return;
  const exactTarget = `=${name}:`;
  if (lines > 0) {
    sessionModeDirty.add(name);
    // copy-mode is idempotent here: re-entering while already in it keeps the current
    // scroll position rather than resetting it. `-e` makes tmux leave copy mode on its
    // own once the view is back at the bottom.
    await execTmux(['copy-mode', '-e', '-t', exactTarget, ';', 'send-keys', '-X', '-t', exactTarget, '-N', String(count), 'scroll-up']);
    return;
  }
  // Scrolling forward is only meaningful inside copy mode; tmux answers "not in a mode"
  // otherwise, which is the no-op we want rather than an error worth surfacing.
  await execTmux(['send-keys', '-X', '-t', exactTarget, '-N', String(count), 'scroll-down']).catch(() => {});
}

export async function getSessionSize(name) {
  if (!validateSessionName(name)) throw new Error('无效的会话名');
  const { stdout } = await exec('tmux', ['display-message', '-p', '-t', `=${name}:`, '#{window_width}\t#{window_height}\t#{status}']);
  const [rawWidth, rawHeight, status] = stdout.trim().split('\t');
  return { width: Number(rawWidth), height: Number(rawHeight) + tmuxStatusRows(status) };
}
