import { bindWorkfiles, uploadWorkContext } from './workfiles.js?v=5';
import { renderSessionProgress } from './session-progress.js?v=2';
import { bindHistorySearch } from './history-search.js?v=4';
import { bindAlwaysOnPanel } from './always-on-panel.js?v=8';
import { bindWorkstation, filterQuickSwitchWorkstationItems, workstationTarget } from './workstation.js?v=67';
import {
  DEFAULT_WORKSPACE_TABS_LIMIT,
  createWorkspaceTabStore,
  makeSessionTab,
  renderWorkspaceDropdownMenu,
  renderWorkspaceTabStrip,
  workspaceTabsSignature,
} from './workspace-tabs.js?v=2';
import { sessionExecutionState, executionLabel, checkpointLabel } from './execution-status.js?v=3';
import { createTerminalStream, decodeTerminalSocketMessage } from './terminal-stream.js?v=2';
import { bindMobileScroll } from './mobile-scroll.js?v=3';
import { CONTINUE_PROMPT } from './continue-prompt.js?v=3';
import { bindTranscriptClick } from './terminal-transcript-click.js?v=1';
import { bindTerminalHeartbeat } from './terminal-heartbeat.js?v=3';
import { bindTerminalRecovery } from './terminal-recovery.js?v=3';
import { AUTONOMY_PROGRESS_PROMPT, AUTONOMY_PLANNING_PROMPT } from './remote-autonomy.js?v=30';
import { clipboardFiles, readClipboardPayload } from './clipboard-files.js?v=1';
import { bindTerminalPalette } from './terminal-palette.js?v=5';
import { enableTerminalLinks } from './terminal-links.js?v=4';
import { createTerminalImagePreview } from './terminal-image-preview.js?v=1';
import { bindTerminalTurnImages } from './terminal-turn-images.js?v=2';
import { filterSessionNames } from './session-search.js?v=1';
import { bindTerminalTextSelection } from './terminal-text-selection.js?v=1';
import {
  activateTerminalWebgl,
  bindTerminalRenderWatchdog,
  createSequencedOutputAcknowledger,
  createTerminalRevealGate,
  createTerminalResizeGate,
  createTerminalWriteQueue,
  createTerminalWheelScroller,
  fitTerminalGrid,
  isTerminalBrowserRefreshShortcut,
  isTerminalCopyShortcut,
  registerTerminalOsc52Clipboard,
  resetTerminalInput,
} from './terminal-utils.js?v=22';
import { createSpeechInput, mergeSpeechDraft } from './remote-speech.js?v=8';
import { latestAgentOutputText, writeAgentOutputToClipboard } from './remote-copy.js?v=6';
import { bindOutputHistory } from './terminal-output-history.js?v=2';
import { acceptStreamCursor, acceptStreamFrame } from './stream-state.js?v=3';
import { applySnapshotPatch } from './snapshot-patch.js?v=2';
import { sessionsRenderSignature } from './session-render.js?v=3';
import { endsTerminalHandoff, terminalComposerKeyAction, terminalDraftForHandoff, terminalDraftForSend } from './terminal-compose.js?v=7';
import { hideSharedCodexBackgroundFooter } from './terminal-output.js?v=1';
import {
  SESSION_COLLAPSED_DRAWER_OPEN_STORAGE_KEY,
  SESSION_FOLDER_EXPANSION_STORAGE_KEY,
  SESSION_FOLDER_MINIMIZED_STORAGE_KEY,
  SESSION_FOLDER_PREFIXES_STORAGE_KEY,
  SESSION_MINIMIZED_STORAGE_KEY,
  SESSION_SEARCH_COLLAPSED_STORAGE_KEY,
  DEFAULT_RECENT_SESSIONS_LIMIT,
  DEFAULT_RECENT_TABS_LIMIT,
  SESSION_RECENT_INTERACTIONS_STORAGE_KEY,
  SESSION_SECTION_COLLAPSED_STORAGE_KEY,
  SESSION_SECTION_MINIMIZED_STORAGE_KEY,
  SESSION_VISIBILITY_STORAGE_KEY,
  groupSessionsByPrefix,
  loadCollapsedSessionsDrawerOpen,
  loadExpandedSessionFolders,
  loadHiddenSessionPrefixes,
  loadMinimizedSessionFolders,
  loadMinimizedSessions,
  loadRecentSessions,
  loadSessionFolderPrefixes,
  loadSessionSearchCollapsed,
  loadSessionsSectionCollapsed,
  loadSessionsSectionMinimized,
  parseSessionPrefixInput,
  partitionSessionsByPrefix,
  recordRecentSession,
  renameRecentSession,
  saveCollapsedSessionsDrawerOpen,
  saveExpandedSessionFolders,
  saveHiddenSessionPrefixes,
  saveMinimizedSessionFolders,
  saveMinimizedSessions,
  saveRecentSessions,
  saveSessionFolderPrefixes,
  saveSessionSearchCollapsed,
  saveSessionsSectionCollapsed,
  saveSessionsSectionMinimized,
  selectRecentSessions,
  setSessionFolderExpanded,
  setSessionFolderMinimized,
  setSessionMinimized,
  sortSessionsStable,
} from './session-visibility.js?v=12';
import {
  SIDEBAR_HIDDEN_STORAGE_KEY,
  applySidebarHidden,
  isSidebarToggleShortcut,
  loadSidebarHidden,
  saveSidebarHidden,
  syncSidebarToggleButton,
} from './sidebar-state.js?v=1';
import {
  AGENT_LABELS,
  createAuthorizedApiClient,
  escapeHtmlText,
  formatHandoffStatusMessage,
  formatRelativeTime,
  migrateOwnerToken,
  normalizeHandoffRequest,
  websocketProtocolToken,
} from './session-client-core.js?v=3';
import {
  OFFLINE_VPN_URL_STORAGE_KEY,
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_FONT_SIZE_STORAGE_KEY,
  TERMINAL_ZEN_STORAGE_KEY,
  activateTerminalUnicode11,
  applyZenMode,
  clampTerminalFontSize,
  createScrollDepthTracker,
  filterQuickSwitchSessions,
  formatSearchMatchCount,
  isTerminalSearchShortcut,
  isZenToggleShortcut,
  loadTerminalFontSize,
  loadZenMode,
  resolveTerminalZoomShortcut,
  saveTerminalFontSize,
  saveZenMode,
  stepTerminalFontSize,
} from './terminal-ux.js?v=2';
import { bindBottomSheetGestures, bindMobileDrawerGestures } from './mobile-gestures.js?v=3';
import { resolveViewportGeometry } from './remote-viewport.js?v=1';
import { sanitizeOfflineActionUrl } from './sw-policy.js?v=2';

let outputHistory;
let workfilesPanel;
let alwaysOnPanel;
let workstation;
let workstationOwnerToken = '';

const { Terminal } = globalThis;
const { FitAddon } = globalThis.FitAddon;

const $ = (selector) => document.querySelector(selector);
// Read the display params before the share-link branch below, which rewrites the URL to
// drop the token and would take ?view= and ?fontSize= with it — leaving a bookmarked
// share link silently back on overview mode, and therefore unwrapped.
const displayParams = new URLSearchParams(location.search);
const sharedToken = new URLSearchParams(location.hash.slice(1)).get('share') || displayParams.get('share');
if (sharedToken) {
  sessionStorage.setItem('codeck-share-token', sharedToken);
  history.replaceState(null, '', location.pathname);
}
const storedShareToken = sessionStorage.getItem('codeck-share-token');
// The owner token lives in localStorage so it survives closing the tab, the phone
// reclaiming the page, and launching again from the home screen — sessionStorage is
// scoped to one tab session, which is why the token had to be retyped so often. Migrate
// anyone still holding the old sessionStorage copy rather than making them type it again.
const storedOwnerToken = migrateOwnerToken(localStorage, sessionStorage);
const SESSION_LIST_FALLBACK_MS = 30_000;
const MOBILE_SIDEBAR_MEDIA = '(max-width: 720px), (max-width: 932px) and (orientation: landscape)';
const FONT_SIZE_MIN = 8;
const FONT_SIZE_MAX = 32;

function parseFontSizeParam(raw) {
  if (!raw) return null; // Number(null) is 0, so an absent param must not fall through to Number().
  const value = Number(raw);
  return Number.isFinite(value) ? Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(value))) : null;
}

const state = {
  token: sharedToken || storedShareToken || storedOwnerToken || '',
  sessions: [],
  hiddenSessionPrefixes: loadHiddenSessionPrefixes(localStorage),
  folderSessionPrefixes: loadSessionFolderPrefixes(localStorage),
  expandedSessionFolders: loadExpandedSessionFolders(localStorage),
  minimizedSessionFolders: loadMinimizedSessionFolders(localStorage),
  minimizedSessions: loadMinimizedSessions(localStorage),
  collapsedSessionsDrawerOpen: loadCollapsedSessionsDrawerOpen(localStorage),
  recentSessions: loadRecentSessions(localStorage),
  sessionsSectionCollapsed: loadSessionsSectionCollapsed(localStorage),
  sessionsSectionMinimized: loadSessionsSectionMinimized(localStorage),
  openInFolderCollapsedDrawers: new Set(),
  sessionSearchCollapsed: loadSessionSearchCollapsed(localStorage),
  sidebarHidden: loadSidebarHidden(localStorage),
  progressBannerPinnedKey: '',
  active: null,
  socket: null,
  sessionFeedSocket: null,
  sessionFeedGeneration: 0,
  sessionFeedReconnectTimer: null,
  sessionFeedReconnectDelay: 2_000,
  sessionFeedRateLimitedUntil: 0,
  sessionFeedReady: false,
  sessionFeedRequests: new Map(),
  nextSessionFeedRequestId: 1,
  sessionStreamCursor: null,
  sessionStreamSnapshot: null,
  sessionStreamHealthy: false,
  agentOutputCopyPending: null,
  agentOutputFeedbackTimer: null,
  terminal: null,
  fit: null,
  sessionsRefreshSeq: 0,
  newDialogGeneration: 0,
  connectionId: 0,
  terminalDropDepth: 0,
  cancelMobileScroll: null,
  cancelTerminalWheel: null,
  cancelTerminalReveal: null,
  cancelTerminalWrite: null,
  cancelTerminalAck: null,
  sessionByName: new Map(),
  terminalResizeGate: null,
  terminalInputReady: false,
  terminalSubmitSupported: false,
  terminalSubmitPending: null,
  nextTerminalSubmitId: 0,
  terminalProgressPending: null,
  // `?view=readable` skips the overview font-shrink below so the terminal keeps a fixed,
  // legible size and actually resizes the tmux window to the viewport instead of cramming
  // the desktop pane's full grid onto a phone screen. Bookmarking a link with this plus
  // `?fontSize=` to the home screen gives a phone a consistent, tuned launch every time.
  // `?fontSize=` alone implies the same: overview mode still forces the pty to the desktop
  // pane's column count regardless of the chosen font, which is what was wide enough to
  // run text past the visible edge with no wrap — a fixed font size only makes sense
  // together with letting the pty width match what that font can actually show.
  overview: displayParams.get('view') === 'overview'
    ? true
    : displayParams.get('view') !== 'readable' && !displayParams.has('fontSize'),
  baseFontSize: parseFontSizeParam(displayParams.get('fontSize')) ?? loadTerminalFontSize(localStorage),
  zenMode: loadZenMode(localStorage),
  searchAddon: null,
  scrollDepthTracker: createScrollDepthTracker({ threshold: 4 }),
  fitting: false,
  fontRevision: 0,
  canManage: true,
  canWrite: true,
  canSwitchSession: false,
  openedShareLink: Boolean(sharedToken || storedShareToken),
};
const agentLabels = AGENT_LABELS;
let terminalVoiceBaseDraft = '';
let terminalVoiceHadResult = false;

const LOCAL_INPUT_STORAGE_KEY = 'codeck-local-input';

function localInputEnabled() {
  try { return localStorage.getItem(LOCAL_INPUT_STORAGE_KEY) === '1'; }
  catch { return false; }
}

const apiClient = createAuthorizedApiClient({ getToken: () => state.token });
function api(path, options = {}) {
  return apiClient(path, options);
}
const TERMINAL_KEY_HINT = '回车发送 · \u2303J 换行 · @ Tab Esc 直达 CLI';
const PROGRESS_PROMPT = AUTONOMY_PROGRESS_PROMPT;
const terminalTurnImages = bindTerminalTurnImages({
  host: $('#terminalTurnImages'), getToken: () => state.token, api,
  getSession: () => state.canManage && !state.openedShareLink && state.sessions.find(s => s.name === state.active),
});

function setTerminalVoiceState(active, message = '') {
  const capture = $('#terminalVoiceCaptureButton');
  capture.classList.toggle('listening', active);
  capture.setAttribute('aria-pressed', String(active));
  capture.setAttribute('aria-label', active ? '停止语音输入' : terminalVoiceHadResult ? '重新语音输入' : '开始语音输入');
  $('#terminalVoiceHint').textContent = message || TERMINAL_KEY_HINT;
  $('#terminalVoiceStatus').textContent = message;
}

const voiceInput = createSpeechInput({
  scope: window,
  lang: document.documentElement.lang || navigator.language || 'zh-CN',
  onListeningChange: (listening) => {
    setTerminalVoiceState(listening, listening
      ? '正在听写，再点一次停止录音。'
      : terminalVoiceHadResult ? '识别完成，可以修改后发送。' : '语音输入已结束。');
  },
  onTranscript: ({ transcript }) => {
    $('#terminalVoiceDraft').value = mergeSpeechDraft(terminalVoiceBaseDraft, transcript);
    terminalVoiceHadResult = Boolean(transcript);
    resizeTerminalVoiceDraft();
    syncTerminalVoiceControls();
  },
  onStatus: (message) => setTerminalVoiceState(true, message),
  onError: (message) => {
    setTerminalVoiceState(false, message);
    setConnectionMessage(message);
  },
});
if (!voiceInput.supported) document.documentElement.classList.remove('speech-input');

function resizeTerminalVoiceDraft() {
  const draft = $('#terminalVoiceDraft');
  draft.style.height = 'auto';
  draft.style.height = `${Math.min(96, draft.scrollHeight)}px`;
}

function syncTerminalVoiceControls() {
  const connected = state.canWrite && state.terminalInputReady
    && state.socket?.readyState === WebSocket.OPEN;
  $('#terminalVoiceCaptureButton').disabled = !connected || Boolean(state.terminalSubmitPending);
  $('#sendTerminalVoiceButton').disabled = !connected || Boolean(state.terminalSubmitPending)
    || !terminalDraftForSend($('#terminalVoiceDraft').value);
  if (!connected && voiceInput.active) {
    voiceInput.abort();
    setTerminalVoiceState(false, '终端连接已断开，语音草稿仍保留。');
  }
  if (!state.canWrite && !$('#terminalVoiceComposer').hidden) closeTerminalVoiceComposer({ restoreFocus: false });
}

function startTerminalVoiceInput() {
  if (!voiceInput.supported || $('#terminalVoiceCaptureButton').disabled) return;
  terminalVoiceBaseDraft = $('#terminalVoiceDraft').value;
  terminalVoiceHadResult = false;
  if (voiceInput.start()) setTerminalVoiceState(true, '正在请求麦克风权限…');
}

function toggleTerminalVoiceInput() {
  if (voiceInput.active) {
    voiceInput.stop();
    setTerminalVoiceState(true, '正在完成语音识别…');
    return;
  }
  startTerminalVoiceInput();
}

// 打开输入条本身不需要语音支持 —— 它现在是终端的默认输入面。只有点"语音"才要。
function openTerminalComposer({ focus = false } = {}) {
  if (!state.canWrite || state.socket?.readyState !== WebSocket.OPEN) return false;
  if (!$('#terminalVoiceComposer').hidden) return true;
  $('#terminalVoiceComposer').hidden = false;
  resizeTerminalVoiceDraft();
  setTerminalVoiceState(false, '');
  syncTerminalVoiceControls();
  if (focus) $('#terminalVoiceDraft').focus();
  return true;
}

function closeTerminalVoiceComposer({ restoreFocus = true } = {}) {
  voiceInput.abort();
  $('#terminalVoiceComposer').hidden = true;
  setTerminalVoiceState(false, '语音输入已关闭。');
  syncTerminalVoiceControls();
  if (restoreFocus && !matchMedia('(pointer: coarse)').matches) state.terminal?.focus();
}

// 本地输入条开着时它才是打字的落点; 逐字符模式下才把焦点给 xterm。
function focusTerminalInput() {
  if (!$('#terminalVoiceComposer').hidden) return $('#terminalVoiceDraft').focus();
  state.terminal?.focus();
}

function insertDraftNewline(stripBackslash = false) {
  const draft = $('#terminalVoiceDraft');
  const end = draft.selectionEnd;
  const start = draft.selectionStart - (stripBackslash ? 1 : 0);
  draft.value = `${draft.value.slice(0, start)}\n${draft.value.slice(end)}`;
  draft.selectionStart = draft.selectionEnd = start + 1;
  resizeTerminalVoiceDraft();
  syncTerminalVoiceControls();
}

function sendTerminalInput(data) {
  if (!state.canWrite || state.socket?.readyState !== WebSocket.OPEN) return false;
  try {
    state.socket.send(JSON.stringify({ type: 'input', data, resume: true }));
  } catch { return false; }
  return true;
}

// 交权: 焦点交给终端, 之后每个按键逐个直达 CLI, 直到一个裸 Esc。输入条留在原地不收起
// —— 收起会改变终端高度, 而终端重排正是 × 那个按钮闯的祸。
function handOffTerminalInput(suffix) {
  if (state.terminalSubmitPending) return setTerminalVoiceState(false, '上一笔输入仍在发送，请稍后再交给 CLI。');
  const draft = $('#terminalVoiceDraft');
  if (!sendTerminalInput(`${terminalDraftForHandoff(draft.value)}${suffix}`)) {
    return setTerminalVoiceState(false, '终端连接已断开，草稿仍保留在这里。');
  }
  draft.value = '';
  resizeTerminalVoiceDraft();
  state.handoffTerminalInput = true;
  $('#terminalVoiceComposer').classList.add('handoff');
  setTerminalVoiceState(false, 'CLI 接管输入中 · Esc 返回本地输入');
  syncTerminalVoiceControls();
  state.terminal?.focus();
}

function endTerminalHandoff({ focus = true } = {}) {
  if (!state.handoffTerminalInput) return;
  state.handoffTerminalInput = false;
  $('#terminalVoiceComposer').classList.remove('handoff');
  setTerminalVoiceState(false, '');
  syncTerminalVoiceControls();
  if (focus) $('#terminalVoiceDraft').focus();
}

function rejectTerminalSubmit(message) {
  state.terminalSubmitPending?.reject(new Error(message));
}

function requestTerminalSubmit(target, data, { separateFinalEnter = false, replaceDraft = false, requireAgy = false } = {}) {
  if (state.terminalSubmitPending) throw new Error('上一笔输入仍在发送，请稍后重试');
  const message = {
    type: 'input', data, submit: true,
    ...(requireAgy ? { requireAgy: true } : {}),
    ...(replaceDraft ? { replaceDraft: true } : {}),
    ...(separateFinalEnter ? { separateFinalEnter: true } : {}),
  };
  // New static assets can reach an old running server. Its raw-input contract still
  // works; only request a receipt when that server advertises support for it.
  if (!state.terminalSubmitSupported) {
    target.socket.send(JSON.stringify(message));
    return Promise.resolve();
  }
  let pending;
  const receipt = new Promise((resolve, reject) => {
    pending = { inputId: `${target.connectionId}:${++state.nextTerminalSubmitId}`, resolve, reject };
    state.terminalSubmitPending = pending;
    pending.timeout = setTimeout(() => reject(new Error('发送结果未确认')), 15_000);
    target.socket.send(JSON.stringify({ ...message, inputId: pending.inputId }));
  });
  return receipt.finally(() => {
    clearTimeout(pending.timeout);
    if (state.terminalSubmitPending === pending) state.terminalSubmitPending = null;
  });
}

async function submitTerminalVoiceDraft() {
  if (state.terminalSubmitPending) return;
  const target = captureTerminalTarget();
  const draft = $('#terminalVoiceDraft').value;
  const text = terminalDraftForSend(draft);
  if (!text) return setTerminalVoiceState(false, '请先说话或输入文字。');
  if (!state.canWrite) return setTerminalVoiceState(false, '当前分享链接为只读。');
  if (!isCurrentTerminalTarget(target)) return setTerminalVoiceState(false, '终端尚未连接，草稿仍保留在这里。');
  voiceInput.abort();
  try {
    const receipt = requestTerminalSubmit(target, `${text}\r`, {
      replaceDraft: true,
      // Agent identity can still be unresolved on an SSH-backed or newly opened session.
      // Slash commands share the same TUI race regardless of provider: let the text settle
      // before Enter so the key acts on the command, not the previous composer state.
      separateFinalEnter: /^\/\S/u.test(text),
    });
    setTerminalVoiceState(false, '正在发送到终端…');
    syncTerminalVoiceControls();
    await receipt;
    // A matching receipt proves this submission completed. Input readiness and
    // access may change during a redraw; only ownership protects another draft.
    if (state.socket !== target.socket || state.active !== target.session
      || state.connectionId !== target.connectionId) return;
    terminalVoiceBaseDraft = '';
    terminalVoiceHadResult = false;
    // A receipt acknowledges the captured draft, not edits made while it was in flight.
    if ($('#terminalVoiceDraft').value === draft) $('#terminalVoiceDraft').value = '';
    resizeTerminalVoiceDraft();
    setTerminalVoiceState(false, '已发送到终端。');
    setConnectionMessage('文字已发送到终端');
    recordRecentSessionInteraction(target.session);
  } catch (error) {
    if (state.connectionId === target.connectionId) {
      setTerminalVoiceState(false, `${error.message}，草稿已保留，请检查终端后再重试。`);
    }
  } finally {
    syncTerminalVoiceControls();
  }
}

function shellQuotePath(value) {
  return `'${String(value).replaceAll("'", "'\\\\''")}'`;
}

function hasFileDrag(event) {
  return [...(event.dataTransfer?.types || [])].includes('Files');
}

function getEntryFromItem(item) {
  return typeof item?.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
}

