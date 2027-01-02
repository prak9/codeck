import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildEvolutionDiff } from './bot-soul.js';
import { extractStructuredJson } from './mission-loop.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;
const CORRECTION_RE = /(?:不对|错了|不是这个|不要|别用|别再|禁止|严禁|切忌|以后.{0,8}(?:不要|必须|默认|统一)|每次.{0,8}(?:不要|必须|默认)|漏了|搞反|撤回|不弹出|乱掉|instead|don't|never\s+|stop doing|still broken|wrong)/iu;
const STRONG_CORRECTION_RE = /(?:不对|错了|不是这个|不要|别用|别再|禁止|严禁|切忌|漏了|搞反|不弹出|乱掉|instead|don't|never\s+|stop doing|still broken|wrong)/iu;
const WORKFLOW_RE = /(?:深度复盘|复盘|整理|排查|清理|日报|周报|发布|交接|handoff|eval|评测)/iu;
const AUTOMATED_PROMPT_RE = /^(?:你正在担任自主研究\/工程组织中的【|你是\s*[^\n]{1,40}(?:助手|专家|主管|研究员)|【\d{2}\/\d{2}\s+\d{2}:\d{2}\s*·|请用自己的话简述我的目标和要解决的问题|确认，请按当前目标、授权和预算自主推进|##\s*会话交接（来自|关于你的待确认请示，我已批准)|提案派工标识：proposal-|【传感器态势】|【历史墓志铭】|只输出如下\s*JSON|职责：/u;
const ATTACHMENT_FOOTER_RE = /\n*附件（已上传到服务器[\s\S]*$/u;
const TRIVIAL_PROMPT_RE = /^(?:(?:现在|目前|目前看|当前)?(?:怎么样了|啥情况|进度怎么样|有进展吗|好了吗|完了吗|完成没|怎么样)|(?:直接)?提交推送|提交|推送|继续|好|好的|可以|确认|收到|行|ok|yes|no|(?:再|再次)?\s*review\s*(?:一下|下)?|(?:好像|刚才|还是|依然|似乎)*(?:还是不行|不行|没生效|不生效|没变化|没看到)|再(?:试|跑|看|查)(?:一下|下)?|再?重新(?:跑|试|看|刷)(?:一下|下)?(?:这几天)?(?:日报|周报)?|list numbers 1 to \d+ separated by commas.*|按推荐做)$/iu;
const SKILL_INVOCATION_RE = /^\$[a-z0-9_-]+\s+/iu;

const MAX_REJECTED_FINGERPRINTS = 600;
const REJECTED_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_CANDIDATE_PAIRS = 30;
const MAX_MEDITATE_SNAPSHOT_CHARS = 28_000;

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

export function evidenceFingerprint(text) {
  const norm = normalizePrompt(stripAttachmentBoilerplate(text));
  if (!norm) return '';
  return crypto.createHash('sha1').update(norm.slice(0, 240)).digest('hex').slice(0, 16);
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

function assistantTextFromTurn(turn) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const finals = [];
  const fallback = [];
  for (const item of items) {
    if (item?.type !== 'agentMessage') continue;
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!text) continue;
    if (item.phase === 'final_answer') finals.push(text);
    else fallback.push(text);
  }
  const chosen = finals.length ? finals : fallback;
  return chosen.join('\n').trim();
}

export function stableTurnKey(turn, index = 0) {
  if (turn?.id != null && String(turn.id).trim()) {
    return `id:${String(turn.id).trim()}`;
  }
  const u = normalizePrompt(userTextFromTurn(turn)).slice(0, 160);
  const a = normalizePrompt(assistantTextFromTurn(turn)).slice(0, 120);
  if (u || a) {
    return `h:${crypto.createHash('sha1').update(`${u}|${a}`).digest('hex').slice(0, 16)}`;
  }
  return `idx:${index}`;
}

export function sliceTurnsAfterWatermark(turns = [], watermark = null, targetDate = '', { ignoreWatermark = false } = {}) {
  const list = Array.isArray(turns) ? turns : [];
  if (ignoreWatermark || !watermark || !list.length) return list;
  const baselineKey = watermark.committedDate === targetDate
    ? (watermark.prevKey || '')
    : (watermark.committedKey || '');
  if (!baselineKey) return list;
  let lastIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (stableTurnKey(list[i], i) === baselineKey) {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx === -1) return list;
  return list.slice(lastIdx + 1);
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

function isRejectedFingerprint(text, rejectedFingerprints) {
  if (!rejectedFingerprints) return false;
  const fp = evidenceFingerprint(text);
  if (!fp) return false;
  if (rejectedFingerprints instanceof Set) return rejectedFingerprints.has(fp);
  return Boolean(rejectedFingerprints[fp]);
}

export function collectCandidateTurnPairs(sessionSnapshots = [], {
  bots = [],
  rejectedFingerprints = null,
  maxPairs = MAX_CANDIDATE_PAIRS,
} = {}) {
  const pairs = [];
  const seenKey = new Set();

  for (const { session, turns = [] } of sessionSnapshots) {
    const sessionName = session?.name || 'unknown';
    const provider = session?.agent?.kind || 'unknown';
    const matchedBot = matchBotForSession(session, bots);
    let prevAssistant = '';
    let previousFailed = false;

    for (let i = 0; i < turns.length; i += 1) {
      const turn = turns[i];
      const rawText = userTextFromTurn(turn);
      const text = stripAttachmentBoilerplate(rawText);
      const failed = Boolean(turn?.error || ['failed', 'errored', 'interrupted'].includes(turn?.status));
      const norm = normalizePrompt(text);

      if (
        text
        && norm.length >= 6
        && !isAutomatedOrPastedPrompt(text)
        && !isTrivialPrompt(text)
        && !(SKILL_INVOCATION_RE.test(text) && !STRONG_CORRECTION_RE.test(text))
        && !isRejectedFingerprint(text, rejectedFingerprints)
      ) {
        const dedupeKey = `${sessionName}:${norm.slice(0, 80)}`;
        if (!seenKey.has(dedupeKey)) {
          seenKey.add(dedupeKey);
          pairs.push({
            id: `T${pairs.length + 1}`,
            threadKey: `${provider}:${session?.agent?.id || sessionName}`,
            session: sessionName,
            provider,
            botId: matchedBot?.id || null,
            botName: matchedBot?.name || null,
            userText: clip(text, 360),
            prevAssistantSummary: clip(prevAssistant, 240),
            previousFailed,
          });
        }
      }

      const curAssistant = assistantTextFromTurn(turn);
      if (curAssistant) prevAssistant = curAssistant;
      previousFailed = failed;
    }
  }

  // Prioritize Bot sessions first, then keep most recent turns up to maxPairs.
  if (pairs.length <= maxPairs) return pairs;
  const botPairs = pairs.filter((p) => p.botId);
  const otherPairs = pairs.filter((p) => !p.botId);
  const chosen = [
    ...botPairs.slice(-Math.min(botPairs.length, Math.ceil(maxPairs / 2))),
    ...otherPairs.slice(-Math.max(0, maxPairs - Math.min(botPairs.length, Math.ceil(maxPairs / 2)))),
  ].slice(0, maxPairs);
  return chosen.map((p, idx) => ({ ...p, id: `T${idx + 1}` }));
}

function extractExistingSoulRules(content, maxChars = 460) {
  const raw = String(content || '').replace(/```/gu, "'''").trim();
  if (!raw) return '';
  const evoMatch = raw.match(/##\s*(?:进化规则|Evolution Rules)[^\n]*\n([\s\S]*)$/iu);
  if (evoMatch && evoMatch[1].trim()) {
    const evoLines = evoMatch[1].trim().split('\n').map((l) => l.trim()).filter(Boolean);
    const tailRules = evoLines.slice(-12).join('\n');
    if (tailRules.length >= maxChars) return tailRules.slice(-maxChars).trim();
    const head = clip(raw.slice(0, Math.max(0, evoMatch.index)), Math.max(80, maxChars - tailRules.length - 16));
    return head ? `${head}\n[已沉淀进化规则]\n${tailRules}` : tailRules;
  }
  return raw.length <= maxChars ? raw : `${raw.slice(0, maxChars - 1).trim()}…`;
}

export function buildSemanticReflectPrompt(candidatePairs = [], { bots = [], existingRulesExcerpt = '' } = {}) {
  const botList = (Array.isArray(bots) ? bots : []).map((b) => ({
    id: b.id,
    name: b.name,
    session: b.target?.session || '',
  }));
  const payload = candidatePairs.map((p) => ({
    id: p.id,
    session: p.session,
    botName: p.botName,
    provider: p.provider,
    userText: p.userText,
    ...(p.prevAssistantSummary ? { prevAssistantSummary: p.prevAssistantSummary } : {}),
    ...(p.previousFailed ? { previousFailed: true } : {}),
  }));
  const safeExcerpt = String(existingRulesExcerpt || '').replace(/```/gu, "'''").trim();
  const existingBlock = safeExcerpt ? `\`\`\`text\n${safeExcerpt}\n\`\`\`` : '';
  return [
    '你是 Codeck 夜间跨会话语义复盘（reflect）审阅器。你的职责是从今日新增的用户交互片段中，严格筛选出真正值得长期沉淀的规则、纠偏、工作流标准或系统性缺陷，并过滤所有一次性噪音。',
    '',
    '## 严格筛选门槛（宁缺毋滥，单次最多保留 3 条高信号项）',
    '1. **保留（keep=true）** 仅限：若不沉淀，未来 Agent 仍会反复犯错、违反老板明确偏好、或漏掉系统性测试/边界约束的**长期可复用教训**（宁可输出 0–3 条高信号，绝不凑数）。',
    '2. **直接跳过（keep=false, route="skip"）**：一次性需求/功能点、一次性实验指令、一次性取消某工具、纯原理/数值追问、例行 review/状态询问/临时调试反馈（如“好像还是不行”）、系统自动模板、交接摘要，以及**下方“已有规则/记忆摘要”中已覆盖的内容**。',
    '3. **结构化约束优先（Structural-First）**：先问“能否写成自动化单测 / lint / 校验脚本 / 状态守卫”——凡能程序化防呆的工程缺陷或回归，一律将 `route` 标为 `"structural"`，绝不塞进 `memory/taste.md` 凑文字墙。',
    '4. **精准路由**：',
    '   - `bot_soul`：命中具体工作台 Bot 的职责/汇报/派工规则（优先匹配下方已注册 Bot 列表）；',
    '   - `structural`：应沉淀为自动化测试、lint 或代码守卫的工程缺陷/不变量；',
    '   - `skill`：应更新某个具体 `SKILL.md` 的方法论或流程步骤；',
    '   - `memory`：跨会话通用的个人偏好或长期研究准则（仅在无法结构化防呆时使用）。',
    '5. **提炼成可执行中文规则**：每条 `keep=true` 必须将口语原话提炼为 1 句清晰、无歧义、可直接写入 SOUL.md 或测试清单的中文可执行规则（`distilled_rule`，<=160字），严禁原样粘贴凌乱对话。',
    '',
    `## 已注册工作台 Bot\n${JSON.stringify(botList)}`,
    ...(existingBlock ? ['', '## 已有规则/记忆摘要（已覆盖条目直接跳过，禁止重复提案）', existingBlock] : []),
    '',
    `## 今日新增待审片段（共 ${payload.length} 条）\n${JSON.stringify(payload, null, 2)}`,
    '',
    '请严格只输出如下一个 ```json 代码块（必须覆盖输入中每条 id，或至少包含所有 keep=true 的条目）：',
    '```json',
    '{',
    '  "items": [',
    '    {',
    '      "id": "T1",',
    '      "keep": true,',
    '      "route": "bot_soul | structural | skill | memory | skip",',
    '      "target": "bots/<botId>/SOUL.md 或 test/<name>.test.js 或 skills/<name>/SKILL.md 或 memory/<topic>.md",',
    '      "distilled_rule": "1句可直接执行的中文沉淀规则（keep=false时留空字符串）",',
    '      "reason": "不超过25字的判定依据"',
    '    }',
    '  ]',
    '}',
    '```',
  ].join('\n');
}

export function buildMeditatePrompt({ souls = [], recentProposals = [] } = {}) {
  const sections = [];
  for (const s of souls) {
    sections.push(`=== BOT: ${s.botName} (id=${s.botId}) ===\n${String(s.content || '').trim()}`);
  }
  const propSummary = recentProposals.map((p) => ({
    date: p.date,
    id: p.id,
    status: p.status,
    kind: p.kind,
    route: p.route || null,
    botName: p.botName || null,
    target: p.target,
    rule: clip(p.ruleCandidate || p.suggestion || p.evidence, 180),
  }));
  sections.push(`=== RECENT 14-DAY PROPOSALS (${propSummary.length}) ===\n${JSON.stringify(propSummary, null, 2)}`);
  const snapshot = sections.join('\n\n').slice(0, MAX_MEDITATE_SNAPSHOT_CHARS);
  return [
    '你是 Codeck 周期精炼审阅器（meditate），负责审计所有工作台 Bot 的 SOUL.md 与近 14 天复盘提案，消除冗余、漂移与过时规则，并识别可下沉为自动化测试/守卫的结构化约束。',
    '',
    '## 质量标尺',
    '- 一条规则配得上留在 SOUL.md 必须满足：高信号（不写 Agent 必错）、高频率或高影响；其余一律精简、去重或下沉为代码检查。',
    '- 你只输出只读审计报告，**严禁假设已修改文件**。',
    '',
    '## 审计快照',
    snapshot,
    '',
    '请严格只输出一个 ```json 代码块：',
    '```json',
    '{',
    '  "summary": "2-3句中文高管总结（指出本次最值得清理的冗余/冲突/可自动化守卫点）",',
    '  "soulFindings": [',
    '    {',
    '      "botId": "Bot ID",',
    '      "botName": "Bot 名称",',
    '      "type": "redundancy | contradiction | stale | structural_opportunity | verbosity",',
    '      "finding": "具体问题（引用原文条款）",',
    '      "suggestedAction": "建议操作（合并/删除/改写/下沉为测试或linter）"',
    '    }',
    '  ],',
    '  "proposalAudits": [',
    '    {',
    '      "date": "YYYY-MM-DD",',
    '      "proposalId": "P1",',
    '      "action": "keep_for_approval | drop_duplicate | drop_stale | flag_contradiction | promote_to_structural",',
    '      "reason": "不超过30字的判定依据"',
    '    }',
    '  ]',
    '}',
    '```',
  ].join('\n');
}

export function extractSessionSignals(sessionSnapshots = [], {
  maxProposals = 8,
  maxGenericProposals = 3,
  bots = [],
  date = '',
  rejectedFingerprints = null,
} = {}) {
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
      if (text && !isAutomatedOrPastedPrompt(text) && !isTrivialPrompt(text) && !isRejectedFingerprint(text, rejectedFingerprints)) {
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
              route: matchedBot ? 'bot_soul' : 'memory',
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
    const ev = `重复出现 ${hit.count} 次：「${hit.sample}」`;
    if (isRejectedFingerprint(ev, rejectedFingerprints) || isRejectedFingerprint(hit.sample, rejectedFingerprints)) continue;
    const proposal = {
      kind: 'repeated_ask',
      route: matchedBot ? 'bot_soul' : 'memory',
      target: matchedBot ? `bots/${matchedBot.id}/SOUL.md` : 'memory/me.md 或 memory/facts.md',
      ...(matchedBot ? { botId: matchedBot.id, botName: matchedBot.name, ruleCandidate: hit.sample } : {}),
      evidenceSample: hit.sample,
      sessions: hitSessions,
      provider: 'multi',
      evidence: ev,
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
    const ev = `「${hit.label}」类流程出现 ${hit.count} 次（示例：${hit.samples[0]}）`;
    if (isRejectedFingerprint(ev, rejectedFingerprints)) continue;
    genericProposals.push({
      kind: 'skill_candidate',
      route: 'skill',
      target: 'skills/<workflow>/SKILL.md',
      sessions: [...hit.sessions],
      provider: 'multi',
      evidence: ev,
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

function mapSemanticItemsToProposals(parsedItems = [], candidatePairs = [], {
  bots = [],
  date = '',
  maxProposals = 3,
  maxGenericProposals = 2,
  rejectedFingerprints = null,
} = {}) {
  const pairById = new Map(candidatePairs.map((p) => [p.id, p]));
  const botById = new Map((bots || []).map((b) => [b.id, b]));
  const botByName = new Map((bots || []).map((b) => [String(b.name || '').toLowerCase(), b]));
  const botProposals = [];
  const genericProposals = [];
  const seenRules = new Set();

  for (const raw of (Array.isArray(parsedItems) ? parsedItems : [])) {
    if (!raw || raw.keep !== true) continue;
    const pair = pairById.get(String(raw.id || '').trim());
    if (!pair) continue;
    const route = ['bot_soul', 'structural', 'skill', 'memory'].includes(raw.route) ? raw.route : 'memory';
    const distilled = clip(raw.distilled_rule || raw.rule || '', 200);
    if (!distilled) continue;
    if (isRejectedFingerprint(distilled, rejectedFingerprints) || isRejectedFingerprint(pair.userText, rejectedFingerprints)) {
      continue;
    }
    const ruleKey = normalizePrompt(distilled).slice(0, 80);
    if (seenRules.has(ruleKey)) continue;
    seenRules.add(ruleKey);

    let matchedBot = pair.botId ? botById.get(pair.botId) || null : null;
    if (!matchedBot && route === 'bot_soul') {
      const targetStr = String(raw.target || '');
      const idMatch = targetStr.match(/^bots\/([^/]+)\/SOUL\.md$/i);
      if (idMatch) {
        matchedBot = botById.get(idMatch[1]) || botByName.get(idMatch[1].toLowerCase()) || null;
      }
    }

    const reason = clip(raw.reason || '', 120);
    const cleanTarget = clip(raw.target || '', 120);

    if (route === 'bot_soul' && matchedBot) {
      botProposals.push({
        kind: 'correction',
        route: 'bot_soul',
        target: `bots/${matchedBot.id}/SOUL.md`,
        botId: matchedBot.id,
        botName: matchedBot.name,
        ruleCandidate: distilled,
        sessions: [pair.session],
        provider: pair.provider,
        evidence: pair.userText,
        suggestion: reason ? `${distilled}（依据：${reason}）` : distilled,
        status: 'pending',
      });
    } else if (route === 'structural') {
      genericProposals.push({
        kind: 'structural_guardrail',
        route: 'structural',
        target: cleanTarget && cleanTarget !== 'none' ? cleanTarget : 'test/regression-guard',
        ruleCandidate: distilled,
        sessions: [pair.session],
        provider: pair.provider,
        evidence: pair.userText,
        suggestion: `[结构化防回归约束] ${distilled}${reason ? `（${reason}）` : ''}`,
        status: 'pending',
      });
    } else if (route === 'skill') {
      genericProposals.push({
        kind: 'skill_candidate',
        route: 'skill',
        target: cleanTarget && cleanTarget !== 'none' ? cleanTarget : 'skills/<workflow>/SKILL.md',
        ruleCandidate: distilled,
        sessions: [pair.session],
        provider: pair.provider,
        evidence: pair.userText,
        suggestion: reason ? `${distilled}（依据：${reason}）` : distilled,
        status: 'pending',
      });
    } else {
      genericProposals.push({
        kind: 'correction',
        route: 'memory',
        target: cleanTarget && cleanTarget !== 'none' ? cleanTarget : 'memory/principles.md',
        ruleCandidate: distilled,
        sessions: [pair.session],
        provider: pair.provider,
        evidence: pair.userText,
        suggestion: reason ? `${distilled}（依据：${reason}）` : distilled,
        status: 'pending',
      });
    }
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
  const meta = report.reflectMeta || null;
  const modeLine = meta
    ? (meta.mode === 'semantic'
      ? `- 提取模式：**语义复盘（${meta.realizedProvider || meta.requestedProvider || 'default'}${meta.model ? `/${meta.model}` : ''}，候选 ${meta.candidatePairs ?? 0} 条）**`
      : `- 提取模式：规则启发式${meta.fallbackUsed ? `（**语义复盘失败已显式回退**：${meta.requestedProvider || 'unknown'} → ${meta.error || '未知错误'}）` : ''}`)
    : null;
  const lines = [
    `# 夜间跨会话复盘提案（${report.date}）`,
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 扫描会话数：${report.scannedSessions}`,
    ...(modeLine ? [modeLine] : []),
    `- 提案总数：${report.proposals.length}`,
    '- 执行模式：**仅生成草稿提案，绝不自动修改正式 Skill / Memory 文件**',
    '',
  ];
  if (!report.proposals.length) {
    lines.push('今日未检测到需要沉淀的新纠偏或重复流程信号。');
    return `${lines.join('\n')}\n`;
  }
  const labels = {
    correction: '用户纠偏 / 规则沉淀',
    structural_guardrail: '结构化防回归约束候选（优先单测 / Lint / 守卫）',
    repeated_ask: '重复交代的背景与要求',
    skill_candidate: '高频流程与 Skill 改进候选',
  };
  for (const kind of ['correction', 'structural_guardrail', 'repeated_ask', 'skill_candidate']) {
    const group = report.proposals.filter((item) => item.kind === kind);
    if (!group.length) continue;
    lines.push(`## ${labels[kind]}`, '');
    for (const item of group) {
      const box = item.status === 'approved' ? '[x] Approved' : item.status === 'rejected' ? '[-] Rejected' : '[ ] Pending';
      lines.push(
        `### ${item.id} · ${box}`,
        `- **建议落点**：\`${item.target}\`${item.route ? `（路由：\`${item.route}\`）` : ''}`,
        ...(item.botName ? [`- **目标 Bot**：${item.botName}（\`${item.botId}\`）`] : []),
        `- **来源会话**：${item.sessions.join(', ')}`,
        ...(item.ruleCandidate ? [`- **提炼规则**：${item.ruleCandidate}`] : []),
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

export function renderMeditateMarkdown(report) {
  const lines = [
    `# 周期精炼审计报告（Meditate · ${report.date}）`,
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 执行引擎：${report.realizedProvider || report.requestedProvider || 'unknown'}${report.model ? `/${report.model}` : ''}`,
    `- 审计范围：${report.scannedBots} 个 Bot SOUL.md · 近 14 天 ${report.scannedProposals} 条复盘提案`,
    `- 可执行发现：${report.actionableCount} 条（仅输出只读审计草案，绝不自动改写 SOUL.md）`,
    '',
    '## 高管总结',
    report.summary || '本次审计未发现需要紧急调整的规则漂移。',
    '',
  ];
  if (report.soulFindings?.length) {
    lines.push('## Bot SOUL.md 审计发现', '');
    for (const f of report.soulFindings) {
      lines.push(`- **[${f.botName || f.botId} · ${f.type}]** ${f.finding} → 建议：${f.suggestedAction}`);
    }
    lines.push('');
  }
  if (report.proposalAudits?.length) {
    lines.push('## 近 14 天复盘提案去重与路由审计', '');
    for (const a of report.proposalAudits) {
      lines.push(`- **[${a.date}/${a.proposalId} → ${a.action}]** ${a.reason}`);
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

export function createNightlyReviewStore({
  directory,
  proposedDir = path.join(directory, 'proposed'),
  listSessions,
  openThread,
  workstation = null,
  botSoulStore = null,
  workstationInbox = null,
  reflectRunner = null,
  reflectProvider = process.env.CODECK_REVIEW_PROVIDER || 'agy',
  reflectModel = process.env.CODECK_REVIEW_MODEL || '',
  reflectFallbackProviders = [],
  reflectTimeoutMs = 90_000,
  meditateTimeoutMs = 120_000,
  now = () => new Date(),
} = {}) {
  const rootDir = path.resolve(directory);
  const draftDir = path.resolve(proposedDir);
  const meditateDir = path.join(rootDir, 'meditate');
  const statePath = path.join(rootDir, '_state.json');
  const activeRuns = new Map();
  const activeMeditates = new Map();
  let stateQueue = Promise.resolve();

  const jsonPath = (date) => {
    if (!DATE_RE.test(date || '')) throw Object.assign(new Error('日期格式需为 YYYY-MM-DD'), { status: 400 });
    return path.join(rootDir, `${date}.json`);
  };
  const mdPath = (date) => path.join(draftDir, `${date}.md`);
  const meditateJsonPath = (date) => {
    if (!DATE_RE.test(date || '')) throw Object.assign(new Error('日期格式需为 YYYY-MM-DD'), { status: 400 });
    return path.join(meditateDir, `${date}.json`);
  };
  const meditateMdPath = (date) => path.join(draftDir, `meditate-${date}.md`);

  function withStateLock(fn) {
    const next = stateQueue.catch(() => {}).then(fn);
    stateQueue = next.then(() => {}, () => {});
    return next;
  }

  async function bootstrapRejectedFromHistory() {
    const seeded = {};
    try {
      const files = (await fs.readdir(rootDir))
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/u.test(f))
        .sort()
        .slice(-14);
      for (const file of files) {
        try {
          const rep = JSON.parse(await fs.readFile(path.join(rootDir, file), 'utf8'));
          for (const p of (rep?.proposals || [])) {
            if (p?.status !== 'rejected') continue;
            for (const text of [p.evidence, p.ruleCandidate]) {
              const fp = evidenceFingerprint(text);
              if (fp) seeded[fp] = { at: p.decidedAt || rep.generatedAt || now().toISOString(), date: rep.date, snippet: clip(text, 80) };
            }
          }
        } catch {}
      }
    } catch {}
    return pruneRejectedFingerprints(seeded, now().getTime());
  }

  async function readState() {
    try {
      const raw = JSON.parse(await fs.readFile(statePath, 'utf8'));
      return {
        schemaVersion: 1,
        watermarks: raw?.watermarks && typeof raw.watermarks === 'object' ? raw.watermarks : {},
        rejectedFingerprints: raw?.rejectedFingerprints && typeof raw.rejectedFingerprints === 'object' ? raw.rejectedFingerprints : {},
        lastMeditateDate: typeof raw?.lastMeditateDate === 'string' ? raw.lastMeditateDate : null,
      };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        const rejectedFingerprints = await bootstrapRejectedFromHistory();
        return { schemaVersion: 1, watermarks: {}, rejectedFingerprints, lastMeditateDate: null };
      }
      throw error;
    }
  }

  function pruneRejectedFingerprints(map, nowMs) {
    const entries = Object.entries(map || {}).filter(([, meta]) => {
      const ts = Date.parse(meta?.at || '');
      return !Number.isFinite(ts) || (nowMs - ts) <= REJECTED_TTL_MS;
    });
    entries.sort((a, b) => String(b[1]?.at || '').localeCompare(String(a[1]?.at || '')));
    return Object.fromEntries(entries.slice(0, MAX_REJECTED_FINGERPRINTS));
  }

  async function mutateState(mutator) {
    return withStateLock(async () => {
      const state = await readState();
      const updated = (await mutator(state)) || state;
      updated.rejectedFingerprints = pruneRejectedFingerprints(updated.rejectedFingerprints, now().getTime());
      await atomicWrite(statePath, JSON.stringify(updated, null, 2));
      return updated;
    });
  }

  async function recordRejectedItems(date, items = []) {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return;
    const at = now().toISOString();
    await mutateState((state) => {
      for (const item of list) {
        for (const text of [item?.evidence, item?.ruleCandidate, item?.evidenceSample]) {
          const fp = evidenceFingerprint(text);
          if (!fp) continue;
          state.rejectedFingerprints[fp] = { at, date, snippet: clip(text, 80) };
        }
      }
      return state;
    });
  }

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
          ...(report.reflectMeta ? { extractionMode: report.reflectMeta.mode } : {}),
        });
      } catch {}
    }
    return items.sort((a, b) => b.date.localeCompare(a.date));
  }

  async function runReflectWithProviders({ prompt, requestedProvider, model, timeoutMs, validateParsed = null }) {
    const primary = String(requestedProvider || reflectProvider || 'agy').trim();
    const fallbacks = Array.isArray(reflectFallbackProviders)
      ? reflectFallbackProviders.filter((p) => p && p !== primary)
      : [];
    const chain = [primary, ...fallbacks];
    let lastError = null;
    const attemptErrors = [];
    for (let i = 0; i < chain.length; i += 1) {
      const prov = chain[i];
      try {
        const res = await reflectRunner({
          role: 'lead',
          provider: prov,
          model: i === 0 ? (model || reflectModel || '') : '',
          prompt,
          timeoutMs,
        });
        const output = typeof res === 'string' ? res : String(res?.output || '');
        const parsed = extractStructuredJson(output);
        if (!parsed) throw new Error(`${prov} 返回内容未包含合法 JSON 结构`);
        if (typeof validateParsed === 'function') {
          const validationError = validateParsed(parsed);
          if (validationError) throw new Error(`${prov} 返回结构无效：${validationError}`);
        }
        return {
          parsed,
          requestedProvider: primary,
          realizedProvider: res?.realizedProvider || prov,
          model: res?.model || (i === 0 ? (model || reflectModel || null) : null),
          fallbackUsed: i > 0,
          attemptErrors,
        };
      } catch (error) {
        lastError = error;
        attemptErrors.push({ provider: prov, error: String(error?.message || error || '执行失败').slice(0, 200) });
      }
    }
    const err = lastError || new Error('语义复盘执行失败');
    err.attemptErrors = attemptErrors;
    throw err;
  }

  async function run({
    date,
    force = false,
    turnLimit = 20,
    mode = 'auto',
    provider = '',
    model = '',
    ignoreWatermark = false,
  } = {}) {
    const current = now();
    const targetDate = date || localDateKey(current);
    jsonPath(targetDate); // Validate date format upfront before coalescing or scanning sessions.
    if (!['auto', 'semantic', 'heuristic'].includes(mode)) {
      throw Object.assign(new Error('复盘模式仅支持 auto / semantic / heuristic'), { status: 400 });
    }
    if (mode === 'semantic' && typeof reflectRunner !== 'function') {
      throw Object.assign(new Error('当前实例未配置语义复盘执行器（reflectRunner）'), { status: 400 });
    }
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
      const state = await readState();
      const sessions = (await listSessions?.()) || [];
      const snapshots = [];
      const newWatermarks = {};

      for (const session of sessions) {
        if (!session?.agent?.kind || !session?.agent?.id) continue;
        try {
          const opened = await openThread(session.agent.kind, session.agent.id, { readOnly: true, turnLimit });
          const allTurns = Array.isArray(opened?.thread?.turns) ? opened.thread.turns : [];
          const threadKey = `${session.agent.kind}:${session.agent.id}`;
          const deltaTurns = sliceTurnsAfterWatermark(allTurns, state.watermarks[threadKey], targetDate, { ignoreWatermark });
          snapshots.push({ session, turns: deltaTurns });
          if (allTurns.length) {
            newWatermarks[threadKey] = stableTurnKey(allTurns[allTurns.length - 1], allTurns.length - 1);
          }
        } catch {}
      }

      const bots = typeof workstation?.listBots === 'function' ? workstation.listBots() : [];
      const useSemantic = mode === 'semantic' || (mode === 'auto' && typeof reflectRunner === 'function');
      let proposals = [];
      let reflectMeta = {
        mode: 'heuristic',
        requestedProvider: null,
        realizedProvider: null,
        model: null,
        candidatePairs: 0,
        fallbackUsed: false,
        error: null,
      };

      let truncatedThreads = new Set();
      if (useSemantic) {
        const requestedProv = String(provider || reflectProvider || 'agy').trim();
        const allCandidatePairs = collectCandidateTurnPairs(snapshots, {
          bots,
          rejectedFingerprints: state.rejectedFingerprints,
          maxPairs: 1000,
        });
        const candidatePairs = allCandidatePairs.length > MAX_CANDIDATE_PAIRS
          ? collectCandidateTurnPairs(snapshots, {
            bots,
            rejectedFingerprints: state.rejectedFingerprints,
            maxPairs: MAX_CANDIDATE_PAIRS,
          })
          : allCandidatePairs;
        if (allCandidatePairs.length > candidatePairs.length) {
          const keptCounts = new Map();
          for (const p of candidatePairs) keptCounts.set(p.threadKey, (keptCounts.get(p.threadKey) || 0) + 1);
          const totalCounts = new Map();
          for (const p of allCandidatePairs) totalCounts.set(p.threadKey, (totalCounts.get(p.threadKey) || 0) + 1);
          for (const [tk, tot] of totalCounts.entries()) {
            if ((keptCounts.get(tk) || 0) < tot) truncatedThreads.add(tk);
          }
        }
        if (!candidatePairs.length) {
          proposals = [];
          reflectMeta = {
            mode: 'semantic',
            requestedProvider: requestedProv,
            realizedProvider: null,
            model: model || reflectModel || null,
            candidatePairs: 0,
            skippedReason: 'no_new_candidates',
            fallbackUsed: false,
            error: null,
          };
        } else {
          try {
            const activeSessionNames = new Set(candidatePairs.map((p) => String(p.session || '').toLowerCase()).filter(Boolean));
            const activeBotNames = new Set(candidatePairs.map((p) => String(p.botName || '').toLowerCase()).filter(Boolean));
            const prioritizedBots = [...bots].sort((a, b) => {
              const aHit = activeSessionNames.has(String(a.target?.session || '').toLowerCase()) || activeBotNames.has(String(a.name || '').toLowerCase()) ? 1 : 0;
              const bHit = activeSessionNames.has(String(b.target?.session || '').toLowerCase()) || activeBotNames.has(String(b.name || '').toLowerCase()) ? 1 : 0;
              return bHit - aHit;
            });
            const existingParts = [];
            let excerptLen = 0;
            if (botSoulStore) {
              for (const b of prioritizedBots.slice(0, 6)) {
                try {
                  const r = await botSoulStore.read(b.id);
                  const snippet = extractExistingSoulRules(r?.content, 440);
                  if (!snippet) continue;
                  const block = `[Bot ${String(b.name || b.id).replace(/[\r\n`]/gu, ' ')}]\n${snippet}`;
                  if (excerptLen + block.length + 2 > 2800 && existingParts.length > 0) break;
                  existingParts.push(block);
                  excerptLen += block.length + 2;
                } catch {}
              }
            }
            const existingRulesExcerpt = existingParts.join('\n\n');
            const prompt = buildSemanticReflectPrompt(candidatePairs, { bots, existingRulesExcerpt });
            const res = await runReflectWithProviders({
              prompt,
              requestedProvider: requestedProv,
              model: model || reflectModel || '',
              timeoutMs: reflectTimeoutMs,
              validateParsed: (parsed) => (Array.isArray(parsed?.items) ? '' : '缺少 items 数组'),
            });
            const items = res.parsed.items;
            proposals = mapSemanticItemsToProposals(items, candidatePairs, {
              bots,
              date: targetDate,
              rejectedFingerprints: state.rejectedFingerprints,
            });
            reflectMeta = {
              mode: 'semantic',
              requestedProvider: res.requestedProvider,
              realizedProvider: res.realizedProvider,
              model: res.model,
              candidatePairs: candidatePairs.length,
              keptCount: proposals.length,
              fallbackUsed: res.fallbackUsed,
              attemptErrors: res.attemptErrors || [],
              error: res.fallbackUsed && res.attemptErrors?.length ? res.attemptErrors[0].error : null,
            };
          } catch (error) {
            if (mode === 'semantic') {
              throw Object.assign(new Error(`语义复盘失败（${requestedProv}）：${error.message}`), { status: 502 });
            }
            // Explicit non-silent fallback for auto mode: record requestedProvider & error visibly in report.
            proposals = extractSessionSignals(snapshots, {
              bots,
              date: targetDate,
              rejectedFingerprints: state.rejectedFingerprints,
            });
            reflectMeta = {
              mode: 'heuristic',
              requestedProvider: requestedProv,
              realizedProvider: null,
              model: model || reflectModel || null,
              candidatePairs: candidatePairs.length,
              fallbackUsed: true,
              attemptErrors: Array.isArray(error?.attemptErrors) ? error.attemptErrors : [],
              error: String(error?.message || error || '语义复盘执行失败').slice(0, 240),
            };
          }
        }
      } else {
        proposals = extractSessionSignals(snapshots, {
          bots,
          date: targetDate,
          rejectedFingerprints: state.rejectedFingerprints,
        });
      }

      const report = {
        date: targetDate,
        generatedAt: current.toISOString(),
        scannedSessions: snapshots.length,
        markdownPath: mdPath(targetDate),
        reflectMeta,
        proposals,
      };
      const saved = await withDateLock(targetDate, () => saveReport(report));

      // Advance per-thread watermarks atomically — never regress on backfills, ignoreWatermark, or truncated threads!
      if (!ignoreWatermark && Object.keys(newWatermarks).length) {
        const updatedAt = current.toISOString();
        await mutateState((st) => {
          for (const [threadKey, latestKey] of Object.entries(newWatermarks)) {
            if (truncatedThreads.has(threadKey)) continue;
            const prev = st.watermarks[threadKey] || null;
            if (prev?.committedDate && targetDate < prev.committedDate) continue;
            if (!prev) {
              st.watermarks[threadKey] = { committedKey: latestKey, committedDate: targetDate, prevKey: '', prevDate: '', updatedAt };
            } else if (prev.committedDate === targetDate) {
              st.watermarks[threadKey] = { ...prev, committedKey: latestKey, updatedAt };
            } else {
              st.watermarks[threadKey] = {
                committedKey: latestKey,
                committedDate: targetDate,
                prevKey: prev.committedKey || '',
                prevDate: prev.committedDate || '',
                updatedAt,
              };
            }
          }
          return st;
        });
      }

      return saved;
    };
    const entry = { force: Boolean(force), promise: null };
    entry.promise = execute().finally(() => {
      if (activeRuns.get(targetDate) === entry) activeRuns.delete(targetDate);
    });
    activeRuns.set(targetDate, entry);
    return entry.promise;
  }

  async function getMeditate(date) {
    try {
      return JSON.parse(await fs.readFile(meditateJsonPath(date), 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function listMeditates() {
    let files;
    try { files = await fs.readdir(meditateDir); }
    catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
    const out = [];
    for (const file of files) {
      if (!/^\d{4}-\d{2}-\d{2}\.json$/u.test(file)) continue;
      try {
        const r = JSON.parse(await fs.readFile(path.join(meditateDir, file), 'utf8'));
        out.push({
          date: r.date,
          generatedAt: r.generatedAt,
          scannedBots: r.scannedBots,
          scannedProposals: r.scannedProposals,
          actionableCount: r.actionableCount,
          realizedProvider: r.realizedProvider,
          markdownPath: r.markdownPath,
        });
      } catch {}
    }
    return out.sort((a, b) => b.date.localeCompare(a.date));
  }

  async function meditate({ date, force = false, provider = '', model = '', notifyInbox = true } = {}) {
    const current = now();
    const targetDate = date || localDateKey(current);
    meditateJsonPath(targetDate);
    if (typeof reflectRunner !== 'function') {
      throw Object.assign(new Error('当前实例未配置语义精炼执行器（reflectRunner）'), { status: 400 });
    }
    const existingActive = activeMeditates.get(targetDate);
    if (existingActive && (!force || existingActive.force)) return existingActive.promise;

    const execute = async () => {
      if (existingActive) await existingActive.promise.catch(() => {});
      if (!force) {
        const existing = await getMeditate(targetDate);
        if (existing) return existing;
      }

      const bots = typeof workstation?.listBots === 'function' ? workstation.listBots() : [];
      const souls = [];
      if (botSoulStore) {
        for (const bot of bots) {
          try {
            const read = await botSoulStore.read(bot.id);
            souls.push({ botId: bot.id, botName: bot.name, content: read.content || '' });
          } catch {}
        }
      }

      const recentReports = (await list()).slice(0, 14);
      const recentProposals = [];
      for (const entry of recentReports) {
        const rep = await get(entry.date);
        for (const p of (rep?.proposals || [])) {
          if (p.status === 'rejected') continue;
          recentProposals.push({ date: entry.date, ...p });
        }
      }

      const prompt = buildMeditatePrompt({ souls, recentProposals });
      const requestedProv = String(provider || reflectProvider || 'agy').trim();
      const res = await runReflectWithProviders({
        prompt,
        requestedProvider: requestedProv,
        model: model || reflectModel || '',
        timeoutMs: meditateTimeoutMs,
      });

      const soulFindings = Array.isArray(res.parsed?.soulFindings)
        ? res.parsed.soulFindings.slice(0, 20).map((f) => ({
          botId: String(f?.botId || ''),
          botName: String(f?.botName || ''),
          type: String(f?.type || 'redundancy'),
          finding: clip(f?.finding || '', 300),
          suggestedAction: clip(f?.suggestedAction || '', 240),
        }))
        : [];
      const proposalAudits = Array.isArray(res.parsed?.proposalAudits)
        ? res.parsed.proposalAudits.slice(0, 40).map((a) => ({
          date: String(a?.date || ''),
          proposalId: String(a?.proposalId || ''),
          action: String(a?.action || 'keep_for_approval'),
          reason: clip(a?.reason || '', 200),
        }))
        : [];
      const actionableProposals = proposalAudits.filter((a) => a.action !== 'keep_for_approval').length;
      const actionableCount = soulFindings.length + actionableProposals;

      const report = {
        date: targetDate,
        generatedAt: current.toISOString(),
        requestedProvider: res.requestedProvider,
        realizedProvider: res.realizedProvider,
        model: res.model,
        fallbackUsed: res.fallbackUsed,
        attemptErrors: res.attemptErrors || [],
        error: res.fallbackUsed && res.attemptErrors?.length ? res.attemptErrors[0].error : null,
        scannedBots: souls.length,
        scannedProposals: recentProposals.length,
        actionableCount,
        summary: clip(res.parsed?.summary || '', 500),
        soulFindings,
        proposalAudits,
        markdownPath: meditateMdPath(targetDate),
        inboxProposalId: null,
      };

      // Early-exit Inbox gate: only interrupt owner when >= 3 actionable items found.
      const inbox = typeof workstationInbox === 'function' ? workstationInbox() : workstationInbox;
      if (notifyInbox && inbox && actionableCount >= 3) {
        try {
          const created = await inbox.createProposal({
            kind: 'finding',
            source: 'meditate_audit',
            title: `周期精炼审计（${targetDate}）· 发现 ${actionableCount} 处可清理/下沉项`,
            summary: report.summary || `发现 ${soulFindings.length} 条 SOUL.md 漂移与 ${actionableProposals} 条提案可合并/下沉。`,
            evidence: `只读审计报告：${report.markdownPath}（CLI 查看：codeck inbox review meditate --show ${targetDate}）`,
            dispatchMode: 'none',
            dedupeKey: `meditate:${targetDate}`,
          });
          report.inboxProposalId = created?.proposal?.id || created?.id || null;
        } catch {}
      }

      await atomicWrite(meditateJsonPath(targetDate), JSON.stringify(report, null, 2));
      await atomicWrite(meditateMdPath(targetDate), renderMeditateMarkdown(report));
      await mutateState((st) => {
        st.lastMeditateDate = targetDate;
        return st;
      });
      return report;
    };

    const entry = { force: Boolean(force), promise: null };
    entry.promise = execute().finally(() => {
      if (activeMeditates.get(targetDate) === entry) activeMeditates.delete(targetDate);
    });
    activeMeditates.set(targetDate, entry);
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
    let rejectedItem = null;
    const saved = await withDateLock(date, async () => {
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
      if (status === 'rejected') rejectedItem = item;
      return saveReport(report);
    });
    if (rejectedItem) await recordRejectedItems(date, [rejectedItem]);
    return saved;
  }

  async function decideAll(date, status) {
    if (!['approved', 'rejected'].includes(status)) {
      throw Object.assign(new Error('批量审批状态仅支持 approved / rejected'), { status: 400 });
    }
    let rejectedItems = [];
    const res = await withDateLock(date, async () => {
      const report = await get(date);
      if (!report) return { date, updated: 0 };
      let updated = 0;
      const decidedAt = now().toISOString();
      for (const item of report.proposals || []) {
        if (item.status !== 'pending') continue;
        item.status = status;
        item.decidedAt = decidedAt;
        updated += 1;
        if (status === 'rejected') rejectedItems.push(item);
      }
      if (updated > 0) await saveReport(report);
      return { date, updated };
    });
    if (rejectedItems.length) await recordRejectedItems(date, rejectedItems);
    return res;
  }

  function startSchedule({
    hour = 23,
    minute = 0,
    meditateWeekday = 0, // Sunday
    meditateMinute = 15,
    enableWeeklyMeditate = true,
    intervalMs = 15 * 60_000,
    onError = (error) => console.error('Nightly review:', error.message),
  } = {}) {
    const tick = async () => {
      const current = now();
      if (current.getHours() < hour || (current.getHours() === hour && current.getMinutes() < minute)) return;
      const today = localDateKey(current);
      await run({ date: today, force: false });
      if (
        enableWeeklyMeditate
        && typeof reflectRunner === 'function'
        && current.getDay() === meditateWeekday
        && (current.getHours() > hour || current.getMinutes() >= meditateMinute)
      ) {
        const st = await readState();
        const lastMs = st.lastMeditateDate ? Date.parse(`${st.lastMeditateDate}T00:00:00Z`) : 0;
        const daysSince = lastMs ? (current.getTime() - lastMs) / 86_400_000 : 999;
        if (daysSince >= 6) {
          await meditate({ date: today, force: false });
        }
      }
    };
    const timer = setInterval(() => { tick().catch((error) => onError?.(error)); }, intervalMs);
    timer.unref?.();
    return {
      tick,
      stop() { clearInterval(timer); },
    };
  }

  return {
    run,
    list,
    get,
    decide,
    decideAll,
    meditate,
    getMeditate,
    listMeditates,
    readState,
    startSchedule,
  };
}
