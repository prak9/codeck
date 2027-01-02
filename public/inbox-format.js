/**
 * Pure formatting & structuring helpers for Codeck Inbox messages.
 * Transforms raw proposals, interactions, nightly reviews, and evidence strings
 * into clean, scannable display models without mutating stored data.
 */

const OUTCOME_BADGES = {
  HARD_BLOCKER: { label: '硬阻塞', tone: 'danger', priority: 0 },
  MAJOR_DISCONFIRMATION: { label: '重大反证', tone: 'danger', priority: 0 },
  CRITIC_DISAGREE: { label: '互审分歧', tone: 'warn', priority: 1 },
  SURVIVES: { label: '通过验证', tone: 'success', priority: 2 },
  DIES: { label: '已证伪', tone: 'neutral', priority: 3 },
};

const SIGNAL_TYPE_BADGES = {
  异常失败: { label: '异常失败', tone: 'danger', priority: 0 },
  关键风险: { label: '关键风险', tone: 'danger', priority: 0 },
  关键阻塞: { label: '关键阻塞', tone: 'warn', priority: 1 },
  突破进展: { label: '突破进展', tone: 'success', priority: 2 },
  显式信号: { label: '关键信号', tone: 'accent', priority: 1 },
};

const SOURCE_META = {
  daily_report: { label: '每日简报', tone: 'info', category: 'digest' },
  quant_weekly_reflection: { label: '周度复盘', tone: 'info', category: 'digest' },
  quant_researcher: { label: '量化研究', tone: 'accent', category: 'alert' },
  invest_lead: { label: '投研主管', tone: 'accent', category: 'alert' },
  invest_monitor: { label: '投研监控', tone: 'accent', category: 'alert' },
  session_signal: { label: '会话信号', tone: 'accent', category: 'alert' },
  nightly_review: { label: '夜间复盘', tone: 'neutral', category: 'nightly' },
  mission_api: { label: '自主任务', tone: 'accent', category: 'alert' },
  manual: { label: '手动提议', tone: 'neutral', category: 'decision' },
};

const SECTION_LABELS = new Map([
  ['结论', '核心结论'],
  ['核心摘要', '核心摘要'],
  ['会话分析结论', '分析结论'],
  ['触发信号', '触发信号'],
  ['假设', '验证假设'],
  ['异构 Critic', '异构盲审'],
]);

function isCodeckInternalHost(hostname, origin = '') {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/gu, '');
  if (!host) return false;
  if (typeof globalThis.location?.origin === 'string' && origin && origin === globalThis.location.origin) {
    return true;
  }
  if (host === 'localhost' || host === '::1') return true;
  if (/\.(?:local|lan|internal|home\.arpa)$/u.test(host)) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/u.test(host)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/u.test(host)) return true;
  if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/u.test(host)) return true;
  return false;
}

export function safeInboxUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    // Keep Codeck report/blackboard links relative to the current browser origin so
    // external port-forwarding / reverse-proxy access never breaks on a LAN IP host.
    const isCodeckPath = /^\/(?:pages|blackboards)\/[a-zA-Z0-9._-]+(?:\/|$)/u.test(parsed.pathname);
    const isCodeckSourcePage = /^\/pages\/source-[a-f0-9]{16,}(?:\/|$)/u.test(parsed.pathname);
    if (isCodeckPath && (isCodeckSourcePage || isCodeckInternalHost(parsed.hostname, parsed.origin))) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return parsed.href;
  } catch {
    return '';
  }
}

export function normalizeUrlKey(raw) {
  const safe = safeInboxUrl(raw);
  if (!safe) return '';
  try {
    const parsed = new URL(safe, 'https://codeck.local');
    return parsed.pathname.startsWith('/pages/') ? parsed.pathname : parsed.href;
  } catch {
    return safe;
  }
}