function readDirectoryEntries(reader) {
  return new Promise((resolve, reject) => {
    reader.readEntries((entries) => resolve(entries || []), (error) => reject(error || new Error('读取目录条目失败')));
  });
}

async function collectFilesFromEntry(entry, prefix = '') {
  if (!entry) return [];
  if (entry.isFile && typeof entry.file === 'function') {
    const file = await new Promise((resolve, reject) => {
      entry.file(resolve, reject);
    });
    return file ? [{ file, relativePath: prefix }] : [];
  }
  if (entry.isDirectory && typeof entry.createReader === 'function') {
    const reader = entry.createReader();
    const childPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    const files = [];
    while (true) {
      const children = await readDirectoryEntries(reader);
      if (!children.length) break;
      for (const child of children) {
        files.push(...await collectFilesFromEntry(child, childPrefix));
      }
    }
    return files;
  }
  return [];
}

function getFallbackRelativeDirectory(file) {
  const relativePath = String(file?.webkitRelativePath || '');
  const normalized = relativePath.replaceAll('\\', '/');
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash < 0 ? '' : normalized.slice(0, lastSlash);
}

async function collectDroppedFilesFromDataTransfer(dataTransfer) {
  const items = [...(dataTransfer?.items || [])];
  const files = [];
  for (const item of items) {
    const entry = getEntryFromItem(item);
    if (entry) {
      files.push(...await collectFilesFromEntry(entry, ''));
      continue;
    }
    const file = item?.getAsFile?.();
    if (file) files.push({ file, relativePath: getFallbackRelativeDirectory(file) });
  }
  if (!files.length) {
    for (const file of [...(dataTransfer?.files || [])]) {
      if (file) files.push({ file, relativePath: getFallbackRelativeDirectory(file) });
    }
  }
  return files;
}

async function uploadFileBlob(file, relativePath) {
  const params = uploadWorkContext(new URLSearchParams({ name: file.name }), state.sessions.find(item => item.name === state.active));
  params.set('workTitle', file.name);
  if (relativePath) params.set('relativePath', relativePath);
  const response = await fetch(`/api/uploads/files?${params}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${state.token}` },
    body: file,
  });
  if (response.status === 401) throw new Error('UNAUTHORIZED');
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `请求失败 (${response.status})`);
  }
  return response.json();
}

