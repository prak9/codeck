import { WorkstationStore } from './workstation-store.js';
import { mountWorkstationRoutes } from './workstation-routes.js';
import { createWorkstationAutomations } from './workstation-automations.js';
import { createWorkstationInbox } from './workstation-inbox.js';
import { createControlPlane, mountControlPlaneRoutes } from './control-plane.js';
import { createBotSoulStore } from './bot-soul.js';
import { createNodeHealthMonitor, mountNodeHealthRoutes } from './node-health.js';
import { createDecisionCouncil, mountDecisionCouncilRoutes } from './decision-council.js';
import { createMissionLoop, defaultProviderRunner, mountMissionLoopRoutes } from './mission-loop.js';
import { listMissionPacks } from './mission-pack.js';
import { createMissionPackStateStore } from './mission-mise.js';
import { createMobileReleaseService, mountMobileApiRoutes, mountMobilePublicRoutes } from './mobile-releases.js';
import { mountWorkstationActions } from './workstation-actions.js';
import { createHistorySearch } from './history-search.js';
import { mountHistoryRoutes } from './history-routes.js';
import { AlwaysOnStore } from './always-on-store.js';
import { createAlwaysOnRuntime } from './always-on-runtime.js';
import { createMemoryStore } from './always-on-memory.js';
import { createOutboxDispatcher } from './always-on-outbox.js';
import { createButlerOrchestrator } from './always-on-butler.js';
import { createApprovalGate, createCredentialProxy } from './always-on-permissions.js';
import { mountAlwaysOnRoutes } from './always-on-routes.js';
import { createIsolatedWorkspace } from './isolated-workspace.js';
import { createConditionalTasks } from './conditional-tasks.js';
import { sessionRpc } from './session-rpc.js';
import { sessionTarget } from './telegram-sessions.js';
import { createCheckpoints } from './session-checkpoints.js';
import { createWorkfiles, mountWorkfiles, workfileDownloadAuthorized, isWorkfileDownloadRequest } from './workfiles.js';
import { userMessageText } from '../public/agent-model.js';
import { sessionExecutionState } from '../public/execution-status.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { authenticateToken, createShareToken, terminalAccessForAuth } from './auth.js';
import { createAuthRateLimiter, requestClientAddress } from './auth-rate-limit.js';
import { createAgentBackends } from './agent-backends.js';
import { startTelegramService } from './telegram-runtime.js';
import { createTelegramSessionAdapter } from './telegram-session-adapter.js';
import { understandTelegram } from './telegram-routing.js';
import { createTelegramTask } from './telegram-task.js';
import { createPageStore, mountPublishedPages } from './published-pages.js';
import { createPageFeedbackTracker } from './page-feedback-tracker.js';
import { createClipboardStore, mountClipboardRoutes } from './clipboards.js';
import { createDriveStore, mountDriveRoutes } from './drive.js';
import { createBlackboardStore, mountBlackboardRoutes } from './blackboards.js';
import { createContextHub, mountContextRoutes } from './context-search.js';
import { createAgentImages } from './agent-images.js';
import { AgentHub, AgentRegistry } from './agent-connection.js';
import { answerSessionQuestion, capturePanes, createSession, detectWindowSizeSupport, dismissSessionCommand, interruptSession, killSession, listSessions, parseViewport, renameSession, selectSessionCommand, selectSessionModel, sendSessionMessage, submitTerminalInput, validateSessionName } from './tmux.js';
import { handleTerminalConnection } from './terminal-connection.js';
import { createTerminalHistoryLinkReader } from './terminal-history-links.js';
import { loadTlsOptions } from './tls.js';
import { createSessionSnapshotLoader } from './session-snapshot.js';
import { createSnapshotFeed } from './snapshot-feed.js';
import {
  resolveSessionStatus,
  sessionSnapshotRefreshInterval,
  threadSnapshotRefreshInterval,
} from './session-status.js';
import { AGENT_WEBSOCKET_OPTIONS, TERMINAL_WEBSOCKET_OPTIONS } from './websocket-options.js';
import {
  WEB_SESSION_TTL_SECONDS,
  authenticateWebSession,
  clearWebSessionCookie,
  createWebSessionToken,
  readWebSessionCookie,
  safeNextPath,
  serializeWebSessionCookie,
  verifyWebSession,
} from './web-session.js';
import {
  resolveDownloadPath,
  saveUploadStream,
  startUploadCleanup,
} from './uploads.js';
import { isProviderBinaryAvailable } from './provider-registry.js';
import { handoffSession } from './session-handoff.js';
import { createNightlyReviewStore } from './nightly-review.js';
import { createWorktreeQueue } from './worktree-queue.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 4310);
const configuredAccessToken = process.env.CODECK_TOKEN;
const accessToken = configuredAccessToken || crypto.randomBytes(18).toString('base64url');
const agentImages = createAgentImages(accessToken);
const webAuthEnabled = process.env.CODECK_WEB_AUTH === '1';
const publicDir = path.join(dirname, '../public');
const app = express();
const terminalHistoryLinks = createTerminalHistoryLinkReader();
const sessionSnapshots = createSessionSnapshotLoader(listSessions);
const dataDir = process.env.CODECK_DATA_DIR || path.join(os.homedir(), '.codeck');
const serverUploadRoot = path.join(dataDir, 'uploads');
const checkpoints = await createCheckpoints(path.join(dataDir, 'checkpoints.json'));
const workfiles = createWorkfiles(path.join(dataDir, 'workfiles'), { uploadRoot: serverUploadRoot });
const pageStore = createPageStore(path.join(dataDir, 'pages'));
const clipboardStore = createClipboardStore(path.join(dataDir, 'clipboards.json'));
const driveStore = createDriveStore(process.env.CODECK_DRIVE_DIR || path.join(dataDir, 'drive'));
const blackboardStore = createBlackboardStore(path.join(dataDir, 'blackboards.json'));
const mobileReleases = createMobileReleaseService({ directory: path.join(dataDir, 'ios-releases') });
const alwaysOnStore = new AlwaysOnStore(path.join(dataDir, 'super-agent.db'));
const workstation = new WorkstationStore(alwaysOnStore.db);
const botSoulStore = createBotSoulStore({ directory: path.join(dataDir, 'bots'), workstation });
const alwaysOnMemory = createMemoryStore({ directory: path.join(dataDir, 'memory') });
const alwaysOnOutbox = createOutboxDispatcher({
  store: alwaysOnStore,
  memory: alwaysOnMemory,
});
const alwaysOnProxy = createCredentialProxy({
  secretsDir: path.join(dataDir, 'secrets'),
});
const protocolEpoch = crypto.randomUUID();
const sessionStatusByName = new Map();
const sessionPaneExcerpts = new Map();
let flexibleSizePromise = null;
const authRateLimiter = createAuthRateLimiter();
app.disable('x-powered-by');
app.use(setSecurityHeaders);
const parseJson = express.json({ limit: '16kb' });
const parseOwnerJson = express.json({ limit: '512kb' });
const parsePageJson = express.json({ limit: '20mb' });

