import { bindWorkfiles, uploadWorkContext } from './workfiles.js?v=5';
import { renderSessionProgress } from './session-progress.js?v=2';
import { bindHistorySearch } from './history-search.js?v=4';
import { bindAlwaysOnPanel } from './always-on-panel.js?v=8';
import { bindWorkstation, filterQuickSwitchWorkstationItems, sameWorkstationTarget, workstationTarget } from './workstation.js?v=67';
import {
  DEFAULT_WORKSPACE_TABS_LIMIT,
  createWorkspaceTabStore,
  makeSessionTab,
  renderWorkspaceDropdownMenu,
  renderWorkspaceTabStrip,
  workspaceTabsSignature,
} from './workspace-tabs.js?v=2';
import { turnStatusLabel, executionLabel, checkpointLabel } from './execution-status.js?v=3';
import { filterSessionNames } from './session-search.js?v=1';
import { filterQuickSwitchSessions } from './terminal-ux.js?v=2';
import { CONTINUE_PROMPT } from './continue-prompt.js?v=3';
import { bindTerminalHeartbeat } from './terminal-heartbeat.js?v=3';
import { clipboardFiles } from './clipboard-files.js?v=1';
import { createRemoteImages } from './remote-images.js?v=3';
import { renderReplyMarkdown } from './remote-markdown.js?v=5';
import {
  agentActivityText,
  applyAcceptedUserMessage,
  applyAgentEvent,
  applyTmuxSnapshot,
  checkpointTerminalActivity,
  effectiveTurnStatus,
  findTmuxThreadTarget,
  findTmuxThreadReplacement,
  isUserMessageDeliveryReceived,
  latestRunningTurn,
  normalizeAgentThread,
  normalizeInteractionQuestions,
  reconcileAgentThreadRefresh,
  sessionDeliveryReceipts,
  shouldRefreshTmuxThread,
  shouldShowTerminalActivity,
  tmuxSessionsToThreads,
  threadExecutionState,
  turnErrorText,
  userMessageDeliveryBaseline,
  userMessageText,
} from './agent-model.js?v=63';
import { reconcileChildOrder } from './keyed-children.js?v=1';
import { remoteThreadRenderFields, sessionsRenderSignature } from './session-render.js?v=3';
import { composerControlState, composerSubmitAction, createComposerRequestGate, draftAfterSuccessfulSend, sessionStatusAfterSend } from './remote-composer.js?v=7';
import { attachmentMessage, validateAttachmentSelection } from './remote-attachments.js?v=2';
import { deliveryAttemptKey, prepareDeliveryAttempt, shouldKeepDeliveryAttempt, dismissedDeliveryIds, rememberDismissedDeliveries, withoutDismissedDeliveries } from './remote-delivery.js?v=6';
import { agentOutputText, visibleOutput, writeAgentOutputToClipboard } from './remote-copy.js?v=6';
import { currentCommandOutput, setCommandOutput, normalizeSessionCommandOutput, parseModelCommandOutput, parseSkillsCommandOutput } from './remote-command-output.js?v=7';
import {
  captureTranscriptAnchor,
  createTranscriptFollowController,
  restoreTranscriptAnchor,
  transcriptNearLatest,
  transcriptNeedsLatestButton,
} from './remote-scroll.js?v=3';
import { resolveViewportGeometry } from './remote-viewport.js?v=1';
import { bindMobileDrawerGestures, bindBottomSheetGestures } from './mobile-gestures.js?v=3';
import { sanitizeOfflineActionUrl } from './sw-policy.js?v=2';
import { createSpeechInput, mergeSpeechDraft } from './remote-speech.js?v=8';
import { chooseStopScope } from './session-stop.js?v=1';
import { autonomyDisplayText, AUTONOMY_PROGRESS_PROMPT, AUTONOMY_PLANNING_PROMPT } from './remote-autonomy.js?v=30';
import { applySnapshotPatch } from './snapshot-patch.js?v=2';
import { acceptStreamCursor, acceptStreamFrame, matchesThreadStreamTarget } from './stream-state.js?v=3';
import {
  completeSlashCommand,
  slashCommandKeyAction,
  slashCommandMenuAvailable,
  slashCommandSuggestions,
} from './slash-commands.js?v=2';
import {
  createRemoteSessionPayload,
  findCreatedRemoteSession,
  nextThreadAfterClose,
  suggestedRemoteSessionName,
} from './remote-session.js?v=4';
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
  PROVIDERS,
  SHELL_PROVIDER,
  formatHandoffStatusMessage,
  formatRelativeTime,
  normalizeHandoffRequest,
  providerDetails as sharedProviderDetails,
  websocketProtocolToken,
} from './session-client-core.js?v=3';

const $ = (selector) => document.querySelector(selector);
const SESSION_LIST_FALLBACK_MS = 30_000;
const MOBILE_DRAWER_MEDIA = '(max-width: 760px), (max-width: 980px) and (orientation: landscape)';
const mobileDrawerMedia = globalThis.matchMedia?.(MOBILE_DRAWER_MEDIA) || null;
const isMobileDrawerViewport = () => Boolean(mobileDrawerMedia?.matches);
const THREAD_REFRESH_FALLBACK_MS = 10_000;
const THREAD_COMPLETION_REFRESH_MS = 10_000;
const THREAD_COMPLETION_REFRESH_TICK_MS = 1_000;
const THREAD_VIEW_CACHE_LIMIT = 6;
const SUBMISSION_UNCONFIRMED_MESSAGE = '提交未确认，草稿已保留，可再次发送。';
const PROGRESS_PROMPT = AUTONOMY_PROGRESS_PROMPT;
let viewportFrame = 0;
let transcriptScrollFrame = 0;
let transcriptScrollRevision = 0;
const transcriptFollow = createTranscriptFollowController();
let transcriptTouchLastY = null;

function setTranscriptScrollTop(transcript, nextTop) {
  if (!transcript) return;
  transcript.scrollTop = nextTop;
  transcriptFollow.onProgrammaticScroll(transcript);
}

let workfilesPanel;
let alwaysOnPanel;
let workstation;
let workstationOwnerToken = '';

const state = {
  loadingEarlier: false,
  historyGeneration: 0,
  token: localStorage.getItem('codeck-token') || '',
  replyFormat: localStorage.getItem('codeck-remote-reply-format') === 'source' ? 'source' : 'formatted',
  theme: document.documentElement.dataset.themePref || document.documentElement.dataset.theme || 'dark',
  provider: localStorage.getItem('codeck-remote-provider') || 'codex',
  providers: Object.keys(PROVIDERS),
  providerCapabilities: new Map(),
  protocolEpoch: '',
  streamVersion: 1,
  commandReceiptTtlMs: 10 * 60_000,
  sessionStreamCursor: null,
  sessionStreamSnapshot: null,
  sessionStreamResyncing: false,
  sessionStreamHealthy: false,
  threadStreamCursor: null,
  threadStreamSnapshot: null,
  threadStreamKey: '',
  threadStreamResyncing: false,
  threadStreamHealthy: false,
  threadViewCache: new Map(),
  threadScrollMemory: new Map(),
  pendingScrollRestore: null,
  socket: null,
  socketGeneration: 0,
  reconnectTimer: null,
  reconnectDelay: 1_000,
  authRateLimitedUntil: 0,
  requests: new Map(),
  nextRequestId: 1,
  connected: false,
  defaultCwd: '',
  cwd: localStorage.getItem('codeck-remote-cwd') || '',
  hostname: '',
  threads: [],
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
  activeThreadId: null,
  thread: null,
  approvals: new Map(),
  interactions: new Map(),
  renderFrame: 0,
  forceScroll: false,
  liveMessage: '',
  sessionSnapshot: null,
  threadLoad: null,
  threadListGeneration: 0,
  threadRefresh: null,
  threadRefreshUntil: 0,
  threadCompletionRefreshUntil: 0,
  threadHandoff: null,
  threadOpening: null,
  slashCommandIndex: 0,
  slashCommandDismissedValue: null,
  attachments: [],
  attachmentDragDepth: 0,
  sessionCreationPending: false,
  sessionClosePending: false,
  sessionCloseTarget: null,
  pendingDeliveries: new Map(),
  dismissedNativeQuestion: '',
  scopedSessionStop: false,
};
const composerRequestGate = createComposerRequestGate(() => renderComposerState());
let speechBaseDraft = '';
let speechHadResult = false;

function setSpeechInputState(active, message = '') {
  const button = $('#voiceInputButton');
  button.classList.toggle('listening', active);
  button.setAttribute('aria-pressed', String(active));
  const label = active ? '停止语音输入' : '开始语音输入';
  button.setAttribute('aria-label', label);
  button.title = label;
  $('#speechInputStatus').textContent = message;
}

const speechInput = createSpeechInput({
  scope: window,
  lang: document.documentElement.lang || navigator.language || 'zh-CN',
  onListeningChange: (listening) => {
    setSpeechInputState(listening, listening
      ? '正在听写，再点一次麦克风停止。'
      : speechHadResult ? '语音已写入草稿。' : '语音输入已结束。');
  },
  onTranscript: ({ transcript }) => {
    const input = $('#composerInput');
    input.value = mergeSpeechDraft(speechBaseDraft, transcript);
    speechHadResult = Boolean(transcript);
    state.slashCommandIndex = 0;
    state.slashCommandDismissedValue = null;
    resizeComposer();
  },
  onError: (message) => {
    setSpeechInputState(false, message);
    setLiveMessage(message);
  },
});
if (!speechInput.supported) document.documentElement.classList.remove('speech-input');

if (!PROVIDERS[state.provider]) state.provider = 'codex';

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function providerDetails(provider = state.provider) {
  return sharedProviderDetails(provider);
}

function providerSupports(capability, provider = state.provider) {
  if (provider === 'shell') return capability === 'attachments' || capability === 'directTmuxInput';
  return state.providerCapabilities.get(provider)?.[capability] !== false;
}

function preferredAgentProvider() {
  const saved = localStorage.getItem('codeck-remote-provider');
  if (state.providers.includes(state.provider)) return state.provider;
  if (state.providers.includes(saved)) return saved;
  return state.providers[0] || Object.keys(PROVIDERS)[0];
}

function preferredNewSessionProvider() {
  const saved = localStorage.getItem('codeck-remote-provider');
  return state.providers.includes(saved) ? saved : preferredAgentProvider();
}

const REMOTE_THEME_PAIRS = {
  'pair-flexoki': { light: 'flexoki-light', dark: 'flexoki-dark' },
  'pair-minimal': { light: 'alabaster-light', dark: 'vesper' },
  'pair-oriental': { light: 'zenbones-light', dark: 'kanagawa-dragon' },
  'pair-rose-pine': { light: 'rose-pine-dawn', dark: 'rose-pine-moon' },
  'pair-melange': { light: 'melange-light', dark: 'melange-dark' },
  'pair-classic': { light: 'selenized-light', dark: 'everforest-dark' },
};
const REMOTE_THEME_COLORS = {
  dark: '#151517',
  light: '#ffffff',
  github: '#0d1117',
  xcode: '#1f1f24',
  'gruvbox-material': '#282828',
  'catppuccin-latte': '#eff1f5',
  'catppuccin-frappe': '#303446',
  'catppuccin-macchiato': '#24273a',
  'catppuccin-mocha': '#1e1e2e',
  'kanagawa-dragon': '#181616',
  vesper: '#101010',
  'flexoki-dark': '#100f0f',
  'rose-pine-moon': '#232136',
  'melange-dark': '#292522',
  'everforest-dark': '#2d353b',
  'alabaster-light': '#f7f7f7',
  'flexoki-light': '#fffcf0',
  'rose-pine-dawn': '#faf4ed',
  'zenbones-light': '#f0edec',
  'melange-light': '#f1f1f1',
  'selenized-light': '#fbf3db',
};
const REMOTE_LIGHT_THEMES = new Set([
  'light',
  'catppuccin-latte',
  'alabaster-light',
  'flexoki-light',
  'rose-pine-dawn',
  'zenbones-light',
  'melange-light',
  'selenized-light',
]);
const remoteColorSchemeMedia = typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null;

function toTerminalThemePref(pref) {
  if (pref === 'dark') return 'classic';
  if (pref === 'light') return 'mac';
  return pref;
}
function fromTerminalThemePref(pref) {
  if (pref === 'classic') return 'dark';
  if (pref === 'mac') return 'light';
  return pref;
}

function applyTheme(theme, { persist = false } = {}) {
  const isPair = Object.prototype.hasOwnProperty.call(REMOTE_THEME_PAIRS, theme);
  const pref = (isPair || Object.prototype.hasOwnProperty.call(REMOTE_THEME_COLORS, theme)) ? theme : 'dark';
  const prefersDark = remoteColorSchemeMedia ? Boolean(remoteColorSchemeMedia.matches) : true;
  const resolved = isPair ? (prefersDark ? REMOTE_THEME_PAIRS[pref].dark : REMOTE_THEME_PAIRS[pref].light) : pref;
  state.theme = pref;
  document.documentElement.dataset.themePref = pref;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themeMode = REMOTE_LIGHT_THEMES.has(resolved) ? 'light' : 'dark';
  if (resolved !== 'dark' && resolved !== 'light') document.documentElement.dataset.themePalette = 'custom';
  else delete document.documentElement.dataset.themePalette;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = REMOTE_THEME_COLORS[resolved] || '#151517';
  const select = $('#settingsTheme');
  if (select) select.value = pref;
  if (persist) {
    try {
      localStorage.setItem('codeck-remote-theme', pref);
      localStorage.setItem('codeck-terminal-theme', toTerminalThemePref(pref));
    } catch {}
  }
}
if (remoteColorSchemeMedia && typeof remoteColorSchemeMedia.addEventListener === 'function') {
  remoteColorSchemeMedia.addEventListener('change', () => {
    if (Object.prototype.hasOwnProperty.call(REMOTE_THEME_PAIRS, state.theme)) applyTheme(state.theme);
  });
}

function syncReconnectStrip(status, message) {
  const strip = $('#connectionBanner');
  const textEl = $('#connectionBannerText');
  if (!strip || !textEl) return;
  if (status === 'online') {
    state.hasConnectedOnce = true;
    strip.hidden = true;
    strip.classList.remove('problem');
    return;
  }
  const offline = navigator.onLine === false;
  if (!state.hasConnectedOnce && !offline) {
    strip.hidden = true;
    return;
  }
  strip.hidden = false;
  strip.classList.toggle('problem', status === 'problem' || offline);
  const dot = strip.querySelector('.connection-dot');
  if (dot) dot.className = `connection-dot ${status === 'problem' || offline ? 'problem' : 'busy'}`;
  textEl.textContent = offline ? '网络已断开，等待恢复后自动重连…' : (message || '正在重新连接服务器…');
}

function setConnectionStatus(status, message) {
  state.connected = status === 'online';
  const dot = $('#drawerConnectionDot');
  dot.className = `connection-dot ${status === 'online' ? 'online' : status === 'problem' ? 'problem' : 'busy'}`;
  $('#drawerConnectionText').textContent = message;
  syncReconnectStrip(status, message);
  renderComposerState();
}

function setLiveMessage(message) {
  state.liveMessage = message || '';
  $('#liveStatus').textContent = state.liveMessage;
}

function streamTargetKey({ provider, threadId, tmuxSession = '' } = {}) {
  return provider && threadId ? `${provider}:${threadId}:${tmuxSession || ''}` : '';
}

const THREAD_SCROLL_MEMORY_LIMIT = 24;

function saveCurrentThreadScroll() {
  const key = streamTargetKey({
    provider: state.thread?.provider,
    threadId: state.thread?.id,
    tmuxSession: state.thread?.tmux?.name || '',
  });
  if (!key || !(state.thread?.turns?.length > 0)) return;
  if (state.pendingScrollRestore?.key === key) return;
  const transcript = $('#transcript');
  const turnContainer = $('#turns');
  if (!transcript || !turnContainer || turnContainer._codeckThreadKey !== key) return;
  const followBottom = transcriptFollow.shouldFollow(transcript);
  const anchor = !followBottom ? captureTranscriptAnchor(transcript, turnContainer) : null;
  state.threadScrollMemory.delete(key);
  state.threadScrollMemory.set(key, {
    followBottom,
    scrollTop: transcript.scrollTop,
    anchor: anchor ? { turnId: anchor.turnId, top: anchor.top, scrollHeight: anchor.scrollHeight } : null,
  });
  while (state.threadScrollMemory.size > THREAD_SCROLL_MEMORY_LIMIT) {
    state.threadScrollMemory.delete(state.threadScrollMemory.keys().next().value);
  }
}

function cacheCurrentThreadView() {
  if (typeof saveCurrentThreadScroll === 'function') saveCurrentThreadScroll();
  const key = streamTargetKey({
    provider: state.thread?.provider,
    threadId: state.thread?.id,
    tmuxSession: state.thread?.tmux?.name || '',
  });
  if (!key || key !== state.threadStreamKey || !state.threadStreamSnapshot) return;
  state.threadViewCache.delete(key);
  state.threadViewCache.set(key, {
    thread: state.thread,
    cursor: state.threadStreamCursor,
    snapshot: state.threadStreamSnapshot,
  });
  while (state.threadViewCache.size > THREAD_VIEW_CACHE_LIMIT) {
    state.threadViewCache.delete(state.threadViewCache.keys().next().value);
  }
}

function resetThreadStream(target = null) {
  const nextKey = streamTargetKey(target || {});
  if (!nextKey || nextKey !== state.threadStreamKey) {
    cacheCurrentThreadView();
    const cached = nextKey ? state.threadViewCache.get(nextKey) : null;
    if (cached) {
      state.threadViewCache.delete(nextKey);
      state.threadViewCache.set(nextKey, cached);
    }
    state.threadStreamCursor = cached?.cursor || null;
    state.threadStreamSnapshot = cached?.snapshot || null;
    state.threadStreamKey = nextKey;
  }
  state.threadStreamResyncing = false;
  state.threadStreamHealthy = false;
  state.threadCompletionRefreshUntil = 0;
}

function resumableThreadCursor(target) {
  return state.streamVersion === 2
    && state.threadStreamSnapshot
    && state.threadStreamKey === streamTargetKey(target)
    ? state.threadStreamCursor
    : null;
}

function rememberOpenedThread(target, thread) {
  state.threadStreamKey = streamTargetKey(target);
  state.threadStreamCursor = null;
  state.threadStreamSnapshot = thread || null;
  state.threadStreamResyncing = false;
}

function applyRefreshedThread(provider, thread) {
  const current = state.thread;
  const refreshed = normalizeAgentThread(provider, thread);
  const reconciled = reconcileAgentThreadRefresh(current, refreshed);
  if (reconciled === current) return false;
  const paneOnly = current
    && reconciled.turns === current.turns
    && !reconciled.dismissedDeliveryIds?.some(id => !current.dismissedDeliveryIds?.includes(id))
    && reconciled.liveOutput !== current.liveOutput
    && ['id', 'provider', 'name', 'preview', 'cwd', 'readOnly', 'status', 'truncated', 'oldestTurnId']
      .every((key) => reconciled[key] === current[key]);
  state.thread = reconciled;
  const historyNotice = refreshed.historyError || (refreshed.historyLoading ? '正在后台读取对话记录…' : '');
  const previousNotice = current?.historyError || (current?.historyLoading ? '正在后台读取对话记录…' : '');
  if (historyNotice && historyNotice !== previousNotice) setLiveMessage(historyNotice);
  else if (previousNotice && !historyNotice && state.liveMessage === previousNotice) setLiveMessage('');
  settleConfirmedDeliveries();
  if (paneOnly) updateTerminalActivity();
  else scheduleThreadRender(false);
  return true;
}

function settleConfirmedDeliveries() {
  let clearedDraft = false;
  const dismissed = state.thread?.dismissedDeliveryIds || [];
  if (dismissed.length) {
    rememberDismissedDeliveries(localStorage, state.thread, dismissed);
    state.thread = withoutDismissedDeliveries(state.thread, dismissed);
  }
  for (const [key, attempt] of state.pendingDeliveries) {
    if (attempt.provider === state.provider && attempt.threadId === state.thread?.id
      && dismissed.includes(attempt.commandId)) { state.pendingDeliveries.delete(key); continue; }
    if ((composerRequestGate.pending && !attempt.blocked)
      || attempt.provider !== state.provider || attempt.threadId !== state.thread?.id
      || (attempt.tmuxSession || '') !== (state.thread?.tmux?.name || '')
      || (!attempt.submissionAcknowledged && !isUserMessageDeliveryReceived(state.thread, attempt))) continue;
    state.pendingDeliveries.delete(key);
    if (state.liveMessage === SUBMISSION_UNCONFIRMED_MESSAGE
      || (attempt.errorMessage && state.liveMessage === attempt.errorMessage)) setLiveMessage('');
    if (!attempt.preserveComposer) {
      clearAttachments(state.attachments.filter(attachment => attempt.attachmentIds?.includes(attachment.id)));
      const input = $('#composerInput');
      if (typeof attempt.draft === 'string' && input.value === attempt.draft) {
        input.value = '';
        clearedDraft = true;
        resizeComposer();
      }
    }
  }
  return clearedDraft;
}

function releaseThreadStream() {
  resetThreadStream();
  if (state.connected && state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify({ type: 'unsubscribeThread' }));
  }
}

function messageTargetsCurrentThread(message) {
  if (message.provider !== state.provider || message.params?.threadId !== state.thread?.id) return false;
  return message.tmuxSession == null || (message.tmuxSession || '') === (state.thread?.tmux?.name || '');
}

function attachmentSize(size) {
  const bytes = Number(size || 0);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function attachmentBadge(file) {
  if (file.type?.startsWith('image/')) return 'IMG';
  const extension = file.name?.split('.').at(-1);
  return extension && extension !== file.name ? extension.slice(0, 4).toUpperCase() : 'FILE';
}

function attachmentStatus(attachment) {
  if (attachment.status === 'uploading') return '正在上传…';
  if (attachment.status === 'uploaded') return `${attachmentSize(attachment.file.size)} · 已上传`;
  if (attachment.status === 'error') return '上传失败，发送时重试';
  return `${attachmentSize(attachment.file.size)} · 待上传`;
}

function renderAttachments() {
  const tray = $('#attachmentTray');
  if (!tray) return;
  const disabled = composerRequestGate.pending || Boolean(state.threadOpening);
  const items = state.attachments.map((attachment) => {
    const item = element('div', `attachment-item${attachment.status === 'error' ? ' error' : ''}`);
    const preview = element('span', 'attachment-preview', attachmentBadge(attachment.file));
    if (attachment.previewUrl) {
      const image = document.createElement('img');
      image.src = attachment.previewUrl;
      image.alt = '';
      image.width = 44;
      image.height = 44;
      image.addEventListener('error', () => preview.replaceChildren(document.createTextNode('IMG')));
      preview.replaceChildren(image);
    }
    const copy = element('span', 'attachment-copy');
    copy.append(
      element('strong', '', attachment.file.name || '未命名文件'),
      element('small', '', attachmentStatus(attachment)),
    );
    const remove = element('button', 'attachment-remove', '×');
    remove.type = 'button';
    remove.disabled = disabled || attachment.status === 'uploading';
    remove.setAttribute('aria-label', `移除附件 ${attachment.file.name || '未命名文件'}`);
    remove.addEventListener('click', () => removeAttachment(attachment.id));
    item.append(preview, copy, remove);
    return item;
  });
  tray.replaceChildren(...items);
  tray.hidden = !items.length;
}

function removeAttachment(id) {
  const attachment = state.attachments.find((candidate) => candidate.id === id);
  if (!attachment || attachment.status === 'uploading' || composerRequestGate.pending) return;
  if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
  state.attachments = state.attachments.filter((candidate) => candidate.id !== id);
  renderAttachments();
  renderComposerState();
}

function clearAttachments(attachments) {
  const sentIds = new Set(attachments.map((attachment) => attachment.id));
  for (const attachment of state.attachments) {
    if (sentIds.has(attachment.id) && attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
  }
  state.attachments = state.attachments.filter((attachment) => !sentIds.has(attachment.id));
  renderAttachments();
}

function addAttachmentFiles(files) {
  if (!providerSupports('attachments')) {
    setLiveMessage(`${providerDetails().name} 当前不支持附件。`);
    return;
  }
  const { accepted, rejected } = validateAttachmentSelection(files, state.attachments.length);
  for (const file of accepted) {
    state.attachments.push({
      id: crypto.randomUUID(),
      file,
      previewUrl: file.type?.startsWith('image/') ? URL.createObjectURL(file) : '',
      status: 'pending',
      path: '',
      error: '',
    });
  }
  renderAttachments();
  renderComposerState();
  if (rejected.length) setLiveMessage([...new Set(rejected.map((item) => item.message))].join('；'));
  else if (accepted.length && state.provider === 'shell') setLiveMessage('附件已就绪，请输入要执行的 Shell 命令。');
  else if (accepted.length) setLiveMessage(`已添加 ${accepted.length} 个附件`);
}

async function uploadAttachment(attachment) {
  if (attachment.path) return attachment.path;
  attachment.status = 'uploading';
  attachment.error = '';
  renderAttachments();
  const params = new URLSearchParams({
    name: `${Date.now()}-${attachment.id.slice(0, 8)}-${attachment.file.name || 'attachment'}`,
    relativePath: 'remote',
    workTitle: attachment.file.name || '附件',
  });
  uploadWorkContext(params, currentWorkfilesTarget());
  try {
    const response = await fetch(`/api/uploads/files?${params}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        Authorization: `Bearer ${state.token}`,
      },
      body: attachment.file,
    });
    if (response.status === 401) throw new Error('访问令牌已失效');
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || `上传失败 (${response.status})`);
    }
    const result = await response.json();
    if (!result.path) throw new Error('服务器没有返回附件路径');
    attachment.path = result.path;
    attachment.status = 'uploaded';
    renderAttachments();
    return result.path;
  } catch (error) {
    attachment.status = 'error';
    attachment.error = error.message;
    renderAttachments();
    throw error;
  }
}

async function uploadAttachments(attachments) {
  const outcomes = await Promise.allSettled(attachments.map(uploadAttachment));
  const failure = outcomes.find((outcome) => outcome.status === 'rejected');
  if (failure) throw failure.reason;
  return outcomes.map((outcome) => outcome.value);
}

async function validateOwnerToken(token) {
  const response = await fetch('/api/sessions', { headers: { Authorization: `Bearer ${token}` } });
  if (response.status === 401) throw new Error('令牌不正确，请检查 Codeck 启动日志。');
  if (!response.ok) throw new Error(`无法连接 Codeck（${response.status}）`);
  const data = await response.json();
  if (data.capabilities?.canManage === false) throw new Error('远程 Agent 需要 owner 令牌，分享令牌只有终端只读权限。');
  workstationOwnerToken = token;
  workstation?.sync();
  return data;
}

async function requestSessionCreation(payload) {
  const response = await fetch('/api/sessions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${state.token}`,
    },
    body: JSON.stringify(payload),
  });
  if (response.status === 401) throw new Error('访问令牌已失效');
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `创建会话失败 (${response.status})`);
  }
  return response.json();
}

async function requestSessionClose(name) {
  const response = await fetch(`/api/sessions/${encodeURIComponent(name)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${state.token}` },
  });
  if (response.status === 401) throw new Error('访问令牌已失效');
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `关闭会话失败 (${response.status})`);
  }
}

function rejectPendingRequests(message) {
  for (const request of state.requests.values()) {
    clearTimeout(request.timeout);
    request.reject(new Error(message));
  }
  state.requests.clear();
}

function subscribeSessionStream(socket, cursor = state.sessionStreamCursor) {
  if (state.streamVersion !== 2 || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({
    type: 'subscribeSessions',
    cursor: state.sessionStreamSnapshot ? cursor : null,
  }));
}

function resyncSessionStream() {
  const socket = state.socket;
  if (state.sessionStreamResyncing || state.streamVersion !== 2
    || socket?.readyState !== WebSocket.OPEN) return;
  state.sessionStreamResyncing = true;
  state.sessionStreamHealthy = false;
  subscribeSessionStream(socket, null);
}

function queueSessionStreamSnapshot(snapshot, cursor) {
  state.sessionStreamSnapshot = snapshot;
  state.sessionStreamCursor = cursor;
  state.sessionStreamResyncing = false;
  state.sessionStreamHealthy = true;
  state.sessionSnapshot = snapshot;
  loadThreads({ quiet: true }).catch((error) => setLiveMessage(error.message));
}