function cleanDraggedPath(value) {
  return String(value || '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .trim()
    .replace(/^[\(\[\{<"'`]+/, '')
    .replace(/[)\]\}>"',。;:!?…。，]*$/, '');
}

function extractDownloadPath(selection) {
  const text = String(selection || '').replace(/\r/g, '').trim();
  if (!text) return null;
  const quotedCandidates = [...text.matchAll(/(["'])(.*?)\1/g)];
  for (const match of quotedCandidates) {
    const raw = cleanDraggedPath(match[2]);
    if (!raw) continue;
    if (raw.startsWith('/home/') || raw.startsWith('~/.codeck/uploads/')) return raw;
  }
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const tokens = lines.flatMap((line) => line.split(/\s+/));
  for (const token of tokens) {
    const raw = cleanDraggedPath(token);
    if (!raw) continue;
    if (raw.startsWith('/home/') || raw.startsWith('~/.codeck/uploads/')) return raw;
  }
  return null;
}

function buildDownloadUrl(filePath) {
  const params = new URLSearchParams({ path: filePath });
  return `${location.origin}/api/download?${params}`;
}

function extractFileName(filePath) {
  const segments = filePath.split('/').filter(Boolean);
  return segments[segments.length - 1] || 'file';
}

function handleTerminalDragStart(event) {
  if (!state.canManage || !state.terminal?.getSelection) return;
  const selected = state.terminal.getSelection();
  const filePath = extractDownloadPath(selected);
  if (!filePath) return;
  const downloadUrl = buildDownloadUrl(filePath);
  const fileName = extractFileName(filePath);
  event.preventDefault();
  event.dataTransfer.effectAllowed = 'copy';
  event.dataTransfer?.setData('DownloadURL', `application/octet-stream:${fileName}:${downloadUrl}`);
  event.dataTransfer?.setData('text/uri-list', downloadUrl);
  event.dataTransfer?.setData('text/plain', filePath);
  event.dataTransfer.dropEffect = 'copy';
}

function handleTerminalDragEnter(event) {
  if (!hasFileDrag(event)) return;
  event.preventDefault();
  event.stopPropagation();
  if (!state.canManage) return;
  state.terminalDropDepth = (state.terminalDropDepth || 0) + 1;
  $('#terminal').closest('.terminal-frame')?.classList.add('drag-over');
  event.dataTransfer.dropEffect = 'copy';
}

function handleTerminalDragOver(event) {
  if (!hasFileDrag(event)) return;
  event.preventDefault();
  event.stopPropagation();
  if (!state.canManage) return;
  state.terminalDropDepth = state.terminalDropDepth || 0;
  event.dataTransfer.dropEffect = 'copy';
}

function handleTerminalDragLeave(event) {
  if (!hasFileDrag(event)) return;
  if (!state.terminalDropDepth) return;
  event.preventDefault();
  event.stopPropagation();
  state.terminalDropDepth = Math.max(0, state.terminalDropDepth - 1);
  if (!state.terminalDropDepth) {
    $('#terminal').closest('.terminal-frame')?.classList.remove('drag-over');
  }
}

function timeAgo(timestamp) {
  return formatRelativeTime(timestamp);
}

function resolveSessionStatus(session) {
  const status = (session?.status || '').toString().trim().toLowerCase();
  if (status === 'working' || status === 'running') return 'working';
  if (status === 'background') return 'background';
  if (status === 'worked') return 'done';
  return 'done';
}

function sessionVisibilityPartition(prefixes = state.hiddenSessionPrefixes) {
  return partitionSessionsByPrefix(state.sessions, prefixes);
}

function sidebarSessionPartition(prefixes = state.hiddenSessionPrefixes) {
  const { visible, hidden } = sessionVisibilityPartition(prefixes);
  const botSessions = workstation?.botSessionNames?.() || new Set();
  if (!botSessions.size) return { visible, hidden, botCount: 0, botKey: '' };
  const nonBot = visible.filter((session) => !botSessions.has(session.name));
  return {
    visible: nonBot,
    hidden,
    botCount: visible.length - nonBot.length,
    botKey: [...botSessions].sort().join(','),
  };
}

function updateSessionVisibilitySummary(
  hiddenPrefixes = parseSessionPrefixInput($('#hiddenSessionPrefixesInput').value),
  folderPrefixes = parseSessionPrefixInput($('#folderSessionPrefixesInput').value),
) {
  const { visible, hidden, botCount } = sidebarSessionPartition(hiddenPrefixes);
  const folderCount = groupSessionsByPrefix(visible, folderPrefixes)
    .filter((entry) => entry.type === 'folder').length;
  const botSuffix = botCount > 0 ? `，另有 ${botCount} 个在上方 Bots 展示` : '';
  $('#sessionVisibilitySummary').textContent = state.sessions.length
    ? `将显示 ${visible.length} 个会话（${folderCount} 个文件夹），隐藏 ${hidden.length} 个${botSuffix}。`
    : '当前没有运行中的 tmux 会话。';
}

function syncSessionVisibilityButton(hiddenCount = sessionVisibilityPartition().hidden.length) {
  const button = $('#sessionVisibilityButton');
  const count = $('#sessionVisibilityRuleCount');
  const hiddenRuleCount = state.hiddenSessionPrefixes.length;
  const folderRuleCount = state.folderSessionPrefixes.length;
  const ruleCount = hiddenRuleCount + folderRuleCount;
  count.hidden = !ruleCount;
  count.textContent = ruleCount > 99 ? '99+' : String(ruleCount);
  const label = ruleCount
    ? `设置会话显示，${folderRuleCount} 条文件夹规则，${hiddenRuleCount} 条隐藏规则，当前隐藏 ${hiddenCount} 个会话`
    : '设置会话显示';
  button.setAttribute('aria-label', label);
  button.title = label;
}

function openSessionVisibilityDialog() {
  const folderInput = $('#folderSessionPrefixesInput');
  const hiddenInput = $('#hiddenSessionPrefixesInput');
  folderInput.value = state.folderSessionPrefixes.join('\n');
  hiddenInput.value = state.hiddenSessionPrefixes.join('\n');
  updateSessionVisibilitySummary(state.hiddenSessionPrefixes, state.folderSessionPrefixes);
  const dialog = $('#sessionVisibilityDialog');
  if (!dialog.open) dialog.showModal();
  requestAnimationFrame(() => folderInput.focus({ preventScroll: true }));
}

function applySessionVisibility(hiddenPrefixes, folderPrefixes) {
  state.hiddenSessionPrefixes = saveHiddenSessionPrefixes(localStorage, hiddenPrefixes);
  state.folderSessionPrefixes = saveSessionFolderPrefixes(localStorage, folderPrefixes);
  state.expandedSessionFolders = saveExpandedSessionFolders(
    localStorage,
    state.expandedSessionFolders.filter((prefix) => state.folderSessionPrefixes.includes(prefix)),
  );
  state.minimizedSessionFolders = saveMinimizedSessionFolders(
    localStorage,
    state.minimizedSessionFolders.filter((prefix) => state.folderSessionPrefixes.includes(prefix)),
  );
  renderSessions();
}

function setSessionFolderOpen(prefix, open) {
  if (state.expandedSessionFolders.includes(prefix) === open) return;
  state.expandedSessionFolders = saveExpandedSessionFolders(
    localStorage,
    setSessionFolderExpanded(state.expandedSessionFolders, prefix, open),
  );
}

function setSessionFolderMinimizedState(prefix, minimized) {
  if (state.minimizedSessionFolders.includes(prefix) === minimized) return;
  state.minimizedSessionFolders = saveMinimizedSessionFolders(
    localStorage,
    setSessionFolderMinimized(state.minimizedSessionFolders, prefix, minimized),
  );
  renderSessions({ force: true });
}

function setSessionMinimizedState(sessionName, minimized) {
  if (state.minimizedSessions.includes(sessionName) === minimized) return;
  state.minimizedSessions = saveMinimizedSessions(
    localStorage,
    setSessionMinimized(state.minimizedSessions, sessionName, minimized),
  );
  renderSessions({ force: true });
}

function setCollapsedSessionsDrawerOpen(open, folderPrefix = '') {
  const next = Boolean(open);
  if (folderPrefix) {
    if (state.openInFolderCollapsedDrawers.has(folderPrefix) === next) return;
    if (next) state.openInFolderCollapsedDrawers.add(folderPrefix);
    else state.openInFolderCollapsedDrawers.delete(folderPrefix);
    return;
  }
  if (state.collapsedSessionsDrawerOpen === next) return;
  state.collapsedSessionsDrawerOpen = saveCollapsedSessionsDrawerOpen(localStorage, next);
}

const workspaceTabs = createWorkspaceTabStore({ storage: localStorage, limit: DEFAULT_WORKSPACE_TABS_LIMIT });
let lastTerminalInputRecentAt = 0;

function compactRecentTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - n) / 1000));
  if (diffSec < 60) return '刚刚';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function getSessionTabMeta(sessionName) {
  const session = state.sessions.find((item) => item.name === sessionName);
  if (!session) return { status: 'done', statusLabel: '', timeText: '' };
  const status = resolveSessionStatus(session);
  const statusLabel = sessionExecutionLabel(session);
  const recentRec = state.recentSessions.find((entry) => entry.name === sessionName);
  const at = Math.max(Number(recentRec?.at) || 0, Number(session.interactionAt) || 0, Number(session.activityAt) || 0);
  return { status, statusLabel, timeText: compactRecentTime(at) };
}

function currentActiveWorkspaceTabId() {
  if (workstation?.visible?.()) return workstation.activeTabId?.() || '';
  return state.active ? `session:${state.active}` : '';
}

function activateWorkspaceTab(tab) {
  if (!tab) return;
  closeRecentDropdown();
  if (tab.kind === 'session') {
    switchToSession(tab.session, { forceReconnect: true });
    return;
  }
  workstation?.openWorkspaceTab?.(tab);
}

function closeWorkspaceTabAction(tab) {
  if (!tab) return;
  const activeId = currentActiveWorkspaceTabId();
  const nextTab = workspaceTabs.close(tab.id, activeId);
  if (tab.id === activeId) {
    if (nextTab) {
      activateWorkspaceTab(nextTab);
    } else if (workstation?.visible?.()) {
      void workstation.close();
    }
  }
}

function recordRecentSessionInteraction(sessionName, at = Date.now(), { render = true } = {}) {
  if (!sessionName) return;
  state.recentSessions = saveRecentSessions(localStorage, recordRecentSession(state.recentSessions, sessionName, at));
  workspaceTabs.open(makeSessionTab(sessionName, at));
  if (render) renderSessions({ force: true });
}

function closeRecentDropdown({ restoreFocus = false } = {}) {
  const dropdown = $('#recentDropdown');
  const trigger = $('#recentTitleTrigger');
  if (dropdown) dropdown.hidden = true;
  if (trigger) {
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }
}

function renderRecentTopbar() {
  const tabsHost = $('#recentTabs');
  const heading = $('.terminal-heading');
  const trigger = $('#recentTitleTrigger');
  const dropdown = $('#recentDropdown');
  const tabs = workspaceTabs.getTabs();
  const activeTabId = currentActiveWorkspaceTabId();
  const hasTabs = tabs.length > 0;
  const hasSwitchable = tabs.length > 1 || tabs.some((tab) => tab.kind !== 'session' || tab.id !== activeTabId);
  if (heading) heading.classList.toggle('has-recent-tabs', hasTabs);
  $('.terminal-header')?.classList.toggle('has-recent-tabs', hasTabs);
  if (trigger) {
    trigger.dataset.hasRecent = hasSwitchable ? '1' : '0';
    const caret = trigger.querySelector('.recent-title-caret');
    if (caret) caret.textContent = tabs.length > 0 ? `${tabs.length} ▾` : '▾';
  }
  if (tabsHost) {
    renderWorkspaceTabStrip(tabsHost, tabs, {
      activeTabId,
      getSessionMeta: getSessionTabMeta,
      onSelect: activateWorkspaceTab,
      onClose: closeWorkspaceTabAction,
    });
  }
  if (dropdown && !dropdown.hidden) {
    if (!tabs.length) {
      closeRecentDropdown();
    } else {
      renderWorkspaceDropdownMenu(dropdown, tabs, {
        activeTabId,
        getSessionMeta: getSessionTabMeta,
        onSelect: activateWorkspaceTab,
        onClose: closeWorkspaceTabAction,
      });
    }
  }
  if (workstation?.visible?.()) workstation.syncWorkspaceTabs?.();
}

function syncSelectOptionValue(select, value, suffix) {
  if (!select) return;
  const str = String(value);
  if (![...select.options].some((opt) => opt.value === str)) {
    const opt = document.createElement('option');
    opt.value = str;
    opt.textContent = value === 0 ? '无限' : `${value} ${suffix}`;
    select.append(opt);
  }
  select.value = str;
}

function syncWorkspaceTabPolicyControls() {
  const policy = workspaceTabs.getPolicy();
  syncSelectOptionValue($('#workspaceTabMaxCount'), policy.maxCount, '个');
  syncSelectOptionValue($('#workspaceTabMaxDays'), policy.maxDays, '天');
}

function applyWorkspaceTabPolicyFromControls() {
  const countEl = $('#workspaceTabMaxCount');
  const daysEl = $('#workspaceTabMaxDays');
  if (!countEl && !daysEl) return;
  const current = workspaceTabs.getPolicy();
  workspaceTabs.setPolicy({
    maxCount: countEl ? Number(countEl.value) : current.maxCount,
    maxDays: daysEl ? Number(daysEl.value) : current.maxDays,
  }, { activeTabId: currentActiveWorkspaceTabId() });
}

workspaceTabs.subscribe(() => {
  renderRecentTopbar();
  if ($('#settingsDialog')?.open) syncWorkspaceTabPolicyControls();
});

function setSessionsSectionCollapsedState(collapsed) {
  const next = Boolean(collapsed);
  if (state.sessionsSectionCollapsed === next) return;
  state.sessionsSectionCollapsed = saveSessionsSectionCollapsed(localStorage, next);
  renderSessions({ force: true });
}

function setSessionsSectionMinimizedState(minimized, { expand = false } = {}) {
  const next = Boolean(minimized);
  const changed = state.sessionsSectionMinimized !== next;
  state.sessionsSectionMinimized = saveSessionsSectionMinimized(localStorage, next);
  if (expand && !next && state.sessionsSectionCollapsed) {
    state.sessionsSectionCollapsed = saveSessionsSectionCollapsed(localStorage, false);
  }
  if (changed || (expand && !next)) renderSessions({ force: true });
}

function syncSessionsSectionChrome({ count = 0, searching = false } = {}) {
  const section = $('#sessionsSection');
  const toggle = $('#sessionsToggle');
  const badge = $('#sessionsCountBadge');
  const list = $('#sessionList');
  if (badge) {
    badge.hidden = count <= 0;
    badge.textContent = count > 99 ? '99+' : (count > 0 ? String(count) : '');
  }
  const hiddenSection = !searching && state.sessionsSectionMinimized;
  if (section) section.hidden = hiddenSection;
  const expanded = searching || !state.sessionsSectionCollapsed;
  if (toggle) {
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.title = expanded ? '收起 Sessions 列表' : '展开 Sessions 列表';
  }
  if (list) list.hidden = !expanded;
}

function restoreAllCollapsedItems({ folderPrefix = '' } = {}) {
  const { visible: rawVisible } = sidebarSessionPartition();
  const visible = sortSessionsStable(rawVisible);
  const entries = groupSessionsByPrefix(visible, state.folderSessionPrefixes);
  if (folderPrefix) {
    const folder = entries.find((entry) => entry.type === 'folder' && entry.prefix === folderPrefix);
    if (!folder) return;
    const namesToRestore = new Set(folder.items.map((item) => item.name));
    state.minimizedSessions = saveMinimizedSessions(
      localStorage,
      state.minimizedSessions.filter((name) => !namesToRestore.has(name)),
    );
    state.openInFolderCollapsedDrawers.delete(folderPrefix);
    renderSessions({ force: true });
    return;
  }
  const foldersToRestore = new Set(entries.filter((entry) => entry.type === 'folder').map((entry) => entry.prefix));
  const looseToRestore = new Set(entries.filter((entry) => entry.type === 'session').map((entry) => entry.item.name));
  state.minimizedSessionFolders = saveMinimizedSessionFolders(
    localStorage,
    state.minimizedSessionFolders.filter((prefix) => !foldersToRestore.has(prefix)),
  );
  state.minimizedSessions = saveMinimizedSessions(
    localStorage,
    state.minimizedSessions.filter((name) => !looseToRestore.has(name)),
  );
  if (state.sessionsSectionMinimized) {
    state.sessionsSectionMinimized = saveSessionsSectionMinimized(localStorage, false);
  }
  workstation?.restoreAllCollapsedStation?.();
  renderSessions({ force: true });
}

function sessionListEmpty(hiddenCount, botCount = 0) {
  const empty = document.createElement('div');
  empty.className = 'list-empty';
  const glyph = document.createElement('span');
  glyph.textContent = '∅';
  const copy = document.createElement('p');
  copy.textContent = hiddenCount
    ? `当前浏览器隐藏了 ${hiddenCount} 个会话`
    : (botCount > 0 ? '所有运行中会话均已在上方 Bots 展示' : '还没有 tmux 会话');
  empty.append(glyph, copy);
  if (hiddenCount) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'visibility-empty-button';
    button.textContent = '调整显示';
    button.addEventListener('click', openSessionVisibilityDialog);
    empty.append(button);
  }
  return empty;
}

function sessionEntryHtml(session) {
  const execState = sessionExecutionState(session);
  const status = resolveSessionStatus(session);
  const statusLabel = sessionExecutionLabel(session);
  const timeText = timeAgo(session.activityAt);
  const statusText = (execState === 'working' || execState === 'background' || !timeText) ? statusLabel : '';
  const meta = [statusText, timeAgo(session.activityAt)].filter(Boolean).join(' · ');
  return `
    <div class="session-entry">
      <button type="button" class="session-row ${session.name === state.active ? 'active' : ''}" data-session="${escapeHtml(session.name)}" data-status="${escapeHtml(status)}" data-attention="${escapeHtml(session.checkpoint?.attention?.id || '')}">
        <span class="session-icon">${session.agent ? agentLabels[session.agent.kind]?.icon || '›_' : '$_'}</span>
        <span class="session-copy"><b title="${escapeHtml(session.name)}">${escapeHtml(session.name)}</b><small>${escapeHtml(meta)}</small>${checkpointLabel(session.checkpoint) ? `<small title="${escapeHtml((session.checkpoint?.updatedAt || '') + ' · ' + checkpointLabel(session.checkpoint))}">${escapeHtml(checkpointLabel(session.checkpoint))}</small>` : ''}</span>
        <span class="presence ${status}" title="${escapeHtml(statusLabel)}"></span>
      </button>
      <div class="session-entry-actions">
        ${state.canManage ? `<button type="button" class="rename-session" data-rename-session="${escapeHtml(session.name)}" title="重命名 tmux 会话" aria-label="重命名 ${escapeHtml(session.name)}">✎</button>` : ''}
        <button type="button" class="session-collapse" data-minimize-session="${escapeHtml(session.name)}" title="收起 ${escapeHtml(session.name)}" aria-label="收起 ${escapeHtml(session.name)}">−</button>
        ${state.canManage ? `<button type="button" class="session-close" data-close-session="${escapeHtml(session.name)}" title="关闭会话 ${escapeHtml(session.name)}" aria-label="关闭会话 ${escapeHtml(session.name)}">×</button>` : ''}
      </div>
    </div>`;
}

function sessionExecutionLabel(session) {
  return executionLabel(sessionExecutionState(session));
}

function collapsedDrawerAlertStatus(sessions) {
  let hasWorking = false;
  for (const session of sessions) {
    const status = resolveSessionStatus(session);
    if (status === 'problem' || status === 'intervention') return 'problem';
    if (status === 'working' || status === 'background') hasWorking = true;
  }
  return hasWorking ? 'working' : '';
}

const RESTORE_ICON_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m0 0-5 5m5-5 5 5"/></svg>';
const FOLDED_ICON_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 3 7.5 12 12l9-4.5L12 3Z"/><path d="m3 12 9 4.5 9-4.5M3 16.5 12 21l9-4.5"/></svg>';
const SESSIONS_ICON_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="m7.5 9.5 3 2.5-3 2.5M12.5 14.5h4"/></svg>';

function minimizedSessionsDockHtml(sessions, { inFolder = false } = {}) {
  if (!sessions.length) return '';
  const items = sessions.map((session) => {
    const status = resolveSessionStatus(session);
    const statusText = sessionExecutionLabel(session);
    const active = session.name === state.active;
    const switchLabel = `切换到 ${session.name}（${statusText}）`;
    const restoreLabel = `将 ${session.name} 恢复到主列表`;
    return `<div class="session-collapsed-item">
      <button type="button" class="session-item-chip${active ? ' active' : ''}" data-session="${escapeHtml(session.name)}" data-switch-collapsed-session="${escapeHtml(session.name)}" data-status="${escapeHtml(status)}" title="${escapeHtml(switchLabel)}" aria-label="${escapeHtml(switchLabel)}"><span class="presence ${status} session-chip-dot" aria-hidden="true"></span><span class="session-item-chip-name">${escapeHtml(session.name)}</span></button>
      <button type="button" class="session-collapsed-restore" data-restore-session="${escapeHtml(session.name)}" title="恢复到主列表" aria-label="${escapeHtml(restoreLabel)}">${RESTORE_ICON_SVG}</button>
      ${state.canManage ? `<button type="button" class="session-collapsed-close" data-close-session="${escapeHtml(session.name)}" title="关闭会话 ${escapeHtml(session.name)}" aria-label="关闭会话 ${escapeHtml(session.name)}">×</button>` : ''}
    </div>`;
  }).join('');
  return `<div class="session-item-dock${inFolder ? ' in-folder' : ''}" aria-label="已收起的会话">${items}</div>`;
}

function sessionFolderHtml(entry, indexByName) {
  const expanded = state.expandedSessionFolders.includes(entry.prefix);
  const containsActive = entry.items.some((session) => session.name === state.active);
  const label = `${entry.prefix} 文件夹，${entry.items.length} 个会话`;
  const visibleItems = [];
  const minimizedItems = [];
  for (const session of entry.items) {
    if (state.minimizedSessions.includes(session.name)) minimizedItems.push(session);
    else visibleItems.push(session);
  }
  const collapsedDrawer = minimizedItems.length
    ? minimizedSessionsDrawerHtml([], minimizedItems, { folderPrefix: entry.prefix })
    : '';
  return `
    <details class="session-folder${containsActive ? ' contains-active' : ''}" data-session-folder="${escapeHtml(entry.prefix)}"${expanded ? ' open' : ''}>
      <summary class="session-folder-summary" aria-label="${escapeHtml(label)}">
        <span class="session-folder-chevron" aria-hidden="true">›</span>
        <svg class="session-folder-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5h6l1.8 2H20.5v8.8a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7V7.5Z"/></svg>
        <span class="session-folder-name" title="${escapeHtml(entry.prefix)}">${escapeHtml(entry.prefix)}</span>
        <span class="session-folder-count">${entry.items.length}</span>
        <button type="button" class="session-folder-collapse" data-minimize-folder="${escapeHtml(entry.prefix)}" aria-label="收起 ${escapeHtml(entry.prefix)} 文件夹" title="收起 ${escapeHtml(entry.prefix)} 文件夹">−</button>
      </summary>
      <div class="session-folder-children">${visibleItems.map((session) => sessionEntryHtml(session, indexByName.get(session.name))).join('')}${collapsedDrawer}</div>
    </details>`;
}

function minimizedSessionFoldersDockHtml(folders) {
  if (!folders.length) return '';
  const items = folders.map((entry) => {
    const containsActive = entry.items.some((session) => session.name === state.active);
    const alertStatus = collapsedDrawerAlertStatus(entry.items);
    const label = `展开 ${entry.prefix} 文件夹（${entry.items.length} 个会话）`;
    return `<button type="button" class="session-folder-chip${containsActive ? ' contains-active' : ''}" data-restore-folder="${escapeHtml(entry.prefix)}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5h6l1.8 2H20.5v8.8a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7V7.5Z"/></svg><span class="session-folder-chip-name">${escapeHtml(entry.prefix)}</span>${alertStatus ? `<span class="presence ${alertStatus} session-chip-dot" aria-hidden="true"></span>` : ''}<span class="session-folder-chip-count">${entry.items.length}</span><span class="session-folder-chip-restore" aria-hidden="true">${RESTORE_ICON_SVG}</span></button>`;
  }).join('');
  return `<div class="session-folder-dock" aria-label="已收起的会话文件夹">${items}</div>`;
}

function collapsedStationDockHtml(station, sessionsSummary = null) {
  const navItems = station?.navItems || [];
  const bots = station?.bots || [];
  const hasSessions = Boolean(sessionsSummary);
  if (!navItems.length && !bots.length && !hasSessions) return '';
  const parts = [];
  for (const item of navItems) {
    const countHtml = item.count > 0
      ? `<span class="session-collapsed-badge${item.isAlert ? ' is-alert' : ''}">${item.count > 99 ? '99+' : item.count}</span>`
      : '';
    if (item.key === 'bots') {
      const label = `展开 ${item.label}${item.count > 0 ? `（${item.count}）` : ''}`;
      parts.push(`<button type="button" class="session-folder-chip session-nav-chip${item.active ? ' contains-active' : ''}" data-open-collapsed-nav="${escapeHtml(item.key)}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${item.icon}<span class="session-folder-chip-name">${escapeHtml(item.label)}</span>${item.alertStatus ? `<span class="presence ${item.alertStatus} session-chip-dot" aria-hidden="true"></span>` : ''}${countHtml}<span class="session-folder-chip-restore" aria-hidden="true">${RESTORE_ICON_SVG}</span></button>`);
      continue;
    }
    const openLabel = `打开 ${item.label}${item.count > 0 ? `（${item.count}）` : ''}`;
    const restoreLabel = `将 ${item.label} 恢复到顶部导航`;
    parts.push(`<div class="session-collapsed-item">
      <button type="button" class="session-item-chip session-nav-chip${item.active ? ' active' : ''}" data-open-collapsed-nav="${escapeHtml(item.key)}" title="${escapeHtml(openLabel)}" aria-label="${escapeHtml(openLabel)}">${item.icon}<span class="session-item-chip-name">${escapeHtml(item.label)}</span>${countHtml}</button>
      <button type="button" class="session-collapsed-restore" data-restore-collapsed-nav="${escapeHtml(item.key)}" title="恢复到顶部导航" aria-label="${escapeHtml(restoreLabel)}">${RESTORE_ICON_SVG}</button>
    </div>`);
  }
  if (hasSessions) {
    const countHtml = sessionsSummary.count > 0
      ? `<span class="session-collapsed-badge">${sessionsSummary.count > 99 ? '99+' : sessionsSummary.count}</span>`
      : '';
    const label = `展开 Sessions${sessionsSummary.count > 0 ? `（${sessionsSummary.count} 个会话）` : ''}`;
    parts.push(`<button type="button" class="session-folder-chip session-nav-chip${sessionsSummary.active ? ' contains-active' : ''}" data-restore-sessions-section title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${SESSIONS_ICON_SVG}<span class="session-folder-chip-name">Sessions</span>${sessionsSummary.alertStatus ? `<span class="presence ${sessionsSummary.alertStatus} session-chip-dot" aria-hidden="true"></span>` : ''}${countHtml}<span class="session-folder-chip-restore" aria-hidden="true">${RESTORE_ICON_SVG}</span></button>`);
  }
  for (const bot of bots) {
    const openLabel = `打开 ${bot.name}（${bot.label}）`;
    const restoreLabel = `将 ${bot.name} 恢复到 Bots`;
    const dotClass = bot.live ? `presence ${bot.tone} session-chip-dot` : 'presence offline session-chip-dot';
    const roleHtml = bot.roleLabel ? `<span class="session-collapsed-role">${escapeHtml(bot.roleLabel)}</span>` : '';
    parts.push(`<div class="session-collapsed-item">
      <button type="button" class="session-item-chip session-bot-chip${bot.active ? ' active' : ''}${bot.live ? '' : ' is-offline'}" data-open-collapsed-bot="${escapeHtml(bot.id)}" data-status="${escapeHtml(bot.live ? bot.tone : 'offline')}" title="${escapeHtml(openLabel)}" aria-label="${escapeHtml(openLabel)}"><span class="${dotClass}" aria-hidden="true"></span><span class="session-item-chip-name">${escapeHtml(bot.name)}</span>${roleHtml}</button>
      <button type="button" class="session-collapsed-restore" data-restore-collapsed-bot="${escapeHtml(bot.id)}" title="恢复到 Bots" aria-label="${escapeHtml(restoreLabel)}">${RESTORE_ICON_SVG}</button>
    </div>`);
  }
  return `<div class="session-station-dock" aria-label="已收起的导航与 Bot">${parts.join('')}</div>`;
}

function minimizedSessionsDrawerHtml(folders, sessions, { folderPrefix = '', station = null, sessionsSummary = null } = {}) {
  const navItems = folderPrefix ? [] : (station?.navItems || []);
  const bots = folderPrefix ? [] : (station?.bots || []);
  const foldedSessionsSection = folderPrefix ? null : sessionsSummary;
  const count = navItems.length + bots.length + (foldedSessionsSection ? 1 : 0) + folders.length + sessions.length;
  if (!count) return '';
  const inFolder = Boolean(folderPrefix);
  const open = inFolder ? state.openInFolderCollapsedDrawers.has(folderPrefix) : state.collapsedSessionsDrawerOpen;
  const allSessions = [...sessions, ...folders.flatMap((entry) => entry.items)];
  const containsActive = allSessions.some((session) => session.name === state.active)
    || navItems.some((item) => item.active)
    || bots.some((bot) => bot.active)
    || Boolean(foldedSessionsSection?.active);
  let alertStatus = collapsedDrawerAlertStatus(allSessions);
  if (alertStatus !== 'problem' && foldedSessionsSection?.alertStatus) {
    if (foldedSessionsSection.alertStatus === 'problem') alertStatus = 'problem';
    else if (foldedSessionsSection.alertStatus === 'working') alertStatus = 'working';
  }
  if (alertStatus !== 'problem') {
    for (const item of navItems) {
      if (item.alertStatus === 'problem') { alertStatus = 'problem'; break; }
      if (item.alertStatus === 'working') alertStatus = 'working';
    }
  }
  if (alertStatus !== 'problem') {
    for (const bot of bots) {
      if (!bot.live) continue;
      if (bot.tone === 'problem' || bot.tone === 'intervention') { alertStatus = 'problem'; break; }
      if (bot.tone === 'working' || bot.tone === 'background') alertStatus = 'working';
    }
  }
  const drawerAttr = inFolder ? ` data-collapsed-drawer-folder="${escapeHtml(folderPrefix)}"` : ' data-collapsed-drawer="root"';
  const restoreAllAttr = inFolder ? ` data-restore-all-collapsed="${escapeHtml(folderPrefix)}"` : ' data-restore-all-collapsed=""';
  const summaryLabel = `Folded，共 ${count} 项`;
  if (inFolder) {
    return `
      <details class="session-collapsed-drawer in-folder${containsActive ? ' contains-active' : ''}"${drawerAttr}${open ? ' open' : ''}>
        <summary class="session-collapsed-summary" aria-label="${escapeHtml(summaryLabel)}">
          <span class="session-collapsed-chevron" aria-hidden="true">›</span>
          <span class="session-collapsed-label">Folded</span>
          <span class="session-collapsed-count">${count}</span>
          ${alertStatus ? `<span class="presence ${alertStatus} session-collapsed-alert" aria-hidden="true"></span>` : ''}
          <button type="button" class="session-collapsed-restore-all"${restoreAllAttr} title="全部展开" aria-label="全部展开 Folded 项">全部展开</button>
        </summary>
        <div class="session-collapsed-body">${minimizedSessionsDockHtml(sessions, { inFolder: true })}</div>
      </details>`;
  }
  return `
    <details class="session-collapsed-drawer is-top-section${containsActive ? ' contains-active' : ''}"${drawerAttr}${open ? ' open' : ''}>
      <summary class="session-collapsed-summary station-entry station-top-entry" aria-label="${escapeHtml(summaryLabel)}">
        ${FOLDED_ICON_SVG}
        <span class="session-collapsed-label">Folded</span>
        ${alertStatus ? `<span class="presence ${alertStatus} session-collapsed-alert" aria-hidden="true"></span>` : ''}
        <span class="session-collapsed-count station-badge station-badge-muted">${count > 99 ? '99+' : count}</span>
        <span class="station-chevron session-collapsed-chevron" aria-hidden="true"></span>
        <button type="button" class="session-collapsed-restore-all is-icon"${restoreAllAttr} title="全部展开" aria-label="全部展开 Folded 项">${RESTORE_ICON_SVG}</button>
      </summary>
      <div class="session-collapsed-body">${collapsedStationDockHtml(station, foldedSessionsSection)}${minimizedSessionFoldersDockHtml(folders)}${minimizedSessionsDockHtml(sessions, { inFolder: false })}<button type="button" class="session-collapsed-footer-restore"${restoreAllAttr} title="全部展开回上方">全部展开</button></div>
    </details>`;
}


// 一次性的事件委托。原来每轮渲染都要给每一行重新 addEventListener, 会话越多越贵,
// 而 innerHTML 重建后旧监听器本就随节点一起丢弃 —— 委托到容器上只需绑一次。
const delegatedSessionContainers = new WeakSet();

function bindSessionListDelegates(container) {
  if (!container || delegatedSessionContainers.has(container)) return;
  delegatedSessionContainers.add(container);
  container.addEventListener('click', (event) => {
    const scope = $('#sidebar') || container;
    const restoreSessionsSectionBtn = event.target.closest?.('[data-restore-sessions-section]');
    if (restoreSessionsSectionBtn && container.contains(restoreSessionsSectionBtn)) {
      event.preventDefault();
      event.stopPropagation();
      setSessionsSectionMinimizedState(false, { expand: true });
      $('#sessionsToggle')?.focus({ preventScroll: true });
      return;
    }
    const restoreAllBtn = event.target.closest?.('[data-restore-all-collapsed]');
    if (restoreAllBtn && container.contains(restoreAllBtn)) {
      event.preventDefault();
      event.stopPropagation();
      restoreAllCollapsedItems({ folderPrefix: restoreAllBtn.dataset.restoreAllCollapsed || '' });
      return;
    }
    const restoreNavBtn = event.target.closest?.('[data-restore-collapsed-nav]');
    if (restoreNavBtn && container.contains(restoreNavBtn)) {
      event.preventDefault();
      event.stopPropagation();
      workstation?.restoreCollapsedNav?.(restoreNavBtn.dataset.restoreCollapsedNav);
      return;
    }
    const openNavBtn = event.target.closest?.('[data-open-collapsed-nav]');
    if (openNavBtn && container.contains(openNavBtn)) {
      event.preventDefault();
      workstation?.openCollapsedNav?.(openNavBtn.dataset.openCollapsedNav, openNavBtn);
      return;
    }
    const restoreBotBtn = event.target.closest?.('[data-restore-collapsed-bot]');
    if (restoreBotBtn && container.contains(restoreBotBtn)) {
      event.preventDefault();
      event.stopPropagation();
      workstation?.restoreCollapsedBot?.(restoreBotBtn.dataset.restoreCollapsedBot);
      return;
    }
    const openBotBtn = event.target.closest?.('[data-open-collapsed-bot]');
    if (openBotBtn && container.contains(openBotBtn)) {
      event.preventDefault();
      void workstation?.openCollapsedBot?.(openBotBtn.dataset.openCollapsedBot, openBotBtn);
      return;
    }
    const minimizeBtn = event.target.closest?.('[data-minimize-folder]');
    if (minimizeBtn && container.contains(minimizeBtn)) {
      event.preventDefault();
      event.stopPropagation();
      const prefix = minimizeBtn.dataset.minimizeFolder;
      if (prefix) {
        setSessionFolderMinimizedState(prefix, true);
        if (state.collapsedSessionsDrawerOpen) {
          [...scope.querySelectorAll('[data-restore-folder]')]
            .find((chip) => chip.dataset.restoreFolder === prefix)?.focus({ preventScroll: true });
        } else {
          scope.querySelector('[data-collapsed-drawer="root"] > .session-collapsed-summary')?.focus({ preventScroll: true });
        }
      }
      return;
    }
    const restoreBtn = event.target.closest?.('[data-restore-folder]');
    if (restoreBtn && container.contains(restoreBtn)) {
      event.preventDefault();
      event.stopPropagation();
      const prefix = restoreBtn.dataset.restoreFolder;
      if (prefix) {
        setSessionFolderMinimizedState(prefix, false);
        [...scope.querySelectorAll('[data-session-folder]')]
          .find((folder) => folder.dataset.sessionFolder === prefix)
          ?.querySelector('.session-folder-summary')?.focus({ preventScroll: true });
      }
      return;
    }
    const minimizeSessionBtn = event.target.closest?.('[data-minimize-session]');
    if (minimizeSessionBtn && container.contains(minimizeSessionBtn)) {
      event.preventDefault();
      event.stopPropagation();
      const name = minimizeSessionBtn.dataset.minimizeSession;
      const parentFolder = minimizeSessionBtn.closest?.('[data-session-folder]')?.dataset.sessionFolder || '';
      if (name) {
        setSessionMinimizedState(name, true);
        const drawerOpen = parentFolder ? state.openInFolderCollapsedDrawers.has(parentFolder) : state.collapsedSessionsDrawerOpen;
        if (drawerOpen) {
          [...scope.querySelectorAll('[data-switch-collapsed-session]')]
            .find((chip) => chip.dataset.switchCollapsedSession === name)?.focus({ preventScroll: true });
        } else {
          const summary = parentFolder
            ? [...scope.querySelectorAll('[data-collapsed-drawer-folder]')].find((el) => el.dataset.collapsedDrawerFolder === parentFolder)?.querySelector('.session-collapsed-summary')
            : scope.querySelector('[data-collapsed-drawer="root"] > .session-collapsed-summary');
          summary?.focus({ preventScroll: true });
        }
      }
      return;
    }
    const restoreSessionBtn = event.target.closest?.('[data-restore-session]');
    if (restoreSessionBtn && container.contains(restoreSessionBtn)) {
      event.preventDefault();
      event.stopPropagation();
      const name = restoreSessionBtn.dataset.restoreSession;
      if (name) {
        setSessionMinimizedState(name, false);
        [...scope.querySelectorAll('.session-row[data-session]')]
          .find((row) => row.dataset.session === name)?.focus({ preventScroll: true });
      }
      return;
    }
    const switchCollapsedBtn = event.target.closest?.('[data-switch-collapsed-session]');
    if (switchCollapsedBtn && container.contains(switchCollapsedBtn)) {
      event.preventDefault();
      const name = switchCollapsedBtn.dataset.switchCollapsedSession;
      if (name) switchToSession(name, { forceReconnect: true });
      return;
    }
    const closeSessionBtn = event.target.closest?.('[data-close-session]');
    if (closeSessionBtn && container.contains(closeSessionBtn)) {
      event.preventDefault();
      event.stopPropagation();
      if (closeSessionBtn.dataset.closeSession) killSessionByName(closeSessionBtn.dataset.closeSession, closeSessionBtn);
      return;
    }
    const rename = event.target.closest?.('.rename-session');
    if (rename && container.contains(rename)) {
      event.preventDefault();
      event.stopPropagation();
      if (rename.dataset.renameSession) renameSession(rename.dataset.renameSession);
      return;
    }
    const row = event.target.closest?.('.session-row');
    if (row && container.contains(row)) {
      event.preventDefault();
      if (row.dataset.session) {
        switchToSession(row.dataset.session, { forceReconnect: true });
      }
    }
  });
  // toggle 不冒泡, 只能在捕获阶段代理。
  container.addEventListener('toggle', (event) => {
    const drawer = event.target.closest?.('.session-collapsed-drawer');
    if (drawer && drawer === event.target && container.contains(drawer)) {
      setCollapsedSessionsDrawerOpen(drawer.open, drawer.dataset.collapsedDrawerFolder || '');
      return;
    }
    const folder = event.target.closest?.('.session-folder');
    if (folder && folder === event.target && container.contains(folder)) setSessionFolderOpen(folder.dataset.sessionFolder, folder.open);
  }, true);
}

let sessionRenderSignature = null;

function syncSessionProgressBanner(progressSession) {
  const host = $('#sessionProgress');
  const toggle = $('#sessionProgressToggle');
  const checkpoint = progressSession?.checkpoint;
  const progressKey = `${progressSession?.createdAt}:${checkpoint?.taskId || ''}`;
  renderSessionProgress(host, checkpoint, { key: progressKey, onRespond: () => { state.terminal?.focus(); } });
  const hasProgress = Boolean(host?.firstElementChild);
  const needsUser = Boolean(checkpoint?.progress?.needsUser && !checkpoint?.stale);
  const pinned = hasProgress && state.progressBannerPinnedKey === progressKey;
  if (host) host.hidden = !hasProgress || (!needsUser && !pinned);
  if (toggle) {
    toggle.hidden = !hasProgress || needsUser;
    toggle.setAttribute('aria-expanded', String(pinned));
    const summaryText = checkpointLabel(checkpoint) || '查看进度便签';
    toggle.title = pinned ? '收起进度便签' : `查看进度便签：${summaryText}`;
  }
}

function renderSessions({ force = false } = {}) {
  workfilesPanel?.sync();
  alwaysOnPanel?.sync();
  workstation?.sync();
  const progressSession = state.sessions.find(item => item.name === state.active);
  syncSessionProgressBanner(progressSession);
  const list = $('#sessionList');
  // 服务端在任一会话工作时按 750ms 推送, 而 activityAt / agent.activity 每秒都在
  // 变。侧栏显示的相对时间是分桶的, 多数帧渲染结果完全一样 —— 没变就别重建 DOM,
  // 那是和 xterm 抢主线程、让打字发涩的原因。
  const { visible: rawVisible, hidden, botCount, botKey } = sidebarSessionPartition();
  const recentPool = sessionVisibilityPartition().visible;
  if (state.sessions.length > 0) {
    workspaceTabs.pruneSessions(new Set(state.sessions.map((item) => item.name)), {
      activeTabId: currentActiveWorkspaceTabId(),
    });
    workspaceTabs.seedIfEmpty(recentPool, state.recentSessions, { activeName: state.active || '' });
  } else {
    workspaceTabs.enforcePolicy({ activeTabId: currentActiveWorkspaceTabId() });
  }
  const recentSig = workspaceTabsSignature(workspaceTabs.getTabs(), currentActiveWorkspaceTabId(), getSessionTabMeta);
  const stationCollapsed = workstation?.collapsedState?.() || { signature: '', navItems: [], bots: [] };
  const signature = sessionsRenderSignature(state.sessions, {
    status: session => `${resolveSessionStatus(session)}:${sessionExecutionLabel(session)}`,
    timeLabel: timeAgo,
    summary: session => `${checkpointLabel(session?.checkpoint) || ''}|${session?.checkpoint?.attention?.id || ''}`,
    active: state.active || '',
    canManage: state.canManage,
    extra: [
      $('#sessionSearch')?.value || '', state.overview, state.expandedSessionFolders.join(','),
      state.minimizedSessionFolders.join(','),
      state.minimizedSessions.join(','),
      state.collapsedSessionsDrawerOpen ? '1' : '0',
      recentSig,
      state.sessionsSectionCollapsed ? '1' : '0',
      state.sessionsSectionMinimized ? '1' : '0',
      [...state.openInFolderCollapsedDrawers].sort().join(','),
      stationCollapsed.signature,
      state.folderSessionPrefixes.join(','), state.hiddenSessionPrefixes.join(','), botKey,
    ].join('|'),
  });
  if (!force && signature === sessionRenderSignature) return;
  sessionRenderSignature = signature;
  renderRecentTopbar();
  const scrollHost = $('#sidebarScroll');
  const scrollTop = scrollHost ? scrollHost.scrollTop : list.scrollTop;
  const collapsedHost = $('#collapsedSessionsHost');
  const scope = $('#sidebar') || list;
  const focusedSession = document.activeElement?.closest?.('[data-session]')?.dataset.session;
  const focusedMinimizeSession = document.activeElement?.closest?.('[data-minimize-session]')?.dataset.minimizeSession;
  const focusedSessionChip = document.activeElement?.closest?.('[data-restore-session]')?.dataset.restoreSession;
  const focusedFolder = document.activeElement?.closest?.('[data-session-folder]')?.dataset.sessionFolder;
  const focusedFolderChip = document.activeElement?.closest?.('[data-restore-folder]')?.dataset.restoreFolder;
  const focusedCollapsedNav = document.activeElement?.closest?.('[data-open-collapsed-nav]')?.dataset.openCollapsedNav;
  const focusedCollapsedBot = document.activeElement?.closest?.('[data-open-collapsed-bot]')?.dataset.openCollapsedBot;
  const renderCollapsedHost = (html) => {
    if (!collapsedHost) return;
    if (html) {
      collapsedHost.innerHTML = html;
      collapsedHost.hidden = false;
      bindSessionListDelegates(collapsedHost);
    } else {
      collapsedHost.replaceChildren();
      collapsedHost.hidden = true;
    }
  };
  const visible = sortSessionsStable(rawVisible);
  syncSessionVisibilityButton(hidden.length);
  if ($('#sessionVisibilityDialog').open) updateSessionVisibilitySummary();
  const query = $('#sessionSearch')?.value || '';
  const searching = Boolean(query.trim());
  const buildFoldedSessionsSummary = (sessionsInSection) => {
    if (searching || !state.sessionsSectionMinimized) return null;
    return {
      count: sessionsInSection.length,
      active: sessionsInSection.some((item) => item.name === state.active),
      alertStatus: collapsedDrawerAlertStatus(sessionsInSection),
    };
  };
  if (!searching && !visible.length) {
    syncSessionsSectionChrome({ count: 0, searching: false });
    list.replaceChildren(sessionListEmpty(hidden.length, botCount));
    renderCollapsedHost(minimizedSessionsDrawerHtml([], [], {
      station: stationCollapsed,
      sessionsSummary: buildFoldedSessionsSummary([]),
    }));
    if (scrollHost) scrollHost.scrollTop = scrollTop;
    return;
  }
  const indexByName = new Map(visible.map((session, index) => [session.name, index]));
  const searchPool = searching ? sortSessionsStable(sessionVisibilityPartition().visible) : visible;
  const matches = filterSessionNames(searchPool, query);
  if (!matches.length) {
    syncSessionsSectionChrome({ count: 0, searching });
    list.textContent = '没有匹配的会话，请更换关键词';
    renderCollapsedHost('');
    if (scrollHost) scrollHost.scrollTop = scrollTop;
    return;
  }
  const entries = searching ? matches.map(item => ({ type: 'session', item })) : groupSessionsByPrefix(matches, state.folderSessionPrefixes);
  const visibleFoldersHtml = [];
  const minimizedFolders = [];
  const minimizedLooseSessions = [];
  const looseSessionsHtml = [];
  const displayedSessions = [];
  for (const entry of entries) {
    if (entry.type === 'folder') {
      if (state.minimizedSessionFolders.includes(entry.prefix)) minimizedFolders.push(entry);
      else {
        visibleFoldersHtml.push(sessionFolderHtml(entry, indexByName));
        displayedSessions.push(...entry.items);
      }
    } else if (!searching && state.minimizedSessions.includes(entry.item.name)) {
      minimizedLooseSessions.push(entry.item);
    } else {
      looseSessionsHtml.push(sessionEntryHtml(entry.item, indexByName.has(entry.item.name) ? indexByName.get(entry.item.name) : -1));
      displayedSessions.push(entry.item);
    }
  }
  syncSessionsSectionChrome({ count: displayedSessions.length, searching });
  list.innerHTML = [
    ...visibleFoldersHtml,
    ...looseSessionsHtml,
  ].join('');
  bindSessionListDelegates(list);
  renderCollapsedHost(searching ? '' : minimizedSessionsDrawerHtml(minimizedFolders, minimizedLooseSessions, {
    station: stationCollapsed,
    sessionsSummary: buildFoldedSessionsSummary(displayedSessions),
  }));
  if (focusedSession) {
    [...scope.querySelectorAll('[data-session]')].find((row) => row.dataset.session === focusedSession)?.focus({ preventScroll: true });
  } else if (focusedMinimizeSession) {
    [...scope.querySelectorAll('[data-minimize-session]')]
      .find((btn) => btn.dataset.minimizeSession === focusedMinimizeSession)?.focus({ preventScroll: true });
  } else if (focusedSessionChip) {
    [...scope.querySelectorAll('[data-restore-session]')]
      .find((chip) => chip.dataset.restoreSession === focusedSessionChip)?.focus({ preventScroll: true });
  } else if (focusedFolder) {
    [...scope.querySelectorAll('[data-session-folder]')]
      .find((folder) => folder.dataset.sessionFolder === focusedFolder)
      ?.querySelector('.session-folder-summary')?.focus({ preventScroll: true });
  } else if (focusedFolderChip) {
    [...scope.querySelectorAll('[data-restore-folder]')]
      .find((chip) => chip.dataset.restoreFolder === focusedFolderChip)?.focus({ preventScroll: true });
  } else if (focusedCollapsedNav) {
    [...scope.querySelectorAll('[data-open-collapsed-nav]')]
      .find((btn) => btn.dataset.openCollapsedNav === focusedCollapsedNav)?.focus({ preventScroll: true });
  } else if (focusedCollapsedBot) {
    [...scope.querySelectorAll('[data-open-collapsed-bot]')]
      .find((btn) => btn.dataset.openCollapsedBot === focusedCollapsedBot)?.focus({ preventScroll: true });
  }
  if (scrollHost) scrollHost.scrollTop = scrollTop;
  else list.scrollTop = scrollTop;
}

$('#recentTitleTrigger')?.addEventListener('click', (event) => {
  const dropdown = $('#recentDropdown');
  const trigger = $('#recentTitleTrigger');
  if (!dropdown || !trigger || trigger.dataset.hasRecent !== '1') return;
  event.stopPropagation();
  const willOpen = dropdown.hidden;
  if (!willOpen) {
    closeRecentDropdown();
    return;
  }
  const overflow = $('#terminalOverflowMenu');
  if (overflow && !overflow.hidden) {
    overflow.hidden = true;
    $('#mobileTerminalMoreButton')?.setAttribute('aria-expanded', 'false');
  }
  const tabs = workspaceTabs.getTabs();
  renderWorkspaceDropdownMenu(dropdown, tabs, {
    activeTabId: currentActiveWorkspaceTabId(),
    getSessionMeta: getSessionTabMeta,
    onSelect: activateWorkspaceTab,
    onClose: closeWorkspaceTabAction,
  });
  if (tabs.length) {
    dropdown.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
  }
});
document.addEventListener('pointerdown', (event) => {
  const dropdown = $('#recentDropdown');
  if (!dropdown || dropdown.hidden) return;
  if (dropdown.contains(event.target) || $('#recentTitleTrigger')?.contains(event.target)) return;
  closeRecentDropdown();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && $('#recentDropdown') && !$('#recentDropdown').hidden) {
    event.preventDefault();
    closeRecentDropdown({ restoreFocus: true });
  }
});
$('#sessionsToggle')?.addEventListener('click', () => setSessionsSectionCollapsedState(!state.sessionsSectionCollapsed));
$('#sessionsCollapseBtn')?.addEventListener('click', (event) => {
  event.stopPropagation();
  setSessionsSectionMinimizedState(true);
  const root = document.querySelector('[data-collapsed-drawer="root"]');
  if (root?.open) root.querySelector('[data-restore-sessions-section]')?.focus({ preventScroll: true });
  else root?.querySelector('.session-collapsed-summary')?.focus({ preventScroll: true });
});

function applySessionSearchCollapsed(collapsed, { persist = true, focus = false } = {}) {
  const next = Boolean(collapsed);
  state.sessionSearchCollapsed = persist ? saveSessionSearchCollapsed(localStorage, next) : next;
  if (next) document.documentElement.dataset.sessionSearch = 'collapsed';
  else delete document.documentElement.dataset.sessionSearch;
  $('#sessionSearchToggle')?.setAttribute('aria-expanded', String(!next));
  const input = $('#sessionSearch');
  if (next && input?.value) {
    input.value = '';
    renderSessions();
  }
  if (focus) {
    if (next) $('#sessionSearchToggle')?.focus({ preventScroll: true });
    else input?.focus({ preventScroll: true });
  }
}

applySessionSearchCollapsed(state.sessionSearchCollapsed, { persist: false });
$('#sessionSearchCollapseButton')?.addEventListener('click', () => applySessionSearchCollapsed(true, { focus: true }));
$('#sessionSearchToggle')?.addEventListener('click', () => applySessionSearchCollapsed(false, { focus: true }));
$('#sessionSearch').addEventListener('input', () => {
  workstation?.setSearchQuery?.($('#sessionSearch').value);
  renderSessions();
});

function escapeHtml(value) {
  return escapeHtmlText(value);
}

function syncTerminalSessionLocation(session) {
  const params = new URLSearchParams(location.search);
  if (session) params.set('session', session);
  else params.delete('session');
  const query = params.toString();
  history.replaceState(history.state, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash || ''}`);
}

function terminalSessionForReconnect() {
  if (state.sessions.some((session) => session.name === state.active)) return state.active;
  const requested = new URLSearchParams(location.search).get('session') || '';
  return state.sessions.some((session) => session.name === requested) ? requested : '';
}

async function refreshSessions() {
  const requestId = ++state.sessionsRefreshSeq;
  const previousActiveSession = state.sessions.find((item) => item.name === state.active);
  const data = await api('/api/sessions');
  if (requestId !== state.sessionsRefreshSeq) return;
  const activeGridChanged = applySessionSnapshot(data, previousActiveSession);
  if (state.terminal && isMobileOverview() && activeGridChanged) fitTerminalView();
  if (state.canManage) connectSessionFeed();
}

function activeAgentSessionTarget({ nativeTerminal = false } = {}) {
  if (!state.canManage) return null;
  const session = state.sessions.find((item) => item.name === state.active);
  const provider = session?.agent?.kind;
  const threadId = session?.agent?.id;
  if (!provider || provider === 'shell' || (!threadId && !(nativeTerminal && provider === 'agy'))) return null;
  return {
    provider, threadId, session,
    tmuxSession: session.name,
    question: session.agent.question || null,
    key: `${provider}:${threadId}`,
    progressKey: `${provider}:${threadId}:${session.name}`,
  };
}

function activeAgentOutputTarget() {
  const target = activeAgentSessionTarget();
  if (!target) return null;
  return { provider: target.provider, threadId: target.threadId, key: target.progressKey };
}

function syncTerminalProgressButton() {
  const target = state.canWrite ? activeAgentSessionTarget({ nativeTerminal: true }) : null;
  const pending = Boolean(target && state.terminalProgressPending?.key === target.progressKey);
  const ready = target?.provider === 'agy' ? isCurrentTerminalTarget(captureTerminalTarget()) : state.sessionFeedReady;
  for (const [id, action] of [['terminalProgressButton', '询问 Agent 进度'], ['terminalContinueButton', '确认并继续推进']]) {
    const button = $(`#${id}`);
    const label = target?.question ? '处理 Agent 等待的问题' : action;
    button.hidden = !target;
    button.disabled = !target || pending || (!target.question && !ready);
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-busy', String(pending));
    button.title = label;
  }
}

async function askTerminalProgress({ confirm = false, planning = false } = {}) {
  const button = $(planning ? '#terminalAutonomyButton' : confirm ? '#terminalContinueButton' : '#terminalProgressButton');
  const action = planning ? '请求任务规划' : confirm ? '确认并请求继续推进' : '询问 Agent 进度';
  const target = state.canWrite ? activeAgentSessionTarget({ nativeTerminal: true }) : null;
  if (!target || button.hidden || button.disabled) return;
  if (target.question) {
    state.terminal?.focus();
    setConnectionMessage('Agent 正在等待回答，请在终端中处理。');
    return;
  }
  const terminalTarget = target.provider === 'agy' ? captureTerminalTarget() : null;
  if (terminalTarget && !isCurrentTerminalTarget(terminalTarget)) return;
  const attempt = { key: target.progressKey, commandId: crypto.randomUUID() };
  state.terminalProgressPending = attempt;
  syncTerminalProgressButton();
  setConnectionMessage(`正在${action}…`, false);
  try {
    const text = planning ? AUTONOMY_PLANNING_PROMPT : confirm ? CONTINUE_PROMPT : PROGRESS_PROMPT;
    const result = terminalTarget
      ? await requestTerminalSubmit(terminalTarget, text + '\r', { separateFinalEnter: true, requireAgy: true })
      : await sessionFeedRequest('sendSessionMessage', {
        provider: target.provider,
        threadId: target.threadId,
        tmuxSession: target.tmuxSession,
        text,
        commandId: attempt.commandId,
      });
    if (activeAgentSessionTarget({ nativeTerminal: true })?.progressKey !== attempt.key) return;
    if (result?.submissionStatus === 'unconfirmed') {
      setConnectionMessage('消息提交未确认；请检查终端，勿重复点击。', false);
    } else {
      setConnectionMessage(`已${action}`);
    }
  } catch (error) {
    if (activeAgentSessionTarget({ nativeTerminal: true })?.progressKey === attempt.key) {
      setConnectionMessage(`${action}未确认：${error.message}。请检查终端后再试。`, false);
    }
  } finally {
    if (state.terminalProgressPending === attempt) state.terminalProgressPending = null;
    syncTerminalProgressButton();
  }
}

function syncAgentOutputCopyButtons() {
  const target = activeAgentOutputTarget();
  outputHistory?.syncTarget();
  for (const button of document.querySelectorAll('[data-agent-output-copy], [data-output-history]')) {
    button.hidden = !target;
    if (!target) continue;
    const history = button.hasAttribute('data-output-history');
    button.disabled = !state.sessionFeedReady || (!history && state.agentOutputCopyPending?.key === target.key);
    if (history) continue;
    if (button.dataset.copyTarget !== target.key) {
      delete button.dataset.copyState;
      button.dataset.copyTarget = target.key;
    }
    if (button.dataset.copyState) continue;
    button.textContent = state.agentOutputCopyPending?.key === target.key ? '读取中…' : '复制回复';
    button.setAttribute('aria-label', '复制最新模型输出');
  }
  syncQuickCloseSessionButton();
}

function rejectSessionFeedRequests(message) {
  for (const pending of state.sessionFeedRequests.values()) {
    clearTimeout(pending.timeout);
    pending.reject(new Error(message));
  }
  state.sessionFeedRequests.clear();
}

function sessionFeedRequest(type, payload = {}) {
  const socket = state.sessionFeedSocket;
  if (!state.sessionFeedReady || socket?.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error('Agent 尚未连接，请稍后重试'));
  }
  const id = state.nextSessionFeedRequestId++;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      state.sessionFeedRequests.delete(id);
      reject(new Error('Agent 请求超时'));
    }, 60_000);
    state.sessionFeedRequests.set(id, { resolve, reject, timeout });
    try {
      socket.send(JSON.stringify({ type, id, ...payload }));
    } catch (error) {
      clearTimeout(timeout);
      state.sessionFeedRequests.delete(id);
      reject(error);
    }
  });
}

