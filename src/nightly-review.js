import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildEvolutionDiff } from './bot-soul.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;
const CORRECTION_RE = /(?:不对|错了|不是这个|不要|别用|别再|禁止|严禁|切忌|以后.{0,8}(?:不要|必须|默认|统一)|每次.{0,8}(?:不要|必须|默认)|漏了|搞反|撤回|不弹出|乱掉|instead|don't|never\s+|stop doing|still broken|wrong)/iu;
const STRONG_CORRECTION_RE = /(?:不对|错了|不是这个|不要|别用|别再|禁止|严禁|切忌|漏了|搞反|不弹出|乱掉|instead|don't|never\s+|stop doing|still broken|wrong)/iu;
const WORKFLOW_RE = /(?:深度复盘|复盘|整理|排查|清理|日报|周报|发布|交接|handoff|eval|评测)/iu;
const AUTOMATED_PROMPT_RE = /^(?:你正在担任自主研究\/工程组织中的【|你是\s*[^\n]{1,40}(?:助手|专家|主管|研究员)|【\d{2}\/\d{2}\s+\d{2}:\d{2}\s*·|请用自己的话简述我的目标和要解决的问题|确认，请按当前目标、授权和预算自主推进)|提案派工标识：proposal-|【传感器态势】|【历史墓志铭】|只输出如下\s*JSON|职责：/u;
const ATTACHMENT_FOOTER_RE = /\n*附件（已上传到服务器[\s\S]*$/u;
const TRIVIAL_PROMPT_RE = /^(?:(?:现在|目前|目前看|当前)?(?:怎么样了|啥情况|进度怎么样|有进展吗|好了吗|完了吗|完成没|怎么样)|(?:直接)?提交推送|提交|推送|继续|好|好的|可以|确认|收到|行|ok|yes|no|(?:再|再次)?\s*review\s*(?:一下|下)?|(?:好像|刚才|还是|依然|似乎)*(?:还是不行|不行|没生效|不生效|没变化|没看到)|再(?:试|跑|看|查)(?:一下|下)?|再?重新(?:跑|试|看|刷)(?:一下|下)?(?:这几天)?(?:日报|周报)?)$/iu;
const SKILL_INVOCATION_RE = /^\$[a-z0-9_-]+\s+/iu;

function stripAttachmentBoilerplate(text) {
  return String(text || '').replace(ATTACHMENT_FOOTER_RE, '').trim();
}

function isAutomatedOrPastedPrompt(text) {
  const clean = stripAttachmentBoilerplate(text);
  if (!clean) return true;
  if (AUTOMATED_PROMPT_RE.test(clean)) return true;
  if (clean.length > 360) return true;
  return false;
}

function isTrivialPrompt(text) {
  const clean = stripAttachmentBoilerplate(text).replace(/\s+/gu, ' ').trim();
  if (!clean) return true;
  const compact = clean.replace(/[，。！？、,.!?;:：；"'`~]+/gu, '').trim();
  if (!compact) return true;
  if (TRIVIAL_PROMPT_RE.test(compact)) return true;
  return false;
}

function localDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizePrompt(text) {
  return String(text || '')
    .replace(/\s+/gu, ' ')
    .replace(/[，。！？、,.!?;:：；"'`~]+/gu, '')
    .trim()
    .toLowerCase();
}

function clip(text, max = 180) {
  const clean = String(text || '').replace(/\s+/gu, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function userTextFromTurn(turn) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const parts = [];
  for (const item of items) {
    if (item?.type !== 'userMessage') continue;
    if (typeof item.text === 'string' && item.text.trim()) parts.push(item.text.trim());
    else if (Array.isArray(item.content)) {
      for (const block of item.content) {
        if (typeof block?.text === 'string' && block.text.trim()) parts.push(block.text.trim());
      }
    }
  }
  return parts.join('\n').trim();
}

async function atomicWrite(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, content, { mode: 0o600, encoding: 'utf8' });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

function matchBotForSession(session, bots = []) {
  if (!session || !Array.isArray(bots) || !bots.length) return null;
  if (session.agent?.id) {
    const exact = bots.find((bot) => bot.target?.threadId === session.agent.id && bot.target?.session === session.name);
    if (exact) return exact;
  }
  return bots.find((bot) => bot.target?.session === session.name) || null;
}

export function extractSessionSignals(sessionSnapshots = [], { maxProposals = 8, maxGenericProposals = 3, bots = [], date = '' } = {}) {
  const botProposals = [];
  const genericProposals = [];
  const seenCorrections = new Set();
  const genericCorrectionPerSession = new Map();
  const phraseHits = new Map();
  const workflowHits = new Map();
  const botBySessionName = new Map();

  for (const { session, turns = [] } of sessionSnapshots) {
    const sessionName = session?.name || 'unknown';
    const provider = session?.agent?.kind || 'unknown';
    const matchedBot = matchBotForSession(session, bots);
    if (matchedBot) botBySessionName.set(sessionName, matchedBot);
    let previousFailed = false;
    for (const turn of turns) {
      const rawText = userTextFromTurn(turn);
      const text = stripAttachmentBoilerplate(rawText);
      const failed = Boolean(turn?.error || ['failed', 'errored', 'interrupted'].includes(turn?.status));
      if (text && !isAutomatedOrPastedPrompt(text) && !isTrivialPrompt(text)) {
        const norm = normalizePrompt(text);
        if (norm.length >= 10 && norm.length <= 160) {
          const hit = phraseHits.get(norm) || { count: 0, sample: clip(text, 140), sessions: new Set() };
          hit.count += 1;
          hit.sessions.add(sessionName);
          phraseHits.set(norm, hit);
        }
        const wf = text.match(WORKFLOW_RE)?.[0];
        if (wf && norm.length >= 10) {
          const key = wf.toLowerCase();
          const hit = workflowHits.get(key) || { count: 0, label: wf, samples: [], sessions: new Set() };
          hit.count += 1;
          hit.sessions.add(sessionName);
          if (hit.samples.length < 3) hit.samples.push(clip(text, 120));
          workflowHits.set(key, hit);
        }
        const isSkillReRun = SKILL_INVOCATION_RE.test(text) && !STRONG_CORRECTION_RE.test(text);
        const explicitCorrection = CORRECTION_RE.test(text) && norm.length >= 8;
        const failedFollowup = previousFailed && norm.length >= 14;
        const isCorrection = !isSkillReRun && (explicitCorrection || failedFollowup);
        if (isCorrection) {
          const key = `${sessionName}:${norm.slice(0, 60)}`;
          if (!seenCorrections.has(key)) {
            seenCorrections.add(key);
            const ruleCandidate = clip(text, 200);
            const proposal = {
              kind: 'correction',
              target: matchedBot ? `bots/${matchedBot.id}/SOUL.md` : 'memory/taste.md 或对应 SKILL.md',
              ...(matchedBot ? { botId: matchedBot.id, botName: matchedBot.name, ruleCandidate } : {}),
              sessions: [sessionName],
              provider,
              evidence: clip(text, 200),
              suggestion: matchedBot
                ? `将此次纠偏沉淀到 Bot「${matchedBot.name}」的 SOUL.md 进化规则中（来源会话：${sessionName}）。`
                : `将此次纠偏沉淀为明确避坑条目或拒绝理由（来源会话：${sessionName}）。`,
              status: 'pending',
            };
            if (matchedBot) {
              botProposals.push(proposal);
            } else {
              const seenCount = genericCorrectionPerSession.get(sessionName) || 0;
              if (seenCount < 2) {
                genericCorrectionPerSession.set(sessionName, seenCount + 1);
                genericProposals.push(proposal);
              }
            }
          }
        }
      }
      previousFailed = failed;
    }
  }

  for (const hit of phraseHits.values()) {
    if (hit.count < 2) continue;
    if (hit.count < 3 && hit.sessions.size < 2) continue;
    const hitSessions = [...hit.sessions];
    const uniqueBots = [...new Set(hitSessions.map((name) => botBySessionName.get(name)).filter(Boolean))];
    const matchedBot = uniqueBots.length === 1 && hitSessions.length === 1 ? uniqueBots[0] : null;
    const proposal = {
      kind: 'repeated_ask',
      target: matchedBot ? `bots/${matchedBot.id}/SOUL.md` : 'memory/me.md 或 memory/facts.md',
      ...(matchedBot ? { botId: matchedBot.id, botName: matchedBot.name, ruleCandidate: hit.sample } : {}),
      sessions: hitSessions,
      provider: 'multi',
      evidence: `重复出现 ${hit.count} 次：「${hit.sample}」`,
      suggestion: matchedBot
        ? `将该高频要求固化到 Bot「${matchedBot.name}」的 SOUL.md，避免反复交代。`
        : '提取为常驻偏好或默认约束，避免跨会话重复交代。',
      status: 'pending',
    };
    if (matchedBot) botProposals.push(proposal);
    else genericProposals.push(proposal);
  }

  for (const hit of workflowHits.values()) {
    if (hit.count < 2 || hit.sessions.size < 2) continue;
    genericProposals.push({
      kind: 'skill_candidate',
      target: 'skills/<workflow>/SKILL.md',
      sessions: [...hit.sessions],
      provider: 'multi',
      evidence: `「${hit.label}」类流程出现 ${hit.count} 次（示例：${hit.samples[0]}）`,
      suggestion: '检查是否已有对应 Skill；若无或步骤常变动，固化为单职责 Skill 与自检项。',
      status: 'pending',
    });
  }

  const effectiveDate = date || localDateKey();
  const cappedGeneric = genericProposals.slice(0, Math.max(0, maxGenericProposals));
  const combined = [...botProposals, ...cappedGeneric].slice(0, maxProposals);
  return combined.map((item, index) => {
    const id = `P${index + 1}`;
    const soulDiff = item.botId
      ? buildEvolutionDiff({
        botId: item.botId,
        date: effectiveDate,
        proposalId: id,
        rule: item.ruleCandidate || item.evidence,
      }).unifiedDiff
      : null;
    return {
      id,
      ...item,
      ...(soulDiff ? { soulDiff } : {}),
    };
  });
}

export function renderNightlyProposalMarkdown(report) {
  const lines = [
    `# 夜间跨会话复盘提案（${report.date}）`,
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 扫描会话数：${report.scannedSessions}`,
    `- 提案总数：${report.proposals.length}`,
    '- 执行模式：**仅生成草稿提案，绝不自动修改正式 Skill / Memory 文件**',
    '',
  ];
  if (!report.proposals.length) {
    lines.push('今日未检测到需要沉淀的新纠偏或重复流程信号。');
    return `${lines.join('\n')}\n`;
  }
  const labels = {
    correction: '用户纠偏 / 失败复盘',
    repeated_ask: '重复交代的背景与要求',
    skill_candidate: '高频流程 Skill 候选',
  };
  for (const kind of ['correction', 'repeated_ask', 'skill_candidate']) {
    const group = report.proposals.filter((item) => item.kind === kind);
    if (!group.length) continue;
    lines.push(`## ${labels[kind]}`, '');
    for (const item of group) {
      const box = item.status === 'approved' ? '[x] Approved' : item.status === 'rejected' ? '[-] Rejected' : '[ ] Pending';
      lines.push(
        `### ${item.id} · ${box}`,
        `- **建议落点**：\`${item.target}\``,
        ...(item.botName ? [`- **目标 Bot**：${item.botName}（\`${item.botId}\`）`] : []),
        `- **来源会话**：${item.sessions.join(', ')}`,
        `- **证据摘录**：${item.evidence}`,
        `- **修改建议**：${item.suggestion}`,
        ...(item.soulDiff ? ['', '```diff', item.soulDiff, '```'] : []),
        '',
      );
    }
  }
  lines.push(
    '---',
    '审批方式：`codeck review approve ' + report.date + ' --id P1` 或 `codeck review reject ' + report.date + ' --id P1`',
    '',
  );
  return lines.join('\n');
}

export function createNightlyReviewStore({
  directory,
  proposedDir = path.join(directory, 'proposed'),
  listSessions,
  openThread,
  workstation = null,
  botSoulStore = null,
  now = () => new Date(),
} = {}) {
  const rootDir = path.resolve(directory);
  const draftDir = path.resolve(proposedDir);
  const activeRuns = new Map();

  const jsonPath = (date) => {
    if (!DATE_RE.test(date || '')) throw Object.assign(new Error('日期格式需为 YYYY-MM-DD'), { status: 400 });
    return path.join(rootDir, `${date}.json`);
  };
  const mdPath = (date) => path.join(draftDir, `${date}.md`);

  async function saveReport(report) {
    await atomicWrite(jsonPath(report.date), JSON.stringify(report, null, 2));
    await atomicWrite(mdPath(report.date), renderNightlyProposalMarkdown(report));
    return report;
  }

  async function get(date) {
    try {
      return JSON.parse(await fs.readFile(jsonPath(date), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function list() {
    let files;
    try { files = await fs.readdir(rootDir); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const items = [];
    for (const file of files) {
      if (!/^\d{4}-\d{2}-\d{2}\.json$/u.test(file)) continue;
      try {
        const report = JSON.parse(await fs.readFile(path.join(rootDir, file), 'utf8'));
        items.push({
          date: report.date,
          generatedAt: report.generatedAt,
          scannedSessions: report.scannedSessions,
          proposalCount: report.proposals.length,
          pendingCount: report.proposals.filter((p) => p.status === 'pending').length,
          markdownPath: report.markdownPath,
        });
      } catch {}
    }
    return items.sort((a, b) => b.date.localeCompare(a.date));
  }

  async function run({ date, force = false, turnLimit = 20 } = {}) {
    const current = now();
    const targetDate = date || localDateKey(current);
    jsonPath(targetDate); // Validate date format upfront before coalescing or scanning sessions.
    const existingRun = activeRuns.get(targetDate);
    if (existingRun) {
      if (!force || existingRun.force) return existingRun.promise;
    }
    const execute = async () => {
      if (existingRun) await existingRun.promise.catch(() => {});
      if (!force) {
        const existing = await get(targetDate);
        if (existing) return existing;
      }
      const sessions = (await listSessions?.()) || [];
      const snapshots = [];
      for (const session of sessions) {
        if (!session?.agent?.kind || !session?.agent?.id) continue;
        try {
          const opened = await openThread(session.agent.kind, session.agent.id, { readOnly: true, turnLimit });
          snapshots.push({ session, turns: opened?.thread?.turns || [] });
        } catch {}
      }
      const bots = typeof workstation?.listBots === 'function' ? workstation.listBots() : [];
      const proposals = extractSessionSignals(snapshots, { bots, date: targetDate });
      const report = {
        date: targetDate,
        generatedAt: current.toISOString(),
        scannedSessions: snapshots.length,
        markdownPath: mdPath(targetDate),
        proposals,
      };
      return withDateLock(targetDate, () => saveReport(report));
    };
    const entry = { force: Boolean(force), promise: null };
    entry.promise = execute().finally(() => {
      if (activeRuns.get(targetDate) === entry) activeRuns.delete(targetDate);
    });
    activeRuns.set(targetDate, entry);
    return entry.promise;
  }

  const dateQueues = new Map();
  function withDateLock(date, fn) {
    const key = String(date || '');
    const next = (dateQueues.get(key) || Promise.resolve()).catch(() => {}).then(fn);
    dateQueues.set(key, next);
    return next.finally(() => { if (dateQueues.get(key) === next) dateQueues.delete(key); });
  }

  async function decide(date, proposalId, status, { applyToSoul = false, note = '' } = {}) {
    if (!['approved', 'rejected', 'pending'].includes(status)) {
      throw Object.assign(new Error('审批状态仅支持 approved / rejected / pending'), { status: 400 });
    }
    return withDateLock(date, async () => {
      const report = await get(date);
      if (!report) throw Object.assign(new Error(`未找到 ${date} 的复盘提案`), { status: 404 });
      const item = report.proposals.find((p) => p.id === proposalId);
      if (!item) throw Object.assign(new Error(`未找到提案 ${proposalId}`), { status: 404 });
      if (status === 'approved' && applyToSoul && item.botId && botSoulStore) {
        const applied = await botSoulStore.appendEvolutionRule(item.botId, {
          date,
          proposalId: item.id,
          rule: item.ruleCandidate || item.evidence,
        });
        item.soulApplied = {
          at: now().toISOString(),
          botId: item.botId,
          path: applied.path,
          backupFile: applied.backupFile || null,
          bullet: applied.bullet,
        };
      }
      item.status = status;
      item.decidedAt = now().toISOString();
      if (typeof note === 'string' && note.trim()) item.decisionNote = note.trim().slice(0, 500);
      return saveReport(report);
    });
  }

  async function decideAll(date, status) {
    if (!['approved', 'rejected'].includes(status)) {
      throw Object.assign(new Error('批量审批状态仅支持 approved / rejected'), { status: 400 });
    }
    return withDateLock(date, async () => {
      const report = await get(date);
      if (!report) return { date, updated: 0 };
      let updated = 0;
      const decidedAt = now().toISOString();
      for (const item of report.proposals || []) {
        if (item.status !== 'pending') continue;
        item.status = status;
        item.decidedAt = decidedAt;
        updated += 1;
      }
      if (updated > 0) await saveReport(report);
      return { date, updated };
    });
  }

  function startSchedule({
    hour = 23,
    minute = 0,
    intervalMs = 15 * 60_000,
    onError = (error) => console.error('Nightly review:', error.message),
  } = {}) {
    const tick = async () => {
      const current = now();
      if (current.getHours() < hour || (current.getHours() === hour && current.getMinutes() < minute)) return;
      await run({ date: localDateKey(current), force: false });
    };
    const timer = setInterval(() => { tick().catch((error) => onError?.(error)); }, intervalMs);
    timer.unref?.();
    return {
      tick,
      stop() { clearInterval(timer); },
    };
  }

  return { run, list, get, decide, decideAll, startSchedule };
}