function resyncThreadStream(target) {
  if (state.threadStreamResyncing || state.streamVersion !== 2
    || state.socket?.readyState !== WebSocket.OPEN) return;
  state.threadStreamResyncing = true;
  state.threadStreamHealthy = false;
  state.socket.send(JSON.stringify({
    type: 'resyncThread',
    provider: target.provider,
    threadId: target.threadId,
    tmuxSession: target.tmuxSession || '',
  }));
}

function rateLimitRetryDelayMs(response, fallbackMs = 60_000) {
  const raw = Number(response?.headers?.get?.('retry-after'));
  const seconds = Number.isFinite(raw) && raw > 0 ? raw : fallbackMs / 1_000;
  return Math.max(5_000, Math.min(300_000, Math.ceil(seconds * 1_000)));
}

function invalidateAuthToken(message = '访问令牌已失效，请重新输入访问令牌') {
  try { localStorage.removeItem('codeck-token'); } catch {}
  state.token = '';
  workstationOwnerToken = '';
  state.sessionSnapshot = null;
  state.connected = false;
  state.sessionStreamResyncing = false;
  state.threadStreamResyncing = false;
  state.sessionStreamHealthy = false;
  state.threadStreamHealthy = false;
  state.socketGeneration += 1;
  state.cancelHeartbeat?.();
  state.cancelHeartbeat = null;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  state.reconnectDelay = 1_000;
  state.authRateLimitedUntil = 0;
  const socket = state.socket;
  state.socket = null;
  socket?.close();
  rejectPendingRequests(message || '已退出当前访问令牌');
  workstation?.sync();
  alwaysOnPanel?.sync();
  workfilesPanel?.sync();
  if (message) setConnectionStatus('problem', message);
  $('#tokenError').textContent = message;
  if (!$('#tokenDialog').open) $('#tokenDialog').showModal();
}

function connectSocket() {
  if (!state.token) return;
  if (Date.now() < (state.authRateLimitedUntil || 0)) {
    scheduleReconnect(state.authRateLimitedUntil - Date.now());
    return;
  }
  state.cancelHeartbeat?.();
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  const generation = ++state.socketGeneration;
  const probedToken = state.token;
  let opened = false;
  state.socket?.close();
  rejectPendingRequests('连接已重置');
  setConnectionStatus('busy', '正在连接');
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${protocol}//${location.host}/agent?streamVersion=2`, `codeck.${websocketProtocolToken(state.token)}`);
  state.socket = socket;
  state.cancelHeartbeat = bindTerminalHeartbeat(socket, () => {
    if (generation !== state.socketGeneration || state.socket !== socket) return;
    // Rebind subscriptions only; never retry an uncertain user submission.
    connectSocket();
  }, { textFrames: true });

  socket.addEventListener('open', () => {
    if (generation !== state.socketGeneration) return;
    opened = true;
    state.reconnectDelay = 1_000;
    state.authRateLimitedUntil = 0;
  });
  socket.addEventListener('message', (event) => {
    if (generation !== state.socketGeneration) return;
    let message;
    try { message = JSON.parse(event.data); }
    catch { return; }
    if (message.type === 'pong') return;
    handleSocketMessage(message);
  });
  socket.addEventListener('close', () => {
    if (generation !== state.socketGeneration) return;
    state.socket = null;
    state.sessionStreamResyncing = false;
    state.threadStreamResyncing = false;
    state.sessionStreamHealthy = false;
    state.threadStreamHealthy = false;
    rejectPendingRequests('Agent 连接已断开');
    setConnectionStatus('problem', '连接已断开');
    if (!opened && state.token && state.token === probedToken) {
      void (async () => {
        try {
          const probe = await fetch('/api/health', {
            headers: { Authorization: `Bearer ${probedToken}` },
            cache: 'no-store',
          });
          if (generation !== state.socketGeneration || state.token !== probedToken) return;
          if (probe.status === 401 || probe.status === 403) {
            invalidateAuthToken('访问令牌已失效，请重新输入访问令牌');
            return;
          }
          if (probe.status === 429) {
            const delayMs = rateLimitRetryDelayMs(probe);
            state.authRateLimitedUntil = Date.now() + delayMs;
            setConnectionStatus('problem', '认证失败次数过多，请稍后再试');
            scheduleReconnect(delayMs);
            return;
          }
        } catch {
          // Transient network/offline failure — fall through to backed-off reconnect.
        }
        if (generation === state.socketGeneration && state.token === probedToken) {
          scheduleReconnect();
        }
      })();
      return;
    }
    scheduleReconnect();
  });
  socket.addEventListener('error', () => {
    if (generation === state.socketGeneration) setConnectionStatus('problem', '连接失败');
  });
}

function scheduleReconnect(delayOverride = null) {
  if (!state.token || state.reconnectTimer || document.visibilityState === 'hidden') return;
  const remainingRateLimit = Math.max(0, (state.authRateLimitedUntil || 0) - Date.now());
  const delay = delayOverride != null
    ? Math.max(delayOverride, remainingRateLimit)
    : Math.max(state.reconnectDelay, remainingRateLimit);
  if (delayOverride == null && remainingRateLimit === 0) {
    state.reconnectDelay = Math.min(15_000, state.reconnectDelay * 1.8);
  }
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    connectSocket();
  }, delay);
}

function markRestartedDeliveries() {
  if (state.provider === 'shell' || !state.thread) return;
  state.thread = { ...state.thread, turns: (state.thread.turns || []).map(turn => ({
    ...turn, items: (turn.items || []).map(item => item.delivery && item.delivery.status !== 'received'
      ? { ...item, delivery: { ...item.delivery, status: 'unknown' } } : item),
  })) };
}

async function handleReady(message) {
  const shellActive = state.provider === 'shell' && Boolean(state.thread?.tmux?.name);
  const nextEpoch = typeof message.protocol?.epoch === 'string' ? message.protocol.epoch : '';
  if (nextEpoch !== state.protocolEpoch) {
    if (state.protocolEpoch) markRestartedDeliveries();
    state.sessionStreamCursor = null;
    state.sessionStreamSnapshot = null;
    resetThreadStream();
    state.threadViewCache.clear();
    for (const [key, delivery] of state.pendingDeliveries) {
      if (delivery.serverEpoch !== nextEpoch) {
        state.pendingDeliveries.set(key, { ...delivery, blocked: true, blockReason: 'serverRestart' });
      }
    }
  }
  state.protocolEpoch = nextEpoch;
  state.scopedSessionStop = message.scopedSessionStop === true;
  state.streamVersion = message.protocol?.version === 2 ? 2 : 1;
  if (Number.isFinite(message.protocol?.commandReceiptTtlMs) && message.protocol.commandReceiptTtlMs > 0) {
    state.commandReceiptTtlMs = message.protocol.commandReceiptTtlMs;
  }
  state.sessionStreamHealthy = false;
  state.providers = (message.providers || []).map((provider) => provider.id).filter((provider) => PROVIDERS[provider]);
  state.providerCapabilities = new Map((message.providers || []).map((provider) => (
    [provider.id, provider.capabilities || {}]
  )));
  if (!state.providers.length) state.providers = Object.keys(PROVIDERS).filter(provider => provider !== 'agy');
  if (!shellActive && !state.providers.includes(state.provider)) state.provider = state.providers[0];
  state.defaultCwd = message.defaultCwd || state.defaultCwd || '/';
  if (!state.cwd) state.cwd = state.defaultCwd;
  state.hostname = message.hostname || location.hostname;
  state.approvals.clear();
  state.interactions.clear();
  state.reconnectDelay = 1_000;
  setConnectionStatus('online', '已连接');
  subscribeSessionStream(state.socket);
  renderProviderControls();
  renderHeader();
  if (!state.threads.length || state.sessionSnapshot) await loadThreads();
  else renderThreadList();
  if (state.activeThreadId) {
    const listedThread = findTmuxThreadTarget(state.threads, {
      id: state.activeThreadId,
      provider: state.provider,
      tmux: state.thread?.tmux,
    });
    if (state.provider === 'shell') {
      if (listedThread) openShellThread(listedThread, { quiet: true });
      else startNewThread({ focus: false });
      return;
    }
    if (listedThread?.tmux?.available === false) {
      openPendingThread(listedThread);
      return;
    }
    if (state.thread?.tmux?.available === false) return;
    openThread(state.activeThreadId, {
      quiet: true,
      readOnly: listedThread?.readOnly ?? (state.thread?.readOnly === true),
      tmuxSession: listedThread?.tmux?.name,
    })
      .catch((error) => setLiveMessage(error.message));
  }
}

function handleSocketMessage(message) {
  if (message.type === 'ready') {
    handleReady(message).catch((error) => setLiveMessage(error.message));
    return;
  }
  if (message.type === 'sessionsSnapshot') {
    if (message.version === 2) {
      const accepted = acceptStreamFrame(state.sessionStreamCursor, message.stream, 'snapshot');
      if (!accepted.accepted || !message.snapshot) return;
      queueSessionStreamSnapshot(message.snapshot, accepted.cursor);
      return;
    }
    const accepted = acceptStreamCursor(state.sessionStreamCursor, message.stream);
    state.sessionStreamHealthy = Boolean(message.stream?.epoch && Number.isSafeInteger(message.stream?.sequence));
    if (!accepted.accepted || !message.snapshot) return;
    state.sessionStreamCursor = accepted.cursor;
    state.sessionSnapshot = message.snapshot;
    loadThreads({ quiet: true }).catch((error) => setLiveMessage(error.message));
    return;
  }
  if (message.type === 'sessionsPatch') {
    const accepted = acceptStreamFrame(state.sessionStreamCursor, message.stream, 'delta');
    if (accepted.gap || !state.sessionStreamSnapshot) {
      resyncSessionStream();
      return;
    }
    if (!accepted.accepted) return;
    try {
      const snapshot = applySnapshotPatch(state.sessionStreamSnapshot, message.patch);
      queueSessionStreamSnapshot(snapshot, accepted.cursor);
    } catch {
      state.sessionStreamSnapshot = null;
      resyncSessionStream();
    }
    return;
  }
  if (message.type === 'sessionsSynchronized') {
    const accepted = acceptStreamFrame(state.sessionStreamCursor, message.stream, 'synchronized');
    if (accepted.gap) resyncSessionStream();
    else if (accepted.accepted) {
      state.sessionStreamResyncing = false;
      state.sessionStreamHealthy = true;
    }
    return;
  }
  if (message.type === 'sessionsStreamError') {
    const wasHealthy = state.sessionStreamHealthy;
    state.sessionStreamHealthy = false;
    if (wasHealthy) loadThreads({ quiet: true }).catch(() => {});
    return;
  }
  if (message.type === 'threadSnapshot') {
    if (!matchesThreadStreamTarget(state.thread, message.target)) return;
    if (message.version === 2) {
      const accepted = acceptStreamFrame(state.threadStreamCursor, message.stream, 'snapshot');
      if (!accepted.accepted || !message.thread) return;
      state.threadStreamCursor = accepted.cursor;
      state.threadStreamSnapshot = message.thread;
      state.threadStreamKey = streamTargetKey(message.target);
      state.threadStreamResyncing = false;
      state.threadStreamHealthy = true;
      applyRefreshedThread(message.target.provider, message.thread);
      return;
    }
    const accepted = acceptStreamCursor(state.threadStreamCursor, message.stream);
    state.threadStreamHealthy = Boolean(message.stream?.epoch && Number.isSafeInteger(message.stream?.sequence));
    if (!accepted.accepted || !message.thread) return;
    state.threadStreamCursor = accepted.cursor;
    applyRefreshedThread(message.target.provider, message.thread);
    return;
  }
  if (message.type === 'threadPatch') {
    if (!matchesThreadStreamTarget(state.thread, message.target)) return;
    const accepted = acceptStreamFrame(state.threadStreamCursor, message.stream, 'delta');
    if (accepted.gap || !state.threadStreamSnapshot) {
      resyncThreadStream(message.target);
      return;
    }
    if (!accepted.accepted) return;
    try {
      const snapshot = applySnapshotPatch(state.threadStreamSnapshot, message.patch);
      state.threadStreamSnapshot = snapshot;
      state.threadStreamCursor = accepted.cursor;
      state.threadStreamResyncing = false;
      state.threadStreamHealthy = true;
      applyRefreshedThread(message.target.provider, snapshot);
    } catch {
      state.threadStreamSnapshot = null;
      resyncThreadStream(message.target);
    }
    return;
  }
  if (message.type === 'threadSynchronized') {
    if (!matchesThreadStreamTarget(state.thread, message.target)) return;
    const accepted = acceptStreamFrame(state.threadStreamCursor, message.stream, 'synchronized');
    if (accepted.gap) resyncThreadStream(message.target);
    else if (accepted.accepted) {
      state.threadStreamResyncing = false;
      state.threadStreamHealthy = true;
    }
    return;
  }
  if (message.type === 'threadStreamError') {
    if (!matchesThreadStreamTarget(state.thread, message.target)) return;
    const wasHealthy = state.threadStreamHealthy;
    state.threadStreamHealthy = false;
    if (wasHealthy) refreshActiveThread({ force: true }).catch(() => {});
    return;
  }
  if (message.id != null) {
    const pending = state.requests.get(message.id);
    if (!pending) return;
    state.requests.delete(message.id);
    clearTimeout(pending.timeout);
    if (message.ok) pending.resolve(message.result);
    else pending.reject(new Error(message.error || 'Agent 请求失败'));
    return;
  }
  if (message.type === 'event') {
    if (!messageTargetsCurrentThread(message)) return;
    if (message.method === 'turn/started' || message.method === 'item/started') {
      updateThreadActivity(message.provider, message.params?.threadId, 'working');
    }
    // A completed turn may leave Agent-owned work behind. The tmux snapshot loaded
    // below decides between background and done instead of flashing a false ready state.
    if (messageTargetsCurrentThread(message)) {
      if (message.method === 'turn/started' && state.thread.tmux?.commandOutput) {
        delete state.thread.tmux.commandOutput;
      }
      state.thread = applyAgentEvent(state.thread, message.method, message.params);
      settleConfirmedDeliveries();
      if (message.method === 'turn/completed') {
        clearPendingForTurn(message.provider, message.params?.threadId, message.params?.turn?.id, message.tmuxSession);
        setLiveMessage('');
        loadThreads({ quiet: true }).catch(() => {});
      }
      scheduleThreadRender(false);
    }
    return;
  }
  if (message.type === 'approval') {
    if (!messageTargetsCurrentThread({ ...message, params: message.request?.params })) return;
    const key = `${message.provider}:${message.request.id}`;
    state.approvals.set(key, {
      provider: message.provider,
      request: message.request,
      tmuxSession: message.tmuxSession == null ? null : message.tmuxSession,
    });
    scheduleThreadRender(false);
    return;
  }
  if (message.type === 'interaction') {
    if (!messageTargetsCurrentThread({ ...message, params: message.request?.params })) return;
    const key = `${message.provider}:${message.request.id}`;
    state.interactions.set(key, {
      provider: message.provider,
      request: message.request,
      tmuxSession: message.tmuxSession == null ? null : message.tmuxSession,
    });
    scheduleThreadRender(false);
  }
}

function updateThreadActivity(provider, threadId, status) {
  // Provider events update transcript state; named tmux sessions get their live
  // status from session snapshots, which an older event must not overwrite.
  const matches = state.threads.filter((candidate) => candidate.provider === provider && candidate.id === threadId);
  const thread = matches.length === 1 ? matches[0] : findTmuxThreadTarget(matches, state.thread);
  if (thread?.tmux && !thread.tmux.name) {
    thread.tmux.status = status;
    const nowTs = Date.now();
    thread.tmux.activityAt = nowTs;
    thread.tmux.interactionAt = nowTs;
  }
  if (state.provider === provider && state.thread?.id === threadId && state.thread.tmux && !state.thread.tmux.name) {
    state.thread.tmux.status = status;
    const nowTs = Date.now();
    state.thread.tmux.activityAt = nowTs;
    state.thread.tmux.interactionAt = nowTs;
  }
  if (thread) renderThreadList();
}

function clearPendingForTurn(provider, threadId, turnId, tmuxSession = '') {
  for (const pending of [state.approvals, state.interactions]) {
    for (const [key, entry] of pending) {
      const params = entry.request.params || {};
      if (entry.provider === provider && params.threadId === threadId
        && (entry.tmuxSession == null || entry.tmuxSession === (tmuxSession || ''))
        && (!turnId || params.turnId === turnId)) {
        pending.delete(key);
      }
    }
  }
}

function agentRequest(type, payload = {}) {
  if (!state.connected || state.socket?.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error('Agent 尚未连接，请稍后重试'));
  }
  const id = state.nextRequestId++;
  if (type === 'openThread') {
    const dismissed = dismissedDeliveryIds(localStorage, payload);
    if (dismissed.length) payload = { ...payload, dismissedDeliveryIds: dismissed };
  }
  if (type === 'openThread' && ['codex', 'agy'].includes(payload.provider)) {
    const receipts = sessionDeliveryReceipts(state.thread, [...state.pendingDeliveries.values()], payload);
    if (receipts.length) payload = { ...payload, deliveryReceipts: receipts };
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      state.requests.delete(id);
      reject(new Error('Agent 请求超时'));
    }, 60_000);
    state.requests.set(id, { resolve, reject, timeout });
    state.socket.send(JSON.stringify({ type, id, ...payload }));
  });
}

function timeAgo(rawTimestamp) {
  return formatRelativeTime(rawTimestamp, { allowEmpty: true });
}

function openPendingThread(thread, { quiet = false, refresh = true } = {}) {
  if (!thread?.tmux?.name || thread.tmux.available !== false) return;
  resetThreadHistory();
  state.threadHandoff = null;
  state.threadOpening = null;
  releaseThreadStream();
  if (thread.provider !== state.provider) {
    state.provider = thread.provider;
    localStorage.setItem('codeck-remote-provider', thread.provider);
    renderProviderControls();
  }
  state.activeThreadId = thread.id;
  const previous = state.thread;
  const retained = previous?.provider === thread.provider && previous?.tmux?.name === thread.tmux.name
    && previous?.tmux?.createdAt === thread.tmux.createdAt ? previous.turns || [] : [];
  state.thread = normalizeAgentThread(thread.provider, {
    id: thread.id,
    preview: thread.tmux.title || thread.tmux.name,
    readOnly: thread.readOnly,
    historyStale: retained.length > 0,
    retainedThreadId: retained.length ? previous.retainedThreadId || previous.id : null,
    truncated: previous?.truncated, oldestTurnId: previous?.oldestTurnId, historyCursor: previous?.historyCursor,
    turns: retained,
  });
  state.pendingScrollRestore = null;
  state.thread.tmux = { ...thread.tmux };
  state.threadRefreshUntil = 0;
  if (!quiet) setLiveMessage('已连接当前终端会话，可直接参与。');
  renderThreadList();
  scheduleThreadRender(true);
  closeDrawer();
  if (refresh) loadThreads({ quiet: true }).catch((error) => setLiveMessage(error.message));
}

function openShellThread(thread, { quiet = false } = {}) {
  if (thread?.provider !== 'shell' || !thread.tmux?.name) return;
  if (typeof saveCurrentThreadScroll === 'function') saveCurrentThreadScroll();
  state.pendingScrollRestore = null;
  resetThreadHistory();
  state.threadHandoff = null;
  state.threadOpening = null;
  releaseThreadStream();
  state.provider = 'shell';
  state.activeThreadId = thread.id;
  state.thread = normalizeAgentThread('shell', {
    id: thread.id,
    preview: thread.tmux.title || thread.tmux.name,
    readOnly: false,
    turns: [],
  });
  state.thread.tmux = { ...thread.tmux };
  state.threadRefreshUntil = 0;
  if (!quiet) setLiveMessage('已连接 Shell 会话，可直接输入命令。');
  renderThreadList();
  scheduleThreadRender(true);
  closeDrawer();
}

function handoffTmuxThread(thread) {
  if (state.threadHandoff) return state.threadHandoff.promise;
  resetThreadHistory();
  const previousThreadId = state.thread?.id;
  const provider = thread.provider;
  const sessionName = thread.tmux.name;
  const streamTarget = { provider, threadId: thread.id, tmuxSession: sessionName };
  resetThreadStream(streamTarget);
  const handoff = { promise: null };
  const load = (async () => {
    const result = await agentRequest('openThread', {
      provider,
      threadId: thread.id,
      readOnly: true,
      tmuxSession: sessionName,
      streamCursor: resumableThreadCursor(streamTarget),
    });
    if (
      state.threadHandoff !== handoff
      || state.provider !== provider
      || state.activeThreadId !== previousThreadId
      || state.thread?.id !== previousThreadId
      || state.thread?.tmux?.name !== sessionName
    ) return;
    const restoring = state.thread?.historyStale && state.thread.retainedThreadId === thread.id;
    state.activeThreadId = thread.id;
    if (!result?.resumed) {
      rememberOpenedThread(streamTarget, result.thread);
      const refreshed = normalizeAgentThread(provider, result.thread);
      state.thread = restoring ? reconcileAgentThreadRefresh({ ...state.thread, id: thread.id }, refreshed) : refreshed;
      delete state.thread.historyStale; delete state.thread.retainedThreadId;
    }
    const latestTarget = findTmuxThreadTarget(state.threads, thread);
    state.thread.tmux = { ...(latestTarget?.tmux || thread.tmux) };
    settleConfirmedDeliveries();
    state.threadStreamHealthy = result?.resumed ? false : Boolean(state.protocolEpoch);
    state.threadRefreshUntil = Date.now() + 2_500;
    setLiveMessage(state.thread.historyError || (state.thread.historyLoading ? '正在后台读取对话记录…' : '已同步对话记录，可直接参与。'));
    renderThreadList();
    scheduleThreadRender(!restoring);
  })();
  handoff.promise = load.finally(() => {
    if (state.threadHandoff === handoff) state.threadHandoff = null;
  });
  state.threadHandoff = handoff;
  return handoff.promise;
}

// 从终端模式切过来时带着会话名。首次列表就绪后打开它, 只认列表里真有的那个;
// 之后清空, 免得用户手动切走后又被拽回来。
let requestedTmuxSession = new URLSearchParams(location.search).get('session') || '';

async function loadThreads({ quiet = false } = {}) {
  if (state.threadLoad) return state.threadLoad;
  const generation = state.threadListGeneration;
  const load = (async () => {
    if (!quiet) {
      threadListRenderSignature = null;
      $('#threadList').replaceChildren(element('div', 'thread-empty', '正在读取会话…'));
    }
    const queuedSnapshot = state.sessionSnapshot;
    if (queuedSnapshot) state.sessionSnapshot = null;
    const snapshot = queuedSnapshot || await validateOwnerToken(state.token);
    if (generation !== state.threadListGeneration) return;
    state.threads = tmuxSessionsToThreads(snapshot.sessions)
      .filter((thread) => thread.provider === 'shell' || thread.provider === 'agy' || state.providers.includes(thread.provider));
    const activeThread = findTmuxThreadTarget(state.threads, state.thread);
    if (activeThread?.tmux && state.thread) {
      const previousQuestion = state.thread.tmux?.question?.id;
      const previousStatus = state.thread.tmux?.status;
      if (applyTmuxSnapshot(state.thread, activeThread.tmux)) {
        state.threadRefreshUntil = Date.now() + THREAD_COMPLETION_REFRESH_MS;
        state.threadCompletionRefreshUntil = state.threadRefreshUntil;
        refreshActiveThread({ force: true }).catch(() => {});
      }
      if (previousQuestion !== state.thread.tmux?.question?.id
        || (state.provider === 'agy' && previousStatus !== state.thread.tmux?.status)) {
        scheduleThreadRender(false);
      }
    }
    const replacement = findTmuxThreadReplacement(state.threads, state.thread);
    if (replacement?.provider === 'shell') openShellThread(replacement, { quiet: true });
    else if (replacement?.tmux?.available === false) {
      openPendingThread(replacement, { quiet: true, refresh: false });
    }
    else if (replacement) await handoffTmuxThread(replacement);
    if (requestedTmuxSession && !state.thread) {
      const target = state.threads.find((thread) => thread.tmux?.name === requestedTmuxSession);
      requestedTmuxSession = '';
      if (target) {
        if (target.tmux?.name) workspaceTabs.open(makeSessionTab(target.tmux.name));
        await openListedThread(target, { quiet: true });
      }
    }
    renderThreadList();
    updateTerminalActivity();
    renderComposerState();
  })();
  state.threadLoad = load;
  try {
    await load;
  } finally {
    if (state.threadLoad === load) state.threadLoad = null;
    if (state.sessionSnapshot && state.connected) {
      queueMicrotask(() => loadThreads({ quiet: true }).catch((error) => setLiveMessage(error.message)));
    }
  }
}

async function openThread(threadId, {
  provider = state.provider, quiet = false, readOnly = false, tmuxSession = null,
} = {}) {
  resetThreadHistory();
  state.threadHandoff = null;
  const opening = {};
  state.threadOpening = opening;
  if (provider !== state.provider) {
    state.provider = provider;
    localStorage.setItem('codeck-remote-provider', provider);
    renderProviderControls();
  }
  const listedThread = findTmuxThreadTarget(state.threads, {
    id: threadId,
    provider,
    ...(tmuxSession ? { tmux: { name: tmuxSession } } : {}),
  });
  if (!quiet) setLiveMessage('正在读取会话…');
  renderComposerState();
  const directSession = Boolean(listedThread?.tmux?.name);
  const streamTarget = {
    provider,
    threadId,
    tmuxSession: listedThread?.tmux?.name || tmuxSession || '',
  };
  const sameTarget = state.thread?.provider === provider && state.thread.id === threadId
    && (state.thread.tmux?.name || '') === streamTarget.tmuxSession;
  if (!sameTarget && typeof saveCurrentThreadScroll === 'function') saveCurrentThreadScroll();
  resetThreadStream(streamTarget);
  const targetKey = typeof streamTargetKey === 'function' ? streamTargetKey(streamTarget) : '';
  const cachedView = sameTarget ? null : state.threadViewCache?.get(targetKey);
  const savedScroll = sameTarget ? null : state.threadScrollMemory?.get(targetKey);
  const restoreScroll = Boolean(savedScroll && !savedScroll.followBottom);
  // Selecting a session is local UI state; do not leave the old busy conversation on
  // screen while its replacement history is read from the Agent backend. Moving the
  // identity first also makes late stream frames from the previous session harmless.
  if (!sameTarget) {
    state.pendingScrollRestore = restoreScroll ? { key: targetKey, ...savedScroll } : null;
    state.activeThreadId = threadId;
    state.thread = cachedView?.thread
      ? { ...cachedView.thread }
      : normalizeAgentThread(provider, {
        id: threadId,
        preview: listedThread?.tmux?.title || listedThread?.preview,
        readOnly: directSession || readOnly,
        turns: [],
      });
    if (listedThread?.tmux) state.thread.tmux = { ...state.thread.tmux, ...listedThread.tmux };
    renderThreadList();
    scheduleThreadRender(!restoreScroll);
  }
  closeDrawer();
  try {
    const result = await agentRequest('openThread', {
      provider,
      threadId,
      readOnly: directSession || readOnly,
      tmuxSession: streamTarget.tmuxSession,
      streamCursor: resumableThreadCursor(streamTarget),
    });
    if (state.threadOpening !== opening) return;
    state.activeThreadId = threadId;
    // Session snapshots can deliver or clear a question while history is loading.
    // Preserve that current pane state instead of restoring the opening snapshot.
    const latestTmux = state.thread?.tmux;
    if (!result?.resumed) {
      rememberOpenedThread(streamTarget, result.thread);
      const opened = normalizeAgentThread(provider, result.thread);
      state.thread = (sameTarget || cachedView?.thread)
        ? reconcileAgentThreadRefresh(state.thread, opened) : opened;
    }
    if (latestTmux) state.thread.tmux = { ...latestTmux };
    settleConfirmedDeliveries();
    state.threadStreamHealthy = result?.resumed ? false : Boolean(state.protocolEpoch);
    state.threadRefreshUntil = directSession ? Date.now() + 2_500 : 0;
    setLiveMessage(state.thread.historyError || (state.thread.historyLoading ? '正在后台读取对话记录…' : directSession ? '已连接当前终端会话，可直接参与。' : state.thread.readOnly ? '当前以只读方式查看。' : ''));
    renderThreadList();
    scheduleThreadRender(!restoreScroll && (!quiet || !sameTarget));
  } finally {
    if (state.threadOpening === opening) {
      state.threadOpening = null;
      renderComposerState();
    }
  }
}