async function readLatestAgentOutput({ provider, threadId }) {
  try {
    const result = await sessionFeedRequest('readLatestAgentOutput', { provider, threadId });
    return result.text;
  } catch (error) {
    if (error.message !== 'Unknown agent message type: readLatestAgentOutput') throw error;
    const result = await sessionFeedRequest('loadThreadHistory', { provider, threadId, limit: 20 });
    return latestAgentOutputText(result.turns);
  }
}

function setAgentOutputCopyFeedback(targetKey, stateName, label) {
  if (activeAgentOutputTarget()?.key !== targetKey) return;
  clearTimeout(state.agentOutputFeedbackTimer);
  for (const button of document.querySelectorAll('[data-agent-output-copy]')) {
    button.dataset.copyState = stateName;
    button.dataset.copyTarget = targetKey;
    button.textContent = label;
    button.setAttribute('aria-label', label);
  }
  state.agentOutputFeedbackTimer = setTimeout(() => {
    for (const button of document.querySelectorAll('[data-agent-output-copy]')) delete button.dataset.copyState;
    syncAgentOutputCopyButtons();
  }, 1_600);
}

async function copyLatestAgentOutput() {
  const target = activeAgentOutputTarget();
  if (!target || !state.sessionFeedReady || state.agentOutputCopyPending?.key === target.key) return;
  const connection = state.connectionId;
  const current = () => activeAgentOutputTarget()?.key === target.key && state.connectionId === connection;
  state.agentOutputCopyPending = target;
  syncAgentOutputCopyButtons();
  try {
    await writeAgentOutputToClipboard(async () => {
      const text = await readLatestAgentOutput(target);
      if (!current()) throw new Error('会话已切换');
      return text;
    });
    if (!current()) return;
    setAgentOutputCopyFeedback(target.key, 'success', '已复制');
    setConnectionMessage('已复制最新模型输出');
  } catch (error) {
    if (!current()) return;
    setAgentOutputCopyFeedback(target.key, 'error', '复制失败');
    setConnectionMessage(error.message);
  } finally {
    if (state.agentOutputCopyPending === target) state.agentOutputCopyPending = null;
    syncAgentOutputCopyButtons();
  }
}

function applySessionSnapshot(data, previousActiveSession = state.sessionByName.get(state.active)) {
  state.sessions = data.sessions;
  state.sessionByName = new Map(data.sessions.map((item) => [item.name, item]));
  const activeSession = state.sessionByName.get(state.active);
  const activeGridChanged = Boolean(activeSession) && (
    activeSession.width !== previousActiveSession?.width
    || activeSession.height !== previousActiveSession?.height
  );
  state.canManage = data.capabilities?.canManage !== false;
  workstationOwnerToken = state.canManage ? state.token : '';
  state.sessionFeedRateLimitedUntil = 0;
  state.canWrite = data.capabilities?.canWrite ?? state.canManage;
  state.canSwitchSession = data.capabilities?.canSwitchSession === true;
  state.terminalSubmitSupported = data.capabilities?.terminalSubmit === true;
  terminalTurnImages.sync();
  syncTerminalAccess();
  // A sole tmux 2.7 client can still resize through the pty. The missing window-size
  // option only affects arbitration between clients, so it must not disable readable mode.
  $('#viewModeButton').hidden = false;
  for (const id of ['#newButton', '#emptyNewButton', '#killButton', '#shareButton', '#handoffButton', '#historySearchButton']) $(id).hidden = !state.canManage;
  syncQuickCloseSessionButton();
  $('#viewModeButton').textContent = state.overview ? '全览' : '可读';
  $('#viewModeButton').setAttribute('aria-pressed', String(state.overview));
  renderSessions();
  syncAgentOutputCopyButtons();
  return activeGridChanged;
}

function rateLimitRetryDelayMs(response, fallbackMs = 60_000) {
  const raw = Number(response?.headers?.get?.('retry-after'));
  const seconds = Number.isFinite(raw) && raw > 0 ? raw : fallbackMs / 1_000;
  return Math.max(5_000, Math.min(300_000, Math.ceil(seconds * 1_000)));
}

function invalidateAuthToken(message = '访问令牌已失效，请重新输入访问令牌') {
  const failedToken = state.token;
  try {
    sessionStorage.removeItem('codeck-share-token');
    if (!state.openedShareLink || localStorage.getItem('codeck-token') === failedToken) {
      localStorage.removeItem('codeck-token');
    }
  } catch {}
  state.token = '';
  workstationOwnerToken = '';
  state.openedShareLink = false;
  state.connectionId += 1;
  state.cancelTerminalRecovery?.();
  state.cancelTerminalRecovery = null;
  const terminalSocket = state.socket;
  state.socket = null;
  terminalSocket?.close();
  state.terminalInputReady = false;
  state.sessionFeedGeneration += 1;
  state.cancelSessionFeedHeartbeat?.();
  state.cancelSessionFeedHeartbeat = null;
  clearTimeout(state.sessionFeedReconnectTimer);
  state.sessionFeedReconnectTimer = null;
  const feedSocket = state.sessionFeedSocket;
  state.sessionFeedSocket = null;
  state.sessionFeedReady = false;
  state.sessionStreamHealthy = false;
  state.sessionFeedReconnectDelay = 2_000;
  state.sessionFeedRateLimitedUntil = 0;
  feedSocket?.close();
  rejectSessionFeedRequests(message);
  syncAgentOutputCopyButtons();
  syncTerminalProgressButton();
  syncTerminalAccess();
  showTerminalDisconnect(message);
  $('#tokenError').textContent = message;
  if (!$('#tokenDialog').open) $('#tokenDialog').showModal();
}