export function trimCleanTitle(text, maxLen = 54) {
  const clean = String(text || '').replace(/\s+/gu, ' ').trim();
  if (!clean) return '未命名消息';
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen);
  // Prefer stopping at natural Chinese/ASCII sentence or clause boundary when available.
  const punctIdx = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('；'),
    slice.lastIndexOf('？'),
    slice.lastIndexOf('！'),
    slice.lastIndexOf('——'),
    slice.lastIndexOf('，'),
    slice.lastIndexOf('：'),
  );
  if (punctIdx >= Math.floor(maxLen * 0.34)) {
    return slice.slice(0, punctIdx).replace(/[，：；、\s-]+$/u, '') + '…';
  }
  return slice.replace(/[，：；、\s-]+$/u, '') + '…';
}

export function parseProposalDisplay(proposal = {}) {
  const rawTitle = String(proposal.title || '').trim();
  const source = String(proposal.source || '').trim();
  const sourceInfo = SOURCE_META[source] || null;
  const sourceSession = typeof proposal.dispatchConfig?.sourceSession === 'string'
    ? proposal.dispatchConfig.sourceSession.trim()
    : '';
  const isFinding = proposal.kind === 'finding';

  let title = rawTitle;
  let severity = null;
  let rankBadge = '';
  let dateTag = '';
  let sessionBadge = sourceSession;

  // 1. Extract leading [HARD_BLOCKER] / [MAJOR_DISCONFIRMATION] / [TOP 1] tags.
  const outcomeMatch = title.match(/^\[([A-Z_]+)\]\s*(.+)$/u);
  if (outcomeMatch && OUTCOME_BADGES[outcomeMatch[1]]) {
    severity = OUTCOME_BADGES[outcomeMatch[1]];
    title = outcomeMatch[2].trim();
  } else {
    const topMatch = title.match(/^\[(TOP\s*\d+)\]\s*(.+)$/iu);
    if (topMatch) {
      rankBadge = topMatch[1].toUpperCase().replace(/\s+/g, ' ');
      title = topMatch[2].trim();
    }
  }

  // 2. Parse session_signal structured titles:
  //    "2026-12-26 · quant-lead · 突破进展：正文..." or "quant-lead · 突破进展：正文..."
  const signalMatch = title.match(/^(?:(\d{4}-\d{2}-\d{2})\s*·\s*)?([^\s·]+)\s*·\s*([^：:]+)[：:]\s*(.+)$/u);
  if (signalMatch && SIGNAL_TYPE_BADGES[signalMatch[3].trim()]) {
    if (signalMatch[1]) dateTag = signalMatch[1].slice(5);
    if (!sessionBadge) sessionBadge = signalMatch[2].trim();
    severity = SIGNAL_TYPE_BADGES[signalMatch[3].trim()];
    title = signalMatch[4].trim();
  } else {
    // Strip leading "2026-12-25 · " date prefix if present on invest_monitor titles.
    const datePrefix = title.match(/^(\d{4}-\d{2}-\d{2})\s*·\s*(.+)$/u);
    if (datePrefix) {
      dateTag = datePrefix[1].slice(5);
      title = datePrefix[2].trim();
    }
  }

  // 3. Clean noisy conversational lead-in prefixes left over from raw turn headlines.
  title = title
    .replace(/^(?:直接)?结论[：:]\s*/u, '')
    .replace(/^【(?:突破性进展|关键信号|重大突破|重大风险|关键告警)】\s*/u, '')
    .trim();

  if (source === 'session_signal' && title.length > 52) {
    title = trimCleanTitle(title, 52);
  } else if (!title) {
    title = rawTitle || '未命名消息';
  }

  const badges = [];
  if (severity) {
    badges.push({ label: severity.label, tone: severity.tone });
  }
  if (rankBadge) {
    badges.push({ label: rankBadge, tone: 'warn' });
  }

  const primaryTypeLabel = sourceInfo
    ? sourceInfo.label
    : (isFinding ? '发现' : '待批准任务');
  const primaryTypeTone = sourceInfo
    ? sourceInfo.tone
    : (isFinding ? 'info' : 'accent');

  // Avoid repeating identical label (e.g. if severity already explains the source signal).
  if (!severity || source !== 'session_signal') {
    badges.push({ label: primaryTypeLabel, tone: severity ? 'neutral' : primaryTypeTone });
  }

  if (sessionBadge) {
    badges.push({ label: sessionBadge, tone: 'session' });
  }

  // Determine overall card accent tone (drives left indicator stripe).
  let cardTone = 'neutral';
  if (severity?.tone === 'danger') cardTone = 'danger';
  else if (severity?.tone === 'warn') cardTone = 'warn';
  else if (proposal.status === 'failed') cardTone = 'danger';
  else if (proposal.dispatchMode && proposal.dispatchMode !== 'none') cardTone = 'accent';
  else if (severity?.tone === 'success') cardTone = 'success';
  else if (source === 'invest_monitor') cardTone = 'accent';
  else if (source === 'daily_report' || source === 'quant_weekly_reflection') cardTone = 'info';

  // Determine category for Inbox filter pills.
  let category = 'decision';
  if (proposal.dispatchMode && proposal.dispatchMode !== 'none') {
    category = 'decision';
  } else if (source === 'daily_report' || source === 'quant_weekly_reflection') {
    category = 'digest';
  } else if (severity?.tone === 'danger' || severity?.tone === 'warn' || source === 'session_signal' || source === 'quant_researcher' || source === 'invest_monitor') {
    category = 'alert';
  } else if (isFinding) {
    category = 'digest';
  }

  return {
    title,
    rawTitle,
    badges,
    cardTone,
    category,
    dateTag,
    sessionBadge,
    sourceLabel: sourceInfo?.label || (source && source !== 'manual' ? source : ''),
  };
}

