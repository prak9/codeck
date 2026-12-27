import { randomUUID } from 'node:crypto';

export const workstationError = (status, message) => Object.assign(new Error(message), { status });

function field(value, label, max, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim())) {
    throw workstationError(400, `${label}格式无效，最长 ${max} 字`);
  }
  return value.trim();
}

function canonicalTarget(target) {
  if (!Number.isSafeInteger(target?.createdAt) || target.createdAt <= 0) throw workstationError(400, '缺少会话创建身份');
  return { session: field(target.session, '会话', 256), createdAt: target.createdAt,
    provider: field(target.provider, 'Agent', 80), threadId: field(target.threadId, '对话', 1024) };
}

export function workstationTargetMatches(session, target) {
  return Boolean(session && target?.threadId && session.name === target.session && session.createdAt === target.createdAt
    && session.agent?.kind === target.provider && session.agent?.id === target.threadId);
}

function taskRecord(row, runs) {
  return { id: row.id, title: row.title, target: JSON.parse(row.target), anchor: row.anchor, botId: row.bot_id,
    status: row.status, progress: row.progress, outputs: JSON.parse(row.outputs), updates: JSON.parse(row.updates), runs,
    createdAt: row.created_at, updatedAt: row.updated_at };
}

const botRoles = new Set(['lead', 'worker', 'critic']);