function scheduleSessionFeedReconnect(delayOverride = null) {
  if (!state.token || !state.canManage || state.sessionFeedReconnectTimer || document.hidden) return;
  const remainingRateLimit = Math.max(0, (state.sessionFeedRateLimitedUntil || 0) - Date.now());
  const delay = delayOverride != null
    ? Math.max(delayOverride, remainingRateLimit)
    : Math.max(state.sessionFeedReconnectDelay || 2_000, remainingRateLimit);
  if (delayOverride == null && remainingRateLimit === 0) {
    state.sessionFeedReconnectDelay = Math.min(30_000, Math.round(delay * 1.8));
  }
  state.sessionFeedReconnectTimer = setTimeout(() => {
    state.sessionFeedReconnectTimer = null;
    connectSessionFeed();
  }, delay);
}

function connectSessionFeed() {
  if (!state.token || !state.canManage || state.sessionFeedSocket?.readyState <= WebSocket.OPEN) return;
  if (Date.now() < (state.sessionFeedRateLimitedUntil || 0)) {
    scheduleSessionFeedReconnect(state.sessionFeedRateLimitedUntil - Date.now());
    return;
  }
  state.cancelSessionFeedHeartbeat?.();
  clearTimeout(state.sessionFeedReconnectTimer);
  state.sessionFeedReconnectTimer = null;
  const generation = ++state.sessionFeedGeneration;
  const probedToken = state.token;
  let opened = false;
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${protocol}//${location.host}/agent?streamVersion=2`, `codeck.${websocketProtocolToken(state.token)}`);
  state.sessionFeedSocket = socket;
  state.sessionFeedReady = false;
  syncTerminalProgressButton();
  socket.addEventListener('open', () => {
    if (generation !== state.sessionFeedGeneration) return;
    opened = true;
    state.sessionFeedReconnectDelay = 2_000;
    state.sessionFeedRateLimitedUntil = 0;
  });
  state.cancelSessionFeedHeartbeat = bindTerminalHeartbeat(socket, () => {
    if (generation !== state.sessionFeedGeneration || state.sessionFeedSocket !== socket) return;
    state.sessionFeedSocket = null;
    state.sessionFeedReady = false;
    state.sessionStreamHealthy = false;
    rejectSessionFeedRequests('Agent 连接无响应，发送结果未确认');
    socket.close();
    connectSessionFeed();
  }, { textFrames: true });
  socket.addEventListener('message', (event) => {
    if (generation !== state.sessionFeedGeneration) return;
    let message;
    try { message = JSON.parse(event.data); }
    catch { return; }
    if (message.type === 'pong') return;
    if (message.id != null) {
      const pending = state.sessionFeedRequests.get(message.id);
      if (!pending) return;
      state.sessionFeedRequests.delete(message.id);
      clearTimeout(pending.timeout);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new Error(message.error || 'Agent 请求失败'));
      return;
    }
    if (message.type === 'ready') {
      state.sessionFeedReady = true;
      renderSessions();
      syncTerminalProgressButton();
      if (message.protocol?.epoch !== state.sessionStreamCursor?.epoch) {
        state.sessionStreamCursor = null;
        state.sessionStreamSnapshot = null;
      }
      // v1 由服务端在连接时自动订阅; v2 必须客户端自己发, 否则一帧都收不到。
      if (message.protocol?.version === 2 && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          type: 'subscribeSessions',
          cursor: state.sessionStreamSnapshot ? state.sessionStreamCursor : null,
        }));
      }
      syncAgentOutputCopyButtons();
      return;
    }
    const applyFeedSnapshot = (snapshot, cursor) => {
      state.sessionStreamCursor = cursor;
      state.sessionStreamSnapshot = snapshot;
      state.sessionStreamHealthy = true;
      state.sessionsRefreshSeq += 1;
      const activeGridChanged = applySessionSnapshot(snapshot);
      if (state.terminal && isMobileOverview() && activeGridChanged) fitTerminalView();
    };
    if (message.type === 'sessionsSnapshot') {
      if (message.version === 2) {
        const accepted = acceptStreamFrame(state.sessionStreamCursor, message.stream, 'snapshot');
        if (!accepted.accepted || !message.snapshot) return;
        applyFeedSnapshot(message.snapshot, accepted.cursor);
        return;
      }
      const accepted = acceptStreamCursor(state.sessionStreamCursor, message.stream);
      state.sessionStreamHealthy = Boolean(message.stream?.epoch && Number.isSafeInteger(message.stream?.sequence));
      if (!accepted.accepted || !message.snapshot) return;
      applyFeedSnapshot(message.snapshot, accepted.cursor);
      return;
    }
    if (message.type === 'sessionsPatch') {
      const accepted = acceptStreamFrame(state.sessionStreamCursor, message.stream, 'delta');
      if (accepted.gap || !state.sessionStreamSnapshot) {
        // 补丁接不上就退回整份快照; 空 cursor 让服务端直接发全量。
        state.sessionStreamSnapshot = null;
        state.sessionStreamCursor = null;
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'subscribeSessions', cursor: null }));
        return;
      }
      if (!accepted.accepted) return;
      try {
        applyFeedSnapshot(applySnapshotPatch(state.sessionStreamSnapshot, message.patch), accepted.cursor);
      } catch {
        state.sessionStreamSnapshot = null;
        state.sessionStreamCursor = null;
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'subscribeSessions', cursor: null }));
      }
      return;
    }
    if (message.type === 'sessionsSynchronized') {
      const accepted = acceptStreamFrame(state.sessionStreamCursor, message.stream, 'synchronized');
      if (accepted.accepted) state.sessionStreamHealthy = true;
      return;
    }
    if (message.type === 'sessionsStreamError') state.sessionStreamHealthy = false;
  });
  socket.addEventListener('close', () => {
    if (generation !== state.sessionFeedGeneration) return;
    state.sessionFeedSocket = null;
    state.sessionFeedReady = false;
    state.sessionStreamHealthy = false;
    rejectSessionFeedRequests('Agent 连接已断开');
    syncAgentOutputCopyButtons();
    syncTerminalProgressButton();
    if (!opened && state.token && state.token === probedToken) {
      void (async () => {
        try {
          const probe = await fetch('/api/health', {
            headers: { Authorization: `Bearer ${probedToken}` },
            cache: 'no-store',
          });
          if (generation !== state.sessionFeedGeneration || state.token !== probedToken) return;
          if (probe.status === 401 || probe.status === 403) {
            invalidateAuthToken('访问令牌已失效，请重新输入访问令牌');
            return;
          }
          if (probe.status === 429) {
            const delayMs = rateLimitRetryDelayMs(probe);
            state.sessionFeedRateLimitedUntil = Date.now() + delayMs;
            showTerminalDisconnect('认证失败次数过多，请稍后再试');
            scheduleSessionFeedReconnect(delayMs);
            return;
          }
        } catch {
          // Transient network/offline failure — continue with backed-off retry.
        }
        if (generation === state.sessionFeedGeneration && state.token === probedToken) {
          scheduleSessionFeedReconnect();
        }
      })();
      return;
    }
    scheduleSessionFeedReconnect();
  });
  socket.addEventListener('error', () => {
    if (generation === state.sessionFeedGeneration) state.sessionStreamHealthy = false;
  });
}

function connectedStateLabel() {
  return state.canManage ? '已连接' : state.canWrite ? '已连接（共享协作）' : '已连接（只读）';
}

function syncTerminalAccess() {
  workfilesPanel?.sync();
  alwaysOnPanel?.sync();
  workstation?.sync();
  const writable = state.canWrite && state.terminalInputReady;
  if (state.terminal) state.terminal.options.disableStdin = !writable;
  for (const control of document.querySelectorAll('.mobile-keybar [data-terminal-key], .mobile-keybar [data-terminal-action="paste"]')) {
    control.disabled = !writable;
  }
  // 逐字符直通意味着每敲一个键都要一次往返, 跟手程度等于 RTT。默认把输入收到本地
  // 输入条里, 回车才发一次; 补全/中断等按键仍逐键直达 CLI, 见 terminal-compose.js。
  if (writable && localInputEnabled()) openTerminalComposer();
  syncTerminalVoiceControls();
  syncTerminalProgressButton();
}

function terminalOutputForSession(output, sessionName) {
  const session = state.sessionByName.get(sessionName);
  return session?.agent?.kind === 'codex' ? hideSharedCodexBackgroundFooter(output) : output;
}

function isQuickSwitchKey(event) {
  const keyK = event.code === 'KeyK' || event.key?.toLowerCase() === 'k';
  return keyK && (event.metaKey || event.altKey || (event.ctrlKey && event.shiftKey));
}

function parseDigit(event) {
  if (/^Digit[0-9]$/.test(event.code || '')) return Number(event.code.slice(-1));
  if (/^Numpad[0-9]$/.test(event.code || '')) return Number(event.code.slice(-1));
  if (event.key >= '0' && event.key <= '9') return Number(event.key);
  return null;
}

function getSessionByIndex(index) {
  if (!Number.isInteger(index) || index < 1) return null;
  return sortSessionsStable(sidebarSessionPartition().visible)[index - 1] || null;
}

let switchSessionSeq = 0;

function switchToSession(sessionName, { forceReconnect = false } = {}) {
  if (!sessionName) return false;
  recordRecentSessionInteraction(sessionName, Date.now(), { render: false });
  const seq = ++switchSessionSeq;
  const finish = () => {
    if (seq !== switchSessionSeq) return;
    if (state.active === sessionName && !forceReconnect) {
      if (!$('#terminalView').hidden) focusTerminalInput();
      return;
    }
    connect(sessionName);
  };
  if (workstation?.visible() || workstation?.closing()) {
    void workstation.close().then(finish, finish);
    return true;
  }
  finish();
  return true;
}

function switchByQuickSessionIndex(index) {
  const session = getSessionByIndex(index);
  if (!session) return false;
  switchToSession(session.name);
  return true;
}

function cycleSession() {
  const sessions = sessionVisibilityPartition().visible;
  if (sessions.length < 2) return;
  const currentIndex = sessions.findIndex((session) => session.name === state.active);
  const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % sessions.length;
  switchToSession(sessions[nextIndex].name);
}

function syncSidebarVisibility({ fit = false, restoreFocus = false } = {}) {
  applySidebarHidden(document.documentElement, state.sidebarHidden);
  syncSidebarToggleButton($('#sidebarToggleButton'), { expanded: !state.sidebarHidden });
  if (state.sidebarHidden && restoreFocus && $('#sidebar').contains(document.activeElement)) {
    if (!$('#terminalView').hidden) focusTerminalInput();
    else $('#sidebarToggleButton').focus();
  }
  // 侧栏显隐会改变终端宽度; 显式重排, 不依赖 ResizeObserver 的时序。
  if (fit) fitTerminalView();
}

function setSidebarHidden(hidden, { persist = true, fit = true, restoreFocus = false } = {}) {
  state.sidebarHidden = persist ? saveSidebarHidden(localStorage, hidden) : Boolean(hidden);
  syncSidebarVisibility({ fit, restoreFocus });
}

function setMobileSidebarOpen(open) {
  const next = Boolean(open);
  $('#sidebar').classList.toggle('open', next);
  $('#sidebarScrim')?.classList.toggle('open', next);
  $('#menuButton').setAttribute('aria-expanded', String(next));
}

function handleSidebarToggleKeydown(event) {
  if (!isSidebarToggleShortcut(event) || document.querySelector('dialog[open]')) return false;
  event.preventDefault();
  event.stopPropagation();
  if (matchMedia(MOBILE_SIDEBAR_MEDIA).matches) {
    setMobileSidebarOpen(!$('#sidebar').classList.contains('open'));
  } else {
    setSidebarHidden(!state.sidebarHidden, { restoreFocus: true });
  }
  return true;
}

function handleQuickSwitchKeydown(event) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || document.querySelector('dialog[open]')) {
    return false;
  }
  const digit = parseDigit(event);
  if (event.altKey && !event.metaKey && digit !== null) {
    event.preventDefault();
    event.stopPropagation();
    const target = digit === 0 ? 1 : digit;
    if (!switchByQuickSessionIndex(target)) {
      setConnectionMessage(`没有第 ${target} 个会话`);
    }
    return true;
  }
  if (!isQuickSwitchKey(event)) return false;
  event.preventDefault();
  event.stopPropagation();
  if (event.altKey) return cycleSession(), true;
  if (sessionVisibilityPartition().visible.length || workstation?.quickSwitchItems?.().length) openQuickSwitcher();
  return true;
}

let lastQuickSwitchWorkstation = [];

function renderQuickSwitcherList(query = '') {
  const list = $('#switchList');
  const visible = sortSessionsStable(sessionVisibilityPartition().visible);
  const sidebarVisible = sortSessionsStable(sidebarSessionPartition().visible);
  const indexByName = new Map(sidebarVisible.map((session, index) => [session.name, index + 1]));
  const matches = filterQuickSwitchSessions(visible, query);
  const wsMatches = filterQuickSwitchWorkstationItems(workstation?.quickSwitchItems?.() || [], query);
  lastQuickSwitchWorkstation = wsMatches;
  const sessionHtml = matches.map((session) => `
    <button class="switch-row ${session.name === state.active ? 'active' : ''}" data-switch-session="${escapeHtml(session.name)}">
      <span class="switch-index">${indexByName.get(session.name) || 'Bot'}</span>
      <span class="switch-name">${escapeHtml(session.agent?.name || session.name)}</span>
      <small>${session.agent ? `${agentLabels[session.agent.kind]?.name || session.agent.kind} · ${escapeHtml(session.name)}` : 'tmux session'}</small>
    </button>`).join('');
  const wsHtml = wsMatches.map((item, idx) => `
    <button class="switch-row" data-switch-ws="${idx}">
      <span class="switch-index is-ws">${escapeHtml(item.badge)}</span>
      <span class="switch-name">${escapeHtml(item.title)}</span>
      <small>${escapeHtml(item.subtitle || '')}</small>
    </button>`).join('');
  list.innerHTML = (sessionHtml + wsHtml) || `<p class="list-empty">${query.trim() ? '没有匹配的会话、待办或文档' : '没有可见的 tmux 会话'}</p>`;
}

function openQuickSwitcher() {
  const searchInput = $('#switchSearchInput');
  if (searchInput) searchInput.value = '';
  renderQuickSwitcherList('');
  if (!$('#switchDialog').open) $('#switchDialog').showModal();
  if (searchInput) {
    searchInput.focus({ preventScroll: true });
  } else {
    const rows = [...$('#switchList').querySelectorAll('.switch-row')];
    (rows.find((row) => row.dataset.switchSession === state.active) || rows[0])?.focus();
  }
}

function setConnectionMessage(message, restore = true) {
  const el = $('#connectionState');
  el.textContent = message;
  if (el.dataset) el.dataset.quiet = message === connectedStateLabel() ? 'true' : 'false';
  if (restore) setTimeout(() => {
    if (el.textContent === message) {
      const next = state.socket?.readyState === WebSocket.OPEN ? connectedStateLabel() : '连接已断开';
      el.textContent = next;
      if (el.dataset) el.dataset.quiet = next === connectedStateLabel() ? 'true' : 'false';
    }
  }, 1800);
}

function captureTerminalTarget() {
  return { socket: state.socket, session: state.active, connectionId: state.connectionId };
}

function isCurrentTerminalTarget(target) {
  return state.socket === target.socket && state.active === target.session
    && state.connectionId === target.connectionId && state.terminalInputReady
    && state.canWrite && target.socket?.readyState === WebSocket.OPEN;
}

function showTerminalDisconnect(message) {
  $('#connectionState').textContent = message;
  if ($('#connectionState').dataset) $('#connectionState').dataset.quiet = 'false';
  $('#terminalDisconnectMessage').textContent = message;
  $('#terminalDisconnect').hidden = false;
  $('#reconnectTerminalButton').disabled = false;
}

async function pasteImages(event) {
  const images = clipboardFiles(event.clipboardData).filter(file => file.type.startsWith('image/'));
  if (!images.length) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (!state.canManage) {
    return setConnectionMessage(state.canWrite ? '协作链接暂不支持上传图片' : '当前分享链接为只读');
  }
  const target = captureTerminalTarget();
  if (!isCurrentTerminalTarget(target)) return setConnectionMessage('终端尚未连接');
  const draft = event.currentTarget === $('#terminalVoiceDraft') ? $('#terminalVoiceDraft') : null;
  setConnectionMessage(images.length > 1 ? `正在上传 ${images.length} 张图片…` : '正在上传图片…', false);
  try {
    const uploads = await Promise.all(images.map((file) => api('/api/uploads/images?' + uploadWorkContext(new URLSearchParams({ workTitle: file.name || '图片' }), state.sessions.find(item => item.name === state.active)), {
      method: 'POST', headers: { 'Content-Type': file.type }, body: file,
    })));
    if (!isCurrentTerminalTarget(target)) throw new Error('会话已切换或断开，未插入上传路径');
    const paths = uploads.map((upload) => shellQuotePath(upload.path)).join(' ');
    if (draft) {
      draft.value += `${draft.value && !/\s$/.test(draft.value) ? ' ' : ''}${paths} `;
      resizeTerminalVoiceDraft();
      syncTerminalVoiceControls();
    } else target.socket.send(JSON.stringify({ type: 'input', data: paths }));
    setConnectionMessage(images.length > 1 ? `已粘贴 ${images.length} 张图片` : '图片已粘贴');
    if (draft) draft.focus();
    else state.terminal.focus();
  } catch (error) {
    setConnectionMessage(error.message === 'UNAUTHORIZED' ? '令牌已失效' : `图片上传失败：${error.message}`);
  }
}

async function handleTerminalDrop(event) {
  if (!hasFileDrag(event)) return;
  event.preventDefault();
  event.stopPropagation();
  state.terminalDropDepth = 0;
  $('#terminal').closest('.terminal-frame')?.classList.remove('drag-over');
  if (!state.canManage) {
    return setConnectionMessage(state.canWrite ? '协作链接暂不支持上传文件' : '当前分享链接为只读');
  }
  const target = captureTerminalTarget();
  if (!isCurrentTerminalTarget(target)) return setConnectionMessage('终端尚未连接');
  try {
    const files = await collectDroppedFilesFromDataTransfer(event.dataTransfer);
    if (!files.length) return;
    if (!isCurrentTerminalTarget(target)) throw new Error('会话已切换或断开，未上传文件');
    setConnectionMessage(files.length > 1 ? `正在上传 ${files.length} 个文件…` : '正在上传文件…', false);
    const uploads = await Promise.all(files.map((entry) => uploadFileBlob(entry.file, entry.relativePath)));
    if (!isCurrentTerminalTarget(target)) throw new Error('会话已切换或断开，未插入上传路径');
    const paths = uploads.map((upload) => shellQuotePath(upload.path)).join(' ');
    if (paths) target.socket.send(JSON.stringify({ type: 'input', data: paths }));
    setConnectionMessage(files.length > 1 ? `已上传 ${files.length} 个文件` : '文件已上传');
    state.terminal?.focus();
  } catch (error) {
    setConnectionMessage(error.message === 'UNAUTHORIZED' ? '令牌已失效' : `文件上传失败：${error.message}`);
  }
}

// tmux runs in the outer terminal's alternate screen, which has no scrollback — xterm's
// own viewport has nothing to scroll. Forward gestures to the server, which chooses
// Codex's native fullscreen history or tmux's inline scrollback from live pane state.
// `?debug=touch` prints the gesture chain on screen. Touch behaviour cannot be reproduced
// off-device, so when a gesture misbehaves this shows which link broke rather than
// guessing: whether the hold registered, whether the synthetic mousedown went out, and
// what xterm made of it.
const touchDebug = displayParams.get('debug') === 'touch';
let touchLogLines = [];
function touchLog(message) {
  if (!touchDebug) return;
  let panel = $('#touchDebug');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'touchDebug';
    panel.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:99;max-height:38vh;overflow:auto;padding:6px 8px;background:#000c;color:#8ae234;font:10px/1.35 monospace;white-space:pre-wrap;pointer-events:none';
    document.body.appendChild(panel);
  }
  touchLogLines = [...touchLogLines.slice(-14), `${new Date().toISOString().slice(17, 23)} ${message}`];
  panel.textContent = touchLogLines.join('\n');
}