/**
 * Splits dense inline numbered clauses such as:
 *   "说明：(1) 第一条...；(2) 第二条...；(3) 第三条..."
 * or
 *   "1）问题一？2）问题二？"
 * into readable markdown bullet / ordered list lines.
 */
export function expandInlineNumberedList(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';

  // Case A: Inline Chinese numbered questions: "1）...？2）..."
  if (/1[）)]/.test(raw) && /2[）)]/.test(raw) && !raw.includes('\n')) {
    const parts = raw.split(/(?<=[？?。；;!\s])(?=\d+[）)])/u).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      return parts.map((part) => {
        const m = part.match(/^(\d+)[）)]\s*(.+)$/u);
        return m ? `${m[1]}. ${m[2].trim()}` : part;
      }).join('\n');
    }
  }

  // Case B: Inline parenthesized enumerations: "...：(1) ...；(2) ...；(3) ..."
  const lines = raw.split('\n');
  const expanded = lines.map((line) => {
    if (!/\(1\)/.test(line) || !/\(2\)/.test(line)) return line;
    const firstIdx = line.indexOf('(1)');
    const lead = line.slice(0, firstIdx).replace(/[：:\s]+$/u, '').trim();
    const tail = line.slice(firstIdx);
    const items = tail
      .split(/(?=\(\d+\)\s*)/u)
      .map((seg) => seg.replace(/^[;；\s]+|[;；\s]+$/gu, '').trim())
      .filter(Boolean)
      .map((seg) => {
        const m = seg.match(/^\((\d+)\)\s*(.+)$/u);
        return m ? `${m[1]}. ${m[2].replace(/[;；]\s*$/u, '').trim()}` : seg;
      });
    if (items.length < 2) return line;
    return [lead ? `${lead}：` : '', ...items].filter(Boolean).join('\n');
  });

  return expanded.join('\n');
}

/**
 * Parses a proposal summary into:
 *   - telemetry: compact muted metadata pills lifted out of body headers (e.g. "信号分 57", "内部互审 0 轮")
 *   - sections: ordered list of { label, markdown } blocks ready for rich rendering
 *   - charCount / lineCount / shouldCollapse: folding hints for long messages
 */