function setSecurityHeaders(_req, res, next) {
  res.set({
    'Content-Security-Policy': "frame-ancestors 'none'",
    'Permissions-Policy': 'microphone=(self), on-device-speech-recognition=(self)',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  next();
}

function requestAuth(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return authenticateToken(accessToken, header.slice(7));
  if (workfileDownloadAuthorized(req)) return { owner: true, session: null, canWrite: false };
  if (webAuthEnabled && isWorkfileDownloadRequest(req) && requestHasWebSession(req)) return { owner: true, session: null, canWrite: false };
  if (webAuthEnabled && req.method === 'GET' && req.path === '/download' && requestHasWebSession(req)) {
    return { owner: true, session: null, canWrite: true };
  }
  return null;
}

function ownerOnly(req, res, next) {
  return req.auth.owner ? next() : res.status(403).json({ error: '分享链接无权管理会话' });
}

function rejectRateLimited(res, retryAfter) {
  res.set('Retry-After', String(retryAfter));
  return res.status(429).json({ error: '鉴权尝试次数过多，请稍后再试' });
}

function authenticateApiRequest(req, res, next) {
  const address = requestClientAddress(req);
  const limit = authRateLimiter.status(address);
  if (limit.blocked) return rejectRateLimited(res, limit.retryAfter);
  req.auth = requestAuth(req);
  if (req.auth) {
    if (req.auth.owner) authRateLimiter.reset(address);
    return next();
  }
  authRateLimiter.recordFailure(address);
  return res.status(401).json({ error: '访问令牌无效或分享链接已过期' });
}

function requestHasWebSession(req) {
  const token = readWebSessionCookie(req.headers.cookie);
  return authenticateWebSession(accessToken, token);
}

function evaluateWebSession(req) {
  const token = readWebSessionCookie(req.headers.cookie);
  if (!token) return { status: 'missing', blocked: false, retryAfter: 0 };
  const address = requestClientAddress(req);
  const limit = authRateLimiter.status(address);
  if (limit.blocked) return { status: 'blocked', blocked: true, retryAfter: limit.retryAfter };
  const verdict = verifyWebSession(accessToken, token);
  if (verdict === 'valid') {
    authRateLimiter.reset(address);
    return { status: 'valid', blocked: false, retryAfter: 0 };
  }
  if (verdict === 'invalid') {
    authRateLimiter.recordFailure(address);
    const after = authRateLimiter.status(address);
    if (after.blocked) return { status: 'blocked', blocked: true, retryAfter: after.retryAfter };
  }
  return { status: verdict, blocked: false, retryAfter: 0 };
}

function clearStaleWebCookie(res, web) {
  if (!web.blocked && (web.status === 'invalid' || web.status === 'expired')) {
    res.setHeader('Set-Cookie', clearWebSessionCookie());
  }
}

function requireWebSession(req, res, next) {
  if (!webAuthEnabled || req.path.startsWith('/api/')) return next();
  const web = evaluateWebSession(req);
  if (web.blocked) return rejectRateLimited(res, web.retryAfter);
  if (web.status === 'valid') return next();
  clearStaleWebCookie(res, web);
  res.set('Cache-Control', 'no-store');
  const acceptsHtml = (req.headers.accept || '').includes('text/html');
  const navigation = req.method === 'GET' && (req.get('sec-fetch-mode') === 'navigate' || acceptsHtml);
  if (navigation) {
    const target = safeNextPath(req.originalUrl);
    return res.redirect(302, `/login.html?next=${encodeURIComponent(target)}`);
  }
  return res.status(401).json({ error: '请先登录 Codeck' });
}

function setLoginPageHeaders(res) {
  res.set({
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; connect-src 'self'; form-action 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
}

app.get('/login.html', (req, res) => {
  if (!webAuthEnabled) return res.redirect('/');
  const web = evaluateWebSession(req);
  if (web.blocked) return rejectRateLimited(res, web.retryAfter);
  if (web.status === 'valid') return res.redirect(safeNextPath(req.query.next));
  clearStaleWebCookie(res, web);
  setLoginPageHeaders(res);
  return res.sendFile(path.join(publicDir, 'login.html'));
});

app.post('/api/web-login', parseJson, (req, res) => {
  if (!webAuthEnabled) return res.status(404).json({ error: '持久登录未启用' });
  const address = requestClientAddress(req);
  const limit = authRateLimiter.status(address);
  if (limit.blocked) return rejectRateLimited(res, limit.retryAfter);
  const auth = authenticateToken(accessToken, req.body?.token);
  res.set('Cache-Control', 'no-store');
  if (!auth?.owner) {
    authRateLimiter.recordFailure(address);
    return res.status(401).json({ error: '访问令牌不正确' });
  }
  authRateLimiter.reset(address);
  const now = Date.now();
  const token = createWebSessionToken(accessToken, now);
  res.setHeader('Set-Cookie', serializeWebSessionCookie(token, now));
  return res.json({
    ok: true,
    next: safeNextPath(req.body?.next),
    expiresAt: now + WEB_SESSION_TTL_SECONDS * 1000,
  });
});

app.post('/api/web-logout', (_req, res) => {
  if (!webAuthEnabled) return res.status(404).json({ error: '持久登录未启用' });
  res.set('Cache-Control', 'no-store');
  res.setHeader('Set-Cookie', clearWebSessionCookie());
  return res.status(204).end();
});

app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
}, authenticateApiRequest);
app.use('/api', (req, res, next) => {
  const normalizedPath = (req.path.length > 1 ? req.path.replace(/\/+$/u, '') : req.path).toLowerCase();
  if (
    (req.method === 'POST' && ['/uploads/images', '/uploads/files', '/clipboards/image', '/drive/upload'].includes(normalizedPath))
    || (req.method === 'PUT' && /^\/clipboards\/[^/]+\/image$/u.test(normalizedPath))
  ) return next();
  if (req.auth?.owner) {
    if (req.path === '/pages' || req.path.startsWith('/pages/')) return parsePageJson(req, res, next);
    return parseOwnerJson(req, res, next);
  }
  return parseJson(req, res, next);
});
const historySearch = createHistorySearch({ directory: path.join(process.env.CODECK_DATA_DIR || path.join(os.homedir(), '.codeck'), 'history-search') });
mountHistoryRoutes(app, { history: historySearch, ownerOnly });
const contextHub = createContextHub({
  historySearch,
  blackboardStore,
  pageStore,
  clipboardStore,
  botSoulStore,
  workstation,
  legacyMemoryStore: alwaysOnMemory,
});
mountContextRoutes(app, { contextHub, ownerOnly });
mountWorkfiles(app, { store: workfiles, pages: pageStore, sessions: () => sessionSnapshots.get(), ownerOnly });
function isHtmlPageNavigation(req) {
  if (req.method !== 'GET') return false;
  const pathname = String(req.originalUrl || req.path || '').split('?')[0];
  if (
    /^\/blackboards\/[^/]+\/(?:data|content)(?:\/|$)/u.test(pathname)
    || /^\/pages\/[^/]+\/(?:comments|content)(?:\/|$)/u.test(pathname)
  ) return false;
  if (req.get('sec-fetch-dest') === 'iframe') return false;
  const secFetchMode = req.get('sec-fetch-mode');
  if (secFetchMode) return secFetchMode === 'navigate';
  const accept = req.headers.accept || '';
  return accept.includes('text/html') && !accept.includes('application/json');
}

const pageAuth = (req, res, next) => {
  if (req.headers.authorization) return authenticateApiRequest(req, res, () => ownerOnly(req, res, next));
  if (webAuthEnabled) {
    const web = evaluateWebSession(req);
    if (web.blocked) return rejectRateLimited(res, web.retryAfter);
    if (web.status === 'valid') return next();
    clearStaleWebCookie(res, web);
  }
  res.set('Cache-Control', 'no-store');
  if (webAuthEnabled && isHtmlPageNavigation(req)) {
    return res.redirect(302, `/login.html?next=${encodeURIComponent(safeNextPath(req.originalUrl))}`);
  }
  return res.status(401).json({
    error: webAuthEnabled
      ? '登录已过期，请刷新页面重新登录'
      : '请使用主 Token 访问；浏览器登录需启用 CODECK_WEB_AUTH',
  });
};
const parseBrowserActionJson = (req, res, next) => (
  req.method === 'GET' || req.method === 'HEAD'
    ? next()
    : pageAuth(req, res, () => parseOwnerJson(req, res, next))
);
app.use('/pages', parseBrowserActionJson);
app.use('/blackboards', parseBrowserActionJson);
app.use('/collectors', parseBrowserActionJson);
mountClipboardRoutes(app, { store: clipboardStore, ownerOnly });
mountDriveRoutes(app, { store: driveStore, ownerOnly });
mountBlackboardRoutes(app, {
  store: blackboardStore,
  ownerOnly,
  pageAuth,
  pageStore,
  listSessions: () => sessionSnapshots.get(),
  resolveTarget: async (name) => sessionTarget(await sessionSnapshots.get(), name, { allowAgy: true }),
  sendToSession: async (target, text, commandId) => {
    const result = await sessionRpc(
      { url: `https://127.0.0.1:${port}`, token: accessToken, ca: String(tls.cert) },
      { type: 'sendSessionMessage', ...target, text, commandId },
    );
    if (result && result.submissionStatus !== 'submitted' && result.inputReceived !== true) {
      return { ...result, submissionStatus: 'unconfirmed' };
    }
    return result;
  },
  openThread: (provider, threadId, options) => agentRegistry.openThread(provider, threadId, options),
});
const pageFeedbackTracker = createPageFeedbackTracker({
  store: pageStore,
  listSessions: () => sessionSnapshots.get(),
  openThread: (provider, threadId, options) => agentRegistry.openThread(provider, threadId, options),
  isSessionBusy: (session) => sessionExecutionState({ ...session, status: resolveSessionStatus(session) }) !== 'idle'
    || Boolean(session?.hasRunningProcess || session?.agent?.question),
});
mountPublishedPages(app, {
  store: pageStore,
  feedbackTracker: pageFeedbackTracker,
  resolveTarget: async name => sessionTarget(await sessionSnapshots.get(), name, { allowAgy: true }),
  sendFeedback: async (target, text, commandId) => {
    const live = sessionTarget(await listSessions(), target.tmuxSession, { allowAgy: true });
    if (live.provider !== target.provider || live.threadId !== target.threadId) throw new Error('来源会话身份已变化，未发送');
    alwaysOnStore.enqueueEvent({
      scopeKey: `session:${target.tmuxSession}`,
      source: 'annotation',
      dedupeKey: `annotation:${commandId}`,
      payload: { tmuxSession: target.tmuxSession, provider: target.provider, threadId: target.threadId, commandId, summary: text.slice(0, 200) },
    });
    const result = await sessionRpc({ url: `https://127.0.0.1:${port}`, token: accessToken, ca: String(tls.cert) }, { type: 'sendSessionMessage', ...target, text, commandId });
    if (result && result.submissionStatus !== 'submitted' && result.inputReceived !== true) {
      return { ...result, submissionStatus: 'unconfirmed' };
    }
    return result;
  },
  apiAuth: (_req, _res, next) => next(), // Already authenticated by the /api middleware above.
  pageAuth,
});

app.get('/api/tasks', ownerOnly, async (_req, res, next) => {
  try { res.json({ tasks: await conditionalTasks.list() }); } catch (error) { next(error); }
});
app.put('/api/tasks/:id', ownerOnly, async (req, res, next) => {
  try {
    const target = sessionTarget(await listSessions(), req.body?.session);
    res.json(await conditionalTasks.put(req.params.id, { ...req.body, ...target, session: target.tmuxSession }));
  } catch (error) { next(error); }
});
app.delete('/api/tasks/:id', ownerOnly, async (req, res, next) => {
  try { await conditionalTasks.remove(req.params.id); res.sendStatus(204); } catch (error) { next(error); }
});
const workstationRouter = express.Router();
app.use('/api/workstation', workstationRouter);
mountAlwaysOnRoutes(app, {
  store: alwaysOnStore,
  memory: alwaysOnMemory,
  outboxDispatcher: alwaysOnOutbox,
  butler: {
    isEnabled: () => alwaysOnButler.isEnabled(),
    setEnabled: next => alwaysOnButler.setEnabled(next),
  },
  approvalGate: {
    requestApproval: (...args) => alwaysOnApprovals.requestApproval(...args),
    resolveApproval: (...args) => alwaysOnApprovals.resolveApproval(...args),
  },
  credentialProxy: alwaysOnProxy,
  listSessions: async () => (await sessionSnapshotForAuth({ owner: true })).sessions,
  publishCollectorPage: async ({ slug }) => ({ id: slug, url: `/collectors/${encodeURIComponent(slug)}` }),
  runtime: {
    enqueueAndWake: (...args) => alwaysOnRuntime.enqueueAndWake(...args),
    wake: (...args) => alwaysOnRuntime.wake(...args),
    tickTimers: (...args) => alwaysOnRuntime.tickTimers(...args),
  },
  resolveSessionTarget: async name => sessionTarget(await listSessions(), name),
  ownerOnly,
  pageAuth,
});
mountMobileApiRoutes(app, mobileReleases, { ownerOnly });

app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.get('/api/services', ownerOnly, (_req, res) => res.json({
  connection: 'enabled', delivery: 'enabled',
  telegram: { configured: Boolean(process.env.CODECK_TELEGRAM_CONFIG), status: telegram?.status || 'disabled' },
}));
let telegramSettingPending = false;
app.post('/api/services/telegram', ownerOnly, async (req, res, next) => {
  if (telegramSettingPending) return res.status(409).json({ error: '正在更新服务设置' });
  if (!process.env.CODECK_TELEGRAM_CONFIG) return res.status(400).json({ error: '请先配置 Telegram Bot' });
  if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled 必须为布尔值' });
  telegramSettingPending = true;
  try {
    const file = process.env.CODECK_TELEGRAM_CONFIG;
    const config = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    await fs.promises.writeFile(`${file}.tmp`, JSON.stringify({ ...config, enabled: req.body.enabled }, null, 2), { mode: 0o600 });
    await fs.promises.rename(`${file}.tmp`, file);
    telegram?.stop(); await telegram?.done;
    startConfiguredTelegram();
    res.json({ status: telegram?.status || 'disabled' });
  } catch (error) { next(error); }
  finally { telegramSettingPending = false; }
});

// Owner-only stream accounting: how much the delta protocol actually saves, per feed.
app.get('/api/stream-stats', ownerOnly, (_req, res) => res.json({
  sessions: sessionFeed.stats(),
  threads: threadFeed.stats(),
}));

function flexibleSizeSupport() {
  if (!flexibleSizePromise) {
    flexibleSizePromise = Promise.resolve().then(() => detectWindowSizeSupport()).catch((error) => {
      flexibleSizePromise = null;
      throw error;
    });
  }
  return flexibleSizePromise;
}

async function sessionSnapshotForAuth(auth, { includePaneId = false } = {}) {
  let [sessions, flexibleSize] = await Promise.all([sessionSnapshots.get(), flexibleSizeSupport()]);
  await checkpoints.observe(sessions.map(session => ({ ...session, status: resolveSessionStatus(session),
    pendingApprovalId: [...agentHub.pendingRequests.values()].find(({ provider, request }) =>
      provider === session.agent?.kind && request.params?.threadId === session.agent?.id)?.request.id,
  })));
  if (!auth.owner) sessions = sessions.filter((session) => session.name === auth.session);
  const enriched = sessions.map((session) => {
    // 有结构化会话的, pane 摘录走 thread 通道 (sessionPaneExcerpts), 不在这里广播。
    // 但 shell 会话与还没暴露 thread id 的 agent 会话从不开 thread, 会话列表是它们
    // 唯一的内容来源 —— 对这两类必须继续带上, 否则连最近的输出都看不到。
    const { paneId, liveOutput, ...publicSession } = session;
    const threadless = !session.agent || !session.agent.id;
    return {
      ...publicSession,
      ...(includePaneId && auth.owner && paneId ? { paneId } : {}),
      ...(auth.owner ? { checkpoint: checkpoints.get(session) } : {}),
      ...(auth.owner && threadless && liveOutput ? { liveOutput } : {}),
      agent: session.agent ? {
        kind: session.agent.kind,
        id: session.agent.id,
        name: session.agent.name,
        activity: session.agent.activity,
        ...(auth.owner && session.agent.cwd ? { cwd: session.agent.cwd } : {}),
        ...(auth.owner && session.agent.question ? { question: session.agent.question } : {}),
        ...(auth.owner && threadless && session.agent.commandMenu ? { commandMenu: session.agent.commandMenu } : {}),
        ...(auth.owner && threadless && session.agent.liveOutput
          ? { liveOutput: session.agent.liveOutput } : {}),
      } : null,
      status: resolveSessionStatus(session),
      executionState: sessionExecutionState({ ...session, status: resolveSessionStatus(session) }),
    };
  });
  return {
    sessions: enriched,
    capabilities: {
      flexibleSize,
      canManage: auth.owner,
      canWrite: auth.canWrite,
      canSwitchSession: auth.owner,
      terminalSubmit: true,
    },
  };
}

function invalidateSessionSnapshots() {
  sessionSnapshots.invalidate();
  return sessionFeed.invalidate('sessions');
}

app.get('/api/sessions', async (req, res, next) => {
  try {
    res.json(await sessionSnapshotForAuth(req.auth));
  } catch (error) { next(error); }
});

app.put('/api/sessions/:name/checkpoint', ownerOnly, async (req, res, next) => {
  try {
    const session = (await sessionSnapshots.get()).find(s => s.name === req.params.name);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    if (!session.agent?.id || req.body?.threadId !== session.agent.id) return res.status(409).json({ error: '会话身份已变化，请重新读取' });
    await checkpoints.set(session, req.body);
    await invalidateSessionSnapshots();
    res.json(checkpoints.get(session));
  } catch (error) { if (error instanceof TypeError) return res.status(400).json({ error: error.message }); next(error); }
});
app.post('/api/sessions/:name/attention/read', ownerOnly, async (req, res, next) => {
  try {
    const session = (await sessionSnapshots.get()).find(s => s.name === req.params.name);
    if (!session) return res.sendStatus(404);
    await checkpoints.ack(session, req.body?.id);
    await invalidateSessionSnapshots(); res.sendStatus(204);
  } catch (error) { next(error); }
});

app.get('/api/sessions/:name/terminal-links', async (req, res, next) => {
  if (!req.auth.owner && req.auth.session !== req.params.name) return res.sendStatus(403);
  res.set('Cache-Control', 'no-store');
  try { res.json(await terminalHistoryLinks(req.params.name)); }
  catch (error) { next(error); }
});

app.post('/api/sessions', ownerOnly, async (req, res, next) => {
  try {
    const options = req.body || {};
    if (options.worktree) {
      if (!validateSessionName(options.name) || (await listSessions()).some(s => s.name === options.name)) return res.status(409).json({ error: '会话名无效或已存在' });
      const cwd = await createIsolatedWorkspace(options);
      try { await createSession({ ...options, cwd }); }
      catch (error) { throw new Error(`${error.message}；独立工作区保留在 ${cwd}，请核实会话后再处理`); }
    } else await createSession(options);
    invalidateSessionSnapshots().catch(() => {});
    res.status(201).json({ ok: true });
  } catch (error) { next(error); }
});

app.post('/api/sessions/:name/handoff', ownerOnly, async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await handoffSession({
      sourceName: req.params.name,
      targetName: body.targetName,
      client: body.client || body.provider,
      cwd: body.cwd,
      note: body.note,
      blackboard: body.blackboard,
      blackboardDoc: body.blackboardDoc,
      fallbackProviders: Array.isArray(body.fallbackProviders) ? body.fallbackProviders : [],
      rebind: body.rebind !== false,
    }, {
      listSessions,
      createSession,
      killSession,
      checkProviderAvailable: isProviderBinaryAvailable,
      checkpoints,
      workfiles,
      blackboards: blackboardStore,
      workstation,
      openThread: (provider, threadId, options) => agentRegistry.openThread(provider, threadId, options),
      invalidateSessions: () => invalidateSessionSnapshots().catch(() => {}),
      capturePane: async (name) => {
        const current = (await listSessions({ refreshPaneSession: name })).find((item) => item.name === name);
        if (!current?.paneId) return '';
        const captured = new Map(await capturePanes([{ session: name, paneId: current.paneId }]));
        return captured.get(name) || '';
      },
      submitBrief: async (name, text) => {
        await submitTerminalInput(name, `\x1b[200~${text}\x1b[201~`, { bracketedPaste: true });
        await new Promise((resolve) => setTimeout(resolve, 180));
        await submitTerminalInput(name, '\r');
      },
    });
    res.status(201).json(result);
  } catch (error) { next(error); }
});

