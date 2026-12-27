import { listProviderAdapters } from './provider-registry.js';
import { sessionExecutionState } from '../public/execution-status.js';

export const CORE_CONTROL_PLANE_CONCEPTS = Object.freeze(['sessions', 'bots', 'inbox', 'pages']);

export function createControlPlane({
  listSessions = async () => [],
  workstation = null,
  workstationInbox = null,
  workstationAutomations = null,
  conditionalTasks = null,
  alwaysOnStore = null,
  pageStore = null,
  blackboardStore = null,
  botSoulStore = null,
  healthMonitor = null,
  missionLoop = null,
  now = () => new Date(),
} = {}) {
  async function snapshot() {
    const [sessions, inboxSnap, conditional, pages, blackboards, health, missionRuns] = await Promise.all([
      Promise.resolve().then(() => listSessions()).catch(() => []),
      workstationInbox ? workstationInbox.snapshot().catch(() => null) : Promise.resolve(null),
      conditionalTasks ? conditionalTasks.list().catch(() => []) : Promise.resolve([]),
      pageStore ? pageStore.list().catch(() => []) : Promise.resolve([]),
      blackboardStore ? blackboardStore.list().catch(() => []) : Promise.resolve([]),
      healthMonitor ? healthMonitor.snapshot().catch(() => null) : Promise.resolve(null),
      missionLoop ? missionLoop.list({ limit: 20 }).catch(() => []) : Promise.resolve([]),
    ]);

    const wsOverview = workstation ? workstation.overview() : { bots: [], tasks: [] };
    const bots = wsOverview.bots || [];
    const tasks = wsOverview.tasks || [];
    const telegramBindings = workstation ? workstation.telegramChannels() : [];
    const telegramByBot = new Map(telegramBindings.filter((row) => row.botId).map((row) => [row.botId, row]));

    const byProvider = {};
    let workingCount = 0;
    let needsAttentionCount = 0;
    for (const session of sessions) {
      const provider = session.agent?.kind || 'shell';
      byProvider[provider] = (byProvider[provider] || 0) + 1;
      const execState = sessionExecutionState(session);
      if (execState === 'working' || execState === 'background') workingCount += 1;
      if (!session.checkpoint?.stale && (session.checkpoint?.progress?.needsUser || session.checkpoint?.attention)) {
        needsAttentionCount += 1;
      }
    }

    const subordinatesByParent = new Map();
    for (const bot of bots) {
      if (!bot.parentBotId) continue;
      subordinatesByParent.set(bot.parentBotId, (subordinatesByParent.get(bot.parentBotId) || 0) + 1);
    }

    const botItems = await Promise.all(bots.map(async (bot) => {
      const soulMeta = botSoulStore ? await botSoulStore.stat(bot.id).catch(() => null) : null;
      const mc = bot.missionConfig && typeof bot.missionConfig === 'object' ? bot.missionConfig : {};
      return {
        id: bot.id,
        name: bot.name,
        role: bot.role || 'worker',
        parentBotId: bot.parentBotId || null,
        subordinates: subordinatesByParent.get(bot.id) || 0,
        purpose: bot.purpose,
        target: bot.target,
        telegram: telegramByBot.get(bot.id) || null,
        activeTasks: tasks.filter((task) => task.botId === bot.id && task.status !== 'delivered' && task.status !== 'stopped').length,
        soul: soulMeta ? { exists: soulMeta.exists, updatedAt: soulMeta.updatedAt, backupCount: soulMeta.backupCount } : null,
        mission: Object.keys(mc).length
          ? {
            enabled: Boolean(mc.enabled),
            leadProvider: mc.leadProvider || null,
            workerProvider: mc.workerProvider || null,
            criticProvider: mc.criticProvider || null,
            skipCritic: Boolean(mc.skipCritic),
            escalationPolicy: mc.escalationPolicy || 'major_only',
          }
          : null,
      };
    }));

    const rules = workstationAutomations ? workstationAutomations.list() : [];
    const activeTimers = alwaysOnStore ? alwaysOnStore.listTimers().filter((timer) => timer.status === 'active').length : 0;
    const pendingApprovals = alwaysOnStore ? alwaysOnStore.listApprovals({ status: 'pending' }).length : 0;

    return {
      schemaVersion: 1,
      generatedAt: now().toISOString(),
      concepts: [...CORE_CONTROL_PLANE_CONCEPTS],
      providers: listProviderAdapters(),
      sessions: {
        total: sessions.length,
        working: workingCount,
        needsAttention: needsAttentionCount,
        byProvider,
        items: sessions.map((session) => ({
          name: session.name,
          provider: session.agent?.kind || 'shell',
          threadId: session.agent?.id || null,
          cwd: session.cwd || session.agent?.cwd || null,
          state: sessionExecutionState(session),
          activityAt: session.activityAt || null,
        })),
      },
      bots: {
        total: botItems.length,
        leads: botItems.filter((bot) => bot.role === 'lead').length,
        withTelegram: botItems.filter((bot) => Boolean(bot.telegram)).length,
        withSoul: botItems.filter((bot) => Boolean(bot.soul?.exists)).length,
        items: botItems,
      },
      ...(missionLoop
        ? {
          missions: {
            total: missionRuns.length,
            escalated: missionRuns.filter((run) => run.escalation?.escalated).length,
            silent: missionRuns.filter((run) => !run.escalation?.escalated).length,
            recent: missionRuns.slice(0, 10),
          },
        }
        : {}),
      inbox: {
        counts: inboxSnap?.counts || {
          todos: pendingApprovals,
          pending: 0,
          approvals: pendingApprovals,
          proposals: 0,
          nightlyReviews: 0,
          updates: sessions.length,
        },
        quickDecisions: inboxSnap?.quickDecisions || [],
      },
      pages: {
        total: pages.length,
        mode: 'doc-viewer',
        recent: pages.slice(0, 10).map((page) => ({
          id: page.id,
          title: page.title,
          folder: page.folder || null,
          updatedAt: page.updatedAt || null,
          url: page.url || `/pages/${encodeURIComponent(page.id)}`,
        })),
      },
      ...(blackboardStore
        ? {
          blackboards: {
            total: blackboards.length,
            totalNotes: blackboards.reduce((acc, b) => acc + (b.noteCount || 0), 0),
            items: blackboards.slice(0, 20),
          },
        }
        : {}),
      legacyBridge: {
        automationRules: rules.length,
        conditionalTasks: conditional.length,
        activeTimers,
        pendingApprovals,
      },
      ...(health ? { health } : {}),
    };
  }

  return { snapshot };
}

export function mountControlPlaneRoutes(app, { ownerOnly, controlPlane, base = '/api/workstation' }) {
  app.get(`${base}/control-plane`, ownerOnly, async (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      res.json(await controlPlane.snapshot());
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/providers', ownerOnly, (_req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ providers: listProviderAdapters() });
  });
}