export function parseMessageSummary(rawSummary) {
  const text = String(rawSummary || '').replace(/\r\n/g, '\n').trim();
  if (!text) {
    return { telemetry: [], sections: [], charCount: 0, lineCount: 0, shouldCollapse: false };
  }

  const telemetry = [];
  const sections = [];
  let current = { label: '', lines: [] };

  const flush = () => {
    const body = current.lines.join('\n').trim();
    if (body) {
      sections.push({
        label: current.label,
        markdown: expandInlineNumberedList(body),
      });
    }
    current = { label: '', lines: [] };
  };

  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();

    // Lift internal mission status telemetry header out of prose.
    const missionHeader = trimmed.match(/^【终态】\s*([A-Z_]+)(?:（([^）]+)）)?$/u);
    if (missionHeader) {
      const detail = (missionHeader[2] || '').trim();
      if (detail) telemetry.push(detail);
      continue;
    }

    // Lift session_signal telemetry header out of prose.
    const signalHeader = trimmed.match(/^【信号判定】\s*(.+)$/u);
    if (signalHeader) {
      const scoreMatch = signalHeader[1].match(/前置信号分\s*(\d+)/u);
      if (scoreMatch) telemetry.push(`信号分 ${scoreMatch[1]}`);
      else telemetry.push(signalHeader[1].trim());
      continue;
    }

    // Recognize labeled blocks: "【结论】正文..." or standalone "【核心摘要】"
    const blockMatch = trimmed.match(/^【([^】]{1,16})】\s*(.*)$/u);
    if (blockMatch && SECTION_LABELS.has(blockMatch[1])) {
      flush();
      const mapped = SECTION_LABELS.get(blockMatch[1]);
      // Don't show a redundant eyebrow when it's just the single default summary block.
      current.label = mapped === '核心摘要' ? '' : mapped;
      if (blockMatch[2].trim()) current.lines.push(blockMatch[2].trim());
      continue;
    }

    current.lines.push(rawLine);
  }
  flush();

  // For invest_monitor cards, put "分析结论" ahead of "触发信号" when both exist so the verdict is read first.
  if (sections.length === 2 && sections[0].label === '触发信号' && sections[1].label === '分析结论') {
    sections.reverse();
  }

  // If only one section exists and its label is generic "核心结论", keep it clean without a redundant label.
  if (sections.length === 1 && sections[0].label === '核心结论') {
    sections[0].label = '';
  }

  const combinedText = sections.map((s) => s.markdown).join('\n');
  const charCount = combinedText.length;
  const lineCount = combinedText.split('\n').filter((l) => l.trim()).length;
  const shouldCollapse = charCount > 320 || lineCount > 6;

  return {
    telemetry,
    sections,
    charCount,
    lineCount,
    shouldCollapse,
  };
}