app.patch('/api/sessions/:name', ownerOnly, async (req, res, next) => {
  try {
    const oldName = req.params.name;
    const newName = String(req.body?.name || '').trim();
    const before = (await sessionSnapshots.get().catch(() => [])).find((s) => s.name === oldName) || null;
    await renameSession(oldName, newName);
    let workfileIdentityMap = {};
    try {
      if (before) {
        const wfMoved = await workfiles.renameSession(before, newName);
        workfileIdentityMap = wfMoved?.identityMap || {};
      }
    } catch (error) { console.error('Session rename workfiles sync:', error.message); }
    try { workstation.recordSessionRename(oldName, newName, { createdAt: before?.createdAt ?? null, workfileIdentityMap }); }
    catch (error) { console.error('Session rename workstation sync:', error.message); }
    try { await checkpoints.rename(oldName, newName, before); }
    catch (error) { console.error('Session rename checkpoint sync:', error.message); }
    try {
      await pageStore.renameSession(oldName, newName, {
        provider: before?.agent?.kind || null,
        threadId: before?.agent?.id || null,
      });
    } catch (error) { console.error('Session rename pages sync:', error.message); }
    try {
      await conditionalTasks.renameSession(oldName, newName, {
        provider: before?.agent?.kind || null,
        threadId: before?.agent?.id || null,
      });
    } catch (error) { console.error('Session rename conditional tasks sync:', error.message); }
    invalidateSessionSnapshots().catch(() => {});
    res.json({ ok: true });
  } catch (error) { next(error); }
});

