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
  botSoulStore = null,
  healthMonitor = null,
  now = () => new Date(),
} = {}) {
  async function snapshot() {
    const [sessions, inboxSnap, conditional, pages, health] = await Promise.all([
      Promise.resolve().then(() => listSessions()).catch(() => []),
      workstationInbox ? workstationInbox.snapshot().catch(() => null) : Promise.resolve(null),
      conditionalTasks ? conditionalTasks.list().catch(() => []) : Promise.resolve([]),
      pageStore ? pageStore.list().catch(() => []) : Promise.resolve([]),
      healthMonitor ? healthMonitor.snapshot().catch(() => null) : Promise.resolve(null),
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
      if (session.checkpoint?.progress?.needsUser || session.checkpoint?.attention) needsAttentionCount += 1;
    }

    const botItems = await Promise.all(bots.map(async (bot) => {
      const soulMeta = botSoulStore ? await botSoulStore.stat(bot.id).catch(() => null) : null;
      return {
        id: bot.id,
        name: bot.name,
        purpose: bot.purpose,
        target: bot.target,
        telegram: telegramByBot.get(bot.id) || null,
        activeTasks: tasks.filter((task) => task.botId === bot.id && task.status !== 'delivered' && task.status !== 'stopped').length,
        soul: soulMeta ? { exists: soulMeta.exists, updatedAt: soulMeta.updatedAt, backupCount: soulMeta.backupCount } : null,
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
        withTelegram: botItems.filter((bot) => Boolean(bot.telegram)).length,
        withSoul: botItems.filter((bot) => Boolean(bot.soul?.exists)).length,
        items: botItems,
      },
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