async function refreshActiveThread({ force = false } = {}) {
  if (state.threadRefresh || !state.connected || document.visibilityState !== 'visible') return;
  const current = state.thread;
  if (current?.provider === 'shell') return;
  const sessionName = current?.tmux?.name;
  if (!shouldRefreshTmuxThread(current, {
    force, refreshUntil: state.threadRefreshUntil, lastRefreshAt: state.threadRefreshedAt || 0,
  })) return;
  state.threadRefreshedAt = Date.now();
  const provider = state.provider;
  const threadId = current.id;
  const streamTarget = { provider, threadId, tmuxSession: sessionName || '' };
  const load = agentRequest('openThread', {
    provider, threadId, readOnly: true, tmuxSession: sessionName || '',
    streamCursor: resumableThreadCursor(streamTarget),
  });
  state.threadRefresh = load;
  try {
    const result = await load;
    if (state.provider !== provider || state.thread?.id !== threadId || state.thread?.tmux?.name !== sessionName) return;
    if (result?.resumed) {
      state.threadStreamHealthy = false;
      return;
    }
    rememberOpenedThread(streamTarget, result.thread);
    state.threadStreamHealthy = Boolean(state.protocolEpoch);
    applyRefreshedThread(provider, result.thread);
  } finally {
    if (state.threadRefresh === load) state.threadRefresh = null;
  }
}

function startNewThread({ focus = true } = {}) {
  resetThreadHistory();
  state.threadHandoff = null;
  state.threadOpening = null;
  releaseThreadStream();
  if (!state.providers.includes(state.provider)) {
    state.provider = preferredAgentProvider();
    localStorage.setItem('codeck-remote-provider', state.provider);
    renderProviderControls();
  }
  state.activeThreadId = null;
  state.thread = null;
  state.threadRefreshUntil = 0;
  setLiveMessage('');
  renderThreadList();
  scheduleThreadRender(false);
  closeDrawer();
  if (focus) setTimeout(() => $('#composerInput').focus(), 50);
}

async function switchProvider(provider) {
  if (!state.providers.includes(provider)) return;
  resetThreadHistory();
  state.threadHandoff = null;
  state.threadOpening = null;
  releaseThreadStream();
  state.provider = provider;
  localStorage.setItem('codeck-remote-provider', provider);
  state.activeThreadId = null;
  state.thread = null;
  state.threadRefreshUntil = 0;
  renderProviderControls();
  renderThreadList();
  scheduleThreadRender(false);
  $('#providerDialog').open && $('#providerDialog').close();
}

function renderProviderControls() {
  const selectedProvider = preferredAgentProvider();
  const welcome = state.providers.map((provider) => {
    const details = providerDetails(provider);
    const button = element('button', `welcome-provider${provider === selectedProvider ? ' selected' : ''}`);
    button.type = 'button';
    button.append(element('b', '', details.glyph), element('span', '', details.short));
    button.addEventListener('click', () => switchProvider(provider).then(() => $('#composerInput').focus()).catch((error) => setLiveMessage(error.message)));
    return button;
  });
  $('#welcomeProviders').replaceChildren(...welcome);

  const options = state.providers.map((provider) => {
    const details = providerDetails(provider);
    const button = element('button', `provider-option${provider === selectedProvider ? ' selected' : ''}`);
    button.type = 'button';
    const copy = element('span');
    copy.append(element('strong', '', details.name), element('small', '', details.description));
    button.append(element('b', '', details.glyph), copy, element('i'));
    button.addEventListener('click', () => switchProvider(provider).catch((error) => setLiveMessage(error.message)));
    return button;
  });
  $('#providerOptions').replaceChildren(...options);

  for (const select of [$('#settingsProvider'), $('#sessionProvider')]) {
    const creating = select === $('#sessionProvider');
    const providers = creating
      ? [...(state.providers.includes('agy') ? ['agy'] : []), ...state.providers.filter((provider) => provider !== 'agy'), 'shell']
      : state.providers;
    const fallback = creating && providers.includes('agy') ? 'agy' : selectedProvider;
    const selected = creating && $('#newSessionDialog').open ? select.value : fallback;
    select.replaceChildren(...providers.map((provider) => {
      const option = element('option', '', provider === 'shell' ? 'Shell（纯终端）' : providerDetails(provider).name);
      option.value = provider;
      return option;
    }));
    select.value = providers.includes(selected) ? selected : fallback;
  }
  syncNewSessionMode();
  renderHeader();
}

function openListedThread(thread, { quiet = false } = {}) {
  if (!quiet && thread?.tmux?.name && typeof recordRecentSessionInteraction === 'function') {
    recordRecentSessionInteraction(thread.tmux.name, Date.now(), { render: false });
  }
  if (thread.provider === 'shell') {
    openShellThread(thread, { quiet });
    return Promise.resolve();
  }
  if (thread.tmux?.available === false) {
    openPendingThread(thread, { quiet });
    return Promise.resolve();
  }
  return openThread(thread.id, {
    provider: thread.provider,
    quiet,
    readOnly: thread.readOnly,
    tmuxSession: thread.tmux?.name,
  });
}

function sessionVisibilityPartition(prefixes = state.hiddenSessionPrefixes) {
  return partitionSessionsByPrefix(state.threads, prefixes, (thread) => thread.tmux?.name);
}

function sidebarThreadPartition(prefixes = state.hiddenSessionPrefixes) {
  const { visible, hidden } = sessionVisibilityPartition(prefixes);
  const botSessions = workstation?.botSessionNames?.() || new Set();
  if (!botSessions.size) return { visible, hidden, botCount: 0 };
  const nonBot = visible.filter((thread) => !botSessions.has(thread.tmux?.name));
  return { visible: nonBot, hidden, botCount: visible.length - nonBot.length };
}

function updateSessionVisibilitySummary(
  hiddenPrefixes = parseSessionPrefixInput($('#hiddenSessionPrefixesInput').value),
  folderPrefixes = parseSessionPrefixInput($('#folderSessionPrefixesInput').value),
) {
  const { visible, hidden, botCount } = sidebarThreadPartition(hiddenPrefixes);
  const folderCount = groupSessionsByPrefix(visible, folderPrefixes, (thread) => thread.tmux?.name)
    .filter((entry) => entry.type === 'folder').length;
  const botSuffix = botCount > 0 ? `，另有 ${botCount} 个在上方 Bots 展示` : '';
  $('#sessionVisibilitySummary').textContent = state.threads.length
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
  renderThreadList();
}

let threadListRenderSignature = null;

function threadProgressSummary(thread) {
  const checkpoint = thread?.tmux?.checkpoint;
  const decision = !checkpoint?.stale && checkpoint?.progress?.needsUser;
  if (decision) return `D:${decision}`;
  const label = checkpointLabel(checkpoint);
  return label ? `C:${label}` : '';
}

function computeRecentThreadsSignature() {
  return workspaceTabsSignature(workspaceTabs.getTabs(), currentActiveWorkspaceTabId(), getThreadTabMeta);
}

function computeThreadListSignature(visible, hiddenCount, query, botCount = 0, recentSig = computeRecentThreadsSignature()) {
  return sessionsRenderSignature(visible, {
    row: (thread) => remoteThreadRenderFields(thread, {
      status: threadExecutionState,
      timeLabel: timeAgo,
      summary: threadProgressSummary,
      active: isThreadActive,
    }),
    extra: [
      String(hiddenCount),
      String(botCount),
      query,
      String(state.sessionClosePending),
      state.expandedSessionFolders.join('\u001f'),
      state.minimizedSessionFolders.join('\u001f'),
      state.minimizedSessions.join('\u001f'),
      state.collapsedSessionsDrawerOpen ? '1' : '0',
      recentSig,
      state.sessionsSectionCollapsed ? '1' : '0',
      state.sessionsSectionMinimized ? '1' : '0',
      [...state.openInFolderCollapsedDrawers].sort().join('\u001f'),
      workstation?.collapsedState?.()?.signature || '',
      state.folderSessionPrefixes.join('\u001f'),
      state.hiddenSessionPrefixes.join('\u001f'),
    ].join('\u0001'),
  });
}

function setSessionFolderOpen(prefix, open) {
  if (state.expandedSessionFolders.includes(prefix) === open) return;
  state.expandedSessionFolders = saveExpandedSessionFolders(
    localStorage,
    setSessionFolderExpanded(state.expandedSessionFolders, prefix, open),
  );
  // The live <details> node already reflects this toggle; refresh the signature so
  // the next 750ms snapshot does not tear down the sidebar DOM unnecessarily.
  if (threadListRenderSignature !== null) {
    const query = $('#sessionSearch')?.value || '';
    const { visible: rawVisible, hidden, botCount } = sidebarThreadPartition();
    const listPool = query.trim() ? sessionVisibilityPartition().visible : rawVisible;
    const visible = sortSessionsStable(listPool, (thread) => thread.tmux?.name || thread.name || thread.id);
    threadListRenderSignature = computeThreadListSignature(visible, hidden.length, query, botCount);
  }
}

function setSessionFolderMinimizedState(prefix, minimized) {
  if (state.minimizedSessionFolders.includes(prefix) === minimized) return;
  state.minimizedSessionFolders = saveMinimizedSessionFolders(
    localStorage,
    setSessionFolderMinimized(state.minimizedSessionFolders, prefix, minimized),
  );
  renderThreadList({ force: true });
}

function setSessionMinimizedState(sessionName, minimized) {
  if (state.minimizedSessions.includes(sessionName) === minimized) return;
  state.minimizedSessions = saveMinimizedSessions(
    localStorage,
    setSessionMinimized(state.minimizedSessions, sessionName, minimized),
  );
  renderThreadList({ force: true });
}

function syncThreadListSignatureInPlace() {
  if (threadListRenderSignature === null) return;
  const query = $('#sessionSearch')?.value || '';
  const { visible: rawVisible, hidden, botCount } = sidebarThreadPartition();
  const listPool = query.trim() ? sessionVisibilityPartition().visible : rawVisible;
  const visible = sortSessionsStable(listPool, (thread) => thread.tmux?.name || thread.name || thread.id);
  threadListRenderSignature = computeThreadListSignature(visible, hidden.length, query, botCount);
}

function setCollapsedSessionsDrawerOpen(open, folderPrefix = '') {
  const next = Boolean(open);
  if (folderPrefix) {
    if (state.openInFolderCollapsedDrawers.has(folderPrefix) === next) return;
    if (next) state.openInFolderCollapsedDrawers.add(folderPrefix);
    else state.openInFolderCollapsedDrawers.delete(folderPrefix);
    syncThreadListSignatureInPlace();
    return;
  }
  if (state.collapsedSessionsDrawerOpen === next) return;
  state.collapsedSessionsDrawerOpen = saveCollapsedSessionsDrawerOpen(localStorage, next);
  syncThreadListSignatureInPlace();
}

const workspaceTabs = createWorkspaceTabStore({ storage: localStorage, limit: DEFAULT_WORKSPACE_TABS_LIMIT });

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

function getThreadTabMeta(sessionName) {
  const thread = state.threads.find((item) => item.tmux?.name === sessionName);
  if (!thread) return { status: 'done', statusLabel: '', timeText: '' };
  const status = threadExecutionState(thread);
  const statusLabel = executionLabel(status);
  const recentRec = state.recentSessions.find((entry) => entry.name === sessionName);
  const at = Math.max(
    Number(recentRec?.at) || 0,
    Number(thread.interactionAt) || 0,
    Number(thread.tmux?.interactionAt) || 0,
    Number(thread.updatedAt) || 0,
    Number(thread.tmux?.activityAt) || 0,
  );
  return { status, statusLabel, timeText: compactRecentTime(at) };
}

function currentActiveWorkspaceTabId() {
  if (workstation?.visible?.()) return workstation.activeTabId?.() || '';
  const activeName = state.thread?.tmux?.name || '';
  return activeName ? `session:${activeName}` : '';
}

async function activateWorkspaceTab(tab) {
  if (!tab || state.sessionClosePending) return;
  closeRecentDropdown();
  if (tab.kind === 'session') {
    if (workstation?.visible() || workstation?.closing()) await workstation.close();
    const match = state.threads.find((thread) => thread.tmux?.name === tab.session);
    if (!match) {
      setLiveMessage(`会话 ${tab.session} 当前不在线`);
      return;
    }
    if (state.thread?.tmux?.name === tab.session) {
      workspaceTabs.open(makeSessionTab(tab.session));
      renderRecentTopbar();
      return;
    }
    openListedThread(match).catch((error) => setLiveMessage(error.message));
    return;
  }
  workstation?.openWorkspaceTab?.(tab);
}

function closeWorkspaceTabAction(tab) {
  if (!tab || state.sessionClosePending) return;
  const activeId = currentActiveWorkspaceTabId();
  const nextTab = workspaceTabs.close(tab.id, activeId);
  if (tab.id === activeId) {
    if (nextTab) {
      void activateWorkspaceTab(nextTab);
    } else if (workstation?.visible?.()) {
      void workstation.close();
    }
  }
}

function recordRecentSessionInteraction(sessionName, at = Date.now(), { render = true } = {}) {
  if (!sessionName) return;
  state.recentSessions = saveRecentSessions(localStorage, recordRecentSession(state.recentSessions, sessionName, at));
  workspaceTabs.open(makeSessionTab(sessionName, at));
  if (render) renderThreadList({ force: true });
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
  const heading = $('.conversation-heading');
  const trigger = $('#recentTitleTrigger');
  const dropdown = $('#recentDropdown');
  const tabs = workspaceTabs.getTabs();
  const activeTabId = currentActiveWorkspaceTabId();
  const hasTabs = tabs.length > 0;
  const hasSwitchable = tabs.length > 1 || tabs.some((tab) => tab.kind !== 'session' || tab.id !== activeTabId);
  if (heading) heading.classList.toggle('has-recent-tabs', hasTabs);
  $('.conversation-header')?.classList.toggle('has-recent-tabs', hasTabs);
  if (trigger) {
    trigger.dataset.hasRecent = hasSwitchable ? '1' : '0';
    const caret = trigger.querySelector('.recent-title-caret');
    if (caret) caret.textContent = tabs.length > 0 ? `${tabs.length} ▾` : '▾';
  }
  if (tabsHost) {
    renderWorkspaceTabStrip(tabsHost, tabs, {
      activeTabId,
      getSessionMeta: getThreadTabMeta,
      onSelect: (tab) => { void activateWorkspaceTab(tab); },
      onClose: closeWorkspaceTabAction,
      disabled: state.sessionClosePending,
    });
  }
  if (dropdown && !dropdown.hidden) {
    if (!tabs.length) {
      closeRecentDropdown();
    } else {
      renderWorkspaceDropdownMenu(dropdown, tabs, {
        activeTabId,
        getSessionMeta: getThreadTabMeta,
        onSelect: (tab) => { void activateWorkspaceTab(tab); },
        onClose: closeWorkspaceTabAction,
        disabled: state.sessionClosePending,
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
  renderThreadList({ force: true });
}

function setSessionsSectionMinimizedState(minimized, { expand = false } = {}) {
  const next = Boolean(minimized);
  const changed = state.sessionsSectionMinimized !== next;
  state.sessionsSectionMinimized = saveSessionsSectionMinimized(localStorage, next);
  if (expand && !next && state.sessionsSectionCollapsed) {
    state.sessionsSectionCollapsed = saveSessionsSectionCollapsed(localStorage, false);
  }
  if (changed || (expand && !next)) renderThreadList({ force: true });
}

function syncSessionsSectionChrome({ count = 0, searching = false } = {}) {
  const section = $('#sessionsSection');
  const toggle = $('#sessionsToggle');
  const badge = $('#sessionsCountBadge');
  const list = $('#threadList');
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

function restoreAllCollapsedThreads({ folderPrefix = '' } = {}) {
  const { visible: rawVisible } = sidebarThreadPartition();
  const visible = sortSessionsStable(rawVisible, (thread) => thread.tmux?.name || thread.name || thread.id);
  const entries = groupSessionsByPrefix(visible, state.folderSessionPrefixes, (thread) => thread.tmux?.name);
  if (folderPrefix) {
    const folder = entries.find((entry) => entry.type === 'folder' && entry.prefix === folderPrefix);
    if (!folder) return;
    const namesToRestore = new Set(folder.items.map((item) => item.tmux?.name).filter(Boolean));
    state.minimizedSessions = saveMinimizedSessions(
      localStorage,
      state.minimizedSessions.filter((name) => !namesToRestore.has(name)),
    );
    state.openInFolderCollapsedDrawers.delete(folderPrefix);
    renderThreadList({ force: true });
    return;
  }
  const foldersToRestore = new Set(entries.filter((entry) => entry.type === 'folder').map((entry) => entry.prefix));
  const looseToRestore = new Set(entries.filter((entry) => entry.type === 'session').map((entry) => entry.item.tmux?.name).filter(Boolean));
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
  renderThreadList({ force: true });
}

function threadListEmpty(hiddenCount, botCount = 0) {
  const empty = element('div', 'thread-empty');
  empty.append(
    element('span', '', '∅'),
    document.createTextNode(hiddenCount
      ? `当前浏览器隐藏了 ${hiddenCount} 个会话`
      : (botCount > 0 ? '所有运行中会话均已在上方 Bots 展示' : '当前没有运行中的 tmux 会话。')),
  );
  if (hiddenCount) {
    const button = element('button', 'visibility-empty-button', '调整显示');
    button.type = 'button';
    button.addEventListener('click', openSessionVisibilityDialog);
    empty.append(button);
  }
  return empty;
}

function isThreadActive(thread) {
  return thread.id === state.activeThreadId
    && findTmuxThreadTarget([thread], state.thread) === thread;
}

function threadRow(thread) {
  const active = isThreadActive(thread);
  const details = providerDetails(thread.provider);
  const button = element('button', `thread-row${active ? ' active' : ''}`);
  button.type = 'button';
  button.disabled = state.sessionClosePending;
  button.dataset.threadId = thread.id;
  button.dataset.tmuxSession = thread.tmux?.name || '';
  const copy = element('span', 'thread-copy');
  const tmux = thread.tmux || {};
  const title = tmux.name || thread.name || thread.preview || '未命名会话';
  const execution = threadExecutionState(thread);
  const status = execution === 'idle' ? 'done' : execution;
  const statusLabel = executionLabel(execution);
  const timeText = timeAgo(tmux.activityAt);
  const statusText = (execution === 'working' || execution === 'background' || !timeText) ? statusLabel : '';
  const meta = [statusText, timeText].filter(Boolean).join(' · ');
  button.dataset.status = status;
  copy.append(
    element('b', '', title),
    element('small', '', meta),
  );
  const decision = !tmux.checkpoint?.stale && tmux.checkpoint?.progress?.needsUser;
  const summary = decision ? `等你回答 · ${decision}` : checkpointLabel(tmux.checkpoint);
  if (summary) {
    const note = element('small', '', summary);
    note.title = summary;
    note.dataset.progressSummary = 'true';
    copy.append(note);
  }
  const presence = element('span', `presence ${status}`);
  presence.title = statusLabel;
  button.append(
    element('span', 'thread-glyph', details.glyph),
    copy,
    presence,
  );
  if (tmux.available === false) button.title = '已连接终端，可直接参与';
  const currentListedThread = () => state.threads?.find((candidate) => (
    candidate.id === thread.id
    && candidate.provider === thread.provider
    && (candidate.tmux?.name || '') === (thread.tmux?.name || '')
    && (candidate.tmux?.createdAt || 0) === (thread.tmux?.createdAt || 0)
  )) || thread;
  button.addEventListener('click', async () => {
    const current = currentListedThread();
    const currentTmux = current.tmux || {};
    if (workstation?.visible() || workstation?.closing()) await workstation.close();
    if (currentTmux.checkpoint?.attention?.id) fetch(`/api/sessions/${encodeURIComponent(currentTmux.name)}/attention/read`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` }, body: JSON.stringify({ id: currentTmux.checkpoint.attention.id }) }).catch(() => {});
    openListedThread(current).catch((error) => setLiveMessage(error.message));
  });
  if (!summary && !tmux.name) return button;
  const entry = element('div', `thread-entry${summary ? ' has-progress' : ''}`);
  entry.append(button);
  if (tmux.name) {
    const collapseBtn = element('button', 'session-collapse', '−');
    collapseBtn.type = 'button';
    collapseBtn.disabled = state.sessionClosePending;
    collapseBtn.dataset.minimizeSession = tmux.name;
    collapseBtn.title = `收起 ${title}`;
    collapseBtn.setAttribute('aria-label', `收起 ${title}`);
    collapseBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const parentFolder = collapseBtn.closest?.('[data-session-folder]')?.dataset.sessionFolder || '';
      setSessionMinimizedState(tmux.name, true);
      const drawerOpen = parentFolder ? state.openInFolderCollapsedDrawers.has(parentFolder) : state.collapsedSessionsDrawerOpen;
      const scope = $('#threadDrawer') || $('#threadList');
      if (drawerOpen) {
        [...scope.querySelectorAll('[data-switch-collapsed-session]')]
          .find((chip) => chip.dataset.switchCollapsedSession === tmux.name)?.focus({ preventScroll: true });
      } else {
        const summary = parentFolder
          ? [...scope.querySelectorAll('[data-collapsed-drawer-folder]')].find((el) => el.dataset.collapsedDrawerFolder === parentFolder)?.querySelector('.session-collapsed-summary')
          : scope.querySelector('[data-collapsed-drawer="root"] > .session-collapsed-summary');
        summary?.focus({ preventScroll: true });
      }
    });
    entry.append(collapseBtn);
    const closeBtn = element('button', 'session-close', '×');
    closeBtn.type = 'button';
    closeBtn.disabled = state.sessionClosePending;
    closeBtn.dataset.closeSession = tmux.name;
    closeBtn.title = `关闭会话 ${title}`;
    closeBtn.setAttribute('aria-label', `关闭会话 ${title}`);
    closeBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openCloseSessionDialog(tmux.name);
    });
    entry.append(closeBtn);
  }
  if (summary) {
    const progress = element('button', 'thread-progress-button', decision ? '待回答' : '便签');
    progress.type = 'button';
    progress.disabled = state.sessionClosePending;
    progress.dataset.threadId = thread.id;
    progress.dataset.tmuxSession = tmux.name || '';
    progress.title = decision ? `查看 ${title} 的待回答问题：${decision}` : `查看 ${title} 的进度便签`;
    progress.setAttribute('aria-label', progress.title);
    progress.addEventListener('click', async () => {
      const current = currentListedThread();
      const currentTmux = current.tmux || {};
      if (workstation?.visible() || workstation?.closing()) await workstation.close();
      openListedThread(current).then(() => {
        if (state.provider === current.provider && state.thread?.id === current.id
          && state.thread.tmux?.name === currentTmux.name && state.thread.tmux?.createdAt === currentTmux.createdAt) {
          const details = $('#sessionProgress details'); if (details) details.open = true;
          if (!$('#progressDialog').open) $('#progressDialog').showModal();
        }
      }).catch((error) => setLiveMessage(error.message));
    });
    entry.append(progress);
  }
  return entry;
}

function sessionFolderIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('session-folder-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M3.5 7.5h6l1.8 2H20.5v8.8a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7V7.5Z');
  svg.append(path);
  return svg;
}

function restoreSessionIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M12 19V5m0 0-5 5m5-5 5 5');
  svg.append(path);
  return svg;
}

function collapsedThreadsAlertStatus(threads) {
  let hasWorking = false;
  for (const thread of threads) {
    const execution = threadExecutionState(thread);
    const status = execution === 'idle' ? 'done' : execution;
    if (status === 'problem' || status === 'intervention') return 'problem';
    if (status === 'working' || status === 'background') hasWorking = true;
  }
  return hasWorking ? 'working' : '';
}

function minimizedThreadsDock(threads, { inFolder = false } = {}) {
  const dock = element('div', `session-item-dock${inFolder ? ' in-folder' : ''}`);
  dock.setAttribute('aria-label', '已收起的会话');
  for (const thread of threads) {
    const tmux = thread.tmux || {};
    const sessionName = tmux.name || '';
    const title = sessionName || thread.name || thread.preview || '未命名会话';
    const execution = threadExecutionState(thread);
    const status = execution === 'idle' ? 'done' : execution;
    const statusText = executionLabel(execution);
    const active = isThreadActive(thread);
    const switchLabel = `切换到 ${title}（${statusText}）`;
    const restoreLabel = `将 ${title} 恢复到主列表`;
    const item = element('div', 'session-collapsed-item');
    const chip = element('button', `session-item-chip${active ? ' active' : ''}`);
    chip.type = 'button';
    chip.disabled = state.sessionClosePending;
    chip.dataset.threadId = thread.id;
    chip.dataset.tmuxSession = sessionName;
    chip.dataset.switchCollapsedSession = sessionName;
    chip.dataset.status = status;
    chip.title = switchLabel;
    chip.setAttribute('aria-label', switchLabel);
    const dot = element('span', `presence ${status} session-chip-dot`);
    dot.setAttribute('aria-hidden', 'true');
    chip.append(dot, element('span', 'session-item-chip-name', title));
    const currentListedThread = () => state.threads?.find((candidate) => (
      candidate.id === thread.id
      && candidate.provider === thread.provider
      && (candidate.tmux?.name || '') === (thread.tmux?.name || '')
      && (candidate.tmux?.createdAt || 0) === (thread.tmux?.createdAt || 0)
    )) || thread;
    chip.addEventListener('click', async () => {
      const current = currentListedThread();
      const currentTmux = current.tmux || {};
      if (workstation?.visible() || workstation?.closing()) await workstation.close();
      if (currentTmux.checkpoint?.attention?.id) fetch(`/api/sessions/${encodeURIComponent(currentTmux.name)}/attention/read`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` }, body: JSON.stringify({ id: currentTmux.checkpoint.attention.id }) }).catch(() => {});
      openListedThread(current).catch((error) => setLiveMessage(error.message));
    });
    const restoreBtn = element('button', 'session-collapsed-restore');
    restoreBtn.type = 'button';
    restoreBtn.disabled = state.sessionClosePending;
    restoreBtn.dataset.restoreSession = sessionName;
    restoreBtn.title = '恢复到主列表';
    restoreBtn.setAttribute('aria-label', restoreLabel);
    restoreBtn.append(restoreSessionIcon());
    restoreBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!sessionName) return;
      setSessionMinimizedState(sessionName, false);
      [...$('#threadList').querySelectorAll('.thread-row[data-tmux-session]')]
        .find((row) => row.dataset.tmuxSession === sessionName)?.focus({ preventScroll: true });
    });
    item.append(chip, restoreBtn);
    if (sessionName) {
      const closeBtn = element('button', 'session-collapsed-close', '×');
      closeBtn.type = 'button';
      closeBtn.disabled = state.sessionClosePending;
      closeBtn.dataset.closeSession = sessionName;
      closeBtn.title = `关闭会话 ${title}`;
      closeBtn.setAttribute('aria-label', `关闭会话 ${title}`);
      closeBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openCloseSessionDialog(sessionName);
      });
      item.append(closeBtn);
    }
    dock.append(item);
  }
  return dock;
}