app.delete('/api/sessions/:name', ownerOnly, async (req, res, next) => {
  try {
    await killSession(req.params.name);
    invalidateSessionSnapshots().catch(() => {});
    res.status(204).end();
  } catch (error) { next(error); }
});

app.post('/api/sessions/:name/share', ownerOnly, async (req, res, next) => {
  try {
    const session = (await listSessions()).find((item) => item.name === req.params.name);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    const token = createShareToken(accessToken, session.name);
    const url = new URL('/', 'https://codeck.local');
    url.hash = new URLSearchParams({ share: token });
    res.status(201).json({ url: `${url.pathname}${url.hash}`, expiresAt: Date.now() + 86400 * 1000 });
  } catch (error) { next(error); }
});

async function uploadWorkSession(req) {
  if (!req.query.workSession) return null;
  const session = (await sessionSnapshots.get()).find(item => item.name === req.query.workSession);
  return session && String(session.createdAt) === req.query.workCreated
    && (session.agent?.id || '') === req.query.workThread && (session.agent?.kind || '') === req.query.workProvider ? session : null;
}
async function uploadedFileResult(file, session, title) {
  if (!session) return { path: file };
  try {
    await workfiles.put(session, { key: file, kind: 'source', title: typeof title === 'string' ? title : path.basename(file), path: file });
    return { path: file };
  } catch (error) { return { path: file, workfilesError: `文件已上传，工作文件登记失败：${error.message}` }; }
}
app.post('/api/uploads/images', ownerOnly, async (req, res, next) => {
  try {
    req.setTimeout(180_000);
    const contentType = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
    const session = await uploadWorkSession(req);
    res.status(201).json(await uploadedFileResult(await saveUploadStream(req, { contentType: contentType || 'application/octet-stream', root: serverUploadRoot }), session, req.query.workTitle));
  } catch (error) { next(error); }
});