function ensureTerminal() {
  if (state.terminal) return state.terminal;
  const terminal = new Terminal({
    // convertEol would reset the cursor column on every bare LF. tmux emits those to move
    // down while keeping the column, then erases and redraws from there, so forcing the
    // column to 0 makes the erase miss and leaves the previous frame's text behind.
    allowProposedApi: true,
    cursorBlink: true, cursorStyle: 'block',
    customGlyphs: true,
    rescaleOverlappingGlyphs: true,
    disableStdin: !state.canWrite,
    fontFamily: '"Courier New", "Noto Sans SC Variable", monospace',
    fontSize: state.baseFontSize || 16, lineHeight: 1.2, scrollback: 5000,
  });
  bindTerminalPalette(terminal);
  registerTerminalOsc52Clipboard(terminal, {
    isAllowed: () => state.canManage,
    onCopy: (text) => setConnectionMessage(`已同步远程剪贴板（${text.length} 字）`),
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open($('#terminal'));
  state.attachTerminalAddons?.(terminal);
  bindTranscriptClick($('#terminal'), terminal, position => {
    if (state.canWrite && state.terminalInputReady && state.socket?.readyState === WebSocket.OPEN) {
      state.socket.send(JSON.stringify({ type: 'transcriptClick', ...position }));
    }
  });
  enableTerminalLinks(terminal, {
    previewImage: createTerminalImagePreview(),
    getContext: () => ({ session: state.active, connectionId: state.connectionId }),
    readHistoryLinks: ({ session }) => api(`/api/sessions/${encodeURIComponent(session)}/terminal-links`, {
      signal: AbortSignal.timeout(2000),
    }),
  });
  activateTerminalWebgl(terminal, globalThis.WebglAddon?.WebglAddon);
  bindTerminalRenderWatchdog(terminal, { isVisible: () => !document.hidden && $('#terminal').getClientRects().length > 0 });
  // 桌面上滚轮原本滚的是 xterm 自己的缓冲, 而那对全屏 TUI 只是一帧帧重绘的残片:
  // 往上翻是碎片, 翻回来只剩当前一帧, 看着就像"历史没了"。会话历史在 tmux 手里,
  // 滚轮和触摸统一交给服务端，按当前 pane 模式路由，不滚 xterm 的重绘残片。
  const wheelScroller = createTerminalWheelScroller((lines) => {
    if (state.terminalInputReady && state.socket?.readyState === WebSocket.OPEN) {
      state.socket.send(JSON.stringify({ type: 'scroll', lines }));
      state.recordTerminalScroll?.(lines);
    }
  });
  state.cancelTerminalWheel = wheelScroller.cancel;
  $('#terminal').addEventListener('wheel', (event) => {
    // Capture before xterm turns alternate-screen wheels into keys or mouse reports.
    // Unlike its custom hook, this also leaves Ctrl+wheel zoom uncancelled in mouse mode.
    event.stopPropagation();
    if (!state.terminalInputReady || state.socket?.readyState !== WebSocket.OPEN) {
      wheelScroller.cancel();
      return;
    }
    if (wheelScroller.scroll(event, terminal._core?._renderService?.dimensions?.css?.cell?.height, terminal.rows)) {
      event.preventDefault();
    }
  }, { capture: true, passive: false });
  state.cancelMobileScroll = bindMobileScroll($('#terminal'), terminal, (lines) => {
    if (state.socket?.readyState === WebSocket.OPEN) {
      state.socket.send(JSON.stringify({ type: 'scroll', lines }));
      state.recordTerminalScroll?.(lines);
    }
  }, { log: touchLog });
  $('#terminal').addEventListener('paste', pasteImages, true);
  $('#terminal').addEventListener('dragenter', handleTerminalDragEnter, true);
  $('#terminal').addEventListener('dragover', handleTerminalDragOver, true);
  $('#terminal').addEventListener('dragleave', handleTerminalDragLeave, true);
  $('#terminal').addEventListener('drop', handleTerminalDrop, true);
  $('#terminal').addEventListener('dragstart', handleTerminalDragStart, true);
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true;
    // Let the browser emit its native copy event when xterm has a selection. xterm's
    // copy listener puts its virtual selection on the clipboard without requiring the
    // async Clipboard API. With no selection, Ctrl+C still reaches the pty as SIGINT.
    if (isTerminalCopyShortcut(event, terminal.hasSelection())) return false;
    if (isTerminalBrowserRefreshShortcut(event)) return false;
    if (state.handleTerminalKeydown?.(event)) return false;
    if (handleSidebarToggleKeydown(event)) return false;
    return !handleQuickSwitchKeydown(event);
  });
  terminal.onData((data) => {
    if (state.canWrite && state.terminalInputReady && state.socket?.readyState === WebSocket.OPEN) {
      state.socket.send(JSON.stringify({ type: 'input', data }));
      state.resetTerminalScroll?.();
      if (state.handoffTerminalInput && endsTerminalHandoff(data)) endTerminalHandoff();
      const now = Date.now();
      if (state.active && now - lastTerminalInputRecentAt >= 15_000) {
        lastTerminalInputRecentAt = now;
        recordRecentSessionInteraction(state.active, now, { render: false });
      }
    }
  });
  // Touch browsers have no dependable shortcut or native selection bubble for xterm's
  // virtual selection. Preserve copy-on-select there; pointer devices use the native
  // copy event above, which is synchronous and works even when Clipboard API writes are
  // not permitted.
  terminal.onSelectionChange(() => {
    if (!matchMedia('(pointer: coarse)').matches) return;
    const text = terminal.getSelection();
    if (text) navigator.clipboard?.writeText(text).catch(() => {});
  });
  terminal.onResize(({ cols, rows }) => {
    if (!state.fitting) state.terminalResizeGate?.send(cols, rows);
  });
  new ResizeObserver(fitTerminalView).observe($('#terminal').parentElement);
  state.terminal = terminal;
  state.fit = fit;
  return terminal;
}

function isMobileOverview() {
  return state.overview && matchMedia(MOBILE_SIDEBAR_MEDIA).matches;
}

function fitTerminalView({ suppressResize = false } = {}) {
  if (!state.terminal || state.fitting) return;
  state.fitting = true;
  const terminal = state.terminal;
  const mobileOverview = isMobileOverview();
  const session = state.sessions.find((item) => item.name === state.active);
  const result = fitTerminalGrid(terminal, state.fit, {
    baseFontSize: state.baseFontSize,
    layout: {
      width: $('#terminal').clientWidth, height: $('#terminal').clientHeight,
      dpr: window.devicePixelRatio || 1, fontRevision: state.fontRevision,
    },
    overviewSize: mobileOverview && session?.width > 0 && session?.height > 0
      ? { cols: session.width, rows: session.height }
      : null,
  });
  if (mobileOverview && !result.overview) {
    state.overview = false;
    $('#viewModeButton').textContent = '可读';
    $('#viewModeButton').setAttribute('aria-pressed', 'false');
  }
  state.fitting = false;
  if (!suppressResize) state.terminalResizeGate?.send(terminal.cols, terminal.rows);
}

function markActiveSession(session, { record = false } = {}) {
  if (record && session) {
    recordRecentSessionInteraction(session, Date.now(), { render: false });
    renderSessions();
  }
  for (const tab of document.querySelectorAll('#recentTabs .recent-tab')) {
    const isActive = !workstation?.visible?.() && tab.dataset.tabId === `session:${session}`;
    tab.classList.toggle('active', isActive);
    tab.querySelector('.recent-tab-btn')?.setAttribute('aria-selected', String(isActive));
  }
  const scope = $('#sidebar') || $('#sessionList');
  for (const row of scope.querySelectorAll('[data-session]')) {
    row.classList.toggle('active', row.dataset.session === session);
  }
  for (const folder of scope.querySelectorAll('[data-session-folder]')) {
    folder.classList.toggle('contains-active', Boolean(
      [...folder.querySelectorAll('[data-session]')].find((row) => row.dataset.session === session),
    ));
  }
  for (const drawer of scope.querySelectorAll('.session-collapsed-drawer')) {
    drawer.classList.toggle('contains-active', Boolean(
      [...drawer.querySelectorAll('[data-session]')].find((row) => row.dataset.session === session)
      || drawer.querySelector('.session-folder-chip.contains-active, .session-nav-chip.active, .session-bot-chip.active'),
    ));
  }
  syncSessionProgressBanner(state.sessions.find((item) => item.name === session));
}

async function connect(session, { recovery = false, recoveryAttempt = 0 } = {}) {
  if (state.active === session && state.socket && state.socket.readyState <= WebSocket.OPEN) {
    syncTerminalSessionLocation(session);
    $('#sidebar').classList.remove('open');
    $('#sidebarScrim')?.classList.remove('open');
    $('#menuButton').setAttribute('aria-expanded', 'false');
    if (state.socket.readyState === WebSocket.OPEN && state.terminalInputReady) focusTerminalInput();
    return;
  }
  if (!recovery) closeTerminalVoiceComposer({ restoreFocus: false });
  state.resetTerminalScroll?.();
  state.closeTerminalSearch?.({ restoreFocus: false });
  rejectTerminalSubmit('会话已切换，发送结果未确认');
  const sessionDetails = state.sessions.find((item) => item.name === session);
  const connectionId = ++state.connectionId;
  const needsReset = Boolean(state.terminal);
  const reuseSocket = state.canSwitchSession && state.socket?.readyState === WebSocket.OPEN;
  const currentSocket = state.socket;
  state.cancelTerminalHeartbeat?.();
  state.cancelTerminalRecovery?.();
  state.cancelTerminalReveal?.();
  state.cancelTerminalReveal = null;
  state.cancelTerminalWrite?.();
  state.cancelTerminalWrite = null;
  state.cancelTerminalAck?.();
  state.cancelTerminalAck = null;
  state.terminalResizeGate = null;
  state.terminalInputReady = false;
  state.cancelMobileScroll?.();
  state.cancelTerminalWheel?.();
  stopKeyRepeat();
  if (!reuseSocket) state.socket?.close();
  if (!reuseSocket) state.socket = null;
  state.active = session;
  syncTerminalSessionLocation(session);
  terminalTurnImages.sync();
  markActiveSession(session, { record: !recovery });
  syncAgentOutputCopyButtons();
  $('#emptyState').hidden = true;
  $('#terminalView').hidden = false;
  $('#terminalTitle').textContent = sessionDetails?.agent?.name || session;
  $('#terminalTitle').title = sessionDetails?.agent ? `tmux: ${session}` : '';
  $('#connectionState').textContent = '正在连接';
  if ($('#connectionState').dataset) $('#connectionState').dataset.quiet = 'false';
  $('#terminalDisconnect').hidden = true;
  $('#sidebar').classList.remove('open');
  $('#sidebarScrim')?.classList.remove('open');
  $('#menuButton').setAttribute('aria-expanded', 'false');

  const terminal = ensureTerminal();
  const terminalWrites = createTerminalWriteQueue(terminal);
  state.cancelTerminalWrite = terminalWrites.cancel;
  const terminalElement = $('#terminal');
  let reset = Promise.resolve();
  if (!recovery) {
    terminalElement.style.visibility = 'hidden';
    reset = needsReset && !reuseSocket ? resetTerminalInput(terminal) : Promise.resolve();
  }
  fitTerminalView({ suppressResize: reuseSocket });

  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  // Report the viewport on the URL so the pty attaches at this size. Sending it only as
  // the first resize message races the attach, and a lost resize leaves the grid larger
  // than the visible area.
  const flowId = String(connectionId);
  const query = new URLSearchParams({
    session, cols: String(terminal.cols), rows: String(terminal.rows), flowControl: '1', flowId, outputProtocol: '2',
  });
  if (recovery) query.set('recovery', '1');
  const socket = reuseSocket
    ? currentSocket
    : new WebSocket(`${protocol}//${location.host}/ws?${query}`, `codeck.${websocketProtocolToken(state.token)}`);
  socket.binaryType = 'arraybuffer';
  const resizeGate = createTerminalResizeGate((cols, rows) => {
    if (state.connectionId !== connectionId || state.socket !== socket
      || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify({ type: 'resize', cols, rows }));
    return true;
  });
  if (!reuseSocket) resizeGate.mark(terminal.cols, terminal.rows);
  state.terminalResizeGate = resizeGate;
  let displayReady = false;
  let disconnected = false;
  const outputStream = createTerminalStream(flowId);
  const outputAcknowledger = createSequencedOutputAcknowledger((ackMessage) => {
    if (state.connectionId !== connectionId || state.socket !== socket
      || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(ackMessage));
    return true;
  }, flowId);
  state.cancelTerminalAck = outputAcknowledger.cancel;
  let terminalResetReady = !needsReset;
  state.socket = socket;
  const terminalRecovery = bindTerminalRecovery(socket, ({ opened = true, attempt = recoveryAttempt } = {}) => {
    if (state.connectionId !== connectionId || state.socket !== socket || state.active !== session) return;
    const finishReconnect = (nextAttempt) => {
      if (state.connectionId !== connectionId || state.socket !== socket || state.active !== session) return;
      // Fresh transport and output flow, never replay queued keystrokes or submissions.
      state.socket = null;
      socket.close();
      void connect(session, nextAttempt > 0 ? { recovery: true, recoveryAttempt: nextAttempt } : { recovery: true });
    };
    if (opened) {
      finishReconnect(0);
      return;
    }
    void (async () => {
      try {
        const probe = await fetch('/api/health', {
          headers: state.token ? { Authorization: `Bearer ${state.token}` } : {},
          cache: 'no-store',
        });
        if (state.connectionId !== connectionId || state.socket !== socket || state.active !== session) return;
        if (probe.status === 401 || probe.status === 403) {
          invalidateAuthToken('访问令牌已失效，请重新输入访问令牌');
          return;
        }
        if (probe.status === 429) {
          const delayMs = rateLimitRetryDelayMs(probe);
          state.sessionFeedRateLimitedUntil = Date.now() + delayMs;
          clearTimeout(state.sessionFeedReconnectTimer);
          state.sessionFeedReconnectTimer = null;
          showTerminalDisconnect('认证失败次数过多，请稍后再试');
          scheduleSessionFeedReconnect(delayMs);
          return;
        }
      } catch {
        // Transient network/offline failure — continue with backed-off recovery.
      }
      finishReconnect(attempt + 1);
    })();
  }, { attempt: recoveryAttempt });
  state.cancelTerminalRecovery = terminalRecovery.stop;
  syncTerminalAccess();
  const enableTerminalInput = () => {
    if (reuseSocket || disconnected || !terminalResetReady || state.connectionId !== connectionId
      || state.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
    state.terminalInputReady = true;
    syncTerminalAccess();
  };
  const markConnected = () => {
    if (disconnected || state.connectionId !== connectionId || socket.readyState !== WebSocket.OPEN) return;
    $('#connectionState').textContent = connectedStateLabel();
    if ($('#connectionState').dataset) $('#connectionState').dataset.quiet = 'true';
    syncTerminalAccess();
    if (displayReady) focusTerminalInput();
  };
  let revealFallbackTimer = null;
  const clearRevealFallback = () => {
    if (revealFallbackTimer !== null) {
      clearTimeout(revealFallbackTimer);
      revealFallbackTimer = null;
    }
  };
  const revealGate = createTerminalRevealGate(() => {
    clearRevealFallback();
    if (state.connectionId !== connectionId || state.active !== session
      || state.socket !== socket) return;
    // A short-lived PTY can close before xterm parses its last frame. Reveal that
    // current-session output, but never restore connected status or enable input.
    displayReady = true;
    state.cancelTerminalReveal = null;
    terminalElement.style.visibility = '';
    markConnected();
  }, { settleMs: 12, maxWaitMs: 60 });
  state.cancelTerminalReveal = () => {
    clearRevealFallback();
    revealGate.cancel();
  };
  socket.onopen = reuseSocket ? null : () => {
    if (recovery && needsReset && !terminalResetReady) {
      terminalElement.style.visibility = 'hidden';
      resetTerminalInput(terminal).then(() => {
        if (state.connectionId !== connectionId || state.active !== session || state.socket !== socket) return;
        terminalResetReady = true;
        enableTerminalInput();
      });
    } else {
      enableTerminalInput();
    }
    markConnected();
    resizeGate.send(terminal.cols, terminal.rows);
  };
  socket.onmessage = (event) => {
    if (state.connectionId !== connectionId) return;
    let streamFrame = null;
    if (typeof event.data !== 'string') {
      let message;
      try { message = decodeTerminalSocketMessage(event.data); }
      catch { return; }
      if (message?.type === 'terminalOutput') {
        try { streamFrame = outputStream.accept(message); }
        catch {
          state.terminalInputReady = false; syncTerminalAccess();
          socket.close(4000, '终端显示同步失败，正在重新连接');
          terminalRecovery.recover();
          return;
        }
        if (!streamFrame) return;
      }
      const pending = state.terminalSubmitPending;
      if (message?.type === 'inputResult' && pending?.inputId === message.inputId) {
        if (message.ok) pending.resolve();
        else pending.reject(new Error(message.error || '终端提交失败'));
      }
      if (!streamFrame) return;
    }
    // This client negotiates identified output; never treat untagged old bytes as the new session.
    if (!streamFrame) return;
    const rawLength = streamFrame.data.length;
    const switchResetFrame = streamFrame.reset;
    const acknowledge = () => {
      if (state.connectionId === connectionId && state.socket === socket && socket.readyState === WebSocket.OPEN) {
        outputAcknowledger.acknowledge(streamFrame.ack, rawLength, { immediate: switchResetFrame });
      }
    };
    const output = terminalOutputForSession(streamFrame.data, session);
    if (!output) {
      acknowledge();
      return;
    }
    // Preserve terminal byte order and capability-query replies, but keep older frames
    // cancellable instead of filling xterm's internal write buffer before a switch.
    terminalWrites.write(output, () => {
      if (state.connectionId !== connectionId) return;
      acknowledge();
      if (switchResetFrame) {
        if (disconnected || socket.readyState !== WebSocket.OPEN) return;
        state.terminalInputReady = true;
        syncTerminalAccess();
        if (!displayReady && revealFallbackTimer === null) {
          revealFallbackTimer = setTimeout(() => {
            revealFallbackTimer = null;
            revealGate.parsed();
          }, 250);
        }
        return;
      }
      if (output === '\x1bc' || /^(?:\x1b\[[?>][\d;]*[hlm]|\x1b[=>])+$/u.test(output)) return;
      terminalTurnImages.observeOutput(output);
      revealGate.parsed();
    });
  };
  socket.onclose = (event) => {
    if (state.connectionId !== connectionId) return;
    disconnected = true;
    rejectTerminalSubmit('连接已断开，发送结果未确认');
    state.terminalInputReady = false;
    state.cancelTerminalAck?.();
    state.cancelTerminalAck = null;
    state.cancelTerminalWheel?.();
    showTerminalDisconnect(event.reason || '连接已断开');
    syncTerminalAccess();
  };
  socket.onerror = () => {
    if (state.connectionId !== connectionId) return;
    disconnected = true;
    rejectTerminalSubmit('连接失败，发送结果未确认');
    state.terminalInputReady = false;
    state.cancelTerminalWheel?.();
    showTerminalDisconnect('连接失败，请检查网络或访问令牌后重试');
    syncTerminalAccess();
  };

  state.cancelTerminalHeartbeat = bindTerminalHeartbeat(socket, () => {
    if (state.connectionId !== connectionId || state.socket !== socket) return;
    disconnected = true;
    state.terminalInputReady = false;
    rejectTerminalSubmit('连接无响应，发送结果未确认；请检查终端，勿重复发送');
    state.cancelTerminalWheel?.();
    showTerminalDisconnect('终端连接无响应，请点击重新连接；未发送的草稿仍保留');
    syncTerminalAccess();
    socket.close(4000, '终端连接无响应，请重新连接');
    terminalRecovery.recover();
  });

  if (reuseSocket) {
    try {
      socket.send(JSON.stringify({ type: 'switch', session, cols: terminal.cols, rows: terminal.rows, flowId }));
      resizeGate.mark(terminal.cols, terminal.rows);
      return;
    } catch {
      state.socket = null;
      socket.close();
      return connect(session);
    }
  }

  if (!recovery || socket.readyState === WebSocket.OPEN) {
    await reset;
    if (state.connectionId !== connectionId || state.active !== session || state.socket !== socket) return;
    terminalResetReady = true;
    enableTerminalInput();
  }
}

function openNewDialog() {
  state.newDialogGeneration += 1;
  $('#createButton').disabled = false;
  $('#createButton').textContent = '创建会话';
  $('#newError').textContent = '';
  $('#nameInput').value = `agent-${new Date().toISOString().slice(11, 16).replace(':', '')}`;
  $('#resumeSessionInput').checked = false;
  syncNewSessionMode();
  $('#newDialog').showModal();
  $('#nameInput').select();
}

function syncNewSessionMode() {
  const shell = $('#newForm').elements.client.value === 'shell';
  const resume = $('#resumeSessionInput');
  $('#resumeSessionOption').hidden = shell;
  resume.disabled = shell;
  if (shell) resume.checked = false;
}

async function renameSession(currentName) {
  const newName = prompt(`重命名 tmux 会话“${currentName}”`, currentName)?.trim();
  if (!newName || newName === currentName) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(currentName)}`, {
      method: 'PATCH', body: JSON.stringify({ name: newName }),
    });
    state.recentSessions = saveRecentSessions(localStorage, renameRecentSession(state.recentSessions, currentName, newName));
    workspaceTabs.renameSession(currentName, newName);
    if (state.active === currentName) {
      state.active = newName;
      syncTerminalSessionLocation(newName);
    }
    await refreshSessions();
    if (state.active === newName) {
      const session = state.sessions.find((item) => item.name === newName);
      $('#terminalTitle').textContent = session?.agent?.name || newName;
      $('#terminalTitle').title = session?.agent ? `tmux: ${newName}` : '';
    }
  } catch (error) {
    alert(error.message === 'UNAUTHORIZED' ? '令牌已失效' : `重命名失败：${error.message}`);
  }
}
['#newButton', '#emptyNewButton'].forEach((id) => $(id)?.addEventListener('click', openNewDialog));
$('#sessionVisibilityButton').addEventListener('click', openSessionVisibilityDialog);
$('#folderSessionPrefixesInput').addEventListener('input', () => updateSessionVisibilitySummary());
$('#hiddenSessionPrefixesInput').addEventListener('input', () => updateSessionVisibilitySummary());
$('#sessionVisibilityForm').addEventListener('submit', (event) => {
  if (event.submitter?.value === 'cancel') return;
  event.preventDefault();
  applySessionVisibility(
    parseSessionPrefixInput($('#hiddenSessionPrefixesInput').value),
    parseSessionPrefixInput($('#folderSessionPrefixesInput').value),
  );
  $('#sessionVisibilityDialog').close();
});
$('#showAllSessionsButton').addEventListener('click', () => {
  $('#folderSessionPrefixesInput').value = '';
  $('#hiddenSessionPrefixesInput').value = '';
  applySessionVisibility([], []);
  $('#sessionVisibilityDialog').close();
});
$('#sidebarToggleButton').addEventListener('click', () => {
  setSidebarHidden(!state.sidebarHidden);
});
$('#menuButton').addEventListener('click', () => {
  setMobileSidebarOpen(!$('#sidebar').classList.contains('open'));
});
$('#sidebarScrim')?.addEventListener('click', () => {
  setMobileSidebarOpen(false);
});

// 切到对话模式时带上当前会话 —— 否则从一个会话的终端出去, 落到的是空的对话页。
document.addEventListener('click', (event) => {
  const link = event.target?.closest?.('a.remote-entry, a[data-remote-mode]');
  if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey) return;
  if (!state.active) return;
  event.preventDefault();
  location.href = `/remote.html?session=${encodeURIComponent(state.active)}`;
});

$('#settingsButton').addEventListener('click', () => {
  $('#localInputToggle').checked = localInputEnabled();
  syncFontSizeControls();
  syncWorkspaceTabPolicyControls();
  const offlineInput = $('#offlineVpnUrlInput');
  if (offlineInput) {
    try { offlineInput.value = localStorage.getItem(OFFLINE_VPN_URL_STORAGE_KEY) || ''; } catch { offlineInput.value = ''; }
  }
  $('#settingsDialog').showModal();
  $('#backgroundServices').hidden = !state.canManage;
  if (state.canManage) refreshBackgroundServices();
});
$('#workspaceTabMaxCount')?.addEventListener('change', applyWorkspaceTabPolicyFromControls);
$('#workspaceTabMaxDays')?.addEventListener('change', applyWorkspaceTabPolicyFromControls);
async function refreshBackgroundServices() {
  const toggle = $('#telegramServiceToggle');
  try {
    const { telegram } = await api('/api/services');
    toggle.disabled = !telegram.configured;
    toggle.checked = telegram.configured && telegram.status !== 'disabled';
    const labels = { starting: '正在连接', connected: '已连接', reconnecting: '连接中断，正在重试', disabled: '已关闭', error: '接入异常，请检查服务日志' };
    $('#telegramServiceStatus').textContent = telegram.configured ? labels[telegram.status] || '状态未知' : '尚未配置 Bot';
  } catch { toggle.disabled = true; $('#telegramServiceStatus').textContent = '服务状态暂不可用'; }
  const healthNode = $('#nodeHealthSummary');
  if (healthNode) {
    try {
      const h = await api('/api/system/health');
      const memPct = Math.round((h.memory?.usedRatio || 0) * 100);
      const statusText = h.status === 'overloaded' ? '过载（非紧急调度暂缓）' : h.status === 'degraded' ? '需关注' : '健康';
      healthNode.textContent = `节点：${statusText} · CPU 1m ${h.cpu?.load1 ?? '-'} · 内存 ${memPct}% · 会话 ${h.sessions?.total ?? 0}`;
    } catch { healthNode.textContent = ''; }
  }
}
$('#telegramServiceToggle').addEventListener('change', async event => {
  const toggle = event.target; toggle.disabled = true;
  try { await api('/api/services/telegram', { method: 'POST', body: JSON.stringify({ enabled: toggle.checked }) }); }
  catch { $('#telegramServiceStatus').textContent = '设置未确认，请重新查看服务状态'; }
  await refreshBackgroundServices();
});
$('#localInputToggle').addEventListener('change', (event) => {
  const on = event.target.checked;
  try { localStorage.setItem(LOCAL_INPUT_STORAGE_KEY, on ? '1' : ''); } catch { /* 无痕模式下只影响本次会话 */ }
  if (on) openTerminalComposer();
  else {
    endTerminalHandoff({ focus: false });
    closeTerminalVoiceComposer({ restoreFocus: false });
  }
  // 输入条的显隐会改变终端高度; 显式重排, 不依赖 ResizeObserver 的时序。
  fitTerminalView();
  focusTerminalInput();
});

$('#viewModeButton').addEventListener('click', () => {
  state.overview = !state.overview;
  $('#viewModeButton').textContent = state.overview ? '全览' : '可读';
  $('#viewModeButton').setAttribute('aria-pressed', String(state.overview));
  fitTerminalView();
  focusTerminalInput();
});

$('#reconnectTerminalButton').addEventListener('click', () => {
  const session = terminalSessionForReconnect();
  if (!session) return setConnectionMessage('未找到要重连的会话，请从左侧重新选择。');
  // Reconnect only on an explicit click: tmux attach can detach another client.
  // Never automatically replay a draft or take over again after a normal detach.
  $('#reconnectTerminalButton').disabled = true;
  state.sessionFeedRateLimitedUntil = 0;
  clearTimeout(state.sessionFeedReconnectTimer);
  state.sessionFeedReconnectTimer = null;
  const socket = state.socket;
  state.socket = null;
  socket?.close();
  void connect(session);
  if (state.canManage && state.token) connectSessionFeed();
});

$('#terminalProgressButton').addEventListener('click', askTerminalProgress);
$('#terminalAutonomyButton')?.addEventListener('click', () => askTerminalProgress({ planning: true }));
$('#terminalContinueButton').addEventListener('click', () => askTerminalProgress({ confirm: true }));

outputHistory = bindOutputHistory({
  getTarget: activeAgentOutputTarget,
  loadPage: params => sessionFeedRequest('loadThreadHistory', params),
  notify: setConnectionMessage,
});
for (const button of document.querySelectorAll('[data-agent-output-copy]')) {
  button.addEventListener('click', copyLatestAgentOutput);
}

// Held keys repeat, the way a physical keyboard does. Without it the arrows move one
// column per tap, so putting the cursor anywhere useful on a phone means tapping a dozen
// times — which is what made tapping the screen directly seem worth attempting.
const TERMINAL_KEYS = { escape: '\x1b', enter: '\r', tab: '\t', 'ctrl-c': '\x03', 'ctrl-d': '\x04', 'ctrl-l': '\x0c', left: '\x1b[D', up: '\x1b[A', down: '\x1b[B', right: '\x1b[C' };
const KEY_REPEAT_DELAY_MS = 400;
const KEY_REPEAT_INTERVAL_MS = 55;
// Only movement repeats. Holding Esc or ⌃C should send one, however long the finger rests.
const REPEATABLE_KEYS = new Set(['left', 'up', 'down', 'right']);
let keyRepeatDelay = 0;
let keyRepeatTimer = 0;

function stopKeyRepeat() {
  clearTimeout(keyRepeatDelay);
  clearInterval(keyRepeatTimer);
  keyRepeatDelay = keyRepeatTimer = 0;
}

function sendTerminalKey(name) {
  if (!state.canWrite) return false;
  if (!state.terminalInputReady) return false;
  if (state.socket?.readyState !== WebSocket.OPEN) return false;
  state.socket.send(JSON.stringify({ type: 'input', data: TERMINAL_KEYS[name] }));
  return true;
}

$('.mobile-keybar').addEventListener('pointerdown', (event) => {
  const button = event.target.closest('[data-terminal-key]');
  if (!button) return;
  const name = button.dataset.terminalKey;
  stopKeyRepeat();
  if (!sendTerminalKey(name) || !REPEATABLE_KEYS.has(name)) return;
  // Take the pointer so the repeat still stops if the finger slides off the button.
  button.setPointerCapture?.(event.pointerId);
  keyRepeatDelay = setTimeout(() => {
    keyRepeatTimer = setInterval(() => sendTerminalKey(name) || stopKeyRepeat(), KEY_REPEAT_INTERVAL_MS);
  }, KEY_REPEAT_DELAY_MS);
});
for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
  $('.mobile-keybar').addEventListener(type, stopKeyRepeat);
}

$('#terminalVoiceCaptureButton').addEventListener('pointerdown', (event) => event.preventDefault());
$('#terminalVoiceCaptureButton').addEventListener('click', toggleTerminalVoiceInput);
$('#terminalVoiceComposer').addEventListener('submit', (event) => {
  event.preventDefault();
  submitTerminalVoiceDraft();
});
$('#terminalVoiceDraft').addEventListener('focus', () => endTerminalHandoff({ focus: false }));
$('#terminalVoiceDraft').addEventListener('paste', pasteImages);
$('#terminalVoiceDraft').addEventListener('input', () => {
  resizeTerminalVoiceDraft();
  syncTerminalVoiceControls();
});
$('#terminalVoiceDraft').addEventListener('keydown', (event) => {
  const draft = $('#terminalVoiceDraft');
  const action = terminalComposerKeyAction(event, {
    draft: draft.value,
    caret: draft.selectionStart,
    hasSelection: draft.selectionStart !== draft.selectionEnd,
  });
  if (action.type === 'insert') return;
  event.preventDefault();
  if (action.type === 'send') return $('#terminalVoiceComposer').requestSubmit();
  if (action.type === 'newline') return insertDraftNewline(action.stripBackslash);
  if (action.type === 'passthrough') return sendTerminalInput(action.data);
  handOffTerminalInput(action.data);
});

// Neither clipboard direction has a touch gesture to hang off. `.xterm` sets
// user-select:none over virtualized rows, so there is no native selection for a long-press
// "Copy" bubble; xterm's own selection is driven by mousedown, which a touch drag never
// produces; and its paste target is a textarea parked at left:-9999em that the iOS paste
// bubble cannot reach. Both need an explicit button.
function visibleScreenText(terminal) {
  const buffer = terminal.buffer.active;
  const lines = [];
  for (let row = 0; row < terminal.rows; row += 1) {
    lines.push(buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '');
  }
  return lines.join('\n').replace(/\n+$/, '');
}

const openTerminalTextSelection = bindTerminalTextSelection({
  dialog: $('#terminalSelectionDialog'), text: $('#terminalSelectionText'),
  status: $('#terminalSelectionStatus'), copy: $('#copyTerminalSelection'),
  close: $('#closeTerminalSelection'),
  getSnapshot: () => state.terminal ? visibleScreenText(state.terminal) : '',
});

$('.mobile-keybar').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-terminal-action]');
  if (!button || !state.terminal) return;
  if (button.dataset.terminalAction === 'select') return openTerminalTextSelection();
  if (button.dataset.terminalAction === 'copy') {
    // Prefer whatever is actually selected — the browser's own selection on touch, or
    // xterm's on a pointer device — and fall back to the visible screen.
    const text = getSelection()?.toString() || (state.terminal.hasSelection() ? state.terminal.getSelection() : visibleScreenText(state.terminal));
    if (!text) return setConnectionMessage('屏幕上没有可复制的内容');
    try {
      await navigator.clipboard.writeText(text);
      setConnectionMessage('已复制当前屏幕');
    } catch { setConnectionMessage('复制失败：浏览器拒绝了剪贴板访问'); }
    return;
  }
  if (button.dataset.terminalAction === 'paste') {
    if (!state.canWrite) return;
    const target = captureTerminalTarget();
    if (!isCurrentTerminalTarget(target)) return setConnectionMessage('终端尚未连接');
    try {
      // Reading the clipboard needs the user gesture this click provides; iOS additionally
      // shows its own confirmation before handing the text over.
      const { images, text } = await readClipboardPayload();
      if (!isCurrentTerminalTarget(target)) return setConnectionMessage('会话已切换或断开，未粘贴剪贴板内容');
      if (images.length) {
        await pasteImages({ clipboardData: { files: images }, preventDefault() {}, stopImmediatePropagation() {} });
        return;
      }
      if (text) {
        const receipt = requestTerminalSubmit(target, text);
        syncTerminalVoiceControls();
        await receipt;
        if (isCurrentTerminalTarget(target)) setConnectionMessage('已粘贴到终端');
      }
    } catch (error) {
      if (state.connectionId === target.connectionId) setConnectionMessage(`粘贴失败：${error.message}`);
    } finally {
      syncTerminalVoiceControls();
    }
  }
});

$('#shareButton').addEventListener('click', async () => {
  if (!state.active) return;
  $('#shareButton').disabled = true;
  let url = '';
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(state.active)}/share`, { method: 'POST' });
    url = `${location.origin}${data.url}`;
    await navigator.clipboard.writeText(url);
    setConnectionMessage('协作链接已复制，可继续对话，有效期24小时');
  } catch (error) {
    if (url) prompt('复制这个分享链接（24小时内有效）', url);
    else setConnectionMessage(`生成分享链接失败：${error.message}`);
  } finally {
    $('#shareButton').disabled = false;
  }
});