function threadFolder(entry, indexByThread) {
  const folder = element('details', `session-folder${entry.items.some(isThreadActive) ? ' contains-active' : ''}`);
  folder.dataset.sessionFolder = entry.prefix;
  folder.open = state.expandedSessionFolders.includes(entry.prefix);
  const summary = element('summary', 'session-folder-summary');
  summary.setAttribute('aria-label', `${entry.prefix} 文件夹，${entry.items.length} 个会话`);
  const collapseBtn = element('button', 'session-folder-collapse', '−');
  collapseBtn.type = 'button';
  collapseBtn.dataset.minimizeFolder = entry.prefix;
  collapseBtn.setAttribute('aria-label', `收起 ${entry.prefix} 文件夹`);
  collapseBtn.title = `收起 ${entry.prefix} 文件夹`;
  collapseBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    setSessionFolderMinimizedState(entry.prefix, true);
    if (state.collapsedSessionsDrawerOpen) {
      [...($('#threadDrawer') || $('#threadList')).querySelectorAll('[data-restore-folder]')]
        .find((chip) => chip.dataset.restoreFolder === entry.prefix)?.focus({ preventScroll: true });
    } else {
      ($('#threadDrawer') || $('#threadList')).querySelector('[data-collapsed-drawer="root"] > .session-collapsed-summary')?.focus({ preventScroll: true });
    }
  });
  summary.append(
    element('span', 'session-folder-chevron', '›'),
    sessionFolderIcon(),
    element('span', 'session-folder-name', entry.prefix),
    element('span', 'session-folder-count', entry.items.length),
    collapseBtn,
  );
  summary.querySelector('.session-folder-chevron').setAttribute('aria-hidden', 'true');
  const children = element('div', 'session-folder-children');
  const visibleItems = [];
  const minimizedItems = [];
  for (const thread of entry.items) {
    if (thread.tmux?.name && state.minimizedSessions.includes(thread.tmux.name)) minimizedItems.push(thread);
    else visibleItems.push(thread);
  }
  children.append(...visibleItems.map((thread) => threadRow(thread, indexByThread.get(thread))));
  if (minimizedItems.length) children.append(minimizedThreadsDrawer([], minimizedItems, { folderPrefix: entry.prefix }));
  folder.append(summary, children);
  folder.addEventListener('toggle', () => setSessionFolderOpen(entry.prefix, folder.open));
  return folder;
}

function minimizedThreadFoldersDock(folders) {
  const dock = element('div', 'session-folder-dock');
  dock.setAttribute('aria-label', '已收起的会话文件夹');
  for (const entry of folders) {
    const containsActive = entry.items.some(isThreadActive);
    const alertStatus = collapsedThreadsAlertStatus(entry.items);
    const label = `展开 ${entry.prefix} 文件夹（${entry.items.length} 个会话）`;
    const chip = element('button', `session-folder-chip${containsActive ? ' contains-active' : ''}`);
    chip.type = 'button';
    chip.dataset.restoreFolder = entry.prefix;
    chip.title = label;
    chip.setAttribute('aria-label', label);
    const restoreMark = element('span', 'session-folder-chip-restore');
    restoreMark.setAttribute('aria-hidden', 'true');
    restoreMark.append(restoreSessionIcon());
    chip.append(
      sessionFolderIcon(),
      element('span', 'session-folder-chip-name', entry.prefix),
    );
    if (alertStatus) {
      const alertDot = element('span', `presence ${alertStatus} session-chip-dot`);
      alertDot.setAttribute('aria-hidden', 'true');
      chip.append(alertDot);
    }
    chip.append(
      element('span', 'session-folder-chip-count', entry.items.length),
      restoreMark,
    );
    chip.addEventListener('click', () => {
      setSessionFolderMinimizedState(entry.prefix, false);
      [...$('#threadList').querySelectorAll('[data-session-folder]')]
        .find((folder) => folder.dataset.sessionFolder === entry.prefix)
        ?.querySelector('.session-folder-summary')?.focus({ preventScroll: true });
    });
    dock.append(chip);
  }
  return dock;
}

const FOLDED_ICON_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 3 7.5 12 12l9-4.5L12 3Z"/><path d="m3 12 9 4.5 9-4.5M3 16.5 12 21l9-4.5"/></svg>';
const SESSIONS_ICON_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="m7.5 9.5 3 2.5-3 2.5M12.5 14.5h4"/></svg>';

function collapsedStationDock(station, sessionsSummary = null) {
  const navItems = station?.navItems || [];
  const bots = station?.bots || [];
  const hasSessions = Boolean(sessionsSummary);
  if (!navItems.length && !bots.length && !hasSessions) return null;
  const dock = element('div', 'session-station-dock');
  dock.setAttribute('aria-label', '已收起的导航与 Bot');
  for (const item of navItems) {
    const countNode = item.count > 0
      ? element('span', `session-collapsed-badge${item.isAlert ? ' is-alert' : ''}`, item.count > 99 ? '99+' : String(item.count))
      : null;
    if (item.key === 'bots') {
      const label = `展开 ${item.label}${item.count > 0 ? `（${item.count}）` : ''}`;
      const chip = element('button', `session-folder-chip session-nav-chip${item.active ? ' contains-active' : ''}`);
      chip.type = 'button';
      chip.dataset.openCollapsedNav = item.key;
      chip.title = label;
      chip.setAttribute('aria-label', label);
      chip.innerHTML = item.icon;
      chip.append(element('span', 'session-folder-chip-name', item.label));
      if (item.alertStatus) {
        const dot = element('span', `presence ${item.alertStatus} session-chip-dot`);
        dot.setAttribute('aria-hidden', 'true');
        chip.append(dot);
      }
      if (countNode) chip.append(countNode);
      const restoreMark = element('span', 'session-folder-chip-restore');
      restoreMark.setAttribute('aria-hidden', 'true');
      restoreMark.append(restoreSessionIcon());
      chip.append(restoreMark);
      chip.addEventListener('click', () => workstation?.openCollapsedNav?.(item.key, chip));
      dock.append(chip);
      continue;
    }
    const openLabel = `打开 ${item.label}${item.count > 0 ? `（${item.count}）` : ''}`;
    const restoreLabel = `将 ${item.label} 恢复到顶部导航`;
    const row = element('div', 'session-collapsed-item');
    const btn = element('button', `session-item-chip session-nav-chip${item.active ? ' active' : ''}`);
    btn.type = 'button';
    btn.dataset.openCollapsedNav = item.key;
    btn.title = openLabel;
    btn.setAttribute('aria-label', openLabel);
    btn.innerHTML = item.icon;
    btn.append(element('span', 'session-item-chip-name', item.label));
    if (countNode) btn.append(countNode);
    btn.addEventListener('click', () => workstation?.openCollapsedNav?.(item.key, btn));
    const restoreBtn = element('button', 'session-collapsed-restore');
    restoreBtn.type = 'button';
    restoreBtn.dataset.restoreCollapsedNav = item.key;
    restoreBtn.title = '恢复到顶部导航';
    restoreBtn.setAttribute('aria-label', restoreLabel);
    restoreBtn.append(restoreSessionIcon());
    restoreBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      workstation?.restoreCollapsedNav?.(item.key);
    });
    row.append(btn, restoreBtn);
    dock.append(row);
  }
  if (hasSessions) {
    const label = `展开 Sessions${sessionsSummary.count > 0 ? `（${sessionsSummary.count} 个会话）` : ''}`;
    const chip = element('button', `session-folder-chip session-nav-chip${sessionsSummary.active ? ' contains-active' : ''}`);
    chip.type = 'button';
    chip.dataset.restoreSessionsSection = '';
    chip.title = label;
    chip.setAttribute('aria-label', label);
    chip.innerHTML = SESSIONS_ICON_SVG;
    chip.append(element('span', 'session-folder-chip-name', 'Sessions'));
    if (sessionsSummary.alertStatus) {
      const dot = element('span', `presence ${sessionsSummary.alertStatus} session-chip-dot`);
      dot.setAttribute('aria-hidden', 'true');
      chip.append(dot);
    }
    if (sessionsSummary.count > 0) {
      chip.append(element('span', 'session-collapsed-badge', sessionsSummary.count > 99 ? '99+' : String(sessionsSummary.count)));
    }
    const restoreMark = element('span', 'session-folder-chip-restore');
    restoreMark.setAttribute('aria-hidden', 'true');
    restoreMark.append(restoreSessionIcon());
    chip.append(restoreMark);
    chip.addEventListener('click', () => {
      setSessionsSectionMinimizedState(false, { expand: true });
      $('#sessionsToggle')?.focus({ preventScroll: true });
    });
    dock.append(chip);
  }
  for (const bot of bots) {
    const openLabel = `打开 ${bot.name}（${bot.label}）`;
    const restoreLabel = `将 ${bot.name} 恢复到 Bots`;
    const row = element('div', 'session-collapsed-item');
    const btn = element('button', `session-item-chip session-bot-chip${bot.active ? ' active' : ''}${bot.live ? '' : ' is-offline'}`);
    btn.type = 'button';
    btn.dataset.openCollapsedBot = bot.id;
    btn.dataset.status = bot.live ? bot.tone : 'offline';
    btn.title = openLabel;
    btn.setAttribute('aria-label', openLabel);
    const dot = element('span', `presence ${bot.live ? bot.tone : 'offline'} session-chip-dot`);
    dot.setAttribute('aria-hidden', 'true');
    btn.append(dot, element('span', 'session-item-chip-name', bot.name));
    if (bot.roleLabel) btn.append(element('span', 'session-collapsed-role', bot.roleLabel));
    btn.addEventListener('click', () => { void workstation?.openCollapsedBot?.(bot.id, btn); });
    const restoreBtn = element('button', 'session-collapsed-restore');
    restoreBtn.type = 'button';
    restoreBtn.dataset.restoreCollapsedBot = bot.id;
    restoreBtn.title = '恢复到 Bots';
    restoreBtn.setAttribute('aria-label', restoreLabel);
    restoreBtn.append(restoreSessionIcon());
    restoreBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      workstation?.restoreCollapsedBot?.(bot.id);
    });
    row.append(btn, restoreBtn);
    dock.append(row);
  }
  return dock;
}

function minimizedThreadsDrawer(folders, threads, { folderPrefix = '', station = null, sessionsSummary = null } = {}) {
  const navItems = folderPrefix ? [] : (station?.navItems || []);
  const bots = folderPrefix ? [] : (station?.bots || []);
  const foldedSessionsSection = folderPrefix ? null : sessionsSummary;
  const count = navItems.length + bots.length + (foldedSessionsSection ? 1 : 0) + folders.length + threads.length;
  const inFolder = Boolean(folderPrefix);
  const allThreads = [...threads, ...folders.flatMap((entry) => entry.items)];
  const containsActive = allThreads.some(isThreadActive)
    || navItems.some((item) => item.active)
    || bots.some((bot) => bot.active)
    || Boolean(foldedSessionsSection?.active);
  let alertStatus = collapsedThreadsAlertStatus(allThreads);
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
  const drawer = element('details', `session-collapsed-drawer${inFolder ? ' in-folder' : ' is-top-section'}${containsActive ? ' contains-active' : ''}`);
  if (inFolder) drawer.dataset.collapsedDrawerFolder = folderPrefix;
  else drawer.dataset.collapsedDrawer = 'root';
  drawer.open = inFolder ? state.openInFolderCollapsedDrawers.has(folderPrefix) : state.collapsedSessionsDrawerOpen;
  const summary = element('summary', inFolder ? 'session-collapsed-summary' : 'session-collapsed-summary station-entry station-top-entry');
  summary.setAttribute('aria-label', `Folded，共 ${count} 项`);
  const body = element('div', 'session-collapsed-body');
  if (inFolder) {
    const chevron = element('span', 'session-collapsed-chevron', '›');
    chevron.setAttribute('aria-hidden', 'true');
    const restoreAll = element('button', 'session-collapsed-restore-all', '全部展开');
    restoreAll.type = 'button';
    restoreAll.disabled = state.sessionClosePending;
    restoreAll.dataset.restoreAllCollapsed = folderPrefix;
    restoreAll.title = '全部展开';
    restoreAll.setAttribute('aria-label', '全部展开 Folded 项');
    restoreAll.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      restoreAllCollapsedThreads({ folderPrefix });
    });
    summary.append(
      chevron,
      element('span', 'session-collapsed-label', 'Folded'),
      element('span', 'session-collapsed-count', count),
    );
    if (alertStatus) {
      const alertDot = element('span', `presence ${alertStatus} session-collapsed-alert`);
      alertDot.setAttribute('aria-hidden', 'true');
      summary.append(alertDot);
    }
    summary.append(restoreAll);
    if (threads.length) body.append(minimizedThreadsDock(threads, { inFolder: true }));
  } else {
    summary.innerHTML = FOLDED_ICON_SVG;
    summary.append(element('span', 'session-collapsed-label', 'Folded'));
    if (alertStatus) {
      const alertDot = element('span', `presence ${alertStatus} session-collapsed-alert`);
      alertDot.setAttribute('aria-hidden', 'true');
      summary.append(alertDot);
    }
    summary.append(element('span', 'session-collapsed-count station-badge station-badge-muted', count > 99 ? '99+' : String(count)));
    const chevron = element('span', 'station-chevron session-collapsed-chevron');
    chevron.setAttribute('aria-hidden', 'true');
    const restoreAll = element('button', 'session-collapsed-restore-all is-icon');
    restoreAll.type = 'button';
    restoreAll.disabled = state.sessionClosePending;
    restoreAll.dataset.restoreAllCollapsed = '';
    restoreAll.title = '全部展开';
    restoreAll.setAttribute('aria-label', '全部展开 Folded 项');
    restoreAll.append(restoreSessionIcon());
    restoreAll.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      restoreAllCollapsedThreads({ folderPrefix: '' });
    });
    summary.append(chevron, restoreAll);
    const stationNode = collapsedStationDock(station, foldedSessionsSection);
    if (stationNode) body.append(stationNode);
    if (folders.length) body.append(minimizedThreadFoldersDock(folders));
    if (threads.length) body.append(minimizedThreadsDock(threads, { inFolder: false }));
    const footerRestore = element('button', 'session-collapsed-footer-restore', '全部展开');
    footerRestore.type = 'button';
    footerRestore.disabled = state.sessionClosePending;
    footerRestore.dataset.restoreAllCollapsed = '';
    footerRestore.title = '全部展开回上方';
    footerRestore.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      restoreAllCollapsedThreads({ folderPrefix: '' });
    });
    body.append(footerRestore);
  }
  drawer.append(summary, body);
  drawer.addEventListener('toggle', () => setCollapsedSessionsDrawerOpen(drawer.open, folderPrefix));
  return drawer;
}

function applySessionSearchCollapsed(collapsed, { persist = true, focus = false } = {}) {
  const next = Boolean(collapsed);
  state.sessionSearchCollapsed = persist ? saveSessionSearchCollapsed(localStorage, next) : next;
  if (next) document.documentElement.dataset.sessionSearch = 'collapsed';
  else delete document.documentElement.dataset.sessionSearch;
  $('#sessionSearchToggle')?.setAttribute('aria-expanded', String(!next));
  const input = $('#sessionSearch');
  if (next && input?.value) {
    input.value = '';
    renderThreadList();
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
  renderThreadList();
});