app.post('/api/uploads/files', ownerOnly, async (req, res, next) => {
  try {
    req.setTimeout(180_000);
    const fileName = req.query.name || req.get('x-file-name') || 'upload';
    const relativePath = req.query.relativePath || req.get('x-relative-path') || '';
    const session = await uploadWorkSession(req);
    res.status(201).json(await uploadedFileResult(await saveUploadStream(req, { fileName, relativePath, root: serverUploadRoot }), session, req.query.workTitle));
  } catch (error) { next(error); }
});

app.get('/api/download', ownerOnly, (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const filePath = resolveDownloadPath(req.query.path, serverUploadRoot);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: '文件不存在' });
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return res.status(400).json({ error: '只能下载文件' });
    res.download(filePath, path.basename(filePath));
  } catch (error) { next(error); }
});

app.get('/api/agent-images/:token', ownerOnly, agentImages.serve);
app.get('/api/agent-turn-images', ownerOnly, async (req, res) => {
  const { provider, threadId, turnId, knownTurnId } = req.query;
  const latest = req.query.latest === '1' && turnId === undefined;
  const ids = latest ? [threadId, ...(knownTurnId === undefined ? [] : [knownTurnId])] : [threadId, turnId];
  if (provider !== 'codex' || !ids.every(value => typeof value === 'string' && /^[\w.:-]{1,200}$/u.test(value))) {
    return res.status(400).json({ error: '图片会话信息无效' });
  }
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  try {
    const backend = agentRegistry.backend(provider);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    const result = latest ? await backend.readLatestTurnImages(threadId, { signal, knownTurnId })
      : { images: await backend.readTurnImages(threadId, turnId, { signal }) };
    if (result.images) result.images = agentImages.describe(result.images);
    res.set('Cache-Control', 'private, no-store').json(result);
  } catch {
    if (!res.destroyed) res.status(503).json({ error: '图片信息暂时无法读取，可稍后重试' });
  }
});

// Public install metadata contains no account or session data.
app.get('/manifest.webmanifest', (_req, res) => res.sendFile(path.join(publicDir, 'manifest.webmanifest')));
app.get('/app-icon.png', (_req, res) => res.sendFile(path.join(publicDir, 'app-icon.png')));
mountMobilePublicRoutes(app, mobileReleases);
app.use(requireWebSession);
app.get('/sw.js', (_req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'sw.js'));
});
app.use('/vendor', express.static(path.join(dirname, '../node_modules/@xterm/xterm/css')));
app.use('/vendor/xterm', express.static(path.join(dirname, '../node_modules/@xterm/xterm/lib')));
app.use('/vendor/fit', express.static(path.join(dirname, '../node_modules/@xterm/addon-fit/lib')));
app.use('/vendor/webgl', express.static(path.join(dirname, '../node_modules/@xterm/addon-webgl/lib')));
app.use('/vendor/web-links', express.static(path.join(dirname, '../node_modules/@xterm/addon-web-links/lib')));
app.use('/vendor/search', express.static(path.join(dirname, '../node_modules/@xterm/addon-search/lib')));
app.use('/vendor/unicode11', express.static(path.join(dirname, '../node_modules/@xterm/addon-unicode11/lib')));
app.use('/fonts/inter', express.static(path.join(dirname, '../node_modules/@fontsource-variable/inter')));
app.use('/fonts/noto-sans-sc', express.static(path.join(dirname, '../node_modules/@fontsource-variable/noto-sans-sc')));
app.get('/remote', (req, res) => {
  const queryIndex = req.url.indexOf('?');
  const suffix = queryIndex >= 0 ? req.url.slice(queryIndex) : '';
  res.redirect(302, `/remote.html${suffix}`);
});
app.use(express.static(publicDir));

const tls = loadTlsOptions();
const server = https.createServer({ cert: tls.cert, key: tls.key }, app);
// Allow large uploads beyond Node's five-minute body deadline; idle sockets remain bounded.
server.requestTimeout = 24 * 60 * 60_000;
const wss = new WebSocketServer({ noServer: true, ...TERMINAL_WEBSOCKET_OPTIONS });
const agentWss = new WebSocketServer({ noServer: true, ...AGENT_WEBSOCKET_OPTIONS });
const agentRegistry = new AgentRegistry(createAgentBackends(), {
  decorateTranscript: agentImages.decorate,
  listTmuxSessions: listSessions,
  sendTmuxMessage: sendSessionMessage,
  answerTmuxQuestion: answerSessionQuestion,
  selectTmuxModel: selectSessionModel,
  selectTmuxCommand: selectSessionCommand,
  dismissTmuxCommand: dismissSessionCommand,
  interruptTmuxSession: interruptSession,
});
const sessionFeed = createSnapshotFeed(
  async () => {
    const raw = await sessionSnapshots.get();
    const snapshot = await sessionSnapshotForAuth({ owner: true, session: null, canWrite: true });
    sessionStatusByName.clear();
    for (const session of snapshot.sessions) sessionStatusByName.set(session.name, session.status);
    sessionPaneExcerpts.clear();
    for (const session of raw) {
      const excerpt = session.agent?.liveOutput || session.liveOutput || '';
      if (excerpt) sessionPaneExcerpts.set(session.name, excerpt);
    }
    return snapshot;
  },
  { epoch: protocolEpoch, intervalMs: sessionSnapshotRefreshInterval },
);
function withPaneExcerpt(result, tmuxSession) {
  const excerpt = sessionPaneExcerpts.get(tmuxSession);
  if (!excerpt || !result?.thread) return result;
  return { ...result, thread: { ...result.thread, liveOutput: excerpt } };
}

// 轮询流只读取并携带尾部窗口，避免反复补全和传输更早的 turn。
// 早期历史由客户端按需分页；truncated 表示窗口外的记录不是被删除了。
const THREAD_STREAM_TURN_WINDOW = 20;

function windowedThread(result, limit = THREAD_STREAM_TURN_WINDOW) {
  const turns = result?.thread?.turns;
  if (!Array.isArray(turns) || turns.length <= limit) return result;
  const kept = turns.slice(-limit);
  return {
    ...result,
    thread: { ...result.thread, truncated: true, turns: kept, oldestTurnId: kept[0]?.id || null },
  };
}