function parseJsonObject(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeBotRole(value, fallback = 'worker') {
  if (value === undefined || value === null || value === '') return fallback;
  const clean = String(value).trim().toLowerCase();
  if (!botRoles.has(clean)) throw workstationError(400, 'Bot 角色仅支持 lead、worker 或 critic');
  return clean;
}

function normalizeMissionConfig(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw workstationError(400, 'missionConfig 必须为 JSON 对象');
  const json = JSON.stringify(value);
  if (json.length > 8000) throw workstationError(400, 'missionConfig 过长（最大 8000 字符）');
  return JSON.parse(json);
}

function botRecord(row) {
  return row && {
    id: row.id,
    name: row.name,
    purpose: row.purpose,
    instructions: row.instructions,
    role: row.role || 'worker',
    parentBotId: row.parent_bot_id || null,
    missionConfig: parseJsonObject(row.mission_config),
    target: JSON.parse(row.target),
    createdAt: row.created_at,
  };
}

function runRecord(row) {
  return { id: row.id, status: row.status, target: JSON.parse(row.target), summary: row.summary, createdAt: row.created_at, updatedAt: row.updated_at };
}

const taskStatuses = new Set(['planned', 'active', 'delivered', 'stopped']);
const proposalKinds = new Set(['task', 'finding']);
const proposalDispatchModes = new Set(['project', 'session', 'none']);
const proposalStatuses = new Set(['pending', 'dispatching', 'accepted', 'dismissed', 'failed']);

function proposalRecord(row) {
  return row && {
    id: row.id,
    dedupeKey: row.dedupe_key || null,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    prompt: row.prompt,
    evidence: row.evidence,
    source: row.source,
    botId: row.bot_id || null,
    dispatchMode: row.dispatch_mode,
    dispatchConfig: JSON.parse(row.dispatch_config || '{}'),
    status: row.status,
    decisionNote: row.decision_note || null,
    dispatchResult: row.dispatch_result ? JSON.parse(row.dispatch_result) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    decidedAt: row.decided_at || null,
  };
}

export class WorkstationStore {
  constructor(db) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS workstation_bots (
        id TEXT PRIMARY KEY, target TEXT NOT NULL UNIQUE, name TEXT NOT NULL, purpose TEXT NOT NULL,
        instructions TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'worker',
        parent_bot_id TEXT REFERENCES workstation_bots(id) ON DELETE SET NULL,
        mission_config TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workstation_tasks (
        id TEXT PRIMARY KEY, target TEXT NOT NULL, anchor TEXT NOT NULL, title TEXT NOT NULL,
        bot_id TEXT REFERENCES workstation_bots(id) ON DELETE SET NULL, status TEXT NOT NULL,
        progress TEXT NOT NULL DEFAULT '', outputs TEXT NOT NULL DEFAULT '[]', updates TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(target, anchor)
      );
      CREATE TABLE IF NOT EXISTS workstation_runs (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES workstation_tasks(id), target TEXT NOT NULL,
        status TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workstation_runs_task ON workstation_runs(task_id);
      CREATE TABLE IF NOT EXISTS workstation_telegram (
        channel_id TEXT PRIMARY KEY, username TEXT NOT NULL, bot_id TEXT UNIQUE REFERENCES workstation_bots(id) ON DELETE SET NULL,
        revision TEXT NOT NULL, changed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workstation_proposals (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT UNIQUE,
        kind TEXT NOT NULL DEFAULT 'task',
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        prompt TEXT NOT NULL DEFAULT '',
        evidence TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'manual',
        bot_id TEXT REFERENCES workstation_bots(id) ON DELETE SET NULL,
        dispatch_mode TEXT NOT NULL DEFAULT 'none',
        dispatch_config TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        decision_note TEXT,
        dispatch_result TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        decided_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS workstation_proposals_status ON workstation_proposals(status, updated_at DESC);
    `);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('workstation_bots') WHERE name = 'instructions'").get()) {
        db.exec("ALTER TABLE workstation_bots ADD COLUMN instructions TEXT NOT NULL DEFAULT ''");
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('workstation_bots') WHERE name = 'role'").get()) {
        db.exec("ALTER TABLE workstation_bots ADD COLUMN role TEXT NOT NULL DEFAULT 'worker'");
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('workstation_bots') WHERE name = 'parent_bot_id'").get()) {
        db.exec('ALTER TABLE workstation_bots ADD COLUMN parent_bot_id TEXT REFERENCES workstation_bots(id) ON DELETE SET NULL');
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('workstation_bots') WHERE name = 'mission_config'").get()) {
        db.exec("ALTER TABLE workstation_bots ADD COLUMN mission_config TEXT NOT NULL DEFAULT '{}'");
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  task(id) {
    const row = this.db.prepare('SELECT * FROM workstation_tasks WHERE id = ?').get(id);
    if (!row) return null;
    const runs = this.db.prepare('SELECT * FROM workstation_runs WHERE task_id = ? ORDER BY rowid').all(id);
    return taskRecord(row, runs.map(runRecord));
  }

  bot(id) {
    return botRecord(this.db.prepare('SELECT * FROM workstation_bots WHERE id = ?').get(id)) || null;
  }

  listBots() {
    return this.db.prepare('SELECT * FROM workstation_bots ORDER BY name, rowid').all().map(botRecord);
  }

  listSubordinateBots(parentBotId) {
    return this.db.prepare('SELECT * FROM workstation_bots WHERE parent_bot_id = ? ORDER BY name, rowid').all(parentBotId).map(botRecord);
  }

  assertValidParentBot(botId, parentBotId) {
    if (parentBotId == null || parentBotId === '') return null;
    if (typeof parentBotId !== 'string') throw workstationError(400, '上级 Bot ID 格式无效');
    const clean = parentBotId.trim();
    if (!clean) return null;
    if (botId && clean === botId) throw workstationError(409, '不能将 Bot 设为自己的上级');
    let cursor = this.bot(clean);
    if (!cursor) throw workstationError(404, '上级 Bot 不存在');
    const seen = new Set(botId ? [botId] : []);
    while (cursor) {
      if (seen.has(cursor.id)) throw workstationError(409, '不能形成循环汇报关系');
      seen.add(cursor.id);
      cursor = cursor.parentBotId ? this.bot(cursor.parentBotId) : null;
    }
    return clean;
  }

  telegramBinding(channelId) {
    const row = this.db.prepare(`SELECT t.revision,t.changed_at,t.bot_id,b.name,b.target FROM workstation_telegram t
      LEFT JOIN workstation_bots b ON b.id=t.bot_id WHERE t.channel_id=?`).get(String(channelId));
    return row ? { key: (row.bot_id || 'detached') + ':' + row.revision, since: row.changed_at, name: row.name,
      target: row.target ? JSON.parse(row.target) : null } : null;
  }

  telegramChannels() {
    return this.db.prepare('SELECT channel_id AS id,username,bot_id AS botId FROM workstation_telegram WHERE bot_id IS NOT NULL').all();
  }

  bindTelegram(botId, { id, username }) {
    if (!this.bot(botId)) throw workstationError(404, '工作台 Bot 不存在');
    const saved = this.db.prepare(`INSERT INTO workstation_telegram(channel_id,username,bot_id,revision,changed_at)
      SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM workstation_telegram WHERE bot_id=? AND channel_id<>?)
      ON CONFLICT(channel_id) DO UPDATE SET username=excluded.username,bot_id=excluded.bot_id,
        revision=CASE WHEN workstation_telegram.bot_id IS NULL THEN excluded.revision ELSE workstation_telegram.revision END,
        changed_at=CASE WHEN workstation_telegram.bot_id IS NULL THEN excluded.changed_at ELSE workstation_telegram.changed_at END
      WHERE workstation_telegram.bot_id IS NULL OR workstation_telegram.bot_id=excluded.bot_id RETURNING channel_id`)
      .get(id, username, botId, randomUUID(), Date.now(), botId, id);
    if (!saved) throw workstationError(409, '机器人已有绑定，请先在原 Bot 解除 Telegram 绑定');
  }

  unbindTelegram(botId, channelId, revision) {
    if (!this.db.prepare("UPDATE workstation_telegram SET bot_id=NULL WHERE bot_id=? AND channel_id=? AND (bot_id || ':' || revision)=?")
      .run(botId, channelId, revision).changes) throw workstationError(409, '绑定已变化，请刷新后重试');
  }

  overview() {
    const byTask = new Map();
    for (const run of this.db.prepare('SELECT * FROM workstation_runs ORDER BY rowid').all()) {
      if (!byTask.has(run.task_id)) byTask.set(run.task_id, []);
      byTask.get(run.task_id).push(runRecord(run));
    }
    return {
      tasks: this.db.prepare('SELECT * FROM workstation_tasks ORDER BY updated_at DESC, rowid DESC').all()
        .map(row => taskRecord(row, byTask.get(row.id) || [])),
      bots: this.listBots(),
    };
  }

  createBot({ name, purpose = '', instructions = '', role = 'worker', parentBotId = null, missionConfig = {}, target }) {
    name = field(name, '名称', 256);
    purpose = field(purpose, '职责', 4000, true);
    instructions = field(instructions, '专属偏好', 4000, true);
    const cleanRole = normalizeBotRole(role, 'worker');
    const cleanParent = this.assertValidParentBot(null, parentBotId);
    const cleanMissionJson = JSON.stringify(normalizeMissionConfig(missionConfig));
    const stored = JSON.stringify(canonicalTarget(target));
    this.db.prepare(`INSERT INTO workstation_bots(id,target,name,purpose,instructions,role,parent_bot_id,mission_config,created_at) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(target) DO NOTHING`).run(randomUUID(), stored, name, purpose, instructions, cleanRole, cleanParent, cleanMissionJson, Date.now());
    const row = this.db.prepare('SELECT * FROM workstation_bots WHERE target = ?').get(stored);
    if (row.name !== name || row.purpose !== purpose || row.instructions !== instructions
      || (row.role || 'worker') !== cleanRole || (row.parent_bot_id || null) !== cleanParent
      || (row.mission_config || '{}') !== cleanMissionJson) {
      throw workstationError(409, '此主对话已绑定其他 Bot');
    }
    return botRecord(row);
  }

  updateBot(id, { purpose, instructions, role, parentBotId, missionConfig, target }) {
    if (purpose === undefined && instructions === undefined && role === undefined
      && parentBotId === undefined && missionConfig === undefined && target === undefined) {
      throw workstationError(400, '请填写职责、专属偏好、角色、上级、主会话或任务配置');
    }
    const existing = this.bot(id);
    if (!existing) throw workstationError(404, 'Bot 不存在');
    const nextPurpose = purpose === undefined ? existing.purpose : field(purpose, '职责', 4000, true);
    const nextInstructions = instructions === undefined ? existing.instructions : field(instructions, '专属偏好', 4000, true);
    const nextRole = role === undefined ? existing.role : normalizeBotRole(role);
    const nextParent = parentBotId === undefined ? existing.parentBotId : this.assertValidParentBot(id, parentBotId);
    const nextMissionJson = missionConfig === undefined
      ? JSON.stringify(existing.missionConfig || {})
      : JSON.stringify(normalizeMissionConfig(missionConfig));
    const nextTargetJson = target === undefined
      ? JSON.stringify(existing.target)
      : JSON.stringify(canonicalTarget(target));
    if (target !== undefined) {
      const conflict = this.db.prepare('SELECT id FROM workstation_bots WHERE target = ? AND id != ?').get(nextTargetJson, id);
      if (conflict) throw workstationError(409, '此主对话已绑定其他 Bot');
    }
    const targetChanged = target !== undefined && nextTargetJson !== JSON.stringify(existing.target);
    const edited = this.db.prepare(`UPDATE workstation_bots SET purpose=?, instructions=?, role=?, parent_bot_id=?, mission_config=?, target=?
      WHERE id=? RETURNING *`).get(nextPurpose, nextInstructions, nextRole, nextParent, nextMissionJson, nextTargetJson, id);
    if (!edited) throw workstationError(404, 'Bot 不存在');
    if (targetChanged) {
      // Bump Telegram binding revision so TelegramSessions.syncBinding() immediately
      // switches its selected target and watches to the rebound live session.
      this.db.prepare('UPDATE workstation_telegram SET revision=?, changed_at=? WHERE bot_id=?')
        .run(randomUUID(), Date.now(), id);
    }
    return botRecord(edited);
  }

  removeBot(id) {
    if (!this.db.prepare('DELETE FROM workstation_bots WHERE id = ?').run(id).changes) throw workstationError(404, 'Bot 不存在');
  }

  recordSessionRename(oldName, newName, { createdAt = null, workfileIdentityMap = null, now = Date.now() } = {}) {
    const from = String(oldName || '').trim();
    const to = String(newName || '').trim();
    if (!from || !to || from === to) {
      return { bots: 0, tasks: 0, runs: 0, timers: 0, events: 0, proposals: 0, timerChecks: 0, outputs: 0 };
    }
    const matchesSession = (target) => Boolean(
      target && target.session === from && (createdAt == null || target.createdAt === createdAt),
    );
    const idMap = workfileIdentityMap && typeof workfileIdentityMap === 'object' ? workfileIdentityMap : {};
    let bots = 0;
    let tasks = 0;
    let runs = 0;
    let timers = 0;
    let events = 0;
    let outputs = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of this.db.prepare('SELECT id, target FROM workstation_bots').all()) {
        let target;
        try { target = JSON.parse(row.target); } catch { continue; }
        if (!matchesSession(target)) continue;
        const nextTarget = JSON.stringify(canonicalTarget({ ...target, session: to }));
        const conflict = this.db.prepare('SELECT id FROM workstation_bots WHERE target = ? AND id != ?').get(nextTarget, row.id);
        if (conflict) continue;
        this.db.prepare('UPDATE workstation_bots SET target = ? WHERE id = ?').run(nextTarget, row.id);
        this.db.prepare('UPDATE workstation_telegram SET revision = ?, changed_at = ? WHERE bot_id = ?')
          .run(randomUUID(), now, row.id);
        bots += 1;
      }
      for (const row of this.db.prepare('SELECT id, target, anchor, outputs FROM workstation_tasks').all()) {
        let target;
        try { target = JSON.parse(row.target); } catch { target = null; }
        let taskOutputs;
        try { taskOutputs = JSON.parse(row.outputs || '[]'); } catch { taskOutputs = []; }
        const targetMatched = matchesSession(target);
        let outputsChanged = false;
        const nextOutputs = Array.isArray(taskOutputs)
          ? taskOutputs.map((out) => {
            if (!out || typeof out !== 'object') return out;
            const mappedId = out.identity && Object.hasOwn(idMap, out.identity) ? idMap[out.identity] : null;
            if (mappedId && (out.session === from || targetMatched)) {
              outputsChanged = true;
              outputs += 1;
              return { ...out, session: to, identity: mappedId };
            }
            return out;
          })
          : taskOutputs;
        if (!targetMatched && !outputsChanged) continue;
        let nextTarget = row.target;
        let updatedTarget = false;
        if (targetMatched) {
          const candidateTarget = JSON.stringify(canonicalTarget({ ...target, session: to }));
          const conflict = this.db.prepare('SELECT id FROM workstation_tasks WHERE target = ? AND anchor = ? AND id != ?')
            .get(candidateTarget, row.anchor, row.id);
          if (!conflict) {
            nextTarget = candidateTarget;
            updatedTarget = true;
          }
        }
        if (!updatedTarget && !outputsChanged) continue;
        this.db.prepare('UPDATE workstation_tasks SET target = ?, outputs = ?, updated_at = ? WHERE id = ?')
          .run(nextTarget, JSON.stringify(nextOutputs), now, row.id);
        if (updatedTarget) tasks += 1;
      }
      for (const row of this.db.prepare('SELECT id, target FROM workstation_runs').all()) {
        let target;
        try { target = JSON.parse(row.target); } catch { continue; }
        if (!matchesSession(target)) continue;
        const nextTarget = JSON.stringify(canonicalTarget({ ...target, session: to }));
        this.db.prepare('UPDATE workstation_runs SET target = ?, updated_at = ? WHERE id = ?').run(nextTarget, now, row.id);
        runs += 1;
      }
      let proposals = 0;
      let timerChecks = 0;
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='timers'").get()) {
        for (const row of this.db.prepare("SELECT id, scope_key, session_name, payload_json FROM timers WHERE status IN ('active', 'paused')").all()) {
          let payload;
          try { payload = JSON.parse(row.payload_json || '{}'); } catch { payload = {}; }
          const wsTarget = payload?.workstation?.target;
          const matchWs = matchesSession(wsTarget);
          const matchName = row.session_name === from && (!wsTarget || matchWs);
          const matchScope = row.scope_key === `session:${from}` && (!wsTarget || matchWs);
          if (!matchWs && !matchName && !matchScope) continue;
          if (matchWs) payload.workstation.target = { ...wsTarget, session: to };
          const nextScope = row.scope_key === `session:${from}` ? `session:${to}` : row.scope_key;
          this.db.prepare('UPDATE timers SET scope_key = ?, session_name = ?, payload_json = ?, updated_at = ? WHERE id = ?')
            .run(nextScope, to, JSON.stringify(payload), now, row.id);
          timers += 1;
        }
      }
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get()) {
        for (const row of this.db.prepare("SELECT id, scope_key, payload_json FROM events WHERE status IN ('pending', 'processing')").all()) {
          let payload;
          try { payload = JSON.parse(row.payload_json || '{}'); } catch { continue; }
          const wsTarget = payload?.workstation?.target;
          const matchWs = matchesSession(wsTarget);
          const matchName = payload?.sessionName === from && (!wsTarget || matchWs);
          const matchScope = row.scope_key === `session:${from}` && (!wsTarget || matchWs);
          if (!matchWs && !matchName && !matchScope) continue;
          if (matchWs) payload.workstation.target = { ...wsTarget, session: to };
          if (payload.sessionName === from) payload.sessionName = to;
          const nextScope = row.scope_key === `session:${from}` ? `session:${to}` : row.scope_key;
          this.db.prepare('UPDATE events SET scope_key = ?, payload_json = ?, updated_at = ? WHERE id = ?')
            .run(nextScope, JSON.stringify(payload), now, row.id);
          events += 1;
        }
      }
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workstation_proposals'").get()) {
        for (const row of this.db.prepare("SELECT id, dispatch_config FROM workstation_proposals WHERE dispatch_mode = 'session' AND status IN ('pending', 'failed')").all()) {
          let config;
          try { config = JSON.parse(row.dispatch_config || '{}'); } catch { continue; }
          if (!matchesSession(config?.target)) continue;
          try {
            config.target = canonicalTarget({ ...config.target, session: to });
          } catch { continue; }
          this.db.prepare('UPDATE workstation_proposals SET dispatch_config = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(config), now, row.id);
          proposals += 1;
        }
      }
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='timer_checks'").get()) {
        const changed = this.db.prepare("UPDATE timer_checks SET session_name = ? WHERE session_name = ? AND (dispatch_status IS NULL OR dispatch_status != 'confirmed')")
          .run(to, from).changes;
        timerChecks += changed;
      }
      this.db.exec('COMMIT');
      return { bots, tasks, runs, timers, events, proposals, timerChecks, outputs };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  recordHandoff(sourceSession, targetSession, {
    fromProvider = '',
    toProvider = '',
    reset = true,
    now = Date.now(),
  } = {}) {
    if (!sourceSession?.name || !targetSession?.name) {
      return { reboundTasks: 0, reboundBots: 0, pendingBotRebinds: [] };
    }
    const matchesSourceTarget = (target) => Boolean(
      target
      && target.session === sourceSession.name
      && (!Number.isSafeInteger(sourceSession.createdAt) || target.createdAt === sourceSession.createdAt)
      && (!sourceSession.agent?.id || target.threadId === sourceSession.agent.id),
    );
    const hasNewCanonicalTarget = Boolean(
      Number.isSafeInteger(targetSession.createdAt)
      && targetSession.createdAt > 0
      && (toProvider || targetSession.agent?.kind)
      && targetSession.agent?.id,
    );
    const nextCanonical = hasNewCanonicalTarget
      ? canonicalTarget({
        session: targetSession.name,
        createdAt: targetSession.createdAt,
        provider: toProvider || targetSession.agent.kind,
        threadId: targetSession.agent.id,
      })
      : null;

    const summary = fromProvider && toProvider && fromProvider !== toProvider
      ? `会话交接（${fromProvider} → ${toProvider}，${reset ? '原地重置' : `新建 ${targetSession.name}`}）`
      : `会话交接（${reset ? '原地重置' : `新建 ${targetSession.name}`}）`;

    let reboundTasks = 0;
    let reboundBots = 0;
    const pendingBotRebinds = [];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const taskRows = this.db.prepare("SELECT * FROM workstation_tasks WHERE status IN ('planned', 'active')").all();
      for (const row of taskRows) {
        const target = JSON.parse(row.target);
        if (!matchesSourceTarget(target)) continue;
        const updates = JSON.parse(row.updates || '[]');
        updates.push({
          status: row.status,
          progress: summary,
          at: now,
          handoff: {
            fromSession: sourceSession.name,
            toSession: targetSession.name,
            fromProvider: fromProvider || target.provider,
            toProvider: toProvider || targetSession.agent?.kind || target.provider,
            reset: Boolean(reset),
          },
        });
        this.db.prepare('UPDATE workstation_tasks SET updates = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(updates), now, row.id);
        if (nextCanonical) {
          this.db.prepare(`INSERT INTO workstation_runs(id,task_id,target,status,summary,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?)`).run(`handoff:${randomUUID()}`, row.id, JSON.stringify(nextCanonical), 'handed_off', summary, now, now);
        }
        reboundTasks += 1;
      }

      const botRows = this.db.prepare('SELECT * FROM workstation_bots').all();
      for (const row of botRows) {
        const target = JSON.parse(row.target);
        if (!matchesSourceTarget(target)) continue;
        if (nextCanonical) {
          const nextStored = JSON.stringify(nextCanonical);
          const collision = this.db.prepare('SELECT id FROM workstation_bots WHERE target = ? AND id != ?').get(nextStored, row.id);
          if (!collision) {
            this.db.prepare('UPDATE workstation_bots SET target = ? WHERE id = ?').run(nextStored, row.id);
            this.db.prepare('UPDATE workstation_telegram SET revision = ?, changed_at = ? WHERE bot_id = ?')
              .run(randomUUID(), now, row.id);
            reboundBots += 1;
            continue;
          }
        }
        pendingBotRebinds.push({
          botId: row.id,
          botName: row.name,
          targetSession: targetSession.name,
          targetProvider: toProvider || targetSession.agent?.kind || target.provider,
        });
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    return { reboundTasks, reboundBots, pendingBotRebinds };
  }

  trackTask({ title, target, anchor, botId, status = 'planned' }) {
    title = field(title, '标题', 256);
    anchor = field(anchor, '来源', 2048);
    if (!['planned', 'active'].includes(status)) throw workstationError(400, '初始任务状态无效');
    const stored = JSON.stringify(canonicalTarget(target));
    if (botId != null && (typeof botId !== 'string' || !this.bot(botId))) throw workstationError(404, 'Bot 不存在');
    const now = Date.now();
    this.db.prepare(`INSERT INTO workstation_tasks(id,target,anchor,title,bot_id,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(target,anchor) DO NOTHING`).run(randomUUID(), stored, anchor, title, botId ?? null, status, now, now);
    return this.task(this.db.prepare('SELECT id FROM workstation_tasks WHERE target = ? AND anchor = ?').get(stored, anchor).id);
  }

  updateTask(id, { status, progress, output }) {
    if (status !== undefined && !taskStatuses.has(status)) throw workstationError(400, '任务状态无效');
    if (progress !== undefined) progress = field(progress, '进展', 4000, true);
    // Only these synchronous changes share the database write transaction. File IO finishes before entry.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.task(id);
      if (!current) throw workstationError(404, '任务不存在');
      const now = Date.now();
      const newOutput = output && !current.outputs.some(pin => pin.identity === output.identity && pin.itemId === output.itemId && pin.versionId === output.versionId);
      if (newOutput) current.outputs.push(output);
      const nextStatus = status ?? current.status, nextProgress = progress ?? current.progress;
      const changed = nextStatus !== current.status || nextProgress !== current.progress;
      if (changed) current.updates.push({ status: nextStatus, progress: nextProgress, at: now });
      if (changed || newOutput) {
        this.db.prepare(`UPDATE workstation_tasks SET status=?, progress=?, outputs=?, updates=?, updated_at=? WHERE id=?`)
          .run(nextStatus, nextProgress, JSON.stringify(current.outputs), JSON.stringify(current.updates), now, id);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return this.task(id);
  }

  recordRun(taskId, { id, target, status, summary = '' }) {
    id = field(id, '执行记录', 2048);
    status = field(status, '执行状态', 80);
    summary = field(summary, '执行摘要', 4000, true);
    const stored = JSON.stringify(canonicalTarget(target)), now = Date.now();
    if (!this.db.prepare('SELECT 1 FROM workstation_tasks WHERE id=?').get(taskId)) throw workstationError(404, '任务不存在');
    const result = this.db.prepare(`INSERT INTO workstation_runs(id,task_id,target,status,summary,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, summary=excluded.summary, updated_at=excluded.updated_at
      WHERE workstation_runs.task_id=excluded.task_id AND workstation_runs.target=excluded.target
      RETURNING *`).get(id, taskId, stored, status, summary, now, now);
    if (!result) throw workstationError(409, '该次执行已绑定另一任务或会话');
    return runRecord(result);
  }

  proposal(id) {
    return proposalRecord(this.db.prepare('SELECT * FROM workstation_proposals WHERE id = ?').get(id)) || null;
  }

  listProposals({ status = null, statuses = null, kind = null, limit = 50 } = {}) {
    const clauses = [];
    const params = [];
    if (status) {
      if (!proposalStatuses.has(status)) throw workstationError(400, '提议状态无效');
      clauses.push('status = ?');
      params.push(status);
    } else if (Array.isArray(statuses) && statuses.length) {
      for (const s of statuses) if (!proposalStatuses.has(s)) throw workstationError(400, '提议状态无效');
      clauses.push(`status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
    if (kind) {
      if (!proposalKinds.has(kind)) throw workstationError(400, '提议类型无效');
      clauses.push('kind = ?');
      params.push(kind);
    }
    const bounded = Math.max(1, Math.min(200, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 50));
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(bounded);
    return this.db.prepare(`SELECT * FROM workstation_proposals ${where} ORDER BY updated_at DESC, rowid DESC LIMIT ?`).all(...params).map(proposalRecord);
  }

  createProposal({
    dedupeKey = null,
    kind = 'task',
    title,
    summary = '',
    prompt = '',
    evidence = '',
    source = 'manual',
    botId = null,
    dispatchMode = 'none',
    dispatchConfig = {},
    now = Date.now(),
  }) {
    if (!proposalKinds.has(kind)) throw workstationError(400, '提议类型仅支持 task 或 finding');
    if (!proposalDispatchModes.has(dispatchMode)) throw workstationError(400, '派工方式仅支持 project、session 或 none');
    title = field(title, '标题', 256);
    summary = field(summary, '摘要', 4000, true);
    prompt = field(prompt, '执行提示词', 12000, true);
    evidence = field(evidence, '依据', 4000, true);
    source = field(source, '来源', 80);
    const key = dedupeKey == null || dedupeKey === '' ? null : field(dedupeKey, '去重标识', 256);
    if (botId != null && (typeof botId !== 'string' || !this.bot(botId))) throw workstationError(404, 'Bot 不存在');
    if (dispatchMode !== 'none' && !prompt) throw workstationError(400, '可派工的提议需要填写执行提示词');
    const config = dispatchConfig && typeof dispatchConfig === 'object' && !Array.isArray(dispatchConfig) ? dispatchConfig : {};
    const configJson = JSON.stringify(config);
    if (configJson.length > 8000) throw workstationError(400, '派工配置过长');

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (key) {
        const existing = this.db.prepare('SELECT * FROM workstation_proposals WHERE dedupe_key = ?').get(key);
        if (existing) {
          this.db.exec('COMMIT');
          return { proposal: proposalRecord(existing), created: false };
        }
      }
      const id = 'prop-' + randomUUID().slice(0, 12);
      const row = this.db.prepare(`INSERT INTO workstation_proposals(
        id, dedupe_key, kind, title, summary, prompt, evidence, source, bot_id,
        dispatch_mode, dispatch_config, status, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`).get(
        id, key, kind, title, summary, prompt, evidence, source, botId ?? null,
        dispatchMode, configJson, 'pending', now, now,
      );
      this.db.exec('COMMIT');
      return { proposal: proposalRecord(row), created: true };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  claimProposalDispatch(id, { now = Date.now() } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db.prepare('SELECT * FROM workstation_proposals WHERE id = ?').get(id);
      if (!current) throw workstationError(404, '提议不存在');
      if (current.status === 'dispatching') throw workstationError(409, '该提议正在派发中，请稍候');
      if (current.status === 'accepted' || current.status === 'dismissed') throw workstationError(409, '该提议已处理，请刷新列表');
      const claimed = this.db.prepare(
        "UPDATE workstation_proposals SET status = 'dispatching', updated_at = ? WHERE id = ? AND status IN ('pending', 'failed') RETURNING *",
      ).get(now, id);
      this.db.exec('COMMIT');
      return proposalRecord(claimed);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  finishProposal(id, { status, decisionNote = null, dispatchMode, dispatchConfig, prompt, dispatchResult = null, now = Date.now() }) {
    if (!proposalStatuses.has(status)) throw workstationError(400, '提议状态无效');
    const note = decisionNote == null ? null : field(String(decisionNote), '备注', 2000, true);
    const decidedAt = status === 'accepted' || status === 'dismissed' ? now : null;
    const row = this.db.prepare(`UPDATE workstation_proposals SET
      status = ?,
      decision_note = COALESCE(?, decision_note),
      dispatch_mode = COALESCE(?, dispatch_mode),
      dispatch_config = COALESCE(?, dispatch_config),
      prompt = COALESCE(?, prompt),
      dispatch_result = ?,
      updated_at = ?,
      decided_at = COALESCE(?, decided_at)
      WHERE id = ? RETURNING *`).get(
      status,
      note,
      dispatchMode ?? null,
      dispatchConfig === undefined ? null : JSON.stringify(dispatchConfig),
      prompt ?? null,
      dispatchResult === undefined ? null : (dispatchResult === null ? null : JSON.stringify(dispatchResult)),
      now,
      decidedAt,
      id,
    );
    if (!row) throw workstationError(404, '提议不存在');
    return proposalRecord(row);
  }

  dismissProposal(id, { note = null, now = Date.now() } = {}) {
    const cleanNote = note == null ? null : field(String(note), '备注', 2000, true);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db.prepare('SELECT * FROM workstation_proposals WHERE id = ?').get(id);
      if (!current) throw workstationError(404, '提议不存在');
      if (current.status === 'dispatching') throw workstationError(409, '该提议正在派发中，暂不能忽略');
      if (current.status === 'accepted') throw workstationError(409, '该提议已批准派发，无法忽略');
      const row = this.db.prepare(
        "UPDATE workstation_proposals SET status = 'dismissed', decision_note = COALESCE(?, decision_note), updated_at = ?, decided_at = ? WHERE id = ? RETURNING *",
      ).get(cleanNote, now, now, id);
      this.db.exec('COMMIT');
      return proposalRecord(row);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  reopenProposal(id, { now = Date.now() } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db.prepare('SELECT * FROM workstation_proposals WHERE id = ?').get(id);
      if (!current) throw workstationError(404, '提议不存在');
      if (current.status === 'pending') {
        this.db.exec('COMMIT');
        return proposalRecord(current);
      }
      if (current.status === 'dispatching') throw workstationError(409, '该提议正在派发中，暂不能标为未读');
      if (current.status === 'accepted' && current.dispatch_mode !== 'none') {
        throw workstationError(409, '该任务已派发执行，无需重新标为未读');
      }
      const row = this.db.prepare(
        "UPDATE workstation_proposals SET status = 'pending', decided_at = NULL, updated_at = ? WHERE id = ? RETURNING *",
      ).get(now, id);
      this.db.exec('COMMIT');
      return proposalRecord(row);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