function renderThreadList({ force = false } = {}) {
  workfilesPanel?.sync();
  alwaysOnPanel?.sync();
  workstation?.sync();
  const checkpoint = state.thread?.tmux?.checkpoint;
  const target = workstationTarget(currentWorkfilesTarget());
  renderSessionProgress($('#sessionProgress'), checkpoint, {
    key: JSON.stringify([state.provider, state.thread?.id, state.thread?.tmux?.name, state.thread?.tmux?.createdAt, checkpoint?.taskId]),
    onRespond: async () => {
      if ($('#progressDialog').open) $('#progressDialog').close();
      closeDrawer();
      $('#composerInput').focus({ preventScroll: true });
      if (target && checkpoint?.progress?.sourceTurnId) await revealSourceTurn(target, checkpoint.progress.sourceTurnId);
    },
  });
  const list = $('#threadList');
  const { visible: rawVisible, hidden, botCount } = sidebarThreadPartition();
  const visible = sortSessionsStable(rawVisible, (thread) => thread.tmux?.name || thread.name || thread.id);
  const recentPool = sessionVisibilityPartition().visible;
  if (state.threads.length > 0) {
    const liveNames = new Set(state.threads.map((thread) => thread.tmux?.name).filter(Boolean));
    workspaceTabs.pruneSessions(liveNames, { activeTabId: currentActiveWorkspaceTabId() });
    workspaceTabs.seedIfEmpty(recentPool, state.recentSessions, {
      activeName: state.thread?.tmux?.name || '',
      getName: (thread) => thread.tmux?.name || thread.name || thread.id,
    });
  } else {
    workspaceTabs.enforcePolicy({ activeTabId: currentActiveWorkspaceTabId() });
  }
  const recentSig = computeRecentThreadsSignature();
  syncSessionVisibilityButton(hidden.length);
  if ($('#sessionVisibilityDialog').open) updateSessionVisibilitySummary();
  const query = $('#sessionSearch')?.value || '';
  const searchPool = query.trim()
    ? sortSessionsStable(sessionVisibilityPartition().visible, (thread) => thread.tmux?.name || thread.name || thread.id)
    : visible;
  const signature = computeThreadListSignature(searchPool, hidden.length, query, botCount, recentSig);
  if (!force && signature === threadListRenderSignature) return;
  threadListRenderSignature = signature;
  renderRecentTopbar();
  const scrollHost = $('#sidebarScroll');
  const scrollTop = scrollHost ? scrollHost.scrollTop : list.scrollTop;
  const collapsedHost = $('#collapsedSessionsHost');
  const scope = $('#threadDrawer') || list;
  const focusedThread = document.activeElement?.closest?.('[data-thread-id]');
  const focusedThreadId = focusedThread?.dataset.threadId;
  const focusedTmuxSession = focusedThread?.dataset.tmuxSession;
  const focusedProgress = Boolean(document.activeElement?.closest?.('.thread-progress-button'));
  const focusedMinimizeSession = document.activeElement?.closest?.('[data-minimize-session]')?.dataset.minimizeSession;
  const focusedSessionChip = document.activeElement?.closest?.('[data-restore-session]')?.dataset.restoreSession;
  const focusedFolder = document.activeElement?.closest?.('[data-session-folder]')?.dataset.sessionFolder;
  const focusedFolderChip = document.activeElement?.closest?.('[data-restore-folder]')?.dataset.restoreFolder;
  const focusedCollapsedNav = document.activeElement?.closest?.('[data-open-collapsed-nav]')?.dataset.openCollapsedNav;
  const focusedCollapsedBot = document.activeElement?.closest?.('[data-open-collapsed-bot]')?.dataset.openCollapsedBot;
  const stationCollapsed = workstation?.collapsedState?.() || { signature: '', navItems: [], bots: [] };
  const searching = Boolean(query.trim());
  const buildFoldedSessionsSummary = (threadsInSection) => {
    if (searching || !state.sessionsSectionMinimized) return null;
    return {
      count: threadsInSection.length,
      active: threadsInSection.some(isThreadActive),
      alertStatus: collapsedThreadsAlertStatus(threadsInSection),
    };
  };
  const renderCollapsedHost = (drawerNode) => {
    if (!collapsedHost) return;
    if (drawerNode) {
      collapsedHost.replaceChildren(drawerNode);
      collapsedHost.hidden = false;
    } else {
      collapsedHost.replaceChildren();
      collapsedHost.hidden = true;
    }
  };
  if (!searching && !visible.length) {
    syncSessionsSectionChrome({ count: 0, searching: false });
    list.replaceChildren(threadListEmpty(hidden.length, botCount));
    const foldedSessions = buildFoldedSessionsSummary([]);
    const hasDrawer = Boolean(stationCollapsed.navItems.length || stationCollapsed.bots.length || foldedSessions);
    renderCollapsedHost(hasDrawer ? minimizedThreadsDrawer([], [], { station: stationCollapsed, sessionsSummary: foldedSessions }) : null);
    if (scrollHost) scrollHost.scrollTop = scrollTop;
    return;
  }
  const indexByThread = new Map(visible.map((thread, index) => [thread, index]));
  const matches = filterSessionNames(searchPool, query, thread => thread.tmux?.name || thread.name || thread.preview);
  if (!matches.length) {
    syncSessionsSectionChrome({ count: 0, searching });
    list.textContent = '没有匹配的会话，请更换关键词';
    renderCollapsedHost(null);
    if (scrollHost) scrollHost.scrollTop = scrollTop;
    return;
  }
  const entries = searching ? matches.map(item => ({ type: 'session', item })) : groupSessionsByPrefix(matches, state.folderSessionPrefixes, (thread) => thread.tmux?.name);
  const visibleFolderNodes = [];
  const minimizedFolders = [];
  const minimizedLooseThreads = [];
  const looseThreadNodes = [];
  const displayedThreads = [];
  for (const entry of entries) {
    if (entry.type === 'folder') {
      if (state.minimizedSessionFolders.includes(entry.prefix)) minimizedFolders.push(entry);
      else {
        visibleFolderNodes.push(threadFolder(entry, indexByThread));
        displayedThreads.push(...entry.items);
      }
    } else if (!searching && entry.item.tmux?.name && state.minimizedSessions.includes(entry.item.tmux.name)) {
      minimizedLooseThreads.push(entry.item);
    } else {
      looseThreadNodes.push(threadRow(entry.item, indexByThread.has(entry.item) ? indexByThread.get(entry.item) : -1));
      displayedThreads.push(entry.item);
    }
  }
  syncSessionsSectionChrome({ count: displayedThreads.length, searching });
  const drawerStation = searching ? null : stationCollapsed;
  const foldedSessions = buildFoldedSessionsSummary(displayedThreads);
  const hasCollapsedDrawer = Boolean(
    !searching && (
      minimizedFolders.length
      || minimizedLooseThreads.length
      || foldedSessions
      || drawerStation?.navItems?.length
      || drawerStation?.bots?.length
    ),
  );
  list.replaceChildren(...visibleFolderNodes, ...looseThreadNodes);
  renderCollapsedHost(hasCollapsedDrawer ? minimizedThreadsDrawer(minimizedFolders, minimizedLooseThreads, { station: drawerStation, sessionsSummary: foldedSessions }) : null);
  if (focusedThreadId) {
    [...scope.querySelectorAll('[data-thread-id]')]
      .find((row) => row.dataset.threadId === focusedThreadId && row.dataset.tmuxSession === focusedTmuxSession
        && row.classList.contains('thread-progress-button') === focusedProgress)
      ?.focus({ preventScroll: true });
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
  if (!dropdown.hidden) {
    closeRecentDropdown();
    return;
  }
  const tabs = workspaceTabs.getTabs();
  renderWorkspaceDropdownMenu(dropdown, tabs, {
    activeTabId: currentActiveWorkspaceTabId(),
    getSessionMeta: getThreadTabMeta,
    onSelect: (tab) => { void activateWorkspaceTab(tab); },
    onClose: closeWorkspaceTabAction,
    disabled: state.sessionClosePending,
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

function renderHeader() {
  const details = providerDetails();
  $('#providerGlyph').textContent = details.glyph;
  $('#providerName').textContent = details.name;
  $('#welcomeMark').textContent = details.glyph;
  $('#hostLabel').textContent = state.hostname || location.hostname || '服务器';
  $('#threadTitle').textContent = state.thread?.tmux?.title || state.thread?.name || state.thread?.preview || '新对话';
  const active = threadExecutionState(state.thread) === 'working';
  $('#composerInput').placeholder = state.thread?.readOnly && !state.thread?.tmux?.name
    ? '当前会话只读'
    : active ? '跟进当前任务' : state.thread?.tmux?.name ? `参与 ${details.name} 会话` : `给 ${details.name} 发消息`;
  const cwd = state.thread?.cwd || state.cwd || state.defaultCwd || '工作目录';
  $('#cwdLabel').textContent = compactPath(cwd);
  $('#cwdButton').title = cwd;
  const headerCloseBtn = $('#headerCloseSessionButton');
  if (headerCloseBtn) {
    const activeTmux = state.thread?.tmux?.name || '';
    headerCloseBtn.hidden = !activeTmux;
    headerCloseBtn.disabled = !activeTmux || state.sessionClosePending || Boolean(state.threadOpening);
    headerCloseBtn.title = activeTmux ? `关闭当前会话“${activeTmux}”` : '关闭当前会话';
    headerCloseBtn.setAttribute('aria-label', headerCloseBtn.title);
  }
  renderRecentTopbar();
  renderComposerState();
}

function compactPath(value) {
  const parts = String(value || '').split('/').filter(Boolean);
  if (parts.length <= 2) return value || '工作目录';
  return `…/${parts.slice(-2).join('/')}`;
}

function statusText(status) {
  return { inProgress: '运行中', running: '运行中', failed: '失败', errored: '失败', interrupted: '已中止', declined: '已拒绝', completed: '已结束' }[status] || '状态未知';
}

function safeJson(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); }
  catch { return String(value); }
}

function clippedText(value, limit = 80_000) {
  const text = String(value || '');
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n… 内容过长，已在手机界面截断 …`;
}

function updateToolCard(details, { id, icon, title, body, status, className = '' }) {
  const nextClass = `tool-card ${className}`.trim();
  if (details.className !== nextClass) details.className = nextClass;
  const nextId = id || '';
  if (details.dataset.itemId !== nextId) details.dataset.itemId = nextId;
  const iconNode = details.querySelector(':scope > summary > .tool-icon');
  const titleNode = details.querySelector(':scope > summary > .tool-title');
  const statusNode = details.querySelector(':scope > summary > .tool-status');
  const nextTitle = title || 'Agent 操作';
  const nextStatusClass = `tool-status ${status === 'inProgress' ? 'running' : status === 'failed' ? 'failed' : ''}`.trim();
  const nextStatusText = statusText(status);
  if (iconNode && iconNode.textContent !== icon) iconNode.textContent = icon;
  if (titleNode && titleNode.textContent !== nextTitle) titleNode.textContent = nextTitle;
  if (statusNode) {
    if (statusNode.className !== nextStatusClass) statusNode.className = nextStatusClass;
    if (statusNode.textContent !== nextStatusText) statusNode.textContent = nextStatusText;
  }
  const nextBody = body ? clippedText(body) : '';
  const bodyNode = details.querySelector(':scope > pre.tool-body');
  if (nextBody) {
    if (bodyNode) {
      if (bodyNode.textContent !== nextBody) {
        const atBottom = bodyNode.scrollHeight - bodyNode.clientHeight - bodyNode.scrollTop < 24;
        const prevTop = bodyNode.scrollTop;
        const prevLeft = bodyNode.scrollLeft;
        bodyNode.textContent = nextBody;
        bodyNode.scrollLeft = prevLeft;
        bodyNode.scrollTop = atBottom ? bodyNode.scrollHeight : prevTop;
      }
    } else {
      details.append(element('pre', 'tool-body', nextBody));
    }
  } else if (bodyNode) {
    bodyNode.remove();
  }
  return details;
}

function toolCard({ id, icon, title, body, status, className = '' }) {
  const details = element('details', `tool-card ${className}`.trim());
  details.dataset.itemId = id || '';
  const summary = element('summary');
  const statusNode = element('span', `tool-status ${status === 'inProgress' ? 'running' : status === 'failed' ? 'failed' : ''}`.trim(), statusText(status));
  summary.append(element('span', 'tool-icon', icon), element('span', 'tool-title', title || 'Agent 操作'), statusNode);
  details.append(summary);
  if (body) details.append(element('pre', 'tool-body', clippedText(body)));
  return details;
}

function skillCard({ label, description }) {
  const row = element('div', 'skill-row');
  row.append(
    element('code', 'skill-name', label),
    element('span', 'skill-description', description || ''),
  );
  return row;
}

function commandPendingMessage(text) {
  const command = text.match(/^\/\S+/)?.[0];
  if (command === '/model') {
    const label = text.slice(command.length).trim();
    return label ? `正在切换到 ${label}…` : '正在切换模型…';
  }
  if (command === '/status') return '正在读取状态…';
  if (command === '/usage') return '正在读取用量…';
  return '正在发送…';
}

function modelRowButton({ label, description }, selected, getScope, menuText) {
  const button = element('button', `model-row${label === selected ? ' primary' : ''}`);
  button.type = 'button';
  button.append(
    element('code', 'model-name', label),
    element('span', 'model-description', description || '点击选择'),
  );
  button.addEventListener('click', async () => {
    const target = {
      provider: state.provider,
      threadId: state.thread?.id,
      tmuxSession: state.thread?.tmux?.name,
    };
    if (!target.threadId || !target.tmuxSession || composerRequestGate.pending || state.threadOpening) return;
    await composerRequestGate.run(async () => {
      setLiveMessage(`正在选择 ${label}…`);
      try {
        const result = await agentRequest('selectSessionModel', { ...target, option: label,
          menuText,
          ...(getScope ? { scope: getScope() } : {}) });
        if (state.provider !== target.provider || state.thread?.id !== target.threadId
          || state.thread?.tmux?.name !== target.tmuxSession) return;
        if (result?.terminalOutput) {
          state.thread.tmux.commandOutput = normalizeSessionCommandOutput(target.provider, '/model', result);
          setLiveMessage('请确认当前模型选项。');
          scheduleThreadRender(true);
        } else if (result?.completed === true) {
          delete state.thread.tmux.commandOutput;
          dismissCommandDialog();
          setLiveMessage('模型设置已更新。');
        } else {
          setLiveMessage('模型选择结果未确认，请检查终端或重新打开 /model。');
        }
      } catch (error) {
        if (state.provider === target.provider && state.thread?.id === target.threadId
          && state.thread?.tmux?.name === target.tmuxSession) setLiveMessage(error.message);
      }
    });
  });
  return button;
}

function modelCommandDialog(commandOutput) {
  const parsed = commandOutput.parsed || parseModelCommandOutput(commandOutput.text);
  const panel = element('div', 'model-panel');
  let scope;
  if (parsed.scopeSelection) {
    const label = element('label', 'model-scope', '应用范围 ');
    scope = element('select', 'model-scope-select');
    for (const [value, text] of [['session', '仅当前会话'], ['default', '设为默认']]) {
      const option = element('option', '', text); option.value = value; scope.append(option);
    }
    label.append(scope); panel.append(label);
  }
  if (parsed.items.length) {
    const list = element('div', 'model-list');
    parsed.items.forEach((item) => list.append(modelRowButton(item, parsed.selected, scope ? () => scope.value : undefined, commandOutput.text)));
    panel.append(list);
  }
  if (parsed.notes.length) {
    const details = element('details', 'model-raw');
    details.append(
      element('summary', '', '原始输出'),
      element('pre', 'model-raw-body', parsed.notes.join('\n')),
    );
    panel.append(details);
  }
  if (!parsed.items.length && !parsed.notes.length) {
    panel.append(element('pre', 'terminal-live-output', commandOutput.text));
  }
  return {
    kicker: 'MODEL',
    title: /reasoning/iu.test(parsed.heading) ? '选择推理强度' : '选择模型',
    summary: [parsed.selected && `当前 ${parsed.selected}`, parsed.count]
      .filter(Boolean).join(' · ') || parsed.heading || '选择后立即应用到当前会话',
    content: panel,
    focusSelector: '.model-row.primary, .model-row',
  };
}

function skillsCommandDialog(commandOutput) {
  const parsed = commandOutput.parsed || parseSkillsCommandOutput(commandOutput.text);
  const panel = element('div', 'skills-panel');
  if (parsed.items.length) {
    const list = element('div', 'skills-list');
    parsed.items.forEach((item) => list.append(skillCard(item)));
    panel.append(list);
  }
  if (parsed.notes.length) {
    const details = element('details', 'skills-raw');
    details.append(
      element('summary', '', '原始输出'),
      element('pre', 'skills-raw-body', parsed.notes.join('\n')),
    );
    panel.append(details);
  }
  if (!parsed.items.length && !parsed.notes.length) {
    panel.append(element('pre', 'terminal-live-output', commandOutput.text));
  }
  return {
    kicker: 'SKILLS',
    title: parsed.heading || 'Skills',
    summary: parsed.count || `${parsed.items.length || parsed.notes.length || 0} 项`,
    content: panel,
  };
}

function commandDialogPresentation(commandOutput) {
  const normalized = commandOutput.kind ? commandOutput : normalizeSessionCommandOutput(
    state.provider, commandOutput.command, { terminalOutput: commandOutput.text },
  );
  if (normalized?.kind === 'modelSelection') return modelCommandDialog(normalized);
  if (normalized?.kind === 'commandSelection') return selectionCommandDialog(normalized);
  if (normalized?.kind === 'skills') {
    return skillsCommandDialog(normalized);
  }
  const output = element('pre', 'terminal-live-output command-output-body', commandOutput.text);
  output.tabIndex = 0;
  return {
    kicker: 'COMMAND',
    title: commandOutput.command || '命令结果',
    summary: '命令输出',
    content: output,
    focusSelector: '.command-output-body',
  };
}

let pendingMenuNavigation = null;

function revealCommandCursor(cursor) {
  const output = cursor?.parentElement;
  if (!output?.isConnected) return;
  const { top, bottom } = cursor.getBoundingClientRect(), bounds = output.getBoundingClientRect();
  if (top < bounds.top || bottom > bounds.bottom) output.scrollTop += top - bounds.top - output.clientHeight / 2;
}

function selectionCommandDialog(commandOutput) {
  const panel = element('div', 'model-panel');
  const { parsed } = commandOutput;
  const list = element('div', parsed.dashboard ? 'command-tabs' : 'model-list');
  const thread = state.thread;
  const target = { provider: state.provider, threadId: thread.id, tmuxSession: thread.tmux.name };
  const native = target.provider === 'agy' && parsed.dashboard;
  const current = (menu) => state.provider === target.provider && state.thread?.id === target.threadId
    && state.thread?.tmux?.name === target.tmuxSession && currentCommandOutput(state.thread)?.text === menu.text;
  const choose = async (option, input) => {
    if (state.threadOpening || !current(commandOutput)) return;
    const move = native && (option === '↑' || option === '↓');
    if (composerRequestGate.pending) {
      if (native && (move || option === 'Enter')) pendingMenuNavigation?.(option);
      return;
    }
    await composerRequestGate.run(async () => {
      let menu = commandOutput;
      const choices = [option];
      if (move) {
        // Serialize rapid arrows against the menu returned by the preceding key.
        // A confirmation ends the sequence; nothing may spill into a submenu.
        pendingMenuNavigation = next => {
          if (!current(menu)) return;
          choices.push(next);
          if (next === 'Enter') pendingMenuNavigation = null;
        };
      }
      try {
        while (choices.length && current(menu)) {
          const choice = choices.shift();
          const result = await agentRequest('selectSessionCommand', { ...target, command: menu.command,
            option: choice, menuText: menu.text, ...(input !== undefined ? { input } : {}) });
          const next = result.terminalOutput && normalizeSessionCommandOutput(target.provider, menu.command, result);
          if (!current(menu) && !(native && next && current(next))) return;
          if (result.unconfirmed) {
            dismissCommandDialog();
            setLiveMessage('选择已发送但结果尚未确认，请检查终端，勿重复提交。');
          } else if (next) {
            setCommandOutput(state.thread, next);
            scheduleThreadRender(!native);
            if (move && next.command === menu.command && next.parsed?.heading === menu.parsed.heading) {
              menu = next;
              continue;
            }
          } else if (result.completed) dismissCommandDialog();
          return;
        }
      } catch (error) {
        if (current(menu)) {
          $('#commandDialogSummary').textContent = error.message;
          setLiveMessage(error.message);
        }
      } finally {
        if (move) pendingMenuNavigation = null;
      }
    });
  };
  if (native) {
    panel.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (event.key === 'Enter' && event.target.closest('button')) return;
      const key = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Enter: 'Enter' }[event.key];
      const item = key && parsed.items.find(action => action.key === key);
      if (!item) return;
      event.preventDefault();
      if (!event.repeat || (!composerRequestGate.pending && key !== 'Enter')) choose(item.label);
    });
  }
  let models, output;
  if (parsed.models?.length) {
    models = element('select', 'action-button');
    models.setAttribute('aria-label', '预选模型');
    for (const name of parsed.models) models.add(new Option(name, name, false, name === parsed.highlighted));
    models.addEventListener('change', () => choose(models.value));
    panel.append(models);
  }
  if (native) panel.append(list);
  const renderPane = text => {
    const row = /^[ \t]*> [^\n]+/m.exec(text);
    if (!row) { output.textContent = text; return; }
    const cursor = element('mark', 'command-cursor', row[0]);
    output.replaceChildren(text.slice(0, row.index), cursor, text.slice(row.index + row[0].length));
    revealCommandCursor(cursor);
  };
  if (parsed.dashboard) {
    output = element('pre', 'terminal-live-output command-output-body', commandOutput.text);
    if (native) {
      output.tabIndex = 0;
      renderPane(commandOutput.text);
    }
    panel.append(output);
  }
  if (parsed.textEntry) {
    const form = element('form', 'command-tabs');
    const input = element('input', 'action-button');
    input.placeholder = '输入菜单文本';
    input.setAttribute('aria-label', input.placeholder);
    input.maxLength = 512;
    const send = element('button', 'action-button', '输入');
    form.append(input, send);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (input.value) choose('输入', input.value);
    });
    panel.append(form);
  }
  parsed.items.forEach((item, index) => {
    const button = element('button', parsed.dashboard ? 'action-button' : `model-row${index === parsed.cursor ? ' primary' : ''}`);
    button.type = 'button';
    button.append(element('span', 'model-name', item.label), element('span', 'model-description', item.description));
    button.addEventListener('click', () => choose(item.label));
    list.append(button);
  });
  if (!native) panel.append(list);
  if (parsed.notes.length) panel.append(element('pre', 'terminal-live-output', parsed.notes.join('\n')));
  return { kicker: 'COMMAND', title: commandOutput.command, summary: parsed.heading, content: panel,
    update: native && (next => {
      const p = next.parsed;
      if (!p?.dashboard || next.kind !== 'commandSelection' || p.heading !== parsed.heading
        || p.textEntry !== parsed.textEntry || Boolean(p.models?.length) !== Boolean(models)
        || JSON.stringify(p.items) !== JSON.stringify(parsed.items) || JSON.stringify(p.notes) !== JSON.stringify(parsed.notes)) return false;
      if (models) {
        if (JSON.stringify(p.models) !== JSON.stringify(commandOutput.parsed.models)) {
          models.replaceChildren(...p.models.map(name => new Option(name, name)));
        }
        if (models.value !== p.highlighted) models.value = p.highlighted;
      }
      commandOutput = next;
      renderPane(next.text);
      return true;
    }),
    focusSelector: native ? '.command-output-body' : parsed.dashboard ? '.command-tabs button' : '.model-row.primary, .model-row' };
}

function openCommandDialog(commandOutput) {
  const dialog = $('#commandDialog');
  const viewKey = JSON.stringify([state.provider, state.thread?.id, state.thread?.tmux?.name, commandOutput.command]);
  const commandKey = `${viewKey}:${commandOutput.text}`;
  if (dialog.open && dialog.dataset.commandKey === commandKey) return;
  if (dialog.open && dialog.dataset.viewKey === viewKey && dialog._updateMenu?.(commandOutput)) {
    dialog.dataset.commandKey = commandKey;
    $('#commandDialogSummary').textContent = commandOutput.parsed.heading;
    return;
  }
  const presentation = commandDialogPresentation(commandOutput);
  $('#commandDialogKicker').textContent = presentation.kicker;
  $('#commandDialogTitle').textContent = presentation.title;
  $('#commandDialogSummary').textContent = presentation.summary;
  $('#commandDialogContent').replaceChildren(presentation.content);
  dialog._updateMenu = presentation.update || null;
  dialog.dataset.viewKey = viewKey;
  dialog.dataset.commandKey = commandKey;
  if (!dialog.open) {
    $('#composerInput').blur();
    dialog.showModal();
  }
  requestAnimationFrame(() => {
    if (!dialog.open || !presentation.content.isConnected) return;
    revealCommandCursor(dialog.querySelector('.command-cursor'));
    const target = (presentation.focusSelector && dialog.querySelector(presentation.focusSelector))
      || $('#commandDialogClose');
    target.focus({ preventScroll: true });
  });
}

async function closeCommandDialog() {
  const thread = state.thread;
  const commandOutput = currentCommandOutput(thread);
  const normalized = commandOutput?.kind ? commandOutput : normalizeSessionCommandOutput(
    state.provider, commandOutput?.command, { terminalOutput: commandOutput?.text },
  );
  if (!thread?.tmux?.name || !normalized?.dismissible) {
    dismissCommandDialog();
    return;
  }
  if (composerRequestGate.pending) return;
  const current = () => state.thread?.id === thread.id && state.thread?.provider === thread.provider
    && state.thread?.tmux?.name === thread.tmux.name && currentCommandOutput(state.thread)?.text === commandOutput.text;
  await composerRequestGate.run(async () => {
    try {
      // Explicit close is the only ordinary-input path that may dismiss a native
      // menu. The server rechecks its kind; Escape must never interrupt a turn.
      const result = await agentRequest('dismissSessionCommand', {
        provider: thread.provider, threadId: thread.id, tmuxSession: thread.tmux.name,
        command: commandOutput.command, ...(thread.provider === 'agy' ? { menuText: commandOutput.text } : {}),
      });
      if (!current()) return;
      if (result?.commandOutput) {
        setCommandOutput(state.thread, result.commandOutput);
        scheduleThreadRender(true);
      } else dismissCommandDialog();
    } catch (error) {
      if (current()) {
        $('#commandDialogSummary').textContent = error.message;
        setLiveMessage(error.message);
      }
    }
  });
}

function dismissCommandDialog({ restoreFocus = true } = {}) {
  const dialog = $('#commandDialog');
  const commandOutput = currentCommandOutput(state.thread);
  if (commandOutput?.command?.startsWith('/')) {
    if (state.thread.provider === 'agy') setCommandOutput(state.thread, null);
    delete state.thread.tmux.commandOutput;
  }
  if (dialog.open) dialog.close();
  dialog._updateMenu = null;
  dialog.dataset.commandKey = '';
  $('#commandDialogContent').replaceChildren();
  scheduleThreadRender(false);
  if (restoreFocus) requestAnimationFrame(() => $('#composerInput').focus({ preventScroll: true }));
}

function syncCommandDialog(commandOutput) {
  const dialog = $('#commandDialog');
  if (commandOutput) {
    openCommandDialog(commandOutput);
    return;
  }
  if (dialog.open) dialog.close();
  dialog._updateMenu = null;
  dialog.dataset.commandKey = '';
  $('#commandDialogContent').replaceChildren();
}

let remoteImages;
function imageRenderer() {
  return remoteImages ||= createRemoteImages({ root: $('#transcript'), getToken: () => state.token });
}

function displayReply(node, item) {
  const text = item.text?.includes('codeck-autonomy') ? autonomyDisplayText(item.text) : item.text || '';
  const imagesKey = item.codeckImages?.length ? JSON.stringify(item.codeckImages) : '';
  if (node._replyFormat === state.replyFormat && node._replyText === text && node._replyImagesKey === imagesKey) {
    return;
  }
  node._replyFormat = state.replyFormat;
  node._replyText = text;
  node._replyImagesKey = imagesKey;
  node.classList.toggle('formatted-reply', state.replyFormat === 'formatted');
  if (state.replyFormat === 'formatted') {
    renderReplyMarkdown(node, text, item.codeckImages, ref => imageRenderer().figure(ref));
  } else {
    node.textContent = text;
    for (const ref of item.codeckImages || []) node.append(imageRenderer().figure(ref));
  }
}

function changeReplyFormat(format) {
  if (format === state.replyFormat) return;
  state.replyFormat = format;
  localStorage.setItem('codeck-remote-reply-format', format);
  const transcript = $('#transcript'), bottom = transcriptNearLatest(transcript);
  const edge = transcript.getBoundingClientRect().top;
  const anchor = !bottom && [...$('#turns').children].find(turn => turn.getBoundingClientRect().bottom > edge);
  const top = anchor && anchor.getBoundingClientRect().top;
  for (const node of transcript.querySelectorAll('.assistant-message')) {
    if (node._replyItem) displayReply(node, node._replyItem);
  }
  remoteImages?.prune();
  if (bottom) setTranscriptScrollTop(transcript, transcript.scrollHeight);
  else if (anchor) setTranscriptScrollTop(transcript, transcript.scrollTop + (anchor.getBoundingClientRect().top - top));
  syncTranscriptLatestButton();
}

function toolCardSpec(item) {
  if (item.type === 'reasoning') {
    const summary = Array.isArray(item.summary) ? item.summary.join('\n') : item.summary || item.text || '';
    return { id: item.id, icon: '◌', title: '思考过程', body: summary, status: item.status || 'completed', className: 'reasoning-card' };
  }
  if (item.type === 'commandExecution') {
    const command = Array.isArray(item.command) ? item.command.join(' ') : item.command || item.actions?.map((action) => action.command).filter(Boolean).join('\n') || '运行命令';
    const body = [command, item.aggregatedOutput || item.output || ''].filter(Boolean).join('\n\n');
    return { id: item.id, icon: '$_', title: command, body, status: item.status };
  }
  if (item.type === 'fileChange') {
    const paths = (item.changes || []).map((change) => change.path || change.file || '').filter(Boolean);
    const title = paths.length ? `修改 ${paths.length} 个文件` : '修改文件';
    return { id: item.id, icon: '±', title, body: safeJson(item.changes || item.patch || item.diff), status: item.status, className: 'file-card' };
  }
  if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    const name = item.tool || item.name || item.server || '工具调用';
    const body = [safeJson(item.arguments || item.input), safeJson(item.result || item.output || item.error)].filter(Boolean).join('\n\n');
    return { id: item.id, icon: '◇', title: name, body, status: item.status };
  }
  if (item.type === 'webSearch') {
    return { id: item.id, icon: '◎', title: item.query || '搜索网页', body: safeJson(item), status: item.status || 'completed' };
  }
  if (item.type === 'plan') {
    return { id: item.id, icon: '≡', title: '执行计划', body: item.text || safeJson(item.items || item), status: item.status || 'completed' };
  }
  if (item.type === 'collabAgentToolCall') {
    return { id: item.id, icon: '↗', title: item.tool || '子 Agent', body: safeJson(item), status: item.status };
  }
  if (['agentError', 'userMessage', 'agentMessage', 'terminalOutput'].includes(item.type) || item.codeckImages?.length) {
    return null;
  }
  return { id: item.id, icon: '·', title: item.type || 'Agent 事件', body: safeJson(item), status: item.status || 'completed' };
}

function itemNode(item, turn) {
  if (item.type === 'agentError') return element('div', 'turn-error', item.text);
  if (item.type === 'userMessage') {
    const node = element('div', 'message user-message', autonomyDisplayText(userMessageText(item)));
    for (const ref of item.codeckImages || []) node.append(imageRenderer().figure(ref));
    if (['accepted', 'received', 'unknown'].includes(item.delivery?.status)) {
      node.append(element('small', 'message-delivery-status', item.delivery.status === 'received'
        ? (state.provider === 'agy' && state.thread?.tmux?.status === 'working'
          ? 'Agent 已接收，等待当前轮完成后处理'
          : 'Agent 已接收')
        : item.delivery.status === 'unknown'
        ? '送达状态未知，可再次发送'
        : item.delivery.submissionStatus === 'unconfirmed'
        ? '提交未确认，可再次发送'
        : '等待 Agent 确认'));
    }
    if (item.id?.startsWith('delivery:')
      && (item.delivery?.status === 'unknown'
        || (item.delivery?.status === 'accepted' && item.delivery.submissionStatus === 'unconfirmed')
        || (item.delivery?.status === 'received' && item.delivery.dismissible && state.provider === 'agy' && state.thread?.tmux?.status === 'done'))
      && state.thread?.tmux?.name) {
      const target = { provider: state.provider, threadId: state.thread.id, tmuxSession: state.thread.tmux.name };
      const button = element('button', 'delivery-dismiss', '清除此提示');
      button.type = 'button'; button.title = '只清理未知回执，不重发消息、不删除对话记录';
      button.addEventListener('click', () => dismissDelivery(target, item.id.slice(9), button));
      node.append(button);
    }
    return node;
  }
  if (item.type === 'agentMessage') {
    const node = element('div', 'message assistant-message');
    node._replyItem = item;
    displayReply(node, item);
    if (effectiveTurnStatus(turn, state.thread, state.provider) === 'inProgress' && item === turn.items.at(-1)) node.classList.add('streaming');
    return node;
  }
  if (item.codeckImages?.length) {
    const node = element('div', 'message image-message');
    for (const ref of item.codeckImages) node.append(imageRenderer().figure(ref));
    return node;
  }
  if (item.type === 'terminalOutput') {
    const node = element('div', 'terminal-checkpoint');
    const output = element('pre', 'terminal-live-output', item.text || '');
    output.tabIndex = 0;
    output.setAttribute('aria-label', '打断前保留的 tmux 输出');
    node.append(element('div', 'terminal-checkpoint-label', '打断前的终端输出'), output);
    return node;
  }
  return toolCard(toolCardSpec(item));
}

function reconcileItemNode(existing, item, turn, agyStatus, itemKey) {
  const isStreaming = effectiveTurnStatus(turn, state.thread, state.provider) === 'inProgress' && item === turn.items.at(-1);
  if (existing && existing._codeckItem === item) {
    if (item.type === 'agentMessage') {
      existing.classList.toggle('streaming', isStreaming);
      return existing;
    }
    if (item.type !== 'userMessage' || !item.delivery || existing._codeckAgyStatus === agyStatus) {
      return existing;
    }
  }
  if (existing && existing._codeckItemType === item.type) {
    if (item.type === 'agentMessage' && existing.classList?.contains('assistant-message')) {
      existing._replyItem = item;
      existing._codeckItem = item;
      displayReply(existing, item);
      existing.classList.toggle('streaming', isStreaming);
      return existing;
    }
    const cardSpec = toolCardSpec(item);
    if (cardSpec && existing.classList?.contains('tool-card')) {
      updateToolCard(existing, cardSpec);
      existing._codeckItem = item;
      return existing;
    }
    if (item.type === 'terminalOutput' && existing.classList?.contains('terminal-checkpoint')) {
      const output = existing.querySelector('.terminal-live-output');
      const nextText = item.text || '';
      if (output && output.textContent !== nextText) output.textContent = nextText;
      existing._codeckItem = item;
      return existing;
    }
    if (item.type === 'agentError' && existing.classList?.contains('turn-error')) {
      if (existing.textContent !== item.text) existing.textContent = item.text;
      existing._codeckItem = item;
      return existing;
    }
  }
  const fresh = itemNode(item, turn);
  fresh._codeckItemKey = itemKey;
  fresh._codeckItemType = item.type;
  fresh._codeckItem = item;
  fresh._codeckAgyStatus = agyStatus;
  return fresh;
}

async function dismissDelivery(target, deliveryId, button) {
  button.disabled = true;
  try {
    const result = await agentRequest('dismissSessionDelivery', { ...target, deliveryId });
    rememberDismissedDeliveries(localStorage, target, result.dismissedDeliveryIds);
    if (state.provider === target.provider && state.thread?.id === target.threadId) {
      state.thread = withoutDismissedDeliveries(state.thread, result.dismissedDeliveryIds);
      settleConfirmedDeliveries(); scheduleThreadRender(false);
      setLiveMessage('已清理提示，未重发消息。');
    }
  } catch (error) { button.disabled = false; setLiveMessage(error.message); }
}

function agentOutputActions(text, label = '复制本轮模型输出', caption = '复制输出') {
  const actions = element('div', 'agent-message-actions');
  actions._copyText = text;
  actions._copyCaption = caption;
  const button = element('button', 'message-copy-button', caption);
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const currentText = actions._copyText;
      await writeAgentOutputToClipboard(typeof currentText === 'function' ? currentText() : currentText);
      button.dataset.copyState = 'success';
      button.textContent = '已复制';
      setLiveMessage('已复制模型输出');
    } catch (error) {
      button.dataset.copyState = 'error';
      button.textContent = '复制失败';
      setLiveMessage(error.message);
    }
    setTimeout(() => {
      if (!button.isConnected) return;
      button.disabled = false;
      delete button.dataset.copyState;
      button.textContent = actions._copyCaption;
    }, 1_600);
  });
  actions.append(button);
  return actions;
}

function syncAgentOutputActions(existing, text, label = '复制本轮模型输出', caption = '复制输出') {
  existing._copyText = text;
  existing._copyCaption = caption;
  const button = existing.querySelector('.message-copy-button');
  if (button) {
    button.setAttribute('aria-label', label);
    if (!button.dataset.copyState && button.textContent !== caption) button.textContent = caption;
  }
  return existing;
}

function syncTurnFoot(existing, turn) {
  const status = effectiveTurnStatus(turn, state.thread, state.provider);
  const duration = Number.isFinite(turn.durationMs) ? ` · ${Math.max(.1, turn.durationMs / 1000).toFixed(1)} 秒` : '';
  const footKey = status === 'inProgress' ? 'inProgress' : `${turnStatusLabel(status)}${duration}`;
  if (existing && existing._codeckFootKey === footKey) return existing;
  const foot = existing || element('div', 'turn-foot');
  foot._codeckTurnPart = 'foot';
  foot._codeckFootKey = footKey;
  if (status === 'inProgress') {
    foot.replaceChildren(element('span', 'spinner'), element('span', 'working', '正在处理'));
  } else {
    foot.textContent = footKey;
  }
  return foot;
}

function turnImagesObserveKey(turn) {
  if (state.providerCapabilities.get(state.provider)?.turnImages !== true) return '';
  if (!['completed', 'interrupted', 'failed'].includes(turn.status) || turn.deliveryOnly) return '';
  return JSON.stringify([
    state.provider, state.thread?.id || '', turn.id || '', turn.status,
    turn.completedAt || null, (turn.items || []).map((item) => item.id),
  ]);
}

function reconcileTurnNode(section, turn, agyStatus = '', threadKey = '') {
  section.dataset.turnId = turn.id;
  section._codeckTurn = turn;
  section._codeckAgyStatus = agyStatus;
  section._codeckThreadKey = threadKey;
  const existingItems = new Map();
  const existingItemCopy = new Map();
  let existingTurnError = null;
  let existingTurnCopy = null;
  let existingFoot = null;
  const existingSupplements = [];
  for (const child of section.children) {
    if (child._codeckItemKey) existingItems.set(child._codeckItemKey, child);
    else if (child._codeckCopyKey) existingItemCopy.set(child._codeckCopyKey, child);
    else if (child._codeckTurnPart === 'error') existingTurnError = child;
    else if (child._codeckTurnPart === 'turnCopy') existingTurnCopy = child;
    else if (child._codeckTurnPart === 'foot') existingFoot = child;
    else if (child.classList?.contains('remote-image-supplement') || child.classList?.contains('remote-image-retry')) {
      existingSupplements.push(child);
    }
  }

  const desired = [];
  const items = turn.items || [];
  const multiple = items.filter(item => item.type === 'agentMessage' && visibleOutput(item.text)).length > 1;
  const usedItemKeys = new Set();
  items.forEach((item, index) => {
    const baseKey = item.id ? `id:${item.id}` : `idx:${item.type || 'item'}:${index}`;
    const itemKey = usedItemKeys.has(baseKey) ? `${baseKey}#${index}` : baseKey;
    usedItemKeys.add(itemKey);
    const node = reconcileItemNode(existingItems.get(itemKey), item, turn, agyStatus, itemKey);
    desired.push(node);
    if (multiple && item.type === 'agentMessage' && visibleOutput(item.text)) {
      const copyKey = `copy:${itemKey}`;
      const existingCopy = existingItemCopy.get(copyKey);
      const actions = existingCopy
        ? syncAgentOutputActions(existingCopy, item.text, '复制这条模型输出')
        : agentOutputActions(item.text, '复制这条模型输出');
      actions._codeckCopyKey = copyKey;
      desired.push(actions);
    }
  });

  const errorText = turnErrorText(turn.error);
  if (errorText) {
    const errNode = existingTurnError || element('div', 'turn-error', errorText);
    errNode._codeckTurnPart = 'error';
    if (errNode.textContent !== errorText) errNode.textContent = errorText;
    desired.push(errNode);
  }
  const output = agentOutputText(turn);
  if (output) {
    const caption = multiple ? '复制整轮' : '复制输出';
    const turnCopy = existingTurnCopy
      ? syncAgentOutputActions(existingTurnCopy, output, '复制本轮模型输出', caption)
      : agentOutputActions(output, '复制本轮模型输出', caption);
    turnCopy._codeckTurnPart = 'turnCopy';
    desired.push(turnCopy);
  }

  const imagesKey = turnImagesObserveKey(turn);
  if (imagesKey && section._codeckTurnImagesKey === imagesKey) {
    desired.push(...existingSupplements);
  }
  if (!turn.deliveryOnly) {
    desired.push(syncTurnFoot(existingFoot, turn));
  }
  reconcileChildOrder(section, desired);

  if (imagesKey && section._codeckTurnImagesKey !== imagesKey) {
    section._codeckTurnImagesKey = imagesKey;
    imageRenderer().observeTurn(section, { provider: state.provider, threadId: state.thread?.id, turn });
  } else if (!imagesKey) {
    if (section._codeckTurnImagesKey) imageRenderer().unobserveTurn?.(section);
    section._codeckTurnImagesKey = '';
  }
  return section;
}