const threadFeed = createSnapshotFeed(
  async ({ provider, threadId, tmuxSession }) => {
    const result = await agentRegistry.openThread(provider, threadId, {
      readOnly: true, turnLimit: THREAD_STREAM_TURN_WINDOW,
      deferCompactionRestore: provider === 'qodercli',
    });
    const session = (await sessionSnapshots.get()).find(s => s.name === tmuxSession && s.agent?.id === threadId && s.agent?.kind === provider);
    if (session && result?.thread && !result.thread.historyLoading && !result.thread.historyError) {
      await checkpoints.observeTurn(session, result.thread.turns?.at(-1));
      // A failure to record evidence for Tasks must not suppress the live conversation.
      try { workstationAutomations.observeThread(session, result.thread); }
      catch (error) { console.error('Workstation receipt:', error.message); }
      pageFeedbackTracker.observeThread(session, result.thread).catch((error) => {
        console.error('Page feedback reply:', error.message);
      });
    }
    const snapshot = windowedThread(withPaneExcerpt(result, tmuxSession));
    if (provider === 'agy' && snapshot?.thread) {
      return { ...snapshot, thread: { ...snapshot.thread, nativeCommand: session?.agent?.commandMenu || null } };
    }
    return snapshot;
  },
  {
    epoch: protocolEpoch,
    intervalMs: (snapshot, target) => threadSnapshotRefreshInterval(
      snapshot, sessionStatusByName.get(target.tmuxSession),
    ),
    resourceKey: ({ provider, threadId, tmuxSession }) => `${provider}:${threadId}:${tmuxSession || ''}`,
  },
);
const agentHub = new AgentHub(agentRegistry, {
  defaultCwd: process.cwd(),
  hostname: os.hostname(),
  protocolEpoch,
  sessionFeed,
  threadFeed,
  invalidateSessions: invalidateSessionSnapshots,
  paneExcerpt: (tmuxSession) => sessionPaneExcerpts.get(tmuxSession) || '',
});
const conditionalTasks = await createConditionalTasks({
  directory: path.join(process.env.CODECK_DATA_DIR || path.join(os.homedir(), '.codeck'), 'conditional-tasks'),
  idle: async task => {
    const sessions = await listSessions(), target = sessionTarget(sessions, task.session);
    if (target.provider !== task.provider || target.threadId !== task.threadId) throw new Error('目标会话已变化，请重新配置任务');
    const session = sessions.find(s => s.name === task.session);
    return sessionExecutionState({ ...session, status: resolveSessionStatus(session) }) === 'idle';
  },
  settled: async (task, last) => {
    const result = await agentRegistry.openThread(task.provider, task.threadId, { readOnly: true, turnLimit: 20, deferCompactionRestore: true });
    if (result?.thread?.historyLoading || result?.thread?.historyError) return false;
    return (result?.thread?.turns || []).some(turn => ['completed', 'failed', 'errored', 'interrupted', 'cancelled'].includes(turn.status)
      && (turn.items || []).some(item => item.type === 'userMessage' && userMessageText(item).includes(last.commandId)));
  },
  send: async (task, commandId, event) => {
    alwaysOnStore.enqueueEvent({
      scopeKey: `session:${task.session}`,
      source: 'conditional_task',
      dedupeKey: `conditional:${task.id}:${event}`,
      payload: { taskId: task.id, sessionName: task.session, provider: task.provider, threadId: task.threadId, commandId, event },
    });
    return sessionRpc({ url: `https://127.0.0.1:${port}`, token: accessToken, ca: String(tls.cert) }, {
      type: 'sendSessionMessage', provider: task.provider, threadId: task.threadId, tmuxSession: task.session,
      text: `${task.prompt}\n\n条件检查事件：${event}\n调度请求标识：${commandId}`, commandId,
    });
  },
});
const healthMonitor = createNodeHealthMonitor({
  listSessions: async () => (await sessionSnapshotForAuth({ owner: true })).sessions,
  worktreeRoot: path.join(dataDir, 'worktrees'),
});
mountNodeHealthRoutes(app, { ownerOnly, healthMonitor });
const decisionCouncil = createDecisionCouncil({
  directory: path.join(dataDir, 'council'),
  pageStore,
  healthMonitor,
});
mountDecisionCouncilRoutes(app, { ownerOnly, council: decisionCouncil });
const workstationAutomations = createWorkstationAutomations({
  store: alwaysOnStore, tracking: workstation, listSessions, scriptDirectory: path.join(dataDir, 'automation-scripts'),
  healthMonitor,
  botSoulStore,
  send: ({ target, text, commandId }) => sessionRpc({ url: `https://127.0.0.1:${port}`, token: accessToken, ca: String(tls.cert) },
    { type: 'sendSessionMessage', ...target, text, commandId }),
  wake: scopeKey => alwaysOnRuntime.wake(scopeKey),
});
const alwaysOnRuntime = createAlwaysOnRuntime({
  store: alwaysOnStore,
  batchWindowMs: 1500,
  handleScope: async (scopeKey, batch, helpers) => {
    if (scopeKey.startsWith('workstation:')) return workstationAutomations.dispatch(scopeKey, batch, helpers);
    // Mirror-only events already dispatched by legacy synchronous paths complete immediately.
    const actionable = batch.filter(e => !['annotation', 'conditional_task'].includes(e.source));
    if (!actionable.length) return { status: 'done' };
    if (scopeKey.startsWith('session:')) {
      const sessionName = scopeKey.slice('session:'.length);
      const sessions = await listSessions();
      const target = sessionTarget(sessions, sessionName);
      const session = sessions.find(s => s.name === sessionName);
      if (sessionExecutionState({ ...session, status: resolveSessionStatus(session) }) !== 'idle') {
        return { status: 'requeue' };
      }
      const first = actionable[0];
      if (first.payload?.provider && first.payload.provider !== target.provider) throw new Error('目标会话 provider 已变化，未发送');
      if (first.payload?.threadId && first.payload.threadId !== target.threadId) throw new Error('目标会话身份已变化，未发送');
      const commandId = `alwayson-${crypto.randomUUID()}`;
      const body = actionable.map(e => `- [${e.source}] ${e.payload?.reason || e.payload?.text || JSON.stringify(e.payload)}`).join('\n');
      helpers.markSubmitting(commandId, actionable.map(e => e.id));
      await sessionRpc({ url: `https://127.0.0.1:${port}`, token: accessToken, ca: String(tls.cert) }, {
        type: 'sendSessionMessage', ...target, text: `【定时跟进/事件唤醒】\n${body}\n\n调度请求标识：${commandId}`, commandId,
      });
      return { status: 'done' };
    }
    // Butler scope: ephemeral on-demand orchestrator (Scheme A).
    return alwaysOnButler.handleBatch(actionable, helpers);
  },
});
const alwaysOnButler = createButlerOrchestrator({
  store: alwaysOnStore,
  memory: alwaysOnMemory,
  outboxDispatcher: alwaysOnOutbox,
  listSessions: async () => (await sessionSnapshotForAuth({ owner: true })).sessions,
  resolveTarget: (session) => sessionTarget([session], session.name),
  dispatchSession: async ({ session, target, prompt, commandId }) => {
    const resolved = target || sessionTarget([session], session.name);
    return sessionRpc({ url: `https://127.0.0.1:${port}`, token: accessToken, ca: String(tls.cert) }, {
      type: 'sendSessionMessage', ...resolved, text: `${prompt}\n\n调度请求标识：${commandId}`, commandId,
    });
  },
});
const alwaysOnApprovals = createApprovalGate({
  store: alwaysOnStore,
  runtime: alwaysOnRuntime,
});
let taskTimer;
let alwaysOnTimer;
let checkpointTimer;
let dbPruneTimer;
let wsHeartbeatTimer;
let uploadCleanup;
let nightlyReviewSchedule;
let telegram;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  const address = requestClientAddress(req);
  const limit = authRateLimiter.status(address);
  if (limit.blocked) {
    socket.write(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${limit.retryAfter}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
    return;
  }
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }
  const protocols = (req.headers['sec-websocket-protocol'] || '').split(',').map((value) => value.trim());
  const encodedToken = protocols.find((value) => value.startsWith('codeck.'))?.slice(7);
  const credential = encodedToken ? Buffer.from(encodedToken, 'base64url').toString('utf8') : '';
  const auth = authenticateToken(accessToken, credential);
  if (!auth) authRateLimiter.recordFailure(address);
  else if (auth.owner) authRateLimiter.reset(address);
  if (url.pathname === '/agent') {
    if (!auth?.owner) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const streamVersion = url.searchParams.get('streamVersion') === '2' ? 2 : 1;
    agentWss.handleUpgrade(req, socket, head, (ws) => agentWss.emit('connection', ws, { streamVersion }));
    return;
  }
  const session = url.searchParams.get('session');
  if (url.pathname !== '/ws' || !auth || (!auth.owner && auth.session !== session)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  if (!validateSessionName(session)) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  const viewport = parseViewport(url.searchParams);
  const outputFlowId = url.searchParams.get('flowId');
  const outputFlowControl = url.searchParams.get('flowControl') === '1'
    && /^[1-9]\d{0,15}$/.test(outputFlowId || '');
  const rawOutputProtocol = Number(url.searchParams.get('outputProtocol'));
  const outputProtocol = rawOutputProtocol === 2 ? 2 : rawOutputProtocol === 1 ? 1 : 0;
  const terminalAccess = {
    ...terminalAccessForAuth(auth, { recovery: url.searchParams.get('recovery') === '1' }),
    canSwitchSession: auth.owner,
    allowRawPtyWrite: auth.owner,
    outputProtocol,
    outputFlowControl,
    outputFlowId: outputFlowControl ? outputFlowId : null,
    onSessionActivity: () => invalidateSessionSnapshots().catch(() => {}),
  };
  socket.setNoDelay?.(true);
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws._socket?.setNoDelay?.(true);
    wss.emit('connection', ws, session, viewport, terminalAccess);
  });
});