$('#newForm').addEventListener('change', (event) => {
  if (event.target.name === 'client') syncNewSessionMode();
});
$('#newForm').addEventListener('submit', async (event) => {
  if (event.submitter?.value === 'cancel') return;
  event.preventDefault();
  if ($('#createButton').disabled) return;
  const generation = state.newDialogGeneration;
  const isCurrentDialog = () => generation === state.newDialogGeneration && $('#newDialog').open;
  const form = new FormData(event.currentTarget);
  const payload = Object.fromEntries(form);
  payload.mode = payload.client === 'shell' ? 'new' : payload.mode || 'new';
  if (!payload.cwd) delete payload.cwd;
  $('#createButton').disabled = true;
  $('#createButton').textContent = '正在创建…';
  try {
    await api('/api/sessions', { method: 'POST', body: JSON.stringify(payload) });
    // Closing the form does not undo a server-side creation. Keep the list current,
    // but a late response must not dismiss a newer form or change its session.
    if (isCurrentDialog()) {
      $('#newDialog').close();
      connect(payload.name);
    }
    await refreshSessions();
  } catch (error) {
    if (isCurrentDialog()) $('#newError').textContent = error.message;
  } finally {
    if (generation === state.newDialogGeneration) {
      $('#createButton').disabled = false;
      $('#createButton').textContent = '创建会话';
    }
  }
});

async function populateHandoffBlackboards(selectEl, sessionCwd = '') {
  if (!selectEl) return;
  const keepVal = selectEl.value;
  selectEl.replaceChildren();
  const autoOpt = document.createElement('option');
  autoOpt.value = '';
  autoOpt.textContent = '自动按工作目录匹配（推荐）';
  const noneOpt = document.createElement('option');
  noneOpt.value = 'none';
  noneOpt.textContent = '不锚定项目黑板';
  selectEl.append(autoOpt, noneOpt);
  try {
    const data = await api('/api/blackboards');
    const list = data?.blackboards || [];
    let matchedName = '';
    for (const bb of list) {
      const opt = document.createElement('option');
      opt.value = bb.id;
      const hit = Boolean(sessionCwd && bb.rootPath && (sessionCwd === bb.rootPath || sessionCwd.startsWith(`${bb.rootPath}/`)));
      if (hit && !matchedName) matchedName = `${bb.name} (${bb.id})`;
      opt.textContent = `${bb.name} (${bb.id})${hit ? ' · 当前目录' : ''}`;
      selectEl.append(opt);
    }
    if (matchedName) autoOpt.textContent = `自动匹配：${matchedName}`;
    if (keepVal && [...selectEl.options].some((o) => o.value === keepVal)) selectEl.value = keepVal;
  } catch {
    // Non-fatal: keep auto/none options.
  }
}

$('#handoffButton')?.addEventListener('click', () => {
  const source = state.active;
  const button = $('#handoffButton');
  if (!source || !state.canManage || button?.disabled) return;
  const dialog = $('#handoffDialog');
  const currentSession = state.sessions.find((s) => s.name === source);
  const currentProvider = currentSession?.agent?.kind || 'shell';
  const currentCwd = currentSession?.agent?.cwd || currentSession?.cwd || '';
  if (dialog && typeof dialog.showModal === 'function') {
    dialog.dataset.source = source;
    $('#handoffSourceHint').textContent = `来源会话：${source}（当前 ${currentProvider}）。留空新会话名将原地重置并保留工作文件与进度。`;
    $('#handoffProviderSelect').value = '';
    $('#handoffTargetInput').value = '';
    $('#handoffNoteInput').value = '';
    const bbSelect = $('#handoffBlackboardSelect');
    const bbDocInput = $('#handoffBlackboardDocInput');
    if (bbSelect) bbSelect.value = '';
    if (bbDocInput) bbDocInput.value = '';
    void populateHandoffBlackboards(bbSelect, currentCwd);
    dialog.showModal();
    return;
  }
  void executeTerminalHandoff({}, source);
});

$('#handoffDialogClose')?.addEventListener('click', () => $('#handoffDialog')?.close());
$('#handoffCancelButton')?.addEventListener('click', () => $('#handoffDialog')?.close());
$('#handoffForm')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const dialog = $('#handoffDialog');
  const source = dialog?.dataset?.source || state.active;
  const payload = normalizeHandoffRequest({
    sourceProvider: state.sessions.find((s) => s.name === source)?.agent?.kind || 'shell',
    targetProvider: $('#handoffProviderSelect')?.value || '',
    targetName: $('#handoffTargetInput')?.value || '',
    note: $('#handoffNoteInput')?.value || '',
    blackboard: $('#handoffBlackboardSelect')?.value || '',
    blackboardDoc: $('#handoffBlackboardDocInput')?.value || '',
  });
  dialog?.close();
  await executeTerminalHandoff(payload, source);
});