function renderTurn(turn, agyStatus = '', threadKey = '') {
  return reconcileTurnNode(element('section', 'turn'), turn, agyStatus, threadKey);
}

function terminalActivityKey(content) {
  return JSON.stringify([
    content.kind, content.presentation, content.status, content.working,
    content.label, content.output, content.ariaLabel,
  ]);
}

function terminalActivityNode(content = terminalActivityContent()) {
  const assistant = content.presentation === 'assistant';
  const section = element('section', `turn terminal-activity${assistant ? ' agent-live-activity' : ''}`);
  section.dataset.activityStatus = content.status;
  section.dataset.activityKind = 'text';
  section.dataset.activityPresentation = content.presentation;
  section._codeckActivityKey = terminalActivityKey(content);
  const foot = element('div', 'turn-foot');
  foot.setAttribute('role', 'status');
  foot.setAttribute('aria-live', 'polite');
  if (content.working) foot.append(element('span', 'spinner'));
  foot.append(element('span', 'working', content.label));
  const output = element(
    assistant ? 'div' : 'pre',
    assistant
      ? `message assistant-message agent-live-output activity-live-output${content.working ? ' streaming' : ''}`
      : 'terminal-live-output activity-live-output',
    content.output,
  );
  output.hidden = !content.output;
  output.setAttribute('aria-label', content.ariaLabel);
  if (assistant) {
    const copy = agentOutputActions(() => output.textContent, '复制当前终端输出', '复制当前输出');
    copy.hidden = !content.output;
    section.append(output, copy, foot);
  }
  else {
    output.tabIndex = 0;
    section.append(foot, output);
    requestAnimationFrame(() => {
      if (output.isConnected) output.scrollTop = output.scrollHeight;
    });
  }
  return section;
}

function terminalActivityContent() {
  const commandOutput = currentCommandOutput(state.thread);
  if (commandOutput?.command?.startsWith('/') && commandOutput.text) return {
    kind: 'command',
    presentation: 'terminal',
    commandOutput,
    status: 'command',
    working: false,
    label: `${commandOutput.command} 输出`,
    output: commandOutput.text,
    ariaLabel: `${commandOutput.command} 命令输出`,
  };
  if (commandOutput?.text) return {
    kind: 'text',
    presentation: 'terminal',
    status: 'command',
    working: false,
    label: `${commandOutput.command} 输出`,
    output: commandOutput.text,
    ariaLabel: `${commandOutput.command} 终端输出`,
  };
  const shell = state.thread?.provider === 'shell';
  const working = state.thread?.tmux?.status === 'working';
  return {
    kind: 'text',
    presentation: shell ? 'terminal' : 'assistant',
    status: working ? 'working' : 'done',
    working,
    label: shell
      ? working ? 'Shell 命令正在运行' : 'Shell 当前输出'
      : !working ? '终端当前输出'
        : agentActivityText(state.thread) || '终端 Agent 正在工作',
    output: state.thread?.liveOutput || state.thread?.tmux?.liveOutput || '',
    ariaLabel: 'tmux 当前实时输出',
  };
}

function updateTerminalActivity() {
  const section = $('.terminal-activity');
  const current = $('.terminal-activity .working');
  const output = $('.terminal-activity .activity-live-output');
  const content = terminalActivityContent();
  const visible = shouldShowTerminalActivity(state.thread);
  if (!visible) {
    syncCommandDialog(null);
    // 之前这里判断的是 .working —— 那个元素只在"正在工作"时存在。等 agent 收尾、
    // 结构化回答追上 pane 内容之后, 面板已经是 done 状态、没有 .working 了, 于是
    // 谁也不来重渲染, "终端当前输出"这个框就永远留在那儿。只要面板还在就该重渲染。
    if (section) scheduleThreadRender(false);
    return;
  }
  if (content.kind === 'command') {
    syncCommandDialog(content.commandOutput);
    return;
  }
  syncCommandDialog(null);
  if (!current || !output) {
    scheduleThreadRender(false);
    return;
  }
  if (section?.dataset.activityKind !== content.kind
    || section?.dataset.activityPresentation !== content.presentation
    || section?.dataset.activityStatus !== content.status) {
    scheduleThreadRender(false);
    return;
  }
  const transcript = $('#transcript');
  const nearBottom = transcriptFollow.shouldFollow(transcript);
  const scrollRevision = transcriptScrollRevision;
  const outputNearBottom = transcriptNearLatest(output, 40);
  const changed = current.textContent !== content.label
    || output.textContent !== content.output
    || output.hidden !== !content.output;
  if (current.textContent !== content.label) current.textContent = content.label;
  if (output.textContent !== content.output) output.textContent = content.output;
  output.hidden = !content.output;
  const copy = section.querySelector('.agent-message-actions');
  if (copy) copy.hidden = !content.output;
  output.setAttribute('aria-label', content.ariaLabel);
  section._codeckActivityKey = terminalActivityKey(content);
  if (changed) {
    if (content.presentation === 'terminal' && outputNearBottom) output.scrollTop = output.scrollHeight;
    if (nearBottom && transcriptScrollRevision === scrollRevision && transcriptFollow.shouldFollow(transcript)) {
      setTranscriptScrollTop(transcript, transcript.scrollHeight);
    }
  }
}

function approvalNode(key, entry) {
  const params = entry.request.params || {};
  const card = element('section', 'approval-card');
  card.dataset.requestKey = key;
  card.append(
    element('h3', '', params.title || `${providerDetails(entry.provider).name} 请求授权`),
    element('p', '', params.description || params.reason || `${params.toolName || 'Agent'} 需要你确认后才能继续。`),
  );
  const input = params.input || params.command || params.changes || params.permissions;
  if (input) card.append(element('pre', 'approval-input', clippedText(safeJson(input), 20_000)));
  const actions = element('div', 'approval-actions');
  const decisions = [['accept', '允许一次', 'allow']];
  if (params.canAcceptForSession !== false) {
    decisions.push(['acceptForSession', '本次会话允许', 'allow']);
  }
  decisions.push(['decline', '拒绝', 'deny']);
  for (const [decision, label, className] of decisions) {
    const button = element('button', className, label);
    button.type = 'button';
    button.addEventListener('click', () => resolveApproval(key, entry, decision, card));
    actions.append(button);
  }
  card.append(actions);
  return card;
}

function nativeQuestionEntry() {
  const thread = state.thread;
  const question = thread?.tmux?.question;
  if (!['qodercli', 'codex'].includes(state.provider) || !question) return null;
  return { native: true, provider: state.provider, tmuxSession: thread.tmux.name,
    request: { id: question.id, params: { threadId: thread.id, questions: [{
      id: 'native', header: '等待你的回答', question: question.question, options: question.options,
    }] } } };
}

function syncNativeQuestionDialog(entry) {
  const dialog = $('#nativeQuestionDialog');
  // Native questions come from the live pane, independently of transcript loading.
  if (!entry || !state.connected) {
    if (dialog.open) dialog.close();
    return;
  }
  const key = `${entry.tmuxSession}:${entry.request.params.threadId}:${entry.request.id}`;
  if (dialog.dataset.questionKey !== key) {
    dialog.dataset.questionKey = key;
    $('#nativeQuestionContent').replaceChildren(interactionNode(key, entry));
  }
  if (!dialog.open && state.dismissedNativeQuestion !== key) dialog.showModal();
}

function dismissNativeQuestionDialog() {
  const dialog = $('#nativeQuestionDialog');
  state.dismissedNativeQuestion = dialog.dataset.questionKey || '';
  dialog.close(); // Close the browser surface, never send Escape to the CLI.
}

function interactionNode(key, entry) {
  const questions = normalizeInteractionQuestions(entry.request.params);
  const form = element('form', 'question-card');
  form.dataset.requestKey = key;
  if (!entry.native) form.append(
    element('span', 'question-kicker', `${providerDetails(entry.provider).name} 需要你的回答`),
    element('h3', '', questions.length > 1 ? '继续前请确认以下问题' : questions[0]?.header || '需要补充信息'),
  );

  for (const [index, question] of questions.entries()) {
    const fieldset = element('fieldset', 'question-field');
    fieldset.dataset.questionId = question.id;
    fieldset.dataset.multiSelect = String(question.multiSelect);
    if (questions.length > 1) fieldset.append(element('legend', '', question.header));
    fieldset.append(element('p', '', question.question));
    const options = element('div', 'question-options');
    const inputType = question.multiSelect ? 'checkbox' : 'radio';
    for (const option of question.options) {
      const label = element('label', 'question-option');
      const input = element('input');
      input.type = inputType;
      input.name = `question-${index}`;
      input.value = option.label;
      const copy = element('span');
      copy.append(element('strong', '', option.label));
      if (option.description) copy.append(element('small', '', option.description));
      label.append(input, copy);
      options.append(label);
    }
    if (question.options.length) fieldset.append(options);
    if (question.isOther || !question.options.length) {
      const other = element('input', 'question-other');
      other.type = question.isSecret ? 'password' : 'text';
      other.placeholder = question.options.length ? '其他答案…' : '输入回答…';
      other.autocomplete = 'off';
      other.setAttribute('aria-label', `${question.header}：自定义回答`);
      other.dataset.other = 'true';
      if (!question.multiSelect) {
        other.addEventListener('input', () => {
          if (other.value) for (const option of fieldset.querySelectorAll('.question-option input')) option.checked = false;
        });
        for (const option of fieldset.querySelectorAll('.question-option input')) {
          option.addEventListener('change', () => { if (option.checked) other.value = ''; });
        }
      }
      fieldset.append(other);
    }
    form.append(fieldset);
  }
  const error = element('p', 'question-error');
  error.setAttribute('role', 'alert');
  const actions = element('div', 'question-actions');
  const submit = element('button', 'allow', '回答并继续');
  submit.type = 'submit';
  actions.append(submit);
  form.append(error, actions);
  if (entry.native) form.append(element('p', 'sheet-note', '自定义答案和多选请在普通终端操作。关闭弹窗不会取消询问。'));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    resolveInteraction(key, entry, questions, form).catch((resolveError) => setLiveMessage(resolveError.message));
  });
  return form;
}

async function resolveInteraction(key, entry, questions, form) {
  const answers = {};
  for (const question of questions) {
    const fieldset = [...form.querySelectorAll('.question-field')]
      .find((candidate) => candidate.dataset.questionId === question.id);
    const values = [...fieldset.querySelectorAll('.question-option input:checked')].map((input) => input.value);
    const other = fieldset.querySelector('.question-other')?.value.trim();
    if (other) values.push(other);
    if (!values.length) {
      form.querySelector('.question-error').textContent = `请回答“${question.header}”。`;
      (fieldset.querySelector('input') || fieldset).focus();
      return;
    }
    answers[question.id] = question.multiSelect ? values : [values.at(-1)];
  }
  form.querySelector('.question-error').textContent = '';
  for (const control of form.querySelectorAll('button, input')) control.disabled = true;
  try {
    if (entry.native) {
      await agentRequest('answerSessionQuestion', {
        provider: entry.provider, threadId: entry.request.params.threadId, tmuxSession: entry.tmuxSession,
        questionId: entry.request.id, answer: answers.native[0],
      });
      if (state.provider === entry.provider && state.thread?.id === entry.request.params.threadId
        && state.thread?.tmux?.name === entry.tmuxSession && state.thread.tmux.question?.id === entry.request.id) {
        delete state.thread.tmux.question;
      }
    } else await agentRequest('resolveInteraction', {
      provider: entry.provider, threadId: entry.request.params?.threadId,
      requestId: entry.request.id,
      answers,
    });
    state.interactions.delete(key);
    scheduleThreadRender(false);
  } catch (error) {
    for (const control of form.querySelectorAll('button, input')) control.disabled = false;
    form.querySelector('.question-error').textContent = error.message;
    if (/already resolved|expired/i.test(error.message)) {
      state.interactions.delete(key);
      scheduleThreadRender(false);
    }
    throw error;
  }
}

async function resolveApproval(key, entry, decision, card) {
  for (const button of card.querySelectorAll('button')) button.disabled = true;
  try {
    await agentRequest('resolveApproval', {
      provider: entry.provider, threadId: entry.request.params?.threadId,
      requestId: entry.request.id,
      decision,
    });
    state.approvals.delete(key);
    scheduleThreadRender(false);
  } catch (error) {
    for (const button of card.querySelectorAll('button')) button.disabled = false;
    if (/already resolved|expired/i.test(error.message)) {
      state.approvals.delete(key);
      scheduleThreadRender(false);
    }
    if (messageTargetsCurrentThread({ ...entry, params: entry.request.params })) setLiveMessage(error.message);
  }
}

function scheduleThreadRender(forceBottom = false) {
  state.forceScroll ||= forceBottom;
  if (state.renderFrame) return;
  state.renderFrame = requestAnimationFrame(() => {
    state.renderFrame = 0;
    renderThread();
  });
}

function syncTranscriptLatestButton() {
  const transcript = $('#transcript');
  const button = $('#scrollLatestButton');
  button.hidden = !transcriptNeedsLatestButton(transcript, Boolean(state.thread));
}

function scheduleTranscriptLatestButtonSync() {
  if (transcriptScrollFrame) return;
  transcriptScrollFrame = requestAnimationFrame(() => {
    transcriptScrollFrame = 0;
    syncTranscriptLatestButton();
  });
}

function scrollTranscriptToLatest() {
  const transcript = $('#transcript');
  if (typeof transcriptFollow !== 'undefined') transcriptFollow.onForceBottom();
  if (typeof setTranscriptScrollTop === 'function') setTranscriptScrollTop(transcript, transcript.scrollHeight);
  else transcript.scrollTop = transcript.scrollHeight;
  transcript.focus({ preventScroll: true });
  syncTranscriptLatestButton();
}


function loadEarlierNode() {
  const existing = [...$('#turns').children].find((node) => node.classList?.contains('load-earlier'));
  if (existing && existing._codeckPending === state.loadingEarlier) return existing;
  const node = document.createElement('div');
  node.className = 'load-earlier';
  node._codeckPending = state.loadingEarlier;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = state.loadingEarlier ? '正在加载…' : '加载更早的对话';
  button.disabled = Boolean(state.loadingEarlier);
  button.addEventListener('click', () => loadEarlierTurns());
  node.append(button);
  return node;
}

function resetThreadHistory() {
  const questionDialog = $('#nativeQuestionDialog');
  if (questionDialog?.open) questionDialog.close();
  // Also invalidate queued scroll work when reopening the same target (A → B → A).
  state.historyGeneration += 1;
  const wasLoading = state.loadingEarlier;
  state.loadingEarlier = false;
  if (wasLoading) scheduleThreadRender(false);
}

async function loadEarlierTurns() {
  const thread = state.thread;
  if (!thread?.truncated || state.loadingEarlier || state.threadOpening || state.threadHandoff || state.sessionClosePending) return;
  const anchor = thread.oldestTurnId || thread.turns?.[0]?.id;
  if (!anchor) return;
  const generation = ++state.historyGeneration;
  const provider = state.provider;
  const sessionName = thread.tmux?.name || '';
  const currentRequest = () => state.historyGeneration === generation
    && state.provider === provider && state.thread?.id === thread.id
    && (state.thread?.tmux?.name || '') === sessionName;
  state.loadingEarlier = true;
  if (typeof transcriptFollow !== 'undefined') transcriptFollow.onUserScrollUp();
  scheduleThreadRender(false);
  const transcript = $('#transcript');
  try {
    const result = await agentRequest('loadThreadHistory', {
      provider,
      threadId: thread.id,
      tmuxSession: sessionName,
      beforeTurnId: anchor,
      cursor: thread.historyCursor || '',
    });
    if (!currentRequest()) return;
    const current = state.thread;
    if (!(current.turns || []).some((turn) => turn.id === anchor)) return;
    const earlier = Array.isArray(result?.turns) ? result.turns : [];
    const ids = new Set((current.turns || []).map((turn) => turn.id));
    const missing = earlier.filter((turn) => {
      if (ids.has(turn.id)) return false;
      ids.add(turn.id);
      return true;
    });
    const heightBefore = transcript.scrollHeight;
    const viewportTop = transcript.getBoundingClientRect().top;
    const visibleTurn = [...$('#turns').children].find(node => node.dataset.turnId
      && node.getBoundingClientRect().bottom > viewportTop);
    const visibleTop = visibleTurn?.getBoundingClientRect().top;
    const anchorIndex = current.turns.findIndex(turn => turn.id === anchor);
    current.turns = [...current.turns.slice(0, anchorIndex), ...missing, ...current.turns.slice(anchorIndex)];
    current.truncated = Boolean(result?.truncated);
    current.oldestTurnId = result?.oldestTurnId || null;
    current.historyCursor = result?.nextCursor || null;
    state.historyScrollPending = generation;
    scheduleThreadRender(false);
    // Reconnect gaps may be below the viewport. renderThread() compensates the anchor
    // synchronously before paint; keep this rAF fallback idempotent if renderThread ran.
    requestAnimationFrame(() => {
      if (!currentRequest() || state.historyScrollPending !== generation) return;
      state.historyScrollPending = 0;
      const retained = visibleTurn && [...$('#turns').children].find(node => node.dataset.turnId === visibleTurn.dataset.turnId);
      const delta = retained
        ? retained.getBoundingClientRect().top - visibleTop
        : transcript.scrollHeight - heightBefore;
      if (Math.abs(delta) >= 0.5) {
        if (typeof setTranscriptScrollTop === 'function') setTranscriptScrollTop(transcript, transcript.scrollTop + delta);
        else transcript.scrollTop += delta;
      }
    });
  } catch (error) {
    if (currentRequest()) setLiveMessage(error.message || '加载更早的对话失败');
  } finally {
    if (currentRequest()) {
      state.loadingEarlier = false;
      scheduleThreadRender(false);
    }
  }
}

function renderThread() {
  const transcript = $('#transcript');
  const turnContainer = $('#turns');
  const forceBottom = state.forceScroll;
  if (forceBottom) transcriptFollow.onForceBottom();
  const followBottom = forceBottom || (!state.historyScrollPending && transcriptFollow.shouldFollow(transcript));
  const scrollRevision = transcriptScrollRevision;
  const scrollAnchor = !followBottom ? captureTranscriptAnchor(transcript, turnContainer) : null;
  const threadKey = `${state.provider}:${state.thread?.id || ''}:${state.thread?.tmux?.name || ''}`;
  const sameThread = turnContainer._codeckThreadKey === threadKey;
  turnContainer._codeckThreadKey = threadKey;
  const openItems = sameThread
    ? new Set([...turnContainer.querySelectorAll('details[open]')].map((item) => item.dataset.itemId))
    : new Set();
  $('#welcome').hidden = Boolean(state.thread);
  const existingTurnNodes = new Map([...turnContainer.children]
    .filter((node) => node.dataset.turnId && node._codeckThreadKey === threadKey)
    .map((node) => [node.dataset.turnId, node]));
  const agyStatus = state.provider === 'agy' ? (state.thread?.tmux?.status || '') : '';
  const nodes = (state.thread?.turns || []).map((turn) => {
    const node = existingTurnNodes.get(turn.id);
    if (node?._codeckTurn === turn && node._codeckAgyStatus === agyStatus) return node;
    return node ? reconcileTurnNode(node, turn, agyStatus, threadKey) : renderTurn(turn, agyStatus, threadKey);
  });
  // 首帧只带尾部若干轮 (打开 1.2MB 的会话原本要 73ms), 更早的按需再取。
  // 用显式按钮而不是滚动到顶自动加载: 后者要处理滚动位置补偿, 出错的方式更隐蔽。
  if (state.thread?.historyStale) nodes.unshift(element('div', 'history-retained', '保留上次已读记录 · 当前身份待确认，确认前暂不可发送'));
  else if (state.thread?.truncated) nodes.unshift(loadEarlierNode());
  const terminalContent = terminalActivityContent();
  if (shouldShowTerminalActivity(state.thread) && terminalContent.kind !== 'command') {
    const existing = [...turnContainer.children].find((node) => node.classList.contains('terminal-activity'));
    nodes.push(existing?._codeckActivityKey === terminalActivityKey(terminalContent)
      ? existing
      : terminalActivityNode(terminalContent));
  }
  reconcileChildOrder(turnContainer, nodes);
  remoteImages?.prune();
  for (const details of turnContainer.querySelectorAll('details')) {
    if (openItems.has(details.dataset.itemId)) details.open = true;
  }
  const approvals = [...state.approvals.entries()].filter(([, entry]) => (
    entry.provider === state.provider && entry.request.params?.threadId === state.thread?.id
    && (entry.tmuxSession == null || entry.tmuxSession === (state.thread?.tmux?.name || ''))
  ));
  const interactions = [...state.interactions.entries()].filter(([, entry]) => (
    entry.provider === state.provider && entry.request.params?.threadId === state.thread?.id
    && (entry.tmuxSession == null || entry.tmuxSession === (state.thread?.tmux?.name || ''))
  ));
  const nativeQuestion = nativeQuestionEntry();
  if (nativeQuestion) interactions.unshift([`native:${nativeQuestion.request.id}`, nativeQuestion]);
  const existingRequests = new Map([...$('#approvalStack').children]
    .filter((node) => node.dataset.requestKey)
    .map((node) => [node.dataset.requestKey, node]));
  $('#approvalStack').replaceChildren(
    ...interactions.map(([key, entry]) => existingRequests.get(key) || interactionNode(key, entry)),
    ...approvals.map(([key, entry]) => existingRequests.get(key) || approvalNode(key, entry)),
  );
  syncCommandDialog(terminalContent.kind === 'command' ? terminalContent.commandOutput : null);
  syncNativeQuestionDialog(nativeQuestion);
  renderHeader();
  state.historyScrollPending = 0;
  // Adjust scroll synchronously inside this rAF before paint to prevent 1-frame jumps
  // when paging history, hydrating turns above the viewport, or streaming at the bottom.
  const currentKey = streamTargetKey({
    provider: state.thread?.provider,
    threadId: state.thread?.id,
    tmuxSession: state.thread?.tmux?.name || '',
  });
  const pendingRestore = state.pendingScrollRestore?.key === currentKey ? state.pendingScrollRestore : null;
  if (pendingRestore && (state.thread?.turns?.length || 0) > 0) {
    state.pendingScrollRestore = null;
    transcriptFollow.onUserScrollUp();
    const anchorNode = pendingRestore.anchor?.turnId
      && [...turnContainer.children].find((node) => node.dataset?.turnId === pendingRestore.anchor.turnId);
    if (anchorNode && Number.isFinite(pendingRestore.anchor.top)) {
      const delta = anchorNode.getBoundingClientRect().top - pendingRestore.anchor.top;
      setTranscriptScrollTop(transcript, transcript.scrollTop + delta);
    } else {
      setTranscriptScrollTop(transcript, pendingRestore.scrollTop);
    }
    scheduleTranscriptLatestButtonSync();
  } else if (followBottom) {
    if (forceBottom || (transcriptScrollRevision === scrollRevision && transcriptFollow.shouldFollow(transcript))) {
      setTranscriptScrollTop(transcript, transcript.scrollHeight);
    }
    syncTranscriptLatestButton();
  } else {
    if (scrollAnchor) {
      if (restoreTranscriptAnchor(transcript, turnContainer, scrollAnchor)) {
        transcriptFollow.onProgrammaticScroll(transcript);
      }
    }
    scheduleTranscriptLatestButtonSync();
  }
  state.forceScroll = false;
}

function currentThreadWaitingForInput() {
  const sessionName = state.thread?.tmux?.name;
  return Boolean(state.thread?.tmux?.question) || [state.approvals, state.interactions].some(entries => [...entries.values()].some(entry => (
    entry.provider === state.provider && entry.request.params?.threadId === state.thread?.id
    && (entry.tmuxSession == null || entry.tmuxSession === (sessionName || ''))
  )));
}

function renderComposerState() {
  workfilesPanel?.sync();
  alwaysOnPanel?.sync();
  workstation?.sync();
  const input = $('#composerInput');
  const sendButton = $('#sendButton');
  if (!input || !sendButton) return;
  const activity = agentActivityText(state.thread);
  const sessionName = state.thread?.tmux?.name;
  const waitingForInput = currentThreadWaitingForInput();
  const execution = threadExecutionState(state.thread, { waitingForInput });
  const active = execution === 'working';
  const background = execution === 'background';
  const readOnly = Boolean(state.thread?.historyStale || (state.thread?.readOnly && !sessionName));
  const hasText = Boolean(input.value.trim());
  const attachmentsSupported = providerSupports('attachments');
  const hasContent = hasText || Boolean(state.attachments.length && state.provider !== 'shell' && attachmentsSupported);
  const shellAttachmentOnly = state.provider === 'shell' && state.attachments.length && !hasText;
  const pending = composerRequestGate.pending;
  const opening = Boolean(state.threadOpening);
  const closing = state.sessionClosePending;
  const controls = composerControlState({
    active: active || (background && state.scopedSessionStop), connected: state.connected, hasText: hasContent, opening: opening || closing, pending, readOnly,
  });
  const composer = $('.composer');
  sendButton.classList.toggle('stop-mode', controls.stopMode && !shellAttachmentOnly);
  input.disabled = readOnly || opening || closing;
  composer.classList.toggle('read-only', readOnly);
  composer.setAttribute('aria-busy', String(pending || opening || closing));
  sendButton.disabled = controls.disabled || Boolean(shellAttachmentOnly);
  sendButton.setAttribute('aria-label', shellAttachmentOnly ? '请先输入 Shell 命令' : controls.ariaLabel);
  $('#composerPlus').disabled = readOnly || opening || closing || pending || !state.connected || !attachmentsSupported;
  const progressButton = $('#progressButton');
  const progressUnavailable = !state.thread || state.provider === 'shell' || readOnly;
  const progressHint = waitingForInput ? '处理 Agent 等待的问题' : '询问目标与进度，不打断当前任务';
  progressButton.hidden = progressUnavailable;
  progressButton.disabled = progressUnavailable || opening || closing || pending || !state.connected;
  progressButton.setAttribute('aria-label', progressHint);
  progressButton.title = progressHint;
  const continueButton = $('#continueButton');
  continueButton.hidden = progressUnavailable;
  continueButton.disabled = progressButton.disabled;
  const voiceButton = $('#voiceInputButton');
  voiceButton.disabled = !speechInput.supported || readOnly || opening || closing || pending || !state.connected;
  if (voiceButton.disabled && speechInput.active) speechInput.abort();
  for (const remove of document.querySelectorAll('.attachment-remove')) remove.disabled = opening || pending;
  const status = $('#composerStatus');
  const quietStatus = Boolean(
    state.connected && !closing && !opening && !waitingForInput && !state.thread?.historyStale
    && execution !== 'failed' && execution !== 'unknown' && !active && !background && !readOnly,
  );
  status.dataset.quiet = quietStatus ? 'true' : 'false';
  status.replaceChildren();
  const dot = element('i', `connection-dot ${!state.connected || execution === 'failed' || execution === 'unknown'
    ? 'problem' : active || background || waitingForInput ? 'busy' : 'online'}`);
  const message = closing
    ? '正在关闭会话…'
    : opening
    ? '正在读取会话…'
    : !state.connected
      ? '连接已断开'
      : state.thread?.historyStale ? '历史记录已保留 · 当前身份待确认，暂不可发送'
      : waitingForInput ? 'Agent 等待你的确认或回答'
        : execution === 'failed' ? '最近任务失败 · 可查看错误后继续输入'
        : execution === 'unknown' && state.thread ? '终端状态尚未确认 · 可查看普通终端'
      : sessionName
        ? state.thread?.provider === 'shell'
          ? active ? 'Shell 命令正在运行 · 可直接输入' : '已连接 Shell 会话 · 可直接输入'
          : active ? `${activity || '终端 Agent 正在工作'} · 可直接输入`
            : background ? 'Agent 后台任务运行中 · 可直接输入' : '已连接当前终端会话 · 可直接输入'
        : readOnly ? '当前会话只读' : active ? `${activity || '正在处理'} · 可继续输入` : '已连接';
  status.append(dot, document.createTextNode(message));
  input.placeholder = closing
    ? '正在关闭会话…'
    : opening
    ? '正在读取会话…'
    : readOnly
      ? '当前会话只读'
      : state.thread?.provider === 'shell' ? '输入 Shell 命令'
        : active ? '跟进当前任务' : sessionName ? `参与 ${providerDetails().name} 会话` : `给 ${providerDetails().name} 发消息`;
  renderSlashCommandMenu();
}