function attachWsLiveness(ws) {
  ws._codeckAlive = true;
  ws.on('pong', () => { ws._codeckAlive = true; });
}

wss.on('connection', (ws, session, viewport, terminalAccess) => {
  attachWsLiveness(ws);
  handleTerminalConnection(ws, session, viewport, terminalAccess);
});
agentWss.on('connection', (ws, options) => {
  attachWsLiveness(ws);
  agentHub.handleConnection(ws, options);
});
const reviewFallbackProviders = String(process.env.CODECK_REVIEW_FALLBACKS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const nightlyReviewDir = path.join(dataDir, 'nightly-reviews');
const nightlyReviewStore = createNightlyReviewStore({
  directory: nightlyReviewDir,
  proposedDir: path.join(os.homedir(), '.gemini', 'config', 'memory', 'proposed'),
  listSessions,
  openThread: (provider, threadId, options) => agentRegistry.openThread(provider, threadId, options),
  workstation,
  botSoulStore,
  workstationInbox: () => workstationInbox,
  reflectRunner: async (params) => {
    await fs.mkdir(nightlyReviewDir, { recursive: true, mode: 0o700 });
    return defaultProviderRunner({ ...params, cwd: nightlyReviewDir });
  },
  reflectFallbackProviders: reviewFallbackProviders,
});
const worktreeQueue = createWorktreeQueue({
  directory: path.join(dataDir, 'worktrees'),
  workstationInbox: () => workstationInbox,
  defaultMode: 'supervised',
});
app.get('/api/nightly-reviews', ownerOnly, async (_req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    res.json({ reviews: await nightlyReviewStore.list() });
  }
  catch (error) { next(error); }
});
app.post('/api/nightly-reviews/run', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const { date, force, mode, provider, model, ignoreWatermark } = req.body || {};
    res.status(201).json(await nightlyReviewStore.run({
      date,
      force: force !== false,
      ...(mode ? { mode } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(ignoreWatermark ? { ignoreWatermark: true } : {}),
    }));
  } catch (error) { next(error); }
});
app.get('/api/nightly-reviews/meditate', ownerOnly, async (_req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    res.json({ meditates: await nightlyReviewStore.listMeditates() });
  } catch (error) { next(error); }
});
app.post('/api/nightly-reviews/meditate/run', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const { date, force, provider, model, notifyInbox } = req.body || {};
    res.status(201).json(await nightlyReviewStore.meditate({
      date,
      force: force !== false,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(notifyInbox === false ? { notifyInbox: false } : {}),
    }));
  } catch (error) { next(error); }
});
app.get('/api/nightly-reviews/meditate/:date', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const report = await nightlyReviewStore.getMeditate(req.params.date);
    if (!report) return res.status(404).json({ error: '未找到该日期的周期精炼审计报告' });
    res.json(report);
  } catch (error) { next(error); }
});
app.get('/api/nightly-reviews/:date', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const report = await nightlyReviewStore.get(req.params.date);
    if (!report) return res.status(404).json({ error: '未找到该日期的复盘提案' });
    res.json(report);
  } catch (error) { next(error); }
});
app.post('/api/nightly-reviews/:date/decisions', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const { id, status, applyToSoul, note } = req.body || {};
    res.json(await nightlyReviewStore.decide(req.params.date, id, status, {
      applyToSoul: Boolean(applyToSoul),
      note: typeof note === 'string' ? note : '',
    }));
  } catch (error) { next(error); }
});

app.get('/api/worktrees', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const repoPath = typeof req.query.repo === 'string' ? req.query.repo.trim() : '';
    res.json(await worktreeQueue.list({ repoPath }));
  } catch (error) { next(error); }
});
app.post('/api/worktrees', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const { repoPath, name, baseBranch, branch, testCommand } = req.body || {};
    res.status(201).json(await worktreeQueue.createWorktree({
      repoPath,
      name,
      ...(baseBranch ? { baseBranch } : {}),
      ...(branch ? { branch } : {}),
      ...(testCommand !== undefined ? { testCommand } : {}),
    }));
  } catch (error) { next(error); }
});
app.post('/api/worktrees/mode', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const { repoPath, mode, reason, defaultTestCommand, defaultBaseBranch } = req.body || {};
    res.json(await worktreeQueue.setMode({
      repoPath,
      mode,
      requestedBy: 'owner',
      reason: typeof reason === 'string' ? reason : '',
      ...(defaultTestCommand !== undefined ? { defaultTestCommand } : {}),
      ...(defaultBaseBranch !== undefined ? { defaultBaseBranch } : {}),
    }));
  } catch (error) { next(error); }
});
app.post('/api/worktrees/scan', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const { repoPath } = req.body || {};
    res.json(await worktreeQueue.scan(repoPath));
  } catch (error) { next(error); }
});
app.post('/api/worktrees/:id/merge', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const { approve, testCommand, skipTests, effectEpoch, expectedHead, timeoutMs } = req.body || {};
    res.json(await worktreeQueue.mergeWorktree(req.params.id, {
      approve: Boolean(approve),
      ...(testCommand !== undefined ? { testCommand } : {}),
      skipTests: Boolean(skipTests),
      ...(Number.isInteger(effectEpoch) ? { effectEpoch } : {}),
      ...(typeof expectedHead === 'string' && expectedHead ? { expectedHead } : {}),
      ...(Number.isFinite(Number(timeoutMs)) ? { timeoutMs: Number(timeoutMs) } : {}),
    }));
  } catch (error) { next(error); }
});
app.post('/api/worktrees/:id/cleanup', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const { force } = req.body || {};
    res.json(await worktreeQueue.cleanupWorktree(req.params.id, { force: Boolean(force) }));
  } catch (error) { next(error); }
});

let resourcesClosed = false;
let shutdownPromise = null;

function stopBackgroundSchedulers() {
  clearInterval(taskTimer);
  clearInterval(alwaysOnTimer);
  clearInterval(checkpointTimer);
  clearInterval(dbPruneTimer);
  clearInterval(wsHeartbeatTimer);
  uploadCleanup?.stop();
  nightlyReviewSchedule?.stop();
  telegram?.stop();
  sessionFeed.close();
  threadFeed.close();
  workstationAutomations.close();
  alwaysOnRuntime.close();
  pageFeedbackTracker.stop();
}

function finalizeResources() {
  if (resourcesClosed) return;
  resourcesClosed = true;
  stopBackgroundSchedulers();
  historySearch.close().catch(() => {});
  try { agentRegistry.close(); } catch {}
  try { alwaysOnStore.close(); } catch {}
}