function labelForEvidenceUrl(rawLabel, url) {
  const cleanLabel = String(rawLabel || '').replace(/[（(][^）)]*[）)]/gu, '').replace(/[：:\s]+$/u, '').trim();
  if (/\.pdf(?:[?#]|$)/i.test(url)) return '完整 PDF';
  if (url.startsWith('/pages/') || /\/pages\/[a-zA-Z0-9_-]+/.test(url)) {
    return cleanLabel && cleanLabel.length <= 10 ? cleanLabel : '完整报告页';
  }
  if (cleanLabel && cleanLabel.length <= 12) return cleanLabel;
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return `原文 · ${host}`;
  } catch {
    return '打开链接';
  }
}

/**
 * Extracts clickable link chips and clean remaining notes from raw evidence text,
 * deduplicating against the card's primary action URL.
 */
export function parseEvidenceLinks(rawEvidence, primaryUrl = '', sourceSession = '') {
  const raw = String(rawEvidence || '').trim();
  if (!raw) return { links: [], notes: [] };

  const primaryKey = normalizeUrlKey(primaryUrl);
  const seenUrlKeys = new Set(primaryKey ? [primaryKey] : []);
  const links = [];
  const notes = [];

  const segments = raw.split(/\s*[·|]\s*/u).map((s) => s.trim()).filter(Boolean);
  for (const seg of segments) {
    const urlMatch = seg.match(/(https?:\/\/[^\s]+|\/pages\/[a-zA-Z0-9_-]+)/u);
    if (urlMatch) {
      const candidateUrl = safeInboxUrl(urlMatch[1].replace(/[)）,，。;；]+$/u, ''));
      if (candidateUrl) {
        const key = normalizeUrlKey(candidateUrl);
        if (!seenUrlKeys.has(key)) {
          seenUrlKeys.add(key);
          const prefix = seg.slice(0, urlMatch.index).trim();
          links.push({
            label: labelForEvidenceUrl(prefix, candidateUrl),
            url: candidateUrl,
          });
        }
        continue;
      }
    }

    // Shorten verbose absolute home paths in notes (e.g. /home/x/py/journal/... -> ~/py/journal/...)
    const compact = seg.replace(/\/home\/[^/\s]+\//g, '~/');
    // Skip noisy boilerplate tags or duplicate session labels already shown as pills.
    if (compact === '自动信号监控') continue;
    if (sourceSession && compact === `会话 ${sourceSession}`) continue;
    notes.push(compact);
  }

  return { links, notes };
}

/**
 * Formats a nightly review target/title for clean human scanning.
 */
function compactNightlyTargetLabel(target = '') {
  const shortTarget = String(target || '').replace(/^bots\/[a-f0-9-]+\//i, '').trim();
  if (!shortTarget) return '';
  if (/^SOUL\.md$/i.test(shortTarget)) return 'SOUL.md';
  if (/memory\/taste\.md/i.test(shortTarget)) return 'taste.md';
  if (/memory\/me\.md/i.test(shortTarget)) return 'me.md';
  if (/skills\/.*SKILL\.md/i.test(shortTarget)) return 'SKILL.md';
  return shortTarget;
}

function summarizeNightlyEvidence(evidence = '') {
  const cleaned = String(evidence || '')
    .replace(/\n*附件（已上传到服务器[\s\S]*$/u, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return '';
  const repeatMatch = /^重复出现\s*(\d+)\s*次：[「"']?(.+?)[」"']?$/u.exec(cleaned);
  if (repeatMatch) {
    return trimCleanTitle(`重复 ${repeatMatch[1]} 次：${repeatMatch[2]}`, 44);
  }
  const workflowMatch = /^[「"']([^」"']+)[」"']类流程出现\s*(\d+)\s*次/u.exec(cleaned);
  if (workflowMatch) {
    return trimCleanTitle(`「${workflowMatch[1]}」类流程（${workflowMatch[2]} 次）`, 44);
  }
  return trimCleanTitle(cleaned, 46);
}

export function formatNightlyDisplay(item = {}) {
  const hasSoulDiff = Boolean(item.soulDiff && item.botId);
  const shortTarget = String(item.target || '').replace(/^bots\/[a-f0-9-]+\//i, '').trim();
  const targetLabel = compactNightlyTargetLabel(item.target);
  const sessions = Array.isArray(item.sessions) ? item.sessions.filter(Boolean) : [];
  const evidence = String(item.evidence || '').trim();
  const snippet = summarizeNightlyEvidence(evidence);
  let title;
  if (snippet) {
    const scope = item.botName || (sessions.length === 1 ? sessions[0] : '');
    title = scope ? `${scope} · ${snippet}` : snippet;
  } else {
    title = item.botName
      ? `${item.botName} · ${shortTarget || 'SOUL.md'}`
      : (shortTarget || item.target || '复盘建议');
  }
  return {
    title,
    targetLabel,
    id: item.id || '',
    date: item.date || '',
    hasSoulDiff,
    sessions,
    evidence,
    suggestion: String(item.suggestion || '').trim(),
  };
}

/**
 * Stable identifier for a single pending Inbox item shared between sidebar preview and detail view.
 */
export function inboxItemKey(kind, item = {}) {
  if (kind === 'interaction') {
    const key = String(item?.key || '').trim();
    if (key) return `interaction:${key}`;
    const fallback = [item?.target?.session, item?.target?.threadId, item?.label, item?.title, item?.text]
      .filter(Boolean)
      .join(':');
    return `interaction:${fallback || 'unknown'}`;
  }
  if (kind === 'approval') return `approval:${String(item?.id || '').trim()}`;
  if (kind === 'proposal') return `proposal:${String(item?.id || '').trim()}`;
  if (kind === 'nightly') return `nightly:${String(item?.date || '').trim()}:${String(item?.id || '').trim()}`;
  return `${String(kind || 'item')}:${String(item?.id || item?.key || '')}`;
}