function currentSlashCommandSuggestions() {
  const input = $('#composerInput');
  if (
    !input
    || input.disabled
    || !state.connected
    || state.threadOpening
    || composerRequestGate.pending
    || state.attachments.length
    || !providerSupports('slashCommands')
    || state.slashCommandDismissedValue === input.value
    || !slashCommandMenuAvailable({
      provider: state.provider,
      tmuxSession: state.thread?.tmux?.name,
    })
  ) return [];
  return slashCommandSuggestions(state.provider, input.value);
}

function applySlashCommandCompletion(command) {
  const input = $('#composerInput');
  const completed = completeSlashCommand(input.value, command);
  if (completed === input.value && completed !== command) return;
  input.value = completed;
  input.setSelectionRange(completed.length, completed.length);
  state.slashCommandIndex = 0;
  state.slashCommandDismissedValue = completed;
  resizeComposer();
  input.focus({ preventScroll: true });
}

function renderSlashCommandMenu() {
  const input = $('#composerInput');
  const menu = $('#slashCommandMenu');
  if (!input || !menu) return;
  const suggestions = currentSlashCommandSuggestions();
  if (!suggestions.length) {
    menu.hidden = true;
    menu.replaceChildren();
    menu.dataset.renderKey = '';
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    return;
  }
  state.slashCommandIndex = Math.min(Math.max(0, state.slashCommandIndex), suggestions.length - 1);
  const renderKey = `${state.provider}:${input.value}:${state.slashCommandIndex}`;
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-activedescendant', `slash-command-option-${state.slashCommandIndex}`);
  if (!menu.hidden && menu.dataset.renderKey === renderKey) return;
  const options = suggestions.map((suggestion, index) => {
    const option = element('button', `slash-command-option${index === state.slashCommandIndex ? ' active' : ''}`);
    option.type = 'button';
    option.tabIndex = -1;
    option.id = `slash-command-option-${index}`;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(index === state.slashCommandIndex));
    option.append(
      element('code', '', suggestion.command),
      element('span', '', suggestion.description),
    );
    option.addEventListener('pointerdown', (event) => {
      event.preventDefault();
    });
    option.addEventListener('click', (event) => {
      event.preventDefault();
      applySlashCommandCompletion(suggestion.command);
    });
    return option;
  });
  menu.replaceChildren(...options);
  menu.dataset.renderKey = renderKey;
  menu.hidden = false;
}

function resizeComposer() {
  const input = $('#composerInput');
  input.style.height = 'auto';
  input.style.height = `${Math.min(144, input.scrollHeight)}px`;
  renderComposerState();
}

async function submitComposer({ explicitInterrupt = false, presetText = null } = {}) {
  if (composerRequestGate.pending || state.threadOpening) return;
  const usesPreset = typeof presetText === 'string';
  if (!usesPreset && settleConfirmedDeliveries()) return;
  if (!usesPreset) abortSpeechInput();
  const input = $('#composerInput');
  const draft = usesPreset ? presetText : input.value;
  const text = draft.trim();
  const running = latestRunningTurn(state.thread);
  const sessionName = state.thread?.tmux?.name;
  const execution = threadExecutionState(state.thread);
  const active = execution === 'working' || (execution === 'background' && state.scopedSessionStop);
  const attachments = usesPreset ? [] : [...state.attachments];
  const submitAction = composerSubmitAction({
    active, attachmentCount: attachments.length, explicitInterrupt,
    provider: state.provider, text,
  });
  if (state.thread?.historyStale || (state.thread?.readOnly && !sessionName)) {
    setLiveMessage(state.thread?.historyStale ? '历史记录已保留，正在确认会话身份；未发送消息。' : '当前会话只读。');
    return;
  }
  if (submitAction === 'needsShellCommand') {
    setLiveMessage('请先输入 Shell 命令，附件路径会安全追加到命令末尾。');
    return;
  }
  if (submitAction === 'interrupt') {
    const stopTarget = { provider: state.provider, threadId: state.thread?.id, tmuxSession: sessionName };
    if (!sessionName && !running) {
      setLiveMessage('尚未获取当前任务标识，请等待同步后再停止。');
      return;
    }
    await composerRequestGate.run(async () => {
      try {
        if (sessionName) {
          const scope = state.scopedSessionStop
            ? await chooseStopScope(Boolean(state.thread?.tmux?.hasBackgroundProcess || execution === 'background')) : undefined;
          if (scope === null || state.thread?.id !== stopTarget.threadId || state.provider !== stopTarget.provider
            || state.thread?.tmux?.name !== stopTarget.tmuxSession) return;
          setLiveMessage('正在停止任务…');
          await agentRequest('interruptSession', {
            ...stopTarget, ...(scope ? { scope, commandId: crypto.randomUUID() } : {}),
          });
          if (state.thread?.id !== stopTarget.threadId || state.provider !== stopTarget.provider
            || state.thread?.tmux?.name !== stopTarget.tmuxSession) return;
          state.threadRefreshUntil = Date.now() + 3_000;
          setLiveMessage(scope === 'all' ? '已停止本会话任务，续跑关闭'
            : scope ? '已停止当前执行，后台任务保留，续跑关闭' : '已发送停止请求');
        } else {
          await agentRequest('interruptTurn', {
            provider: state.provider,
            threadId: state.thread.id,
            turnId: running.id,
          });
          setLiveMessage('已发送停止请求');
        }
      } catch (error) { setLiveMessage(error.message); }
    });
    return;
  }
  if (submitAction === 'none') return;
  if (!state.thread) {
    setLiveMessage('尚未选择会话，请从会话列表选择后发送；草稿已保留。');
    return;
  }
  await composerRequestGate.run(async () => {
    setLiveMessage(attachments.length ? `正在上传 ${attachments.length} 个附件…` : commandPendingMessage(text));
    let sentPendingSession = false;
    let deliveryKey = '';
    let delivery = null;
    try {
      const targetProvider = state.provider;
      const targetThreadId = state.thread?.id || null;
      const targetSessionName = sessionName || null;
      const priorLiveOutput = !running && active && targetProvider !== 'shell'
        ? state.thread?.liveOutput || state.thread?.tmux?.liveOutput || ''
        : '';
      const priorTerminalTurnId = priorLiveOutput
        ? [...(state.thread?.turns || [])].reverse().find((turn) => !turn.deliveryOnly)?.id || null
        : null;
      const deliveryInput = {
        provider: targetProvider,
        threadId: targetThreadId,
        tmuxSession: targetSessionName,
        draft,
        attachmentIds: attachments.map((attachment) => attachment.id),
        mode: running ? 'steer' : 'followUp',
        turnId: running?.id || null,
        ...userMessageDeliveryBaseline(state.thread, text),
      };
      deliveryKey = deliveryAttemptKey(deliveryInput);
      delivery = prepareDeliveryAttempt(state.pendingDeliveries.get(deliveryKey), deliveryInput, {
        serverEpoch: state.protocolEpoch,
        receiptTtlMs: state.commandReceiptTtlMs,
      });
      if (usesPreset) delivery.preserveComposer = true;
      state.pendingDeliveries.set(deliveryKey, delivery);
      const paths = await uploadAttachments(attachments);
      if (
        state.provider !== targetProvider
        || (state.thread?.id || null) !== targetThreadId
        || (state.thread?.tmux?.name || null) !== targetSessionName
      ) throw new Error('会话已切换，附件未发送');
      let message = attachmentMessage({ provider: targetProvider, text, paths });
      if (!message) throw new Error('请输入要发送的内容');
      delivery.text = message;
      if (attachments.length) setLiveMessage('附件已上传，正在发送…');
      if (sessionName) {
        const previousStatus = state.thread.tmux.status;
        sentPendingSession = state.thread.tmux.available === false;
        const result = await agentRequest('sendSessionMessage', {
          provider: targetProvider,
          threadId: targetThreadId,
          tmuxSession: sessionName,
          text: message,
          commandId: delivery.commandId,
          mode: delivery.mode,
          turnId: delivery.turnId || undefined,
          baselineVersion: delivery.baselineVersion,
          baselineUserMessageId: delivery.baselineUserMessageId,
          baselineTurnId: delivery.baselineTurnId,
          baselineLastItemId: delivery.baselineLastItemId,
          baselineMatchingTextCount: delivery.baselineMatchingTextCount,
        });
        const unconfirmed = result?.submissionStatus === 'unconfirmed';
        if (unconfirmed) state.pendingDeliveries.set(deliveryKey, {
          ...delivery, provider: targetProvider, threadId: targetThreadId,
          tmuxSession: targetSessionName, text: message,
          draft, attachmentIds: attachments.map(attachment => attachment.id),
          blocked: true, blockReason: 'submissionUnconfirmed',
        });
        const nextStatus = sessionStatusAfterSend({ previousStatus, result });
        const workingAfterSend = nextStatus === 'working';
        const stillActive = state.provider === targetProvider
          && state.thread?.id === targetThreadId
          && state.thread?.tmux?.name === sessionName;
        if (stillActive) {
          if (priorLiveOutput) state.thread = checkpointTerminalActivity(state.thread, {
            commandId: delivery.commandId, output: priorLiveOutput, turnId: priorTerminalTurnId,
          });
          if (targetProvider !== 'shell' && !message.trimStart().startsWith('/')
            && (!result?.terminalOutput || result.terminalWorking)) {
            state.thread = applyAcceptedUserMessage(state.thread, {
              turnId: delivery.turnId,
              text: message,
              commandId: delivery.commandId,
              baselineVersion: delivery.baselineVersion,
              baselineUserMessageId: delivery.baselineUserMessageId,
              baselineTurnId: delivery.baselineTurnId,
              baselineLastItemId: delivery.baselineLastItemId,
              baselineMatchingTextCount: delivery.baselineMatchingTextCount,
              inputWasQueued: result?.inputWasQueued === true,
              inputReceived: result?.inputReceived === true,
              submissionStatus: result?.submissionStatus,
            });
          }
          delete state.thread.tmux.commandOutput;
          if (result?.terminalOutput) {
            setCommandOutput(state.thread, normalizeSessionCommandOutput(
              targetProvider, message.match(/^\/\S*/)?.[0] || '终端命令', result,
            ));
          }
          state.thread.tmux.status = nextStatus;
          const sentAt = Date.now();
          state.thread.tmux.activityAt = sentAt;
          state.thread.tmux.interactionAt = sentAt;
        }
        const listedThread = findTmuxThreadTarget(state.threads, {
          id: targetThreadId,
          provider: targetProvider,
          ...(targetSessionName ? { tmux: { name: targetSessionName } } : {}),
        });
        if (listedThread?.tmux) {
          listedThread.tmux.status = nextStatus;
          const sentAt = Date.now();
          listedThread.tmux.activityAt = sentAt;
          listedThread.tmux.interactionAt = sentAt;
        }
        if (targetSessionName && typeof recordRecentSessionInteraction === 'function') {
          recordRecentSessionInteraction(targetSessionName, Date.now(), { render: false });
        }
        if (stillActive) state.threadRefreshUntil = workingAfterSend && !sentPendingSession
          ? Date.now() + 10_000
          : 0;
        renderThreadList();
        renderComposerState();
        if (stillActive) {
          scheduleThreadRender(true);
          if (sentPendingSession || targetProvider === 'shell') loadThreads({ quiet: true }).catch(() => {});
          else if (workingAfterSend) refreshActiveThread({ force: true }).catch(() => {});
        }
        if (unconfirmed) {
          if (stillActive) {
            setLiveMessage(SUBMISSION_UNCONFIRMED_MESSAGE);
            settleConfirmedDeliveries();
          }
          return;
        }
      } else {
        await agentRequest('sendMessage', {
          provider: targetProvider,
          threadId: state.thread.id,
          turnId: delivery.turnId || undefined,
          mode: delivery.mode,
          text: message,
          commandId: delivery.commandId,
        });
        scheduleThreadRender(true);
      }
      if (state.provider !== targetProvider || state.thread?.id !== targetThreadId
        || (state.thread?.tmux?.name || null) !== targetSessionName) {
        // The send already returned successfully. Keep its composer cleanup until
        // this exact target is visible again; a transient identity refresh must
        // not discard the acknowledgement or clear another session's draft.
        if (state.pendingDeliveries.get(deliveryKey) === delivery) {
          state.pendingDeliveries.set(deliveryKey, { ...delivery, submissionAcknowledged: true });
        }
        return;
      }
      if (state.pendingDeliveries.get(deliveryKey) === delivery) state.pendingDeliveries.delete(deliveryKey);
      if (!usesPreset) {
        input.value = draftAfterSuccessfulSend(input.value, draft);
        clearAttachments(attachments);
        resizeComposer();
      }
      setLiveMessage(sentPendingSession ? '消息已发送，正在同步对话…' : '');
    } catch (error) {
      const uncertain = shouldKeepDeliveryAttempt(error);
      if (!uncertain && deliveryKey) state.pendingDeliveries.delete(deliveryKey);
      else if (!state.protocolEpoch && delivery && state.pendingDeliveries.get(deliveryKey) === delivery) {
        state.pendingDeliveries.set(deliveryKey, { ...delivery, blocked: true, blockReason: 'unsupported' });
      }
      const retryHint = state.protocolEpoch
        ? '再次点击将使用同一命令安全确认。'
        : '可再次发送。';
      const errorMessage = uncertain ? `${error.message}；发送状态未知，${retryHint}` : error.message;
      const pendingAttempt = state.pendingDeliveries.get(deliveryKey);
      if (pendingAttempt) pendingAttempt.errorMessage = errorMessage;
      if (!delivery || (state.provider === delivery.provider && state.thread?.id === delivery.threadId
        && (state.thread?.tmux?.name || '') === (delivery.tmuxSession || ''))) setLiveMessage(errorMessage);
    }
  });
  if (!usesPreset) settleConfirmedDeliveries();
}

function focusPendingAgentRequest() {
  const nativeQuestion = nativeQuestionEntry();
  if (nativeQuestion) {
    state.dismissedNativeQuestion = '';
    syncNativeQuestionDialog(nativeQuestion);
    requestAnimationFrame(() => {
      const dialog = $('#nativeQuestionDialog');
      dialog.querySelector('input:not(:disabled), button:not(:disabled)')?.focus();
    });
    return;
  }
  const request = $('#approvalStack').querySelector('[data-request-key]');
  if (!request) return;
  request.scrollIntoView({ behavior: 'smooth', block: 'center' });
  request.querySelector('input:not(:disabled), button:not(:disabled)')?.focus({ preventScroll: true });
}

async function askProgress({ confirm = false } = {}) {
  const button = $(confirm ? '#continueButton' : '#progressButton');
  if (!button || button.hidden || button.disabled) return;
  if (currentThreadWaitingForInput()) {
    focusPendingAgentRequest();
    return;
  }
  await submitComposer({ presetText: confirm ? CONTINUE_PROMPT : PROGRESS_PROMPT });
}

async function toggleAutonomy() {
  const button = $('#autonomyButton');
  if (!button || button.hidden || button.disabled) return;
  if (currentThreadWaitingForInput()) { focusPendingAgentRequest(); return; }
  await submitComposer({ presetText: AUTONOMY_PLANNING_PROMPT });
}

function toggleSpeechInput() {
  if (speechInput.active) {
    speechInput.stop();
    setSpeechInputState(true, '正在完成语音识别…');
    return;
  }
  const input = $('#composerInput');
  if (!speechInput.supported || input.disabled || $('#voiceInputButton').disabled) return;
  speechBaseDraft = input.value;
  speechHadResult = false;
  if (speechInput.start()) setSpeechInputState(true, '正在请求麦克风权限…');
}

function abortSpeechInput() {
  if (!speechInput.abort()) return;
  setSpeechInputState(false, '');
}

function syncDrawerToggleButton() {
  const mobile = isMobileDrawerViewport();
  const expanded = mobile ? $('#threadDrawer').classList.contains('open') : !state.sidebarHidden;
  syncSidebarToggleButton($('#drawerButton'), { expanded, mobile });
}

function syncSidebarVisibility({ restoreFocus = false } = {}) {
  applySidebarHidden(document.documentElement, state.sidebarHidden);
  syncDrawerToggleButton();
  if (state.sidebarHidden && restoreFocus && !isMobileDrawerViewport() && $('#threadDrawer').contains(document.activeElement)) {
    $('#drawerButton').focus();
  }
}

function setSidebarHidden(hidden, { persist = true, restoreFocus = false } = {}) {
  state.sidebarHidden = persist ? saveSidebarHidden(localStorage, hidden) : Boolean(hidden);
  syncSidebarVisibility({ restoreFocus });
}

function openDrawer() {
  $('#threadDrawer').classList.add('open');
  $('#drawerScrim').classList.add('open');
  syncDrawerToggleButton();
}

function closeDrawer() {
  $('#threadDrawer').classList.remove('open');
  $('#drawerScrim').classList.remove('open');
  syncDrawerToggleButton();
}

function toggleSidebar() {
  if (isMobileDrawerViewport()) {
    if ($('#threadDrawer').classList.contains('open')) closeDrawer();
    else openDrawer();
  } else {
    setSidebarHidden(!state.sidebarHidden);
  }
}

function revealSidebar() {
  if (isMobileDrawerViewport()) openDrawer();
  else setSidebarHidden(false);
}

function openProviderDialog() {
  renderProviderControls();
  $('#providerDialog').showModal();
}

function openAttachmentDialog() {
  const button = $('#composerPlus');
  if (button.disabled) return;
  $('#attachmentDialog').showModal();
}

function chooseAttachments(input) {
  $('#attachmentDialog').close();
  input.click();
}

function handleAttachmentInput(input) {
  addAttachmentFiles(input.files);
  input.value = '';
}

function hasDraggedFiles(event) {
  return [...(event.dataTransfer?.types || [])].includes('Files');
}

function handleAttachmentPaste(event) {
  const files = clipboardFiles(event.clipboardData);
  if (!files.length) return;
  event.preventDefault();
  addAttachmentFiles(files);
}

function syncNewSessionMode() {
  const shell = $('#sessionProvider').value === 'shell';
  const mode = $('#sessionMode');
  if (shell) mode.value = 'new';
  mode.disabled = shell || state.sessionCreationPending;
  $('#sessionModeFields').hidden = shell;
  $('#sessionModeHint').hidden = shell || mode.value !== 'resume';
  $('#createSessionButton').textContent = state.sessionCreationPending ? '正在创建…'
    : mode.value === 'resume' ? '创建并选择历史' : '创建会话';
}

function openNewSession() {
  if (state.sessionCreationPending || state.sessionClosePending) return;
  const provider = state.providers.includes('agy') ? 'agy' : preferredNewSessionProvider();
  $('#sessionProvider').value = provider;
  $('#sessionMode').value = 'new';
  syncNewSessionMode();
  $('#sessionCwdInput').value = state.thread?.cwd || state.cwd || state.defaultCwd;
  $('#sessionError').textContent = '';
  updateSuggestedSessionName(provider, { force: true });
  $('#newSessionDialog').showModal();
}

function openSettings() {
  $('#settingsTheme').value = state.theme;
  syncWorkspaceTabPolicyControls();
  $('#settingsReplyFormat').value = state.replyFormat;
  $('#settingsProvider').value = preferredNewSessionProvider();
  $('#cwdInput').value = state.cwd || state.defaultCwd;
  const offlineVpnInput = $('#offlineVpnUrlInput');
  if (offlineVpnInput) offlineVpnInput.value = localStorage.getItem('codeck-offline-vpn-url') || '';
  $('#settingsError').textContent = '';
  const sessionName = state.thread?.tmux?.name || '';
  const handoffButton = $('#handoffSessionButton');
  const handoffSelect = $('#handoffProviderSelect');
  const handoffLabel = $('#handoffProviderLabel');
  const handoffBbSelect = $('#handoffBlackboardSelect');
  const handoffBbLabel = $('#handoffBlackboardLabel');
  if (handoffSelect) {
    handoffSelect.hidden = !sessionName;
    handoffSelect.value = '';
  }
  if (handoffLabel) handoffLabel.hidden = !sessionName;
  if (handoffBbSelect) {
    handoffBbSelect.hidden = !sessionName;
    handoffBbSelect.value = '';
    if (sessionName && state.token) {
      const currentCwd = state.thread?.cwd || state.thread?.tmux?.agent?.cwd || '';
      void (async () => {
        try {
          const res = await fetch('/api/blackboards', { headers: { Authorization: `Bearer ${state.token}` } });
          if (!res.ok) return;
          const data = await res.json();
          const list = data?.blackboards || [];
          handoffBbSelect.replaceChildren();
          const autoOpt = document.createElement('option');
          autoOpt.value = '';
          autoOpt.textContent = '自动按工作目录匹配（推荐）';
          const noneOpt = document.createElement('option');
          noneOpt.value = 'none';
          noneOpt.textContent = '不锚定项目黑板';
          handoffBbSelect.append(autoOpt, noneOpt);
          let matchedName = '';
          for (const bb of list) {
            const opt = document.createElement('option');
            opt.value = bb.id;
            const hit = Boolean(currentCwd && bb.rootPath && (currentCwd === bb.rootPath || currentCwd.startsWith(`${bb.rootPath}/`)));
            if (hit && !matchedName) matchedName = `${bb.name} (${bb.id})`;
            opt.textContent = `${bb.name} (${bb.id})${hit ? ' · 当前目录' : ''}`;
            handoffBbSelect.append(opt);
          }
          if (matchedName) autoOpt.textContent = `自动匹配：${matchedName}`;
        } catch {}
      })();
    }
  }
  if (handoffBbLabel) handoffBbLabel.hidden = !sessionName;
  if (handoffButton) {
    handoffButton.hidden = !sessionName;
    handoffButton.disabled = !sessionName || state.sessionCreationPending || state.sessionClosePending || Boolean(state.threadOpening);
    handoffButton.title = sessionName ? `提炼“${sessionName}”交接单并原地重置或跨引擎切换会话` : '';
  }
  const closeButton = $('#closeSessionButton');
  closeButton.hidden = !sessionName;
  closeButton.disabled = !sessionName || state.sessionClosePending || Boolean(state.threadOpening);
  closeButton.title = sessionName ? `关闭 tmux 会话“${sessionName}”` : '';
  closeButton.setAttribute('aria-label', closeButton.title || '关闭当前会话');
  $('#settingsDialog').showModal();
}