server.on('close', () => {
  if (!shutdownPromise) finalizeResources();
});

function gracefulShutdown(signal) {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    const failsafe = setTimeout(() => {
      finalizeResources();
      process.exit(0);
    }, SHUTDOWN_DRAIN_TIMEOUT_MS + 1_500);
    failsafe.unref?.();

    stopBackgroundSchedulers();
    for (const client of [...wss.clients, ...agentWss.clients]) {
      try {
        if (client.readyState === 1) client.close(1001, 'Server shutting down');
        else client.terminate?.();
      } catch {}
    }
    const serverClosed = new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
    let drainTimer;
    const drainTimeout = new Promise((resolve) => {
      drainTimer = setTimeout(resolve, SHUTDOWN_DRAIN_TIMEOUT_MS);
    });
    await Promise.race([
      Promise.allSettled([
        telegram?.done,
        alwaysOnRuntime.drain(),
        historySearch.close(),
        serverClosed,
      ]),
      drainTimeout,
    ]);
    clearTimeout(drainTimer);
    for (const client of [...wss.clients, ...agentWss.clients]) {
      try { client.terminate?.(); } catch {}
    }
    server.closeAllConnections?.();
    finalizeResources();
    clearTimeout(failsafe);
    console.log(`Codeck shutdown complete (${signal})`);
    process.exit(0);
  })();
  return shutdownPromise;
}

process.once('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
process.once('SIGINT', () => { void gracefulShutdown('SIGINT'); });

const sessionActions = createTelegramSessionAdapter({
  connection: { url: `https://127.0.0.1:${port}`, token: accessToken, ca: String(tls.cert) },
  list: async () => (await sessionSnapshotForAuth({ owner: true }, { includePaneId: true })).sessions,
  read: async target => (await threadFeed.refresh(target))?.snapshot,
  pendingRequests: () => [...agentHub.pendingRequests.values()],
  create: async task => { const result = await createTelegramTask(task); await invalidateSessionSnapshots(); return result; },
});

const workstationInbox = createWorkstationInbox({
  workstation,
  alwaysOnStore,
  nightlyReviewStore,
  botSoulStore,
  worktreeQueue,
  interactions: sessionActions,
  send: ({ target, text, commandId }) => sessionRpc({ url: `https://127.0.0.1:${port}`, token: accessToken, ca: String(tls.cert) },
    { type: 'sendSessionMessage', ...target, text, commandId }),
  create: async task => { const result = await createTelegramTask(task); await invalidateSessionSnapshots(); return result; },
  clearCheckpoint: async (session) => {
    const current = checkpoints.get(session);
    if (!current || current.stale || !current.progress?.needsUser) return false;
    await checkpoints.set(session, {
      text: current.text || current.progress.current || current.progress.goal || '已处理待确认事项',
      progress: { ...current.progress, needsUser: '' },
    });
    await invalidateSessionSnapshots();
    return true;
  },
});

mountWorkstationRoutes(workstationRouter, { store: workstation, workfiles, sessions: listSessions, ownerOnly, base: '',
  botSoulStore,
  telegramChannels: () => telegram?.channels || [] });
mountWorkstationActions(workstationRouter, { ownerOnly, interactions: sessionActions, automations: workstationAutomations, conditionalTasks, inbox: workstationInbox });
const missionLoop = createMissionLoop({
  directory: path.join(dataDir, 'missions'),
  workstation,
  botSoulStore,
  pageStore,
  workstationInbox,
  healthMonitor,
});
const missionPackStateStore = createMissionPackStateStore({
  missionsDir: path.join(dataDir, 'missions'),
});
mountMissionLoopRoutes(app, {
  ownerOnly,
  missionLoop,
  listPacks: () => listMissionPacks({ dataDir }),
  packStateStore: missionPackStateStore,
});

const controlPlane = createControlPlane({
  listSessions: async () => (await sessionSnapshotForAuth({ owner: true })).sessions,
  workstation,
  workstationInbox,
  workstationAutomations,
  conditionalTasks,
  alwaysOnStore,
  pageStore,
  blackboardStore,
  botSoulStore,
  healthMonitor,
  missionLoop,
});
mountControlPlaneRoutes(app, { ownerOnly, controlPlane, base: '/api/workstation' });

app.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const explicitStatus = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
    ? error.status
    : null;
  const status = error?.type === 'entity.too.large' || explicitStatus === 413
    ? 413
    : explicitStatus !== null
      ? explicitStatus
      : /无效|只能|未知|格式|为空|非法|上传/.test(error?.message || '')
        ? 400
        : 500;
  if (status === 413) res.set('Connection', 'close');
  res.status(status).json({ error: error?.message || '服务器操作失败' });
});

function startConfiguredTelegram() {
  if (process.env.CODECK_TELEGRAM_CONFIG) {
    telegram = startTelegramService({ configFile: process.env.CODECK_TELEGRAM_CONFIG,
      directory: path.join(dataDir, 'telegram'), sessions: sessionActions, understand: understandTelegram,
      binding: id => workstation.telegramBinding(id) });
  }
}
server.listen(port, host, () => {
  startConfiguredTelegram();
  alwaysOnRuntime.recoverOnStartup();
  workstationInbox.recoverInterruptedProposals();
  pageFeedbackTracker.recover().catch(error => console.error('Page feedback recover:', error.message));
  const runDbPrune = () => {
    try {
      const pruned = alwaysOnStore.pruneHistory({ maxAgeDays: 14, keepLatest: 1000 });
      if (pruned.deletedEvents || pruned.deletedTimerChecks) {
        console.log(`AlwaysOn history pruned: events=${pruned.deletedEvents}, timerChecks=${pruned.deletedTimerChecks}`);
      }
    } catch (error) {
      console.error('AlwaysOn prune:', error.message);
    }
  };
  runDbPrune();
  dbPruneTimer = setInterval(runDbPrune, 24 * 60 * 60 * 1000);
  dbPruneTimer.unref();
  wsHeartbeatTimer = setInterval(() => {
    for (const client of [...wss.clients, ...agentWss.clients]) {
      if (client.readyState !== 1) continue;
      if (client._codeckAlive === false) {
        try { client.terminate(); } catch {}
        continue;
      }
      client._codeckAlive = false;
      try { client.ping(); } catch {
        try { client.terminate(); } catch {}
      }
    }
  }, WS_HEARTBEAT_INTERVAL_MS);
  wsHeartbeatTimer.unref();
  taskTimer = setInterval(() => conditionalTasks.tick().catch(error => console.error('Conditional tasks:', error.message)), 30_000);
  taskTimer.unref();
  alwaysOnTimer = setInterval(() => {
    alwaysOnRuntime.tickTimers().catch(error => console.error('AlwaysOn timers:', error.message));
    workstationAutomations.reconcile().catch(error => console.error('Workstation runs:', error.message));
    alwaysOnOutbox.tick().catch(error => console.error('AlwaysOn outbox:', error.message));
  }, 15_000);
  alwaysOnTimer.unref();
  checkpointTimer = setInterval(() => sessionSnapshotForAuth({ owner: true }).catch(error => console.error('Session checkpoints:', error.message)), 10_000);
  checkpointTimer.unref();
  uploadCleanup = startUploadCleanup({ root: serverUploadRoot });
  nightlyReviewSchedule = nightlyReviewStore.startSchedule({ hour: 23, minute: 0 });
  console.log(`Codeck is running at https://${host}:${port}`);
  if (tls.generated) console.log('TLS: using the persistent self-signed certificate in ~/.codeck');
  if (configuredAccessToken) console.log('Access token: configured through CODECK_TOKEN');
  else console.log(`Access token: ${accessToken}`);
});