async function executeTerminalHandoff(payload = {}, sourceOverride = '') {
  const source = sourceOverride || state.active;
  const button = $('#handoffButton');
  if (!source || !state.canManage || button?.disabled) return;
  if (button) { button.disabled = true; button.textContent = '交接中…'; }
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(source)}/handoff`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    state.socket?.close();
    connect(result.session);
    await refreshSessions();
    if (!result.briefSent && result.brief && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(result.brief).catch(() => {});
      alert(`${formatHandoffStatusMessage(result, source)}\n交接单已复制到剪贴板，请手动粘贴发送。`);
    }
  } catch (error) {
    alert(error.message === 'UNAUTHORIZED' ? '令牌已失效' : `交接重置失败：${error.message}`);
  } finally {
    if (button) { button.disabled = false; button.textContent = '交接重置'; }
  }
}

function syncQuickCloseSessionButton() {
  const quickBtn = $('#quickCloseSessionButton');
  if (!quickBtn) return;
  const visible = Boolean(state.canManage && state.active);
  quickBtn.hidden = !visible;
  if (visible) {
    quickBtn.title = `关闭当前会话“${state.active}”`;
    quickBtn.setAttribute('aria-label', `关闭当前会话 ${state.active}`);
  }
}

async function killSessionByName(target, triggerButton = null) {
  if (!target || !state.canManage || triggerButton?.disabled) return;
  if (!confirm(`确定关闭 tmux 会话“${target}”吗？其中未保存的进程状态会丢失。`)) return;
  const closingActive = state.active === target;
  if (closingActive) closeTerminalVoiceComposer({ restoreFocus: false });
  const buttons = [triggerButton, closingActive ? $('#killButton') : null, closingActive ? $('#quickCloseSessionButton') : null].filter(Boolean);
  for (const btn of buttons) btn.disabled = true;
  try {
    await api(`/api/sessions/${encodeURIComponent(target)}`, { method: 'DELETE' });
    workspaceTabs.close(`session:${target}`, '');
    if (state.minimizedSessions.includes(target)) setSessionMinimizedState(target, false);
    if (state.active === target) {
      state.socket?.close();
      state.active = null;
      syncTerminalSessionLocation(null);
      terminalTurnImages.sync();
      $('#terminalView').hidden = true;
      $('#emptyState').hidden = false;
    }
    syncQuickCloseSessionButton();
    await refreshSessions();
  } catch (error) {
    alert(error.message === 'UNAUTHORIZED' ? '令牌已失效' : `关闭会话失败：${error.message}`);
  } finally {
    for (const btn of buttons) btn.disabled = false;
  }
}

$('#killButton').addEventListener('click', () => killSessionByName(state.active, $('#killButton')));
$('#quickCloseSessionButton')?.addEventListener('click', () => killSessionByName(state.active, $('#quickCloseSessionButton')));

$('#tokenForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const candidate = $('#tokenInput').value.trim();
  const previousToken = state.token;
  state.token = candidate;
  state.sessionFeedRateLimitedUntil = 0;
  state.sessionFeedReconnectDelay = 2_000;
  $('#tokenError').textContent = '';
  try {
    await refreshSessions();
    sessionStorage.removeItem('codeck-share-token');
    localStorage.setItem('codeck-token', state.token);
    state.openedShareLink = false;
    $('#tokenDialog').close();
    if (state.active && state.sessionByName.has(state.active) && !state.socket) {
      void connect(state.active);
    }
  } catch (error) {
    if (error.message === 'UNAUTHORIZED') state.token = '';
    else state.token = previousToken;
    $('#tokenError').textContent = error.message === 'UNAUTHORIZED' ? '令牌不正确，请检查服务启动日志。' : error.message;
  }
});

document.addEventListener('keydown', (event) => {
  if (handleTerminalKeydown(event)) return;
  if (handleSidebarToggleKeydown(event)) return;
  if (handleQuickSwitchKeydown(event)) return;
}, true);

document.addEventListener('visibilitychange', () => {
  if (document.hidden && voiceInput.abort()) setTerminalVoiceState(false, '语音输入已暂停，草稿仍保留在这里。');
  if (!document.hidden && state.canManage) connectSessionFeed();
});
window.addEventListener('pagehide', () => voiceInput.abort());
window.addEventListener('pageshow', (event) => {
  syncViewportHeight();
  if (!event.persisted) return;
  if (state.canManage) connectSessionFeed();
  if (state.token) refreshSessions().catch(() => {});
});
window.addEventListener('online', () => {
  const el = $('#connectionState');
  if (el.textContent === '网络已断开，等待恢复…') {
    const next = state.socket?.readyState === WebSocket.OPEN ? connectedStateLabel() : '网络已恢复，正在重连…';
    el.textContent = next;
    if (el.dataset) el.dataset.quiet = next === connectedStateLabel() ? 'true' : 'false';
  }
  if (state.canManage) connectSessionFeed();
  if (state.token) refreshSessions().catch(() => {});
});
window.addEventListener('offline', () => {
  const el = $('#connectionState');
  el.textContent = '网络已断开，等待恢复…';
  if (el.dataset) el.dataset.quiet = 'false';
});
window.addEventListener('storage', (event) => {
  if (event.key === null || event.key === TERMINAL_FONT_SIZE_STORAGE_KEY) {
    if (!displayParams.has('fontSize')) {
      const nextFont = loadTerminalFontSize(localStorage);
      if (nextFont !== state.baseFontSize) {
        setTerminalFontSize(nextFont, { persist: false });
      }
    }
    if (event.key === TERMINAL_FONT_SIZE_STORAGE_KEY) return;
  }
  if (event.key === null || event.key === TERMINAL_ZEN_STORAGE_KEY) {
    const nextZen = loadZenMode(localStorage);
    if (nextZen !== state.zenMode) {
      setZenMode(nextZen, { persist: false, fit: true });
    }
    if (event.key === TERMINAL_ZEN_STORAGE_KEY) return;
  }
  if (event.key === null || event.key === SIDEBAR_HIDDEN_STORAGE_KEY) {
    const nextHidden = loadSidebarHidden(localStorage);
    if (nextHidden !== state.sidebarHidden) {
      setSidebarHidden(nextHidden, { persist: false, fit: true, restoreFocus: true });
    }
    if (event.key === SIDEBAR_HIDDEN_STORAGE_KEY) return;
  }
  if (event.key === null || event.key === SESSION_SEARCH_COLLAPSED_STORAGE_KEY) {
    const nextCollapsed = loadSessionSearchCollapsed(localStorage);
    if (nextCollapsed !== state.sessionSearchCollapsed) {
      applySessionSearchCollapsed(nextCollapsed, { persist: false });
    }
    if (event.key === SESSION_SEARCH_COLLAPSED_STORAGE_KEY) return;
  }
  const displayKeys = new Set([
    SESSION_VISIBILITY_STORAGE_KEY,
    SESSION_FOLDER_PREFIXES_STORAGE_KEY,
    SESSION_FOLDER_EXPANSION_STORAGE_KEY,
    SESSION_FOLDER_MINIMIZED_STORAGE_KEY,
    SESSION_MINIMIZED_STORAGE_KEY,
    SESSION_COLLAPSED_DRAWER_OPEN_STORAGE_KEY,
    SESSION_RECENT_INTERACTIONS_STORAGE_KEY,
    SESSION_SECTION_COLLAPSED_STORAGE_KEY,
    SESSION_SECTION_MINIMIZED_STORAGE_KEY,
  ]);
  if (event.key !== null && !displayKeys.has(event.key)) return;
  state.hiddenSessionPrefixes = loadHiddenSessionPrefixes(localStorage);
  state.folderSessionPrefixes = loadSessionFolderPrefixes(localStorage);
  state.expandedSessionFolders = loadExpandedSessionFolders(localStorage);
  state.minimizedSessionFolders = loadMinimizedSessionFolders(localStorage);
  state.minimizedSessions = loadMinimizedSessions(localStorage);
  state.collapsedSessionsDrawerOpen = loadCollapsedSessionsDrawerOpen(localStorage);
  state.recentSessions = loadRecentSessions(localStorage);
  state.sessionsSectionCollapsed = loadSessionsSectionCollapsed(localStorage);
  state.sessionsSectionMinimized = loadSessionsSectionMinimized(localStorage);
  renderSessions();
  if ($('#sessionVisibilityDialog').open) {
    $('#folderSessionPrefixesInput').value = state.folderSessionPrefixes.join('\n');
    $('#hiddenSessionPrefixesInput').value = state.hiddenSessionPrefixes.join('\n');
    updateSessionVisibilitySummary(state.hiddenSessionPrefixes, state.folderSessionPrefixes);
  }
});

$('#quickSwitchButton').addEventListener('click', openQuickSwitcher);

function activateQuickSwitchRow(row) {
  if (!row) return false;
  if (row.dataset.switchSession) {
    $('#switchDialog').close();
    switchToSession(row.dataset.switchSession);
    return true;
  }
  if (row.dataset.switchWs !== undefined) {
    const item = lastQuickSwitchWorkstation[Number(row.dataset.switchWs)];
    if (!item?.open) return false;
    $('#switchDialog').close();
    item.open();
    return true;
  }
  return false;
}

$('#switchList').addEventListener('click', (event) => {
  activateQuickSwitchRow(event.target.closest('.switch-row'));
});

$('#switchSearchInput')?.addEventListener('input', (event) => {
  renderQuickSwitcherList(event.target.value);
});

$('#switchSearchInput')?.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  const rows = [...$('#switchList').querySelectorAll('.switch-row')];
  if (event.key === 'Escape') {
    event.preventDefault();
    $('#switchDialog').close();
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    rows[0]?.focus();
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    rows.at(-1)?.focus();
  } else if (event.key === 'Enter' && rows[0]) {
    event.preventDefault();
    activateQuickSwitchRow(rows[0]);
  }
});

$('#switchList').addEventListener('keydown', (event) => {
  const rows = [...$('#switchList').querySelectorAll('.switch-row')];
  const index = rows.indexOf(document.activeElement);
  if (event.key === 'ArrowUp' && index === 0 && $('#switchSearchInput')) {
    event.preventDefault();
    $('#switchSearchInput').focus();
    return;
  }
  if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey && $('#switchSearchInput')) {
    $('#switchSearchInput').focus();
    return;
  }
  const nextIndex = event.key === 'ArrowDown' ? (index + 1) % rows.length
    : event.key === 'ArrowUp' ? (index - 1 + rows.length) % rows.length : -1;
  if (nextIndex >= 0) {
    event.preventDefault();
    rows[nextIndex]?.focus();
  }
});

$('#sessionList').addEventListener('keydown', (event) => {
  const folder = event.target.closest('.session-folder');
  if (event.target.matches('.session-folder-summary') && event.key === 'ArrowRight' && !folder.open) {
    event.preventDefault();
    folder.open = true;
    return;
  }
  if (event.target.matches('.session-folder-summary') && event.key === 'ArrowLeft' && folder.open) {
    event.preventDefault();
    folder.open = false;
    return;
  }
  const rows = [...$('#sessionList').querySelectorAll('.session-folder-summary, .session-row')]
    .filter((row) => row.matches('.session-folder-summary') || !row.closest('.session-folder:not([open])'));
  const index = rows.indexOf(document.activeElement);
  if (event.key === 'Escape') {
    setMobileSidebarOpen(false);
    focusTerminalInput();
    return;
  }
  const nextIndex = event.key === 'ArrowDown' ? (index + 1) % rows.length
    : event.key === 'ArrowUp' ? (index - 1 + rows.length) % rows.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : -1;
  if (nextIndex >= 0) {
    event.preventDefault();
    rows[nextIndex]?.focus();
  }
});

const TERMINAL_SEARCH_OPTIONS = {
  decorations: {
    matchBackground: '#ff6b3538',
    matchBorder: '#ff6b3566',
    matchOverviewRuler: '#ff6b35',
    activeMatchBackground: '#ff6b35',
    activeMatchBorder: '#ffffffcc',
    activeMatchColorOverviewRuler: '#ff8a61',
  },
};

function syncScrollBottomButton() {
  const button = $('#terminalScrollBottomButton');
  if (button) button.hidden = !state.scrollDepthTracker.isScrolledUp();
}

state.recordTerminalScroll = (lines) => {
  state.scrollDepthTracker.recordScroll(lines);
  syncScrollBottomButton();
};

state.resetTerminalScroll = () => {
  state.scrollDepthTracker.reset();
  syncScrollBottomButton();
};

state.attachTerminalAddons = (terminal) => {
  activateTerminalUnicode11(terminal, globalThis.Unicode11Addon?.Unicode11Addon);
  const SearchCtor = globalThis.SearchAddon?.SearchAddon;
  if (typeof SearchCtor === 'function') {
    try {
      const searchAddon = new SearchCtor();
      terminal.loadAddon(searchAddon);
      state.searchAddon = searchAddon;
      searchAddon.onDidChangeResults?.(({ resultIndex, resultCount }) => {
        const countNode = $('#terminalSearchCount');
        if (!countNode) return;
        const hasQuery = Boolean($('#terminalSearchInput')?.value);
        countNode.textContent = formatSearchMatchCount({ resultIndex, resultCount, hasQuery });
      });
    } catch {
      state.searchAddon = null;
    }
  }
};

function runTerminalSearch(direction = 'next', { incremental = false } = {}) {
  const input = $('#terminalSearchInput');
  const countNode = $('#terminalSearchCount');
  const query = input?.value || '';
  if (!query) {
    state.searchAddon?.clearDecorations?.();
    if (countNode) countNode.textContent = '';
    return false;
  }
  if (!state.searchAddon) return false;
  const found = direction === 'prev'
    ? state.searchAddon.findPrevious(query, { ...TERMINAL_SEARCH_OPTIONS, incremental: false })
    : state.searchAddon.findNext(query, { ...TERMINAL_SEARCH_OPTIONS, incremental });
  if (!found && countNode && !countNode.textContent) {
    countNode.textContent = '0 / 0';
  }
  return found;
}

function openTerminalSearch() {
  const bar = $('#terminalSearchBar');
  const input = $('#terminalSearchInput');
  if (!bar || !input || $('#terminalView').hidden) return;
  bar.hidden = false;
  input.focus({ preventScroll: true });
  input.select();
  if (input.value) runTerminalSearch('next', { incremental: true });
}

function closeTerminalSearch({ restoreFocus = true } = {}) {
  const bar = $('#terminalSearchBar');
  if (!bar || bar.hidden) return;
  bar.hidden = true;
  state.searchAddon?.clearDecorations?.();
  const countNode = $('#terminalSearchCount');
  if (countNode) countNode.textContent = '';
  if (restoreFocus) focusTerminalInput();
}
state.closeTerminalSearch = closeTerminalSearch;

$('#terminalSearchButton')?.addEventListener('click', () => {
  if ($('#terminalSearchBar')?.hidden) openTerminalSearch();
  else closeTerminalSearch();
});
$('#terminalSearchInput')?.addEventListener('input', () => {
  runTerminalSearch('next', { incremental: true });
});
$('#terminalSearchInput')?.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeTerminalSearch();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    runTerminalSearch(event.shiftKey ? 'prev' : 'next', { incremental: false });
  }
});
$('#terminalSearchPrev')?.addEventListener('click', () => runTerminalSearch('prev'));
$('#terminalSearchNext')?.addEventListener('click', () => runTerminalSearch('next'));
$('#terminalSearchClose')?.addEventListener('click', () => closeTerminalSearch());

$('#terminalScrollBottomButton')?.addEventListener('click', () => {
  if (state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify({ type: 'scroll', lines: -500 }));
  }
  state.terminal?.scrollToBottom?.();
  state.resetTerminalScroll();
  focusTerminalInput();
});

function syncFontSizeControls() {
  const size = clampTerminalFontSize(state.baseFontSize);
  const slider = $('#terminalFontSlider');
  const readout = $('#terminalFontValue');
  if (slider) slider.value = String(size);
  if (readout) readout.textContent = `${state.baseFontSize}px`;
  if ($('#terminalFontDec')) $('#terminalFontDec').disabled = size <= TERMINAL_FONT_SIZE_MIN;
  if ($('#terminalFontInc')) $('#terminalFontInc').disabled = size >= TERMINAL_FONT_SIZE_MAX;
  if ($('#terminalFontReset')) $('#terminalFontReset').disabled = state.baseFontSize === TERMINAL_FONT_SIZE_DEFAULT;
}

function setTerminalFontSize(nextSize, { persist = true, announce = false } = {}) {
  const clamped = clampTerminalFontSize(nextSize);
  state.baseFontSize = persist ? saveTerminalFontSize(localStorage, clamped) : clamped;
  syncFontSizeControls();
  if (state.terminal) fitTerminalView();
  if (announce && !$('#terminalView').hidden) setConnectionMessage(`终端字号 ${state.baseFontSize}px`);
}

$('#terminalFontSlider')?.addEventListener('input', (event) => {
  setTerminalFontSize(Number(event.target.value));
});
$('#terminalFontDec')?.addEventListener('click', () => {
  setTerminalFontSize(stepTerminalFontSize(state.baseFontSize, -1), { announce: true });
});
$('#terminalFontInc')?.addEventListener('click', () => {
  setTerminalFontSize(stepTerminalFontSize(state.baseFontSize, 1), { announce: true });
});
$('#terminalFontReset')?.addEventListener('click', () => {
  setTerminalFontSize(TERMINAL_FONT_SIZE_DEFAULT, { announce: true });
});

$('#offlineVpnUrlInput')?.addEventListener('change', (event) => {
  const raw = event.target.value.trim();
  if (!raw) {
    try { localStorage.removeItem(OFFLINE_VPN_URL_STORAGE_KEY); } catch {}
    return;
  }
  const safe = sanitizeOfflineActionUrl(raw);
  if (!safe) {
    event.target.value = '';
    setConnectionMessage('链接格式不受支持，仅允许 https / shortcuts / alivpn 等协议');
    return;
  }
  event.target.value = safe;
  try { localStorage.setItem(OFFLINE_VPN_URL_STORAGE_KEY, safe); } catch {}
});

function syncZenMode({ fit = false } = {}) {
  applyZenMode(document.documentElement, state.zenMode);
  const button = $('#zenModeButton');
  if (button) {
    button.setAttribute('aria-pressed', String(state.zenMode));
    button.textContent = state.zenMode ? '退出专注模式' : '专注模式';
    const label = state.zenMode ? '退出专注模式（Alt+Shift+Z）' : '专注模式（Alt+Shift+Z）';
    button.setAttribute('aria-label', label);
    button.title = label;
  }
  if (state.zenMode) setMobileSidebarOpen(false);
  if (fit) fitTerminalView();
}

function setZenMode(enabled, { persist = true, fit = true } = {}) {
  state.zenMode = persist ? saveZenMode(localStorage, enabled) : Boolean(enabled);
  syncZenMode({ fit });
  if (!$('#terminalView').hidden) focusTerminalInput();
}

$('#zenModeButton')?.addEventListener('click', () => setZenMode(!state.zenMode));
$('#exitZenButton')?.addEventListener('click', () => setZenMode(false));

function handleTerminalKeydown(event) {
  const modalOpen = Boolean(document.querySelector('dialog[open]'));
  if (!modalOpen && isZenToggleShortcut(event)) {
    event.preventDefault();
    event.stopPropagation();
    setZenMode(!state.zenMode);
    return true;
  }
  if (!modalOpen && !$('#terminalView').hidden && isTerminalSearchShortcut(event)) {
    event.preventDefault();
    event.stopPropagation();
    openTerminalSearch();
    return true;
  }
  if (!modalOpen && !$('#terminalView').hidden) {
    const zoom = resolveTerminalZoomShortcut(event);
    if (zoom) {
      event.preventDefault();
      event.stopPropagation();
      if (zoom === 'in') setTerminalFontSize(stepTerminalFontSize(state.baseFontSize, 1), { announce: true });
      else if (zoom === 'out') setTerminalFontSize(stepTerminalFontSize(state.baseFontSize, -1), { announce: true });
      else setTerminalFontSize(TERMINAL_FONT_SIZE_DEFAULT, { announce: true });
      return true;
    }
  }
  return false;
}
state.handleTerminalKeydown = handleTerminalKeydown;

function closeTerminalOverflowMenu({ restoreFocus = false } = {}) {
  const menu = $('#terminalOverflowMenu');
  const button = $('#mobileTerminalMoreButton');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  button?.setAttribute('aria-expanded', 'false');
  if (restoreFocus) button?.focus({ preventScroll: true });
}

$('#sessionProgressToggle')?.addEventListener('click', () => {
  const progressSession = state.sessions.find(item => item.name === state.active);
  const checkpoint = progressSession?.checkpoint;
  const progressKey = `${progressSession?.createdAt}:${checkpoint?.taskId || ''}`;
  const nextPinned = state.progressBannerPinnedKey === progressKey ? '' : progressKey;
  state.progressBannerPinnedKey = nextPinned;
  syncSessionProgressBanner(progressSession);
  if (nextPinned) {
    const details = $('#sessionProgress details');
    if (details) details.open = true;
  }
  if (state.terminal && !$('#terminalView').hidden) requestAnimationFrame(() => fitTerminalView());
});

$('#mobileTerminalMoreButton')?.addEventListener('click', (event) => {
  event.stopPropagation();
  closeRecentDropdown();
  if (matchMedia(MOBILE_SIDEBAR_MEDIA).matches) {
    const dialog = $('#terminalActionsDialog');
    if (!dialog) return;
    for (const action of ['share', 'handoff', 'kill']) {
      const btn = dialog.querySelector(`[data-sheet-action="${action}"]`);
      if (btn) btn.hidden = !state.canManage;
    }
    const zenBtn = dialog.querySelector('[data-sheet-action="zen"]');
    if (zenBtn) zenBtn.textContent = state.zenMode ? '退出专注模式' : '进入专注模式';
    if (!dialog.open) dialog.showModal();
    return;
  }
  const menu = $('#terminalOverflowMenu');
  const button = $('#mobileTerminalMoreButton');
  if (!menu) return;
  const willOpen = menu.hidden;
  menu.hidden = !willOpen;
  button?.setAttribute('aria-expanded', String(willOpen));
});

$('#terminalOverflowMenu')?.addEventListener('click', (event) => {
  const btn = event.target?.closest?.('button');
  if (btn && !btn.disabled) closeTerminalOverflowMenu();
});

document.addEventListener('click', (event) => {
  const menu = $('#terminalOverflowMenu');
  if (!menu || menu.hidden) return;
  if (menu.contains(event.target) || $('#mobileTerminalMoreButton')?.contains(event.target)) return;
  closeTerminalOverflowMenu();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && $('#terminalOverflowMenu') && !$('#terminalOverflowMenu').hidden) {
    event.preventDefault();
    closeTerminalOverflowMenu({ restoreFocus: true });
  }
});

$('#terminalActionsDialog')?.addEventListener('click', (event) => {
  const button = event.target?.closest?.('[data-sheet-action]');
  if (!button) return;
  const action = button.dataset.sheetAction;
  $('#terminalActionsDialog').close();
  if (action === 'search') openTerminalSearch();
  else if (action === 'zen') setZenMode(!state.zenMode);
  else if (action === 'share') $('#shareButton')?.click();
  else if (action === 'handoff') $('#handoffButton')?.click();
  else if (action === 'settings') $('#settingsButton')?.click();
  else if (action === 'kill') $('#killButton')?.click();
});

let lastViewportHeight = 0;
function syncViewportHeight() {
  const { height, top } = resolveViewportGeometry(window.visualViewport, window.innerHeight);
  if (!height) return;
  document.documentElement.style.setProperty('--app-height', `${height}px`);
  document.documentElement.style.setProperty('--app-top', `${top}px`);
  if (height !== lastViewportHeight) {
    lastViewportHeight = height;
    if (state.terminal && !$('#terminalView').hidden) {
      requestAnimationFrame(() => fitTerminalView());
    }
  }
}
syncViewportHeight();
window.visualViewport?.addEventListener('resize', syncViewportHeight);
window.visualViewport?.addEventListener('scroll', syncViewportHeight);
window.addEventListener('resize', syncViewportHeight);

bindMobileDrawerGestures({
  drawer: $('#sidebar'),
  scrim: $('#sidebarScrim'),
  isMobile: () => matchMedia(MOBILE_SIDEBAR_MEDIA).matches && !state.zenMode,
  isOpen: () => $('#sidebar').classList.contains('open'),
  onOpen: () => setMobileSidebarOpen(true),
  onClose: () => setMobileSidebarOpen(false),
  getActivePanel: () => document.querySelector('#workspace .station-panel:not([hidden])'),
  onPanelBack: () => workstation?.close?.(),
});
bindBottomSheetGestures({
  isMobile: () => matchMedia(MOBILE_SIDEBAR_MEDIA).matches,
  nonDismissibleIds: ['tokenDialog'],
});

if ('serviceWorker' in navigator && typeof navigator.serviceWorker?.register === 'function') {
  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
}

syncFontSizeControls();
syncZenMode();
syncScrollBottomButton();
syncSidebarVisibility();
syncSessionVisibilityButton();
if (state.token) refreshSessions().then(() => {
  // 从对话模式切过来时带着会话名; 只认真实存在的那个, 别让 URL 里的任意字符串生效。
  const requested = terminalSessionForReconnect();
  if (requested) return connect(requested);
  if (state.openedShareLink && state.sessions.length === 1) connect(state.sessions[0].name);
}).catch((error) => {
  // A persisted token that the server no longer accepts has to go, or every reload
  // retries it and lands back on this dialog. Other failures — the server being down,
  // say — leave it alone so a working token isn't discarded over a blip.
  if (error.message === 'UNAUTHORIZED') {
    if (!state.openedShareLink || localStorage.getItem('codeck-token') === state.token) localStorage.removeItem('codeck-token');
    sessionStorage.removeItem('codeck-share-token');
    state.token = '';
    workstationOwnerToken = '';
    syncTerminalAccess();
  }
  $('#tokenDialog').showModal();
});
else $('#tokenDialog').showModal();
setInterval(() => {
  if (state.token && Date.now() >= (state.sessionFeedRateLimitedUntil || 0) && (!state.canManage || !state.sessionStreamHealthy)) {
    refreshSessions().catch((error) => {
      if (error?.message === 'UNAUTHORIZED') invalidateAuthToken('访问令牌已失效，请重新输入访问令牌');
    });
  }
}, SESSION_LIST_FALLBACK_MS);
function terminalFontsChanged() {
  state.fontRevision += 1;
  if (!state.terminal) return;
  state.terminal.refresh(0, state.terminal.rows - 1);
  fitTerminalView();
}
document.fonts?.ready.then(terminalFontsChanged);
document.fonts?.addEventListener('loadingdone', terminalFontsChanged);

// Reading a result clears only that exact notice, never a newer question/result.
document.addEventListener('click', event => {
  const row = event.target.closest('[data-session][data-attention]');
  if (!row?.dataset.attention || !state.canManage) return;
  api(`/api/sessions/${encodeURIComponent(row.dataset.session)}/attention/read`, {
    method: 'POST', body: JSON.stringify({ id: row.dataset.attention }),
  }).catch(() => {});
});

bindHistorySearch({ token: () => state.token });

workfilesPanel = bindWorkfiles({ button: document.getElementById('workfilesButton'), token: () => state.token, enabled: () => Boolean(state.token) && state.canManage, getTarget: () => state.sessions.find(item => item.name === state.active) });
workfilesPanel.sync();
alwaysOnPanel = bindAlwaysOnPanel({
  button: document.getElementById('legacyStationButton'),
  token: () => state.token,
  enabled: () => state.canManage,
  activeSession: () => state.active,
});
alwaysOnPanel.sync();

workstation = bindWorkstation({
  host: $('#workspace'), token: () => state.token, enabled: () => state.canManage && workstationOwnerToken === state.token,
  sessions: () => state.sessions,
  active: () => ({ target: workstationTarget(state.sessions.find(session => session.name === state.active)) }),
  openSession: target => connect(target.session), newSession: openNewDialog,
  closeDrawer: () => { setMobileSidebarOpen(false); },
  openLegacy: (tab, opener) => alwaysOnPanel.open(tab, opener),
  onBotsChange: () => renderSessions(),
  onCollapsedChange: () => renderSessions(),
  workspaceTabs,
  onActivateTab: activateWorkspaceTab,
  onCloseTab: closeWorkspaceTabAction,
  onCloseView: () => {
    if (state.active && !workspaceTabs.getTabs().length) workspaceTabs.open(makeSessionTab(state.active));
    renderRecentTopbar();
  },
  getSessionMeta: getSessionTabMeta,
});
workstation.sync();