async function handoffCurrentSession() {
  const sessionName = state.thread?.tmux?.name;
  if (!sessionName || state.sessionCreationPending || state.sessionClosePending || state.threadOpening) return;
  const targetProvider = $('#handoffProviderSelect')?.value || '';
  const blackboard = $('#handoffBlackboardSelect')?.value || '';
  const sourceProvider = state.thread?.provider || '';
  const switchHint = targetProvider && targetProvider !== sourceProvider ? `并切换引擎至 ${providerDetails(targetProvider).name}` : '并原地重置该会话';
  if (!confirm(`将提炼“${sessionName}”的交接单${switchHint}（保留工作文件与进度，清空旧上下文），确定继续吗？`)) return;
  state.sessionCreationPending = true;
  const button = $('#handoffSessionButton');
  if (button) button.disabled = true;
  $('#settingsError').textContent = '';
  try {
    const payload = normalizeHandoffRequest({ sourceProvider, targetProvider, blackboard });
    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionName)}/handoff`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `交接重置失败（HTTP ${response.status}）`);
    $('#settingsDialog').open && $('#settingsDialog').close();
    const created = await waitForCreatedSession(result.session, result.client);
    if (created) await openListedThread(created);
    if (!result.briefSent && result.brief) {
      const input = $('#composerInput');
      if (input) {
        input.value = result.brief;
        resizeComposer();
        renderComposerState();
        input.focus();
      }
      setLiveMessage(formatHandoffStatusMessage(result, sessionName));
    } else {
      setLiveMessage(formatHandoffStatusMessage(result, sessionName));
    }
  } catch (error) {
    $('#settingsError').textContent = error.message || '交接重置会话失败';
  } finally {
    state.sessionCreationPending = false;
    if (button) button.disabled = false;
  }
}

function dismissCloseSessionDialog() {
  if (state.sessionClosePending) return;
  const dialog = $('#closeSessionDialog');
  if (dialog.open) dialog.close();
  state.sessionCloseTarget = null;
  $('#closeSessionError').textContent = '';
}

function openCloseSessionDialog(targetName = null) {
  const explicitName = typeof targetName === 'string' && targetName.trim() ? targetName.trim() : '';
  const sessionName = explicitName || state.thread?.tmux?.name;
  const closingActive = Boolean(sessionName && state.thread?.tmux?.name === sessionName);
  if (!sessionName || state.sessionClosePending || (closingActive && state.threadOpening)) return;
  state.sessionCloseTarget = sessionName;
  $('#settingsDialog').open && $('#settingsDialog').close();
  $('#closeSessionName').textContent = sessionName;
  $('#closeSessionError').textContent = '';
  $('#closeSessionDialog').showModal();
  requestAnimationFrame(() => $('#cancelCloseSessionButton').focus({ preventScroll: true }));
}

async function closeCurrentSession() {
  const sessionName = state.sessionCloseTarget;
  if (!sessionName || state.sessionClosePending) return;
  const closingActive = state.thread?.tmux?.name === sessionName;
  const nextThread = closingActive ? nextThreadAfterClose(state.threads, sessionName) : null;
  const controls = [...$('#closeSessionForm').querySelectorAll('button')];
  const confirmButton = $('#confirmCloseSessionButton');
  state.sessionClosePending = true;
  for (const control of controls) control.disabled = true;
  confirmButton.textContent = '正在关闭…';
  $('#closeSessionError').textContent = '';
  renderComposerState();

  try {
    await requestSessionClose(sessionName);
  } catch (error) {
    state.sessionClosePending = false;
    for (const control of controls) control.disabled = false;
    confirmButton.textContent = '关闭会话';
    $('#closeSessionError').textContent = error.message;
    renderComposerState();
    return;
  }

  $('#closeSessionDialog').close();
  state.sessionCloseTarget = null;
  state.threadListGeneration += 1;
  state.threads = state.threads.filter((thread) => thread.tmux?.name !== sessionName);
  workspaceTabs.close(`session:${sessionName}`, '');
  if (state.minimizedSessions.includes(sessionName)) setSessionMinimizedState(sessionName, false);

  if (!closingActive) {
    renderThreadList();
    renderRecentTopbar();
    let refreshError = '';
    try {
      await loadThreads({ quiet: true });
    } catch (error) {
      refreshError = error.message;
    }
    state.sessionClosePending = false;
    for (const control of controls) control.disabled = false;
    confirmButton.textContent = '关闭会话';
    renderThreadList();
    renderComposerState();
    setLiveMessage(`已关闭会话“${sessionName}”${refreshError ? `；${refreshError}` : '。'}`);
    return;
  }

  const staleThreadLoad = state.threadLoad;
  state.sessionSnapshot = null;
  startNewThread({ focus: false });
  abortSpeechInput();
  const input = $('#composerInput');
  input.value = '';
  clearAttachments([...state.attachments]);
  state.slashCommandIndex = 0;
  state.slashCommandDismissedValue = null;
  syncCommandDialog(null);
  resizeComposer();
  renderThreadList();
  scheduleThreadRender(false);

  if (staleThreadLoad) await staleThreadLoad.catch(() => {});
  let refreshError = '';
  try {
    await loadThreads({ quiet: true });
  } catch (error) {
    refreshError = error.message;
  }
  const nextSessionName = nextThread?.tmux?.name;
  const replacement = state.threads.find((thread) => thread.tmux?.name === nextSessionName)
    || state.threads[0]
    || null;
  let openError = '';
  if (replacement) {
    try {
      if (replacement.tmux?.name) workspaceTabs.open(makeSessionTab(replacement.tmux.name));
      await openListedThread(replacement, { quiet: true });
    } catch (error) {
      openError = error.message;
    }
  }

  state.sessionClosePending = false;
  for (const control of controls) control.disabled = false;
  confirmButton.textContent = '关闭会话';
  renderThreadList();
  renderHeader();
  const switchedTo = replacement && !openError ? `，已切换到“${replacement.tmux?.name || replacement.preview}”` : '';
  const warning = openError || refreshError;
  setLiveMessage(`已关闭会话“${sessionName}”${switchedTo}${warning ? `；${warning}` : '。'}`);
}

function updateSuggestedSessionName(provider, { force = false } = {}) {
  const input = $('#sessionNameInput');
  if (!force && input.value.trim() && input.value.trim() !== input.dataset.suggested) return;
  const suggestion = suggestedRemoteSessionName(
    provider,
    state.threads.map((thread) => thread.tmux?.name).filter(Boolean),
  );
  input.value = suggestion;
  input.dataset.suggested = suggestion;
}

async function waitForCreatedSession(name, provider, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  let threads = [];
  while (true) {
    const snapshot = await validateOwnerToken(state.token);
    threads = tmuxSessionsToThreads(snapshot.sessions)
      .filter((thread) => thread.provider === 'shell' || thread.provider === 'agy' || state.providers.includes(thread.provider));
    const created = findCreatedRemoteSession(threads, name, provider);
    if (created) {
      state.threads = threads;
      renderThreadList();
      return created;
    }
    if (Date.now() >= deadline) {
      state.threads = threads;
      renderThreadList();
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

function syncViewportHeight() {
  if (viewportFrame) return;
  viewportFrame = requestAnimationFrame(() => {
    viewportFrame = 0;
    const transcript = $('#transcript');
    const nearBottom = transcript && transcriptFollow.shouldFollow(transcript);
    const scrollRevision = transcriptScrollRevision;
    const { height, top } = resolveViewportGeometry(window.visualViewport, window.innerHeight);
    const root = document.documentElement;
    const nextHeight = `${height}px`;
    const nextTop = `${top}px`;
    const changed = root.style.getPropertyValue('--app-height') !== nextHeight
      || root.style.getPropertyValue('--app-top') !== nextTop;
    if (!changed) return;
    root.style.setProperty('--app-height', nextHeight);
    root.style.setProperty('--app-top', nextTop);
    if (nearBottom && transcriptScrollRevision === scrollRevision && transcriptFollow.shouldFollow(transcript)) {
      setTranscriptScrollTop(transcript, transcript.scrollHeight);
      syncTranscriptLatestButton();
    } else scheduleTranscriptLatestButtonSync();
  });
}

$('#transcript').addEventListener('wheel', (event) => {
  if (event.deltaY < 0) transcriptFollow.onUserScrollUp();
}, { passive: true });
$('#transcript').addEventListener('touchstart', (event) => {
  transcriptTouchLastY = event.touches.length === 1 ? event.touches[0].clientY : null;
}, { passive: true });
$('#transcript').addEventListener('touchmove', (event) => {
  if (transcriptTouchLastY !== null && event.touches.length === 1) {
    const currentY = event.touches[0].clientY;
    if (currentY - transcriptTouchLastY > 2) transcriptFollow.onUserScrollUp();
    transcriptTouchLastY = currentY;
  }
}, { passive: true });
$('#transcript').addEventListener('touchend', () => { transcriptTouchLastY = null; }, { passive: true });
$('#transcript').addEventListener('touchcancel', () => { transcriptTouchLastY = null; }, { passive: true });
$('#transcript').addEventListener('scroll', () => {
  transcriptScrollRevision += 1;
  scheduleTranscriptLatestButtonSync();
  transcriptFollow.onScroll($('#transcript'));
}, { passive: true });
$('#scrollLatestButton').addEventListener('click', scrollTranscriptToLatest);
$('#drawerButton').addEventListener('click', toggleSidebar);
$('#drawerScrim').addEventListener('click', closeDrawer);
mobileDrawerMedia?.addEventListener?.('change', () => {
  if (!isMobileDrawerViewport()) closeDrawer();
  else syncDrawerToggleButton();
});
$('#drawerNewButton').addEventListener('click', openNewSession);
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
$('#newThreadButton').addEventListener('click', openNewSession);
$('#providerButton').addEventListener('click', openProviderDialog);
$('#settingsButton').addEventListener('click', openSettings);
$('#workspaceTabMaxCount')?.addEventListener('change', applyWorkspaceTabPolicyFromControls);
$('#workspaceTabMaxDays')?.addEventListener('change', applyWorkspaceTabPolicyFromControls);
$('#closeSessionButton').addEventListener('click', () => openCloseSessionDialog());
$('#headerCloseSessionButton')?.addEventListener('click', () => openCloseSessionDialog());
$('#handoffSessionButton')?.addEventListener('click', () => { void handoffCurrentSession(); });
$('#composerPlus').addEventListener('click', openAttachmentDialog);
$('#progressButton').addEventListener('click', askProgress);
$('#continueButton').addEventListener('click', () => askProgress({ confirm: true }));
$('#autonomyButton')?.addEventListener('click', () => toggleAutonomy());
$('#voiceInputButton').addEventListener('pointerdown', (event) => {
  event.preventDefault();
});
$('#voiceInputButton').addEventListener('click', toggleSpeechInput);
$('#cwdButton').addEventListener('click', openSettings);
$('#chooseImagesButton').addEventListener('click', () => chooseAttachments($('#attachmentImageInput')));
$('#chooseFilesButton').addEventListener('click', () => chooseAttachments($('#attachmentFileInput')));
$('#attachmentImageInput').addEventListener('change', () => handleAttachmentInput($('#attachmentImageInput')));
$('#attachmentFileInput').addEventListener('change', () => handleAttachmentInput($('#attachmentFileInput')));
$('#commandDialogClose').addEventListener('click', () => closeCommandDialog());
$('#nativeQuestionClose').addEventListener('click', dismissNativeQuestionDialog);
$('#nativeQuestionDialog').addEventListener('cancel', event => {
  event.preventDefault();
  dismissNativeQuestionDialog();
});
$('#commandDialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  closeCommandDialog();
});
$('#commandDialog').addEventListener('click', (event) => {
  if (event.target === event.currentTarget) closeCommandDialog();
});
$('#closeSessionDialogClose').addEventListener('click', dismissCloseSessionDialog);
$('#cancelCloseSessionButton').addEventListener('click', dismissCloseSessionDialog);
$('#closeSessionDialog').addEventListener('cancel', (event) => {
  if (state.sessionClosePending) {
    event.preventDefault();
    return;
  }
  state.sessionCloseTarget = null;
  $('#closeSessionError').textContent = '';
});
$('#closeSessionForm').addEventListener('submit', (event) => {
  event.preventDefault();
  closeCurrentSession();
});
$('#newSessionDialog').addEventListener('cancel', (event) => {
  if (state.sessionCreationPending) event.preventDefault();
});
$('#settingsReplyFormat').addEventListener('change', event => changeReplyFormat(event.target.value));
$('#settingsTheme').addEventListener('change', (event) => applyTheme(event.target.value, { persist: true }));
$('#sessionProvider').addEventListener('change', (event) => {
  updateSuggestedSessionName(event.target.value);
  syncNewSessionMode();
});
$('#sessionMode').addEventListener('change', syncNewSessionMode);
$('#composerInput').addEventListener('paste', handleAttachmentPaste);
$('#composerInput').addEventListener('input', () => {
  state.slashCommandIndex = 0;
  state.slashCommandDismissedValue = null;
  resizeComposer();
});
$('#composerInput').addEventListener('blur', () => {
  if ($('#slashCommandMenu').hidden) return;
  state.slashCommandDismissedValue = $('#composerInput').value;
  renderSlashCommandMenu();
});
$('#composerInput').addEventListener('keydown', (event) => {
  const slashCommandKey = event.key === 'ArrowDown'
    || event.key === 'ArrowUp'
    || event.key === 'Tab'
    || event.key === 'Escape'
    || event.key === 'Enter';
  if (slashCommandKey && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing) {
    const action = slashCommandKeyAction({
      key: event.key,
      value: $('#composerInput').value,
      suggestions: currentSlashCommandSuggestions(),
      activeIndex: state.slashCommandIndex,
    });
    if (action) {
      event.preventDefault();
      event.stopPropagation();
      if (action.type === 'select') {
        state.slashCommandIndex = action.index;
        renderSlashCommandMenu();
      } else if (action.type === 'complete') {
        applySlashCommandCompletion(action.command);
      } else {
        state.slashCommandDismissedValue = $('#composerInput').value;
        renderSlashCommandMenu();
      }
      return;
    }
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $('#composerForm').requestSubmit();
  }
});
$('#composerForm').addEventListener('submit', (event) => {
  event.preventDefault();
  submitComposer({ explicitInterrupt: event.submitter === $('#sendButton') });
});
$('.composer-area').addEventListener('dragenter', (event) => {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  state.attachmentDragDepth += 1;
  $('.composer-area').classList.add('drag-over');
});
$('.composer-area').addEventListener('dragover', (event) => {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
$('.composer-area').addEventListener('dragleave', (event) => {
  if (!hasDraggedFiles(event)) return;
  state.attachmentDragDepth = Math.max(0, state.attachmentDragDepth - 1);
  if (!state.attachmentDragDepth) $('.composer-area').classList.remove('drag-over');
});
$('.composer-area').addEventListener('drop', (event) => {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  state.attachmentDragDepth = 0;
  $('.composer-area').classList.remove('drag-over');
  addAttachmentFiles(event.dataTransfer.files);
});
$('#newSessionForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (state.sessionCreationPending) return;
  if (event.submitter?.value === 'cancel') {
    $('#newSessionDialog').close();
    return;
  }
  const button = $('#createSessionButton');
  $('#sessionError').textContent = '';
  let payload;
  try {
    payload = createRemoteSessionPayload({
      name: $('#sessionNameInput').value,
      provider: $('#sessionProvider').value,
      mode: $('#sessionMode').value,
      cwd: $('#sessionCwdInput').value,
    });
  } catch (error) {
    $('#sessionError').textContent = error.message;
    return;
  }
  const controls = [...$('#newSessionForm').querySelectorAll('button, input, select')];
  state.sessionCreationPending = true;
  for (const control of controls) control.disabled = true;
  button.disabled = true;
  button.textContent = '正在创建…';
  let created = false;
  try {
    await requestSessionCreation(payload);
    created = true;
    if (typeof recordRecentSessionInteraction === 'function') {
      recordRecentSessionInteraction(payload.name, Date.now(), { render: false });
    }
    if (payload.mode === 'resume' && payload.client !== 'agy') {
      // The CLI owns its history picker; it has no thread identity until selection.
      $('#newSessionDialog').close();
      location.assign(`/?session=${encodeURIComponent(payload.name)}`);
      return;
    }
    state.sessionSnapshot = null;
    if (payload.client !== 'shell') {
      state.provider = payload.client;
      localStorage.setItem('codeck-remote-provider', state.provider);
    }
    state.cwd = payload.cwd || state.defaultCwd;
    localStorage.setItem('codeck-remote-cwd', state.cwd);
    renderProviderControls();
    startNewThread({ focus: false });
    setLiveMessage(`正在启动 tmux 会话“${payload.name}”…`);
    const thread = await waitForCreatedSession(payload.name, payload.client);
    $('#newSessionDialog').close();
    if (!thread) {
      setLiveMessage(`tmux 会话“${payload.name}”已创建，仍在启动，请稍后从左栏进入。`);
      return;
    }
    await openListedThread(thread);
    setTimeout(() => $('#composerInput').focus(), 50);
  } catch (error) {
    if (created) {
      $('#newSessionDialog').open && $('#newSessionDialog').close();
      setLiveMessage(error.message);
    } else {
      $('#sessionError').textContent = error.message;
    }
  } finally {
    state.sessionCreationPending = false;
    for (const control of controls) control.disabled = false;
    button.disabled = false;
    syncNewSessionMode();
  }
});
$('#settingsForm').addEventListener('submit', (event) => {
  event.preventDefault();
  if (event.submitter?.value === 'cancel') {
    $('#settingsDialog').close();
    return;
  }
  const cwd = $('#cwdInput').value.trim() || state.defaultCwd;
  if (!cwd.startsWith('/')) {
    $('#settingsError').textContent = '请输入服务器上的绝对路径';
    return;
  }
  const offlineVpnRaw = $('#offlineVpnUrlInput')?.value?.trim() || '';
  if (offlineVpnRaw) {
    const safeVpn = sanitizeOfflineActionUrl(offlineVpnRaw);
    if (!safeVpn) {
      $('#settingsError').textContent = '离线跳转链接仅支持 shortcuts://、alivpn://、shadowrocket://、wireguard:// 或 http(s)://';
      return;
    }
    localStorage.setItem('codeck-offline-vpn-url', safeVpn);
  } else {
    localStorage.removeItem('codeck-offline-vpn-url');
  }
  const provider = $('#settingsProvider').value;
  applyWorkspaceTabPolicyFromControls();
  state.cwd = cwd;
  localStorage.setItem('codeck-remote-provider', provider);
  localStorage.setItem('codeck-remote-cwd', cwd);
  if (!state.thread) {
    state.provider = provider;
    renderProviderControls();
    scheduleThreadRender(false);
  }
  $('#settingsDialog').close();
  setLiveMessage('设置已保存。');
});
$('#forgetTokenButton').addEventListener('click', () => {
  $('#settingsDialog').close();
  $('#tokenInput').value = '';
  invalidateAuthToken('');
});
$('#tokenDialog').addEventListener('cancel', (event) => event.preventDefault());
$('#tokenForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = $('#tokenInput').value.trim();
  $('#tokenError').textContent = '';
  try {
    state.sessionSnapshot = await validateOwnerToken(token);
    state.token = token;
    state.authRateLimitedUntil = 0;
    state.reconnectDelay = 1_000;
    workstation?.sync();
    alwaysOnPanel?.sync();
    workfilesPanel?.sync();
    localStorage.setItem('codeck-token', token);
    $('#tokenDialog').close();
    connectSocket();
  } catch (error) {
    $('#tokenError').textContent = error.message;
  }
});
// 切到终端模式时带上当前会话 —— 否则从一个会话的对话里出去, 落到的是终端的默认页面。
document.addEventListener('click', (event) => {
  const link = event.target?.closest?.('a[data-terminal-mode]');
  if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const name = state.thread?.tmux?.name;
  if (!name) return;
  event.preventDefault();
  location.href = `/?session=${encodeURIComponent(name)}`;
});
$('#turns')?.addEventListener('click', async (event) => {
  const button = event.target?.closest?.('.reply-code-copy');
  if (!button || button.disabled) return;
  const code = button.closest('.reply-code-block')?.querySelector('pre')?.textContent || '';
  if (!code) return;
  button.disabled = true;
  try {
    await writeAgentOutputToClipboard(code);
    button.dataset.copyState = 'success';
    button.textContent = '已复制';
    setLiveMessage('已复制代码');
  } catch (error) {
    button.dataset.copyState = 'error';
    button.textContent = '复制失败';
    setLiveMessage(error.message);
  }
  setTimeout(() => {
    if (!button.isConnected) return;
    button.disabled = false;
    delete button.dataset.copyState;
    button.textContent = '复制';
  }, 1_600);
});

function renderQuickSwitcherList(query = '') {
  const list = $('#switchList');
  if (!list) return;
  const { visible: rawVisible } = sessionVisibilityPartition();
  const visible = sortSessionsStable(rawVisible, (thread) => thread.tmux?.name || thread.name || thread.id);
  const candidates = visible.map((thread, index) => ({
    name: thread.tmux?.name || thread.name || thread.id,
    agent: { name: thread.tmux?.title || thread.name || '', kind: thread.provider },
    thread,
    index: index + 1,
  }));
  const matches = filterQuickSwitchSessions(candidates, query);
  const wsMatches = filterQuickSwitchWorkstationItems(workstation?.quickSwitchItems?.() || [], query);
  if (!matches.length && !wsMatches.length) {
    list.replaceChildren(element('p', 'thread-empty', query.trim() ? '没有匹配的会话、待办或文档' : '没有可见的会话'));
    return;
  }
  const sessionNodes = matches.map(({ name, thread, index }) => {
    const row = element('button', `switch-row${isThreadActive(thread) ? ' active' : ''}`);
    row.type = 'button';
    row.dataset.switchThreadIndex = String(index - 1);
    row.dataset.switchSession = name;
    row._codeckThread = thread;
    const details = providerDetails(thread.provider);
    row.append(
      element('span', 'switch-index', String(index)),
      element('span', 'switch-name', name),
      element('small', '', `${details.name} · ${executionLabel(threadExecutionState(thread))}`),
    );
    return row;
  });
  const wsNodes = wsMatches.map((item) => {
    const row = element('button', 'switch-row');
    row.type = 'button';
    row._codeckWsItem = item;
    row.append(
      element('span', 'switch-index is-ws', item.badge),
      element('span', 'switch-name', item.title),
      element('small', '', item.subtitle || ''),
    );
    return row;
  });
  list.replaceChildren(...sessionNodes, ...wsNodes);
}

function openQuickSwitcher() {
  const dialog = $('#switchDialog');
  const input = $('#switchSearchInput');
  if (!dialog) return;
  if (input) input.value = '';
  renderQuickSwitcherList('');
  if (!dialog.open) dialog.showModal();
  if (input) input.focus({ preventScroll: true });
  else dialog.querySelector('.switch-row.active, .switch-row')?.focus();
}

$('#quickSwitchButton')?.addEventListener('click', openQuickSwitcher);
$('#switchList')?.addEventListener('click', async (event) => {
  const row = event.target?.closest?.('.switch-row');
  if (row?._codeckWsItem?.open) {
    $('#switchDialog')?.close();
    row._codeckWsItem.open();
    return;
  }
  if (!row?._codeckThread) return;
  $('#switchDialog')?.close();
  if (workstation?.visible() || workstation?.closing()) await workstation.close();
  openListedThread(row._codeckThread).catch((error) => setLiveMessage(error.message));
});
$('#switchSearchInput')?.addEventListener('input', (event) => {
  renderQuickSwitcherList(event.target.value);
});
$('#switchSearchInput')?.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  const rows = [...($('#switchList')?.querySelectorAll('.switch-row') || [])];
  if (event.key === 'Escape') {
    $('#switchDialog')?.close();
    return;
  }
  if (event.key === 'ArrowDown' && rows.length) {
    event.preventDefault();
    rows[0].focus();
    return;
  }
  if (event.key === 'Enter' && rows.length) {
    event.preventDefault();
    rows[0].click();
  }
});
$('#switchList')?.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  const rows = [...($('#switchList')?.querySelectorAll('.switch-row') || [])];
  const current = rows.indexOf(document.activeElement);
  if (event.key === 'ArrowDown' && rows.length) {
    event.preventDefault();
    rows[(current + 1) % rows.length]?.focus();
  } else if (event.key === 'ArrowUp' && rows.length) {
    event.preventDefault();
    if (current <= 0) $('#switchSearchInput')?.focus({ preventScroll: true });
    else rows[current - 1]?.focus();
  }
});

document.addEventListener('keydown', (event) => {
  if (!event.defaultPrevented && !event.isComposing && event.keyCode !== 229
    && !event.altKey && !event.shiftKey
    && (event.metaKey || event.ctrlKey)
    && (event.code === 'KeyK' || event.key?.toLowerCase() === 'k')
    && !document.querySelector('dialog[open]')) {
    event.preventDefault();
    event.stopPropagation();
    openQuickSwitcher();
    return;
  }
  if (isSidebarToggleShortcut(event) && !document.querySelector('dialog[open]')) {
    event.preventDefault();
    event.stopPropagation();
    if (isMobileDrawerViewport()) toggleSidebar();
    else setSidebarHidden(!state.sidebarHidden, { restoreFocus: true });
    return;
  }
  if (event.key === 'Escape') closeDrawer();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    abortSpeechInput();
    return;
  }
  if (state.token && !state.socket) connectSocket();
  else if (state.connected) {
    loadThreads({ quiet: true }).catch(() => {});
    refreshActiveThread({ force: true }).catch(() => {});
  }
});
window.addEventListener('online', () => {
  syncReconnectStrip('busy', '网络已恢复，正在重连…');
  if (state.token && !state.socket) connectSocket();
  else if (state.connected) {
    loadThreads({ quiet: true }).catch(() => {});
    refreshActiveThread({ force: true }).catch(() => {});
  }
});
window.addEventListener('offline', () => {
  syncReconnectStrip('problem', '网络已断开，等待恢复后自动重连…');
});
window.addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  if (state.token && !state.socket) connectSocket();
  else if (state.connected) {
    loadThreads({ quiet: true }).catch(() => {});
    refreshActiveThread({ force: true }).catch(() => {});
  }
});
bindMobileDrawerGestures({
  drawer: $('#threadDrawer'),
  scrim: $('#drawerScrim'),
  isMobile: isMobileDrawerViewport,
  isOpen: () => $('#threadDrawer').classList.contains('open'),
  onOpen: openDrawer,
  onClose: closeDrawer,
  getActivePanel: () => document.querySelector('.station-panel:not([hidden])'),
  onPanelBack: () => {
    const panel = document.querySelector('.station-panel:not([hidden])');
    const backBtn = panel?.querySelector('.station-heading .station-actions button:last-child');
    if (backBtn) backBtn.click();
    else history.back();
  },
});
bindBottomSheetGestures({ isMobile: isMobileDrawerViewport });
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
}
window.visualViewport?.addEventListener('resize', syncViewportHeight);
window.visualViewport?.addEventListener('scroll', syncViewportHeight);
window.addEventListener('resize', syncViewportHeight);
window.addEventListener('storage', (event) => {
  if (event.key === null || event.key === 'codeck-remote-theme' || event.key === 'codeck-terminal-theme') {
    let synced = null;
    try {
      synced = event.key === 'codeck-terminal-theme'
        ? fromTerminalThemePref(localStorage.getItem('codeck-terminal-theme'))
        : (localStorage.getItem('codeck-remote-theme') || fromTerminalThemePref(localStorage.getItem('codeck-terminal-theme')));
    } catch {}
    if (synced) applyTheme(synced, { persist: false });
    if (event.key === 'codeck-remote-theme' || event.key === 'codeck-terminal-theme') return;
  }
  if (event.key === null || event.key === SIDEBAR_HIDDEN_STORAGE_KEY) {
    const nextHidden = loadSidebarHidden(localStorage);
    if (nextHidden !== state.sidebarHidden) {
      setSidebarHidden(nextHidden, { persist: false, restoreFocus: true });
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
  renderThreadList();
  if ($('#sessionVisibilityDialog').open) {
    $('#folderSessionPrefixesInput').value = state.folderSessionPrefixes.join('\n');
    $('#hiddenSessionPrefixesInput').value = state.hiddenSessionPrefixes.join('\n');
    updateSessionVisibilitySummary(state.hiddenSessionPrefixes, state.folderSessionPrefixes);
  }
});
window.addEventListener('pagehide', () => {
  abortSpeechInput();
  for (const attachment of state.attachments) {
    if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
  }
});
setInterval(() => {
  if (state.connected && !state.sessionStreamHealthy && document.visibilityState === 'visible') {
    loadThreads({ quiet: true }).catch(() => {});
  }
}, SESSION_LIST_FALLBACK_MS);
setInterval(() => {
  if (!state.threadStreamHealthy) refreshActiveThread().catch(() => {});
}, THREAD_REFRESH_FALLBACK_MS);
setInterval(() => {
  if (Date.now() < state.threadCompletionRefreshUntil) {
    refreshActiveThread({ force: true }).catch(() => {});
  }
}, THREAD_COMPLETION_REFRESH_TICK_MS);

applyTheme(state.theme);
syncSidebarVisibility();
syncViewportHeight();
renderProviderControls();
syncSessionVisibilityButton();
renderThreadList();
renderThread();
resizeComposer();
if (state.token) {
  validateOwnerToken(state.token).then((snapshot) => {
    state.sessionSnapshot = snapshot;
    connectSocket();
  }).catch((error) => {
    if (/令牌|owner/.test(error.message)) {
      localStorage.removeItem('codeck-token');
      state.token = '';
      workstationOwnerToken = '';
      workstation?.sync();
      alwaysOnPanel?.sync();
      workfilesPanel?.sync();
    }
    $('#tokenError').textContent = error.message;
    $('#tokenDialog').showModal();
  });
} else {
  $('#tokenDialog').showModal();
}

bindHistorySearch({ token: () => state.token });

$('#closeProgressDialog').addEventListener('click', () => $('#progressDialog').close());

function currentWorkfilesTarget() {
  const thread = state.thread;
  return thread?.tmux?.name ? { name: thread.tmux.name, createdAt: thread.tmux.createdAt, agent: { kind: state.provider === 'shell' ? '' : state.provider, id: thread.id.startsWith('tmux:') ? '' : thread.id } } : null;
}

async function revealSourceTurn(target, turnId) {
  const same = () => sameWorkstationTarget(workstationTarget(currentWorkfilesTarget()), target);
  let previous;
  while (same() && !state.thread.turns?.some(turn => turn.id === turnId) && state.thread.truncated) {
    const cursor = state.thread.historyCursor || state.thread.oldestTurnId;
    if (previous === cursor) break;
    previous = cursor; await loadEarlierTurns();
  }
  if (!same()) return;
  await new Promise(resolve => requestAnimationFrame(resolve));
  if (!same()) return;
  const row = [...$('#turns').children].find(node => node.dataset.turnId === turnId);
  if (row) row.scrollIntoView({ block: 'start' });
  else setLiveMessage('已打开来源会话，原消息暂不可定位。');
}

workfilesPanel = bindWorkfiles({
  button: document.getElementById('workfilesButton'),
  token: () => state.token,
  enabled: () => Boolean(state.token) && workstationOwnerToken === state.token,
  getTarget: currentWorkfilesTarget,
});
workfilesPanel.sync();
alwaysOnPanel = bindAlwaysOnPanel({
  button: document.getElementById('legacyStationButton'),
  token: () => state.token,
  enabled: () => Boolean(state.token) && workstationOwnerToken === state.token,
  activeSession: () => state.thread?.tmux?.name || null,
});
alwaysOnPanel.sync();

workstation = bindWorkstation({
  host: $('.conversation-shell'), token: () => state.token, enabled: () => Boolean(state.token) && workstationOwnerToken === state.token,
  sessions: () => state.threads.map(thread => ({
    name: thread.tmux?.name,
    createdAt: thread.tmux?.createdAt,
    status: thread.tmux?.status,
    executionState: threadExecutionState(thread),
    agent: { kind: thread.provider, id: thread.id.startsWith('tmux:') ? '' : thread.id },
    checkpoint: thread.tmux?.checkpoint,
  })),
  active: () => ({ target: workstationTarget(currentWorkfilesTarget()) }),
  openSession: async (target, anchor) => {
    const findMatch = () => state.threads.find(thread => target.threadId
      ? sameWorkstationTarget({
        session: thread.tmux?.name, createdAt: thread.tmux?.createdAt, provider: thread.provider,
        threadId: thread.id.startsWith('tmux:') ? '' : thread.id,
      }, target)
      : (thread.tmux?.name === target.session && thread.tmux?.createdAt === target.createdAt));
    let match = findMatch();
    if (!match) {
      await loadThreads({ quiet: true }).catch(() => {});
      match = findMatch();
    }
    if (!match) throw new Error('来源会话已变化，请刷新会话列表。');
    if (!target.threadId || !sameWorkstationTarget(workstationTarget(currentWorkfilesTarget()), target)) await openListedThread(match);
    if (!anchor?.startsWith('turn:')) return;
    await revealSourceTurn(target, anchor.slice(5));
  },
  openDrawer: revealSidebar, closeDrawer, newSession: openNewSession, openLegacy: (tab, opener) => alwaysOnPanel.open(tab, opener),
  onBotsChange: () => renderThreadList(),
  onCollapsedChange: () => renderThreadList(),
  workspaceTabs,
  onActivateTab: (tab) => { void activateWorkspaceTab(tab); },
  onCloseTab: closeWorkspaceTabAction,
  onCloseView: () => {
    const activeName = state.thread?.tmux?.name || '';
    if (activeName && !workspaceTabs.getTabs().length) workspaceTabs.open(makeSessionTab(activeName));
    renderRecentTopbar();
  },
  getSessionMeta: getThreadTabMeta,
});
workstation.sync();
