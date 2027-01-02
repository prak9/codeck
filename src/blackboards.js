import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { extractLocalImageRefs, renderMarkdownDocument } from './page-markdown.js';
import { COUNCIL_PROVIDER_IDS, getProviderAdapter, isCouncilProvider } from './provider-registry.js';
import { buildSiteFrameBridgeScript, renderBlackboardIndexHtml, renderBlackboardSiteHtml } from './blackboard-site.js';
import { extractFeedbackReplyFromThread } from './page-feedback-tracker.js';
import { execWithTimeout } from './spawn-exec.js';

const defaultReportCss = await fs.readFile(new URL('./page-report.css', import.meta.url), 'utf8');

const VALID_BB_ID = /^bb-[a-z0-9][a-z0-9-]{0,60}$/i;
const VALID_NOTE_ID = /^note-[a-z0-9-]+$/i;
const MAX_BLACKBOARDS = 60;
const MAX_NOTES_PER_BB = 300;
const MAX_NOTE_CHARS = 12_000;
const MAX_TREE_FILES = 600;
const MAX_TREE_DEPTH = 6;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_INLINE_IMAGES = 20;
const MAX_TABLE_ROWS = 300;
const DEFAULT_REVIEW_TIMEOUT_MS = 240_000;

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build',
  'coverage', '.next', '.nuxt', '.cache', 'vendor', 'target', '.idea', '.vscode',
]);

const SENSITIVE_DIR_NAMES = new Set([
  'secrets', 'secret', 'credentials', 'credential',
  '.ssh', '.aws', '.docker', '.kube', '.gnupg', '.config', '.codeck',
]);

const BLACKBOARD_META_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

const CONSTITUTION_FILES = new Set([
  'AGENTS.md', 'CLAUDE.md', 'RESEARCH.md', 'ARCHITECTURE.md', 'README.md',
]);

const DEFAULT_DISCOVERY_CANDIDATES = Object.freeze([
  'AGENTS.md', 'CLAUDE.md', 'RESEARCH.md', 'ARCHITECTURE.md', 'README.md',
  'docs', 'spec', 'specs', 'arch', 'adr', 'adrs', 'idea', 'ops', 'journal', 'plans', '.plan',
]);

export const CANONICAL_SECTIONS = Object.freeze([
  Object.freeze({ key: 'core', label: 'core · 宪章', description: '项目愿景、全局规范与不可逾越的红线', order: 0 }),
  Object.freeze({ key: 'arch', label: 'arch · 架构', description: '系统现在长什么样（分层、模块边界与数据流）', order: 1 }),
  Object.freeze({ key: 'adr', label: 'adr · 决策', description: '重大技术选型与为什么这样选（含淘汰方案）', order: 2 }),
  Object.freeze({ key: 'spec', label: 'spec · 规格', description: '要做什么、接口契约与验收边界', order: 3 }),
  Object.freeze({ key: 'idea', label: 'idea · 研究', description: '探索构想、可行性推演与方案原型', order: 4 }),
  Object.freeze({ key: 'ops', label: 'ops · 运维', description: 'CLI 手册、部署排障与值守指南', order: 5 }),
  Object.freeze({ key: 'journal', label: 'journal · 账本', description: '实验记录、评测台账与阶段性日志', order: 6 }),
]);

const CANONICAL_SECTION_MAP = new Map(CANONICAL_SECTIONS.map((s) => [s.key, s]));

const SECTION_ALIASES = Object.freeze({
  core: 'core', constitution: 'core', charter: 'core',
  arch: 'arch', architecture: 'arch',
  adr: 'adr', adrs: 'adr', decision: 'adr', decisions: 'adr',
  spec: 'spec', specs: 'spec', plan: 'spec', plans: 'spec',
  idea: 'idea', ideas: 'idea', research: 'idea', rfc: 'idea',
  ops: 'ops', op: 'ops', runbook: 'ops', guide: 'ops', cli: 'ops',
  journal: 'journal', journals: 'journal', log: 'journal', logs: 'journal',
});

export function normalizeSectionKey(raw, { strict = false } = {}) {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '');
  if (!cleaned) {
    if (strict) throw bbError(400, `无效栏目（支持：${CANONICAL_SECTIONS.map((s) => s.key).join(', ')}）`);
    return '';
  }
  const canonical = SECTION_ALIASES[cleaned] || '';
  if (!canonical && strict) {
    throw bbError(400, `无效栏目：${raw}（支持：${CANONICAL_SECTIONS.map((s) => s.key).join(', ')}）`);
  }
  return canonical;
}

const READABLE_EXTS = new Set([
  '.md', '.markdown', '.txt', '.tsv', '.csv', '.json', '.yaml', '.yml', '.toml',
]);

const SENSITIVE_NAME_PATTERNS = [
  /^\.env(?:\..+)?$/iu,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/iu,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/iu,
  /^\.(?:npmrc|netrc|pypirc|htpasswd|pgpass)$/iu,
  /^(?:client|auth|credentials?|secrets?)\.json$/iu,
  /^(?:secrets?|credentials?|passwords?|passwd|tokens?|api[_-]?keys?|private[_-]?keys?)\.(?:md|markdown)$/iu,
  /(?:^|[._-])(?:secret|secrets|credential|credentials|private[_-]?key|api[_-]?key|token|tokens|password|passwd)(?=[._-]|$).*\.(?:json|ya?ml|toml|txt|env|ini|conf|csv|tsv)$/iu,
];

function isBlockedDirSegment(segment) {
  if (!segment) return false;
  const lower = segment.toLowerCase();
  if (IGNORED_DIRS.has(segment) || IGNORED_DIRS.has(lower)) return true;
  if (SENSITIVE_DIR_NAMES.has(lower)) return true;
  if (segment.startsWith('.') && segment !== '.plan') return true;
  return false;
}

export function isSensitiveFilePath(relOrName) {
  const raw = String(relOrName || '').trim();
  const base = path.basename(raw).trim();
  if (!base) return true;
  if (SENSITIVE_NAME_PATTERNS.some((re) => re.test(base))) return true;
  if (base.startsWith('.')) return true;
  if (!path.isAbsolute(raw)) {
    const segments = raw.replaceAll('\\', '/').split('/').filter(Boolean);
    for (const seg of segments.slice(0, -1)) {
      if (isBlockedDirSegment(seg)) return true;
    }
  }
  return false;
}

function safeCodeFence(raw) {
  let longest = 2;
  for (const match of String(raw || '').matchAll(/`+/gu)) {
    if (match[0].length > longest) longest = match[0].length;
  }
  return '`'.repeat(longest + 1);
}

export function parseFrontmatter(raw) {
  const text = String(raw || '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u);
  if (!match) return { meta: {}, body: text };
  const block = match[1];
  const body = text.slice(match[0].length);
  const meta = {};
  const lines = block.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const kv = line.match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)$/u);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const rawVal = kv[2].trim();
    const unquote = (s) => s.replace(/^["']|["']$/gu, '').trim();
    if (key === 'title' && rawVal) meta.title = unquote(rawVal).slice(0, 120);
    else if ((key === 'weight' || key === 'order') && /^-?\d+(?:\.\d+)?$/u.test(rawVal)) meta.weight = Number(rawVal);
    else if (key === 'section' && rawVal) {
      const sec = normalizeSectionKey(unquote(rawVal));
      if (sec) meta.section = sec;
    }
    else if (key === 'status' && rawVal) meta.status = unquote(rawVal).slice(0, 32);
    else if (key === 'date' && rawVal) meta.date = unquote(rawVal).slice(0, 32);
    else if ((key === 'summary' || key === 'description') && rawVal) meta.summary = unquote(rawVal).slice(0, 200);
    else if (key === 'tags') {
      if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
        meta.tags = rawVal.slice(1, -1).split(',').map((t) => unquote(t)).filter(Boolean).slice(0, 8);
      } else if (rawVal) {
        meta.tags = rawVal.split(',').map((t) => unquote(t)).filter(Boolean).slice(0, 8);
      } else {
        const list = [];
        while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) {
          i += 1;
          const item = unquote(lines[i].replace(/^\s*-\s+/, '').trim());
          if (item) list.push(item);
        }
        if (list.length) meta.tags = list.slice(0, 8);
      }
    }
  }
  return { meta, body };
}

const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

function bbError(status, message) {
  return Object.assign(new Error(message), { status });
}

function slugify(raw, fallback = 'project') {
  const clean = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40);
  return clean || fallback;
}

function isContained(parentReal, childReal) {
  const rel = path.relative(parentReal, childReal);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function toPosixRel(relPath) {
  return String(relPath || '').split(path.sep).join('/');
}

function sanitizeRelPath(relPath) {
  const raw = String(relPath || '').trim().replace(/^\/+/u, '');
  if (!raw || raw.includes('\0')) throw bbError(400, '文档相对路径无效');
  const norm = path.posix.normalize(raw.replace(/\\/gu, '/'));
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || path.isAbsolute(norm)) {
    throw bbError(400, '文档路径禁止越界目录穿越');
  }
  return norm;
}

function normalizeDocPaths(docPaths) {
  if (!Array.isArray(docPaths)) return [];
  const seen = new Set();
  const out = [];
  for (const item of docPaths) {
    const trimmed = String(item || '').trim().replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
    if (!trimmed) continue;
    if (trimmed === '.') {
      if (!seen.has('.')) {
        seen.add('.');
        out.push('.');
      }
      continue;
    }
    const clean = sanitizeRelPath(trimmed);
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function normalizeSectionMap(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw bbError(400, 'sectionMap 必须是 { 相对路径或前缀: 栏目 } 对象');
  }
  const entries = Object.entries(raw);
  if (entries.length > 100) throw bbError(400, 'sectionMap 最多配置 100 条映射规则');
  const out = {};
  for (const [rawKey, rawVal] of entries) {
    const trimmed = String(rawKey || '').trim().replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
    if (!trimmed) continue;
    const cleanPath = sanitizeRelPath(trimmed);
    const secKey = normalizeSectionKey(rawVal, { strict: true });
    out[cleanPath] = secKey;
  }
  return out;
}

function resolveFileSection(relPath, mdMeta, sectionMap, isConstitution) {
  // Layer 1: Frontmatter `section:` has highest precedence (explicit per-doc intent).
  const fmKey = normalizeSectionKey(mdMeta?.section);
  if (fmKey) {
    const meta = CANONICAL_SECTION_MAP.get(fmKey);
    return { section: meta.key, sectionLabel: meta.label, sectionDesc: meta.description, sectionOrder: meta.order };
  }

  // Layer 2: Blackboard config `sectionMap` (longest exact-path or directory-prefix match, zero repo mutation).
  if (sectionMap && typeof sectionMap === 'object') {
    let bestKey = '';
    let bestLen = -1;
    for (const [pattern, targetSec] of Object.entries(sectionMap)) {
      if (relPath === pattern || relPath.startsWith(`${pattern}/`)) {
        if (pattern.length > bestLen) {
          const sec = normalizeSectionKey(targetSec);
          if (sec) {
            bestKey = sec;
            bestLen = pattern.length;
          }
        }
      }
    }
    if (bestKey) {
      const meta = CANONICAL_SECTION_MAP.get(bestKey);
      return { section: meta.key, sectionLabel: meta.label, sectionDesc: meta.description, sectionOrder: meta.order };
    }
  }

  // Layer 3: Automatic convention detection (root constitution + standard 6-section / Hugo directories).
  if (isConstitution) {
    const meta = CANONICAL_SECTION_MAP.get('core');
    return { section: meta.key, sectionLabel: meta.label, sectionDesc: meta.description, sectionOrder: meta.order };
  }

  const segs = String(relPath || '').split('/');
  let detected = '';
  if (segs.length >= 4 && (segs[0] === 'spec' || segs[0] === 'docs') && segs[1] === 'content') {
    detected = normalizeSectionKey(segs[2]);
  } else if (segs.length >= 3 && segs[0] === 'content') {
    detected = normalizeSectionKey(segs[1]);
  } else if (segs.length >= 3 && (segs[0] === 'spec' || segs[0] === 'specs' || segs[0] === 'docs')) {
    detected = normalizeSectionKey(segs[1]);
  }
  if (!detected && segs.length >= 2) {
    if (segs[0] === '.plan') detected = 'spec';
    else detected = normalizeSectionKey(segs[0]);
  }

  if (detected) {
    const meta = CANONICAL_SECTION_MAP.get(detected);
    return { section: meta.key, sectionLabel: meta.label, sectionDesc: meta.description, sectionOrder: meta.order };
  }

  const fallbackDir = relPath.includes('/') ? relPath.split('/')[0] : '根目录';
  return { section: '', sectionLabel: fallbackDir, sectionDesc: '', sectionOrder: 999 };
}

async function resolveRootDir(rootPath) {
  const raw = String(rootPath || '').trim();
  if (!raw || !path.isAbsolute(raw)) {
    throw bbError(400, '项目根目录必须为绝对路径');
  }
  let realRoot;
  let stat;
  try {
    realRoot = await fs.realpath(raw);
    stat = await fs.stat(realRoot);
  } catch {
    throw bbError(400, `项目根目录不存在或不可访问：${raw}`);
  }
  if (!stat.isDirectory()) {
    throw bbError(400, `项目根目录不是文件夹：${raw}`);
  }
  return realRoot;
}

async function discoverDefaultDocPaths(realRoot) {
  const found = [];
  for (const candidate of DEFAULT_DISCOVERY_CANDIDATES) {
    try {
      const full = path.join(realRoot, candidate);
      const real = await fs.realpath(full);
      if (!isContained(realRoot, real)) continue;
      await fs.stat(real);
      found.push(candidate);
    } catch {
      // Candidate does not exist in this project.
    }
  }
  return found.length ? found : ['.'];
}

async function extractMarkdownMeta(absPath, fallbackName) {
  let fh;
  try {
    fh = await fs.open(absPath, 'r');
    const buf = Buffer.alloc(3072);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead).toString('utf8');
    const { meta, body } = parseFrontmatter(head);
    let title = meta.title || '';
    if (!title) {
      const h1 = body.match(/^#\s+(.+)$/mu);
      if (h1?.[1]?.trim()) title = h1[1].replace(/[*`#]/gu, '').trim().slice(0, 120);
    }
    return {
      title: title || fallbackName,
      weight: Number.isFinite(meta.weight) ? meta.weight : null,
      section: meta.section || '',
      status: meta.status || '',
      tags: Array.isArray(meta.tags) ? meta.tags : [],
      date: meta.date || '',
      summary: meta.summary || '',
    };
  } catch {
    return { title: fallbackName, weight: null, section: '', status: '', tags: [], date: '', summary: '' };
  } finally {
    await fh?.close().catch(() => {});
  }
}

function parseDelimitedRows(raw, delimiter) {
  const lines = String(raw || '').split(/\r?\n/u).filter((l) => l.length > 0);
  if (delimiter === '\t') {
    return lines.map((line) => line.split('\t'));
  }
  return lines.map((line) => {
    const cells = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        cells.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur);
    return cells;
  });
}

function escapeMdCell(value) {
  return String(value ?? '')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/\|/gu, '\\|')
    .replace(/\r?\n/gu, ' ')
    .trim();
}

function delimitedToMarkdown(raw, relPath, delimiter) {
  const allRows = parseDelimitedRows(raw, delimiter);
  if (!allRows.length) return `# ${path.basename(relPath)}\n\n（空数据表）`;
  const header = allRows[0];
  const bodyRows = allRows.slice(1);
  const shown = bodyRows.slice(0, MAX_TABLE_ROWS);
  const colCount = Math.max(header.length, ...shown.map((r) => r.length), 1);
  const padRow = (row) => Array.from({ length: colCount }, (_, idx) => escapeMdCell(row[idx] ?? ''));
  const lines = [
    `# ${path.basename(relPath)}`,
    '',
    `> 共 **${bodyRows.length}** 条记录 × **${colCount}** 列${bodyRows.length > MAX_TABLE_ROWS ? `（仅展示前 ${MAX_TABLE_ROWS} 行）` : ''} · 路径：\`${relPath}\``,
    '',
    `| ${padRow(header).join(' | ')} |`,
    `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`,
    ...shown.map((r) => `| ${padRow(r).join(' | ')} |`),
  ];
  return lines.join('\n');
}

async function inlineLocalMarkdownImages(markdown, fileAbsPath, realRoot) {
  const refs = extractLocalImageRefs(markdown).slice(0, MAX_INLINE_IMAGES);
  const images = {};
  const fileDir = path.dirname(fileAbsPath);
  for (const ref of refs) {
    const cleanRef = ref.split(/[?#]/)[0];
    const ext = path.extname(cleanRef).toLowerCase();
    const mime = IMAGE_MIME_BY_EXT[ext];
    if (!mime) continue;
    try {
      const candidate = path.resolve(fileDir, cleanRef);
      const realImg = await fs.realpath(candidate);
      if (!isContained(realRoot, realImg)) continue;
      const imgRel = toPosixRel(path.relative(realRoot, realImg));
      if (!imgRel || isSensitiveFilePath(imgRel)) continue;
      const stat = await fs.stat(realImg);
      if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) continue;
      const bytes = await fs.readFile(realImg);
      images[ref] = `data:${mime};base64,${bytes.toString('base64')}`;
    } catch {
      // Ignore unreadable or missing relative image.
    }
  }
  return images;
}

async function defaultExec(cmd, args, { cwd, timeoutMs = DEFAULT_REVIEW_TIMEOUT_MS, env = {} } = {}) {
  const { stdout, stderr } = await execWithTimeout(cmd, args, {
    cwd,
    timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  return { stdout: String(stdout || ''), stderr: String(stderr || '') };
}

export function buildAdversarialReviewPrompt({
  blackboard,
  docPath = '',
  docTitle = '',
  docContent = '',
  constitutionText = '',
  llmsText = '',
  gitDiff = '',
  focus = '',
}) {
  const lines = [
    '你正在担任【冷启动异构对抗审稿人（Cold-Start Adversarial Reviewer）】。',
    '你没有看到作者的聊天推导过程；你的唯一目标是站在挑剔资深架构师的立场，严格对照项目宪法与文档正文，找出隐藏假设、自相矛盾、遗漏边界、过度抽象/熵增风险或不可证伪的空话。',
    '请直接切入要害，不要客套表扬；所有批评必须锚定到具体章节、条款或代码/配置证据。',
    '',
    `项目黑板：${blackboard.name}（根目录：${blackboard.rootPath}）`,
    ...(docPath ? [`待审文档：${docPath}（${docTitle || path.basename(docPath)}）`] : ['待审范围：项目公共黑板总览（llms.txt）']),
    ...(focus ? [`本次重点审查方向：${focus}`] : []),
  ];
  if (constitutionText) {
    lines.push('', '## 项目宪法摘录', constitutionText.slice(0, 4_000));
  }
  if (docContent) {
    lines.push('', `## 待审文档内容（${docPath}）`, docContent.slice(0, 12_000));
  } else if (llmsText) {
    lines.push('', '## 黑板索引（llms.txt）', llmsText.slice(0, 10_000));
  }
  if (gitDiff) {
    lines.push('', '## 当前未提交 Diff 摘录', '```diff', gitDiff.slice(0, 8_000), '```');
  }
  lines.push(
    '',
    '请用简洁 Markdown 输出对抗审查报告，包含：',
    '1. **一句话总体裁决**（通过 / 需修订 / 存在重大风险）',
    '2. **核心缺陷与漏洞（按严重度 P0/P1/P2 排序）**：每条注明位置、根因与最小可执行修正建议',
    '3. **过度设计 / 熵增检查**：指出可以删减或简化的抽象',
    '4. **建议补充的证伪条件 / 测试用例**',
  );
  return lines.join('\n');
}

function matchTerms(haystack, terms, phrase) {
  const lower = String(haystack || '').toLowerCase();
  if (!lower || !terms.length) return null;
  let firstPos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx === -1) return null;
    if (firstPos === -1 || idx < firstPos) firstPos = idx;
  }
  const exactPos = phrase ? lower.indexOf(phrase) : -1;
  return {
    pos: exactPos >= 0 ? exactPos : firstPos,
    exact: exactPos >= 0,
  };
}

function buildTextExcerpt(raw, pos, queryLen) {
  const text = String(raw || '');
  const start = Math.max(0, pos - 90);
  const end = Math.min(text.length, pos + Math.max(queryLen, 20) + 180);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  const line = text.slice(0, pos).split('\n').length;
  return {
    line,
    excerpt: `${prefix}${text.slice(start, end).replace(/\r?\n/gu, ' ').trim()}${suffix}`,
  };
}

function parseSearchQuery(raw) {
  const clean = String(raw || '').trim();
  if (!clean || clean.length > 200) throw bbError(400, '搜索词需要 1–200 字');
  const phrase = clean.toLowerCase();
  const terms = [...new Set(phrase.split(/\s+/u).filter(Boolean))].slice(0, 8);
  return { clean, phrase, terms };
}

export function createBlackboardStore(filePath, {
  reportCss = defaultReportCss,
  now = () => Date.now(),
  execFn = defaultExec,
} = {}) {
  let queue = Promise.resolve();

  function serialized(fn) {
    const next = queue.catch(() => {}).then(fn);
    queue = next;
    return next;
  }

  async function readAll() {
    try {
      const raw = JSON.parse(await fs.readFile(filePath, 'utf8'));
      return Array.isArray(raw?.blackboards) ? raw.blackboards : [];
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }

  async function writeAll(blackboards) {
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const temp = `${filePath}.${crypto.randomUUID()}.tmp`;
    const payload = JSON.stringify({ schemaVersion: 1, blackboards }, null, 2);
    try {
      await fs.writeFile(temp, payload, { mode: 0o600, encoding: 'utf8' });
      await fs.rename(temp, filePath);
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {});
    }
  }

  function summarizeBlackboard(bb) {
    return {
      id: bb.id,
      name: bb.name,
      rootPath: bb.rootPath,
      docPaths: Array.isArray(bb.docPaths) ? bb.docPaths : [],
      sectionMap: bb.sectionMap && typeof bb.sectionMap === 'object' ? bb.sectionMap : {},
      description: bb.description || '',
      noteCount: Array.isArray(bb.notes) ? bb.notes.length : 0,
      createdAt: bb.createdAt,
      updatedAt: bb.updatedAt,
    };
  }

  async function list() {
    const all = await readAll();
    return [...all]
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .map(summarizeBlackboard);
  }

  async function get(id) {
    if (!VALID_BB_ID.test(id || '')) throw bbError(400, '黑板 ID 格式无效');
    const all = await readAll();
    const found = all.find((b) => b.id === id);
    if (!found) throw bbError(404, '项目黑板不存在');
    return found;
  }

  async function findByCwd(cwd) {
    if (!cwd || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
    let realCwd;
    try {
      realCwd = await fs.realpath(cwd);
    } catch {
      realCwd = path.resolve(cwd);
    }
    const all = await readAll();
    let best = null;
    let bestLen = -1;
    for (const bb of all) {
      let realRoot = bb.rootPath;
      try {
        realRoot = await fs.realpath(bb.rootPath);
      } catch {}
      if (isContained(realRoot, realCwd) && realRoot.length > bestLen) {
        best = bb;
        bestLen = realRoot.length;
      }
    }
    return best;
  }

  function create({ id = '', name = '', rootPath, docPaths = null, sectionMap = undefined, description = '' } = {}) {
    return serialized(async () => {
      const realRoot = await resolveRootDir(rootPath);
      const cleanName = String(name || path.basename(realRoot)).replace(/\s+/gu, ' ').trim().slice(0, 80);
      if (!cleanName) throw bbError(400, '黑板名称不能为空');

      const all = await readAll();
      if (all.length >= MAX_BLACKBOARDS) {
        throw bbError(409, `最多挂载 ${MAX_BLACKBOARDS} 个项目黑板`);
      }

      let finalId = String(id || '').trim();
      if (finalId) {
        if (!finalId.startsWith('bb-')) finalId = `bb-${slugify(finalId)}`;
        if (!VALID_BB_ID.test(finalId)) throw bbError(400, '黑板 ID 仅支持 bb- 开头的字母数字与短横线');
        if (all.some((b) => b.id === finalId)) throw bbError(409, `黑板 ID 已存在：${finalId}`);
      } else {
        const base = `bb-${slugify(cleanName, 'proj')}`;
        finalId = base;
        let idx = 2;
        while (all.some((b) => b.id === finalId)) {
          finalId = `${base}-${idx}`;
          idx += 1;
        }
      }

      const normalizedDocs = Array.isArray(docPaths) && docPaths.length
        ? normalizeDocPaths(docPaths)
        : await discoverDefaultDocPaths(realRoot);
      const normalizedSectionMap = normalizeSectionMap(sectionMap);

      const stamp = new Date(now()).toISOString();
      const created = {
        id: finalId,
        name: cleanName,
        rootPath: realRoot,
        docPaths: normalizedDocs,
        sectionMap: normalizedSectionMap,
        description: String(description || '').trim().slice(0, 400),
        notes: [],
        createdAt: stamp,
        updatedAt: stamp,
      };
      all.push(created);
      await writeAll(all);
      return created;
    });
  }

  function update(id, patch = {}) {
    return serialized(async () => {
      if (!VALID_BB_ID.test(id || '')) throw bbError(400, '黑板 ID 格式无效');
      const all = await readAll();
      const idx = all.findIndex((b) => b.id === id);
      if (idx === -1) throw bbError(404, '项目黑板不存在');
      const cur = all[idx];

      const nextRoot = patch.rootPath !== undefined ? await resolveRootDir(patch.rootPath) : cur.rootPath;
      const nextName = patch.name !== undefined
        ? String(patch.name || '').replace(/\s+/gu, ' ').trim().slice(0, 80)
        : cur.name;
      if (!nextName) throw bbError(400, '黑板名称不能为空');

      const nextDocPaths = patch.docPaths !== undefined
        ? (Array.isArray(patch.docPaths) && patch.docPaths.length
          ? normalizeDocPaths(patch.docPaths)
          : await discoverDefaultDocPaths(nextRoot))
        : cur.docPaths;
      const nextSectionMap = patch.sectionMap !== undefined
        ? normalizeSectionMap(patch.sectionMap)
        : (cur.sectionMap && typeof cur.sectionMap === 'object' ? cur.sectionMap : {});

      const updated = {
        ...cur,
        name: nextName,
        rootPath: nextRoot,
        docPaths: nextDocPaths,
        sectionMap: nextSectionMap,
        description: patch.description !== undefined ? String(patch.description || '').trim().slice(0, 400) : cur.description,
        updatedAt: new Date(now()).toISOString(),
      };
      all[idx] = updated;
      await writeAll(all);
      return updated;
    });
  }

  function remove(id) {
    return serialized(async () => {
      if (!VALID_BB_ID.test(id || '')) throw bbError(400, '黑板 ID 格式无效');
      const all = await readAll();
      const next = all.filter((b) => b.id !== id);
      if (next.length === all.length) throw bbError(404, '项目黑板不存在');
      await writeAll(next);
      return { deleted: true, id };
    });
  }

  async function scanFiles(bb) {
    const realRoot = await resolveRootDir(bb.rootPath);
    const roots = Array.isArray(bb.docPaths) && bb.docPaths.length
      ? bb.docPaths
      : await discoverDefaultDocPaths(realRoot);

    const MAX_RAW_PER_DIR = 2500;
    const seen = new Set();
    const notesByDoc = new Map();
    for (const note of (bb.notes || [])) {
      const key = note.docPath || '';
      notesByDoc.set(key, (notesByDoc.get(key) || 0) + 1);
    }

    const directCandidates = [];
    const dirBuckets = [];

    function pushCandidate(bucket, absReal, stat) {
      if (!isContained(realRoot, absReal)) return;
      const rel = toPosixRel(path.relative(realRoot, absReal));
      if (!rel || seen.has(rel)) return;
      if (isSensitiveFilePath(rel)) return;
      const ext = path.extname(rel).toLowerCase();
      if (!READABLE_EXTS.has(ext)) return;
      seen.add(rel);
      bucket.push({ absReal, rel, ext, stat });
    }

    async function walkDir(dirReal, depth, maxDepth, bucket) {
      if (depth > maxDepth || bucket.length >= MAX_RAW_PER_DIR) return;
      let entries;
      try {
        entries = await fs.readdir(dirReal, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (bucket.length >= MAX_RAW_PER_DIR) break;
        if (isBlockedDirSegment(entry.name)) continue;
        const child = path.join(dirReal, entry.name);
        let realChild;
        let stat;
        try {
          realChild = await fs.realpath(child);
          if (!isContained(realRoot, realChild)) continue;
          stat = await fs.stat(realChild);
        } catch {
          continue;
        }
        if (stat.isDirectory()) {
          await walkDir(realChild, depth + 1, maxDepth, bucket);
        } else if (stat.isFile()) {
          pushCandidate(bucket, realChild, stat);
        }
      }
    }

    for (const relEntry of roots) {
      const target = relEntry === '.' ? realRoot : path.resolve(realRoot, relEntry);
      let realTarget;
      let stat;
      try {
        realTarget = await fs.realpath(target);
        if (!isContained(realRoot, realTarget)) continue;
        stat = await fs.stat(realTarget);
      } catch {
        continue;
      }
      if (stat.isFile()) {
        pushCandidate(directCandidates, realTarget, stat);
      } else if (stat.isDirectory()) {
        const bucket = [];
        await walkDir(realTarget, 0, relEntry === '.' ? 0 : MAX_TREE_DEPTH, bucket);
        // Keep freshest files first inside large directories so active docs are never crowded out.
        bucket.sort((a, b) => (b.stat.mtimeMs - a.stat.mtimeMs) || a.rel.localeCompare(b.rel));
        if (bucket.length) dirBuckets.push(bucket);
      }
    }

    // Fair round-robin allocation across directory roots so one huge archive dir never starves siblings (e.g. journal/).
    const selected = directCandidates.slice(0, MAX_TREE_FILES);
    const totalAvailable = directCandidates.length + dirBuckets.reduce((acc, b) => acc + b.length, 0);
    const cursors = dirBuckets.map(() => 0);
    let progressed = true;
    while (selected.length < MAX_TREE_FILES && progressed) {
      progressed = false;
      for (let i = 0; i < dirBuckets.length && selected.length < MAX_TREE_FILES; i += 1) {
        if (cursors[i] < dirBuckets[i].length) {
          selected.push(dirBuckets[i][cursors[i]]);
          cursors[i] += 1;
          progressed = true;
        }
      }
    }

    const collected = [];
    for (const item of selected) {
      const base = path.basename(item.rel);
      const isConstitution = !item.rel.includes('/') && CONSTITUTION_FILES.has(base);
      const mdMeta = (item.ext === '.md' || item.ext === '.markdown')
        ? await extractMarkdownMeta(item.absReal, base)
        : { title: base, weight: null, section: '', status: '', tags: [], date: '', summary: '' };
      const sec = resolveFileSection(item.rel, mdMeta, bb.sectionMap, isConstitution);
      const group = isConstitution ? '项目宪法' : sec.sectionLabel;
      collected.push({
        path: item.rel,
        absPath: item.absReal,
        name: base,
        title: mdMeta.title,
        weight: mdMeta.weight,
        section: sec.section,
        sectionLabel: sec.sectionLabel,
        status: mdMeta.status,
        tags: mdMeta.tags,
        date: mdMeta.date,
        summary: mdMeta.summary,
        ext: item.ext,
        group,
        isConstitution,
        bytes: item.stat.size,
        updatedAt: item.stat.mtime.toISOString(),
        noteCount: notesByDoc.get(item.rel) || 0,
        _sectionOrder: sec.sectionOrder,
        _sectionDesc: sec.sectionDesc,
      });
    }

    const constitution = collected.filter((f) => f.isConstitution);
    const rest = collected.filter((f) => !f.isConstitution);
    const groupMap = new Map();
    for (const f of rest) {
      const bucketKey = f.section ? `sec:${f.section}` : `dir:${f.group}`;
      if (!groupMap.has(bucketKey)) {
        groupMap.set(bucketKey, {
          group: f.group,
          sectionKey: f.section || null,
          description: f._sectionDesc || '',
          order: f._sectionOrder,
          files: [],
        });
      }
      groupMap.get(bucketKey).files.push(f);
    }

    const stripInternal = ({ _sectionOrder, _sectionDesc, ...pub }) => pub;
    const groups = [...groupMap.values()]
      .sort((a, b) => (a.order - b.order) || a.group.localeCompare(b.group))
      .map((entry) => ({
        group: entry.group,
        sectionKey: entry.sectionKey,
        description: entry.description,
        files: entry.files
          .sort((a, b) => {
            const aw = a.weight !== null && a.weight !== undefined;
            const bw = b.weight !== null && b.weight !== undefined;
            if (aw && bw && a.weight !== b.weight) return a.weight - b.weight;
            if (aw !== bw) return aw ? -1 : 1;
            return b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path);
          })
          .map(stripInternal),
      }));

    const cleanConstitution = constitution.map(stripInternal);
    return {
      realRoot,
      files: [...cleanConstitution, ...groups.flatMap((g) => g.files)],
      constitution: cleanConstitution,
      groups,
      truncated: totalAvailable > MAX_TREE_FILES,
    };
  }

  async function tree(id) {
    const bb = await get(id);
    const scanned = await scanFiles(bb);
    return {
      blackboard: summarizeBlackboard(bb),
      notes: [...(bb.notes || [])].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
      stats: {
        totalFiles: scanned.files.length,
        constitutionCount: scanned.constitution.length,
        noteCount: (bb.notes || []).length,
        truncated: scanned.truncated,
      },
      constitution: scanned.constitution,
      groups: scanned.groups,
      files: scanned.files,
    };
  }

  async function readFile(id, relPath, { forSite = false } = {}) {
    const bb = await get(id);
    const cleanRel = sanitizeRelPath(relPath);
    if (isSensitiveFilePath(cleanRel)) {
      throw bbError(403, '安全策略禁止通过项目黑板读取敏感凭据或密钥文件');
    }
    const realRoot = await resolveRootDir(bb.rootPath);
    const candidate = path.resolve(realRoot, cleanRel);
    let realFile;
    let stat;
    try {
      realFile = await fs.realpath(candidate);
      stat = await fs.stat(realFile);
    } catch {
      throw bbError(404, `文档不存在：${cleanRel}`);
    }
    if (!isContained(realRoot, realFile)) {
      throw bbError(403, '禁止访问黑板根目录以外的文件');
    }
    const realRel = toPosixRel(path.relative(realRoot, realFile));
    if (!realRel || isSensitiveFilePath(realRel)) {
      throw bbError(403, '安全策略禁止通过项目黑板读取敏感凭据或密钥文件');
    }
    if (!stat.isFile()) throw bbError(400, '目标路径不是文件');
    const ext = path.extname(realFile).toLowerCase();
    if (!READABLE_EXTS.has(ext)) {
      throw bbError(400, `不支持预览的文件类型：${ext || '无扩展名'}`);
    }
    if (stat.size > MAX_FILE_BYTES) {
      throw bbError(413, `文件过大（${Math.round(stat.size / 1024)} KB），超出单次只读上限 ${Math.round(MAX_FILE_BYTES / 1024)} KB`);
    }

    const raw = await fs.readFile(realFile, 'utf8');
    const updatedAt = stat.mtime.toISOString();
    let title = path.basename(cleanRel);
    let frontmatter = {};
    let markdownForRender = raw;
    let images = {};

    const isMarkdown = ext === '.md' || ext === '.markdown';
    if (isMarkdown) {
      const parsed = parseFrontmatter(raw);
      frontmatter = parsed.meta;
      markdownForRender = parsed.body;
      const h1 = parsed.body.match(/^#\s+(.+)$/mu);
      title = frontmatter.title || (h1?.[1] ? h1[1].replace(/[*`#]/gu, '').trim().slice(0, 120) : title);
      images = await inlineLocalMarkdownImages(markdownForRender, realFile, realRoot);
    } else if (ext === '.tsv' || ext === '.csv') {
      markdownForRender = delimitedToMarkdown(raw, cleanRel, ext === '.tsv' ? '\t' : ',');
    } else {
      const lang = ext.slice(1) || 'text';
      const fence = safeCodeFence(raw);
      markdownForRender = `# ${title}\n\n> 路径：\`${cleanRel}\`\n\n${fence}${lang}\n${raw}\n${fence}`;
    }

    let html = renderMarkdownDocument({
      title: `${bb.name} · ${title}`,
      markdown: markdownForRender,
      images,
      reportCss,
      revision: cleanRel,
      updatedAt,
      html: isMarkdown,
      csp: BLACKBOARD_META_CSP,
    });
    if (forSite) {
      const bridge = buildSiteFrameBridgeScript(cleanRel);
      const bodyCloseIdx = html.lastIndexOf('</body>');
      html = bodyCloseIdx >= 0
        ? `${html.slice(0, bodyCloseIdx)}${bridge}${html.slice(bodyCloseIdx)}`
        : `${html}${bridge}`;
    }

    const notes = (bb.notes || [])
      .filter((n) => !n.docPath || n.docPath === cleanRel)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

    return {
      blackboard: summarizeBlackboard(bb),
      path: cleanRel,
      absPath: realFile,
      title,
      frontmatter,
      ext,
      bytes: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
      updatedAt,
      raw,
      html,
      notes,
    };
  }

  async function watchFile(id, relPath = '') {
    const bb = await get(id);
    const base = {
      id: bb.id,
      path: '',
      exists: false,
      mtimeMs: 0,
      size: 0,
      updatedAt: null,
      noteCount: (bb.notes || []).length,
      bbUpdatedAt: bb.updatedAt || null,
    };
    if (!String(relPath || '').trim()) return base;
    const cleanRel = sanitizeRelPath(relPath);
    if (isSensitiveFilePath(cleanRel)) throw bbError(403, '安全策略禁止访问敏感凭据或密钥文件');
    const realRoot = await resolveRootDir(bb.rootPath);
    try {
      const realFile = await fs.realpath(path.resolve(realRoot, cleanRel));
      const realRel = toPosixRel(path.relative(realRoot, realFile));
      if (!isContained(realRoot, realFile) || !realRel || isSensitiveFilePath(realRel)) {
        throw bbError(403, '禁止访问黑板根目录以外或受保护的文件');
      }
      const stat = await fs.stat(realFile);
      return {
        ...base,
        path: cleanRel,
        exists: stat.isFile(),
        mtimeMs: Math.round(stat.mtimeMs),
        size: stat.size,
        updatedAt: stat.mtime.toISOString(),
      };
    } catch (error) {
      if (error.status) throw error;
      return { ...base, path: cleanRel, exists: false };
    }
  }

  async function renderLlmsTxt(id) {
    const data = await tree(id);
    const bb = data.blackboard;
    const hasCanonical = data.groups.some((g) => Boolean(g.sectionKey));
    const lines = [
      `# ${bb.name} — Project Blackboard (llms.txt)`,
      '',
      `> Root: ${bb.rootPath}`,
      ...(bb.description ? [`> Summary: ${bb.description}`] : []),
      `> Mounted Doc Paths: ${bb.docPaths.join(', ')}`,
      `> Files Indexed: ${data.stats.totalFiles} | Human Notes: ${data.stats.noteCount}`,
      ...(hasCanonical ? ['> Spec-Anchored Cycle: 先核对 Constitution/arch/spec → 再实现 → 完成后回写对应 spec/arch/adr/ops'] : []),
      '',
    ];

    if (data.constitution.length) {
      lines.push('## Constitution (Read First)');
      for (const f of data.constitution) {
        const statusTag = f.status ? ` [${f.status}]` : '';
        lines.push(`- [${f.title}](${f.absPath}) — \`${f.path}\` (${f.updatedAt.slice(0, 10)})${statusTag}`);
      }
      lines.push('');
    }

    for (const grp of data.groups) {
      lines.push(`## ${grp.group}`);
      if (grp.description) lines.push(`> ${grp.description}`);
      for (const f of grp.files) {
        const statusTag = f.status ? ` [${f.status}]` : '';
        const noteTag = f.noteCount ? ` [${f.noteCount} note(s)]` : '';
        lines.push(`- [${f.title}](${f.absPath}) — \`${f.path}\` (${f.updatedAt.slice(0, 10)})${statusTag}${noteTag}`);
      }
      lines.push('');
    }

    if (data.notes.length) {
      lines.push('## Recent Human Notes & Reviews (Codeck Sidecar)');
      for (const n of data.notes.slice(0, 15)) {
        const scope = n.docPath ? `[${n.docPath}]` : '[全局]';
        const kindTag = n.kind === 'review' ? `(对抗Review/${n.provider || 'critic'})` : '';
        const body = String(n.text || '').replace(/\s+/gu, ' ').trim().slice(0, 260);
        lines.push(`- ${n.createdAt.slice(0, 16).replace('T', ' ')} ${scope}${kindTag}: ${body}`);
      }
      lines.push('');
    }

    return lines.join('\n').trim() + '\n';
  }

  async function buildAnchorPrompt(id, { docPath = '', goal = '' } = {}) {
    const data = await tree(id);
    const bb = data.blackboard;
    const constitutionPaths = data.constitution.map((f) => `\`${f.absPath}\`（${f.path}）`);
    let targetAbs = '';
    if (docPath) {
      const cleanRel = sanitizeRelPath(docPath);
      const found = data.files.find((f) => f.path === cleanRel);
      targetAbs = found?.absPath || path.join(bb.rootPath, cleanRel);
    }
    const relevantNotes = data.notes
      .filter((n) => !docPath || !n.docPath || n.docPath === docPath)
      .slice(0, 3);

    const lines = [
      `### 项目公共黑板锚点（${bb.name} · \`${bb.id}\`）`,
      `- **根目录**：\`${bb.rootPath}\``,
      ...(constitutionPaths.length ? [`- **项目宪法（先读）**：${constitutionPaths.join('、')}`] : []),
      ...(targetAbs ? [`- **本次聚焦文档**：\`${targetAbs}\``] : []),
      `- **黑板全量索引**：运行 \`codeck blackboard llms ${bb.id}\` 获取最新 \`llms.txt\`（共 ${data.stats.totalFiles} 份文档）`,
    ];
    if (relevantNotes.length) {
      lines.push('- **最新人工批注/审稿记录**：');
      for (const n of relevantNotes) {
        const body = String(n.text || '').replace(/\s+/gu, ' ').trim().slice(0, 180);
        lines.push(`  - [${n.docPath || '全局'}] ${body}`);
      }
    }
    if (goal) lines.push(`- **本次目标**：${String(goal).trim()}`);
    lines.push('- **Spec-Anchored 协作纪律**：先核对宪法与相关 `arch / spec / adr` 再动手；完成后把关键架构变更、选型理由、契约更新或运维要点回写对应栏目（`arch`=现状、`adr`=选型理由、`spec`=规格契约、`ops`=运维手册）。');
    return lines.join('\n');
  }

  function addNote(id, { docPath = '', text, kind = 'note', provider = null } = {}) {
    return serialized(async () => {
      if (!VALID_BB_ID.test(id || '')) throw bbError(400, '黑板 ID 格式无效');
      const cleanText = String(text || '').trim();
      if (!cleanText) throw bbError(400, '批注内容不能为空');
      if (cleanText.length > MAX_NOTE_CHARS) {
        throw bbError(400, `单条批注不能超过 ${MAX_NOTE_CHARS} 字符`);
      }
      const cleanDocPath = docPath ? sanitizeRelPath(docPath) : '';
      const cleanKind = ['note', 'review', 'handoff'].includes(kind) ? kind : 'note';

      const all = await readAll();
      const idx = all.findIndex((b) => b.id === id);
      if (idx === -1) throw bbError(404, '项目黑板不存在');
      const bb = all[idx];
      const existing = Array.isArray(bb.notes) ? bb.notes : [];
      const note = {
        id: `note-${crypto.randomUUID().slice(0, 12)}`,
        docPath: cleanDocPath,
        text: cleanText,
        kind: cleanKind,
        provider: provider ? String(provider).trim() : null,
        createdAt: new Date(now()).toISOString(),
      };
      const nextNotes = [note, ...existing].slice(0, MAX_NOTES_PER_BB);
      all[idx] = { ...bb, notes: nextNotes, updatedAt: note.createdAt };
      await writeAll(all);
      return note;
    });
  }

  function removeNote(id, noteId) {
    return serialized(async () => {
      if (!VALID_BB_ID.test(id || '')) throw bbError(400, '黑板 ID 格式无效');
      if (!VALID_NOTE_ID.test(noteId || '')) throw bbError(400, '批注 ID 格式无效');
      const all = await readAll();
      const idx = all.findIndex((b) => b.id === id);
      if (idx === -1) throw bbError(404, '项目黑板不存在');
      const bb = all[idx];
      const notes = Array.isArray(bb.notes) ? bb.notes : [];
      const filtered = notes.filter((n) => n.id !== noteId);
      if (filtered.length === notes.length) throw bbError(404, '批注不存在');
      all[idx] = { ...bb, notes: filtered, updatedAt: new Date(now()).toISOString() };
      await writeAll(all);
      return { deleted: true, id: noteId };
    });
  }

  async function runAdversarialReview(id, {
    docPath = '',
    provider = 'codex',
    model = '',
    focus = '',
    includeDiff = false,
    timeoutMs = DEFAULT_REVIEW_TIMEOUT_MS,
    publishPage = false,
    folder = 'blackboard-reviews',
    pageStore = null,
  } = {}) {
    const cleanProvider = String(provider || 'codex').trim().toLowerCase();
    if (!isCouncilProvider(cleanProvider)) {
      throw bbError(400, `不支持的审稿引擎：${cleanProvider}（可选：${COUNCIL_PROVIDER_IDS.join(', ')}）`);
    }
    const adapter = getProviderAdapter(cleanProvider);
    const data = await tree(id);
    const bb = data.blackboard;

    let constitutionParts = [];
    for (const cFile of data.constitution.slice(0, 3)) {
      try {
        const raw = await fs.readFile(cFile.absPath, 'utf8');
        constitutionParts.push(`### ${cFile.path}\n${raw.slice(0, 1800)}`);
      } catch {}
    }

    let docTitle = '';
    let docContent = '';
    let cleanDocPath = '';
    if (docPath) {
      const f = await readFile(id, docPath);
      cleanDocPath = f.path;
      docTitle = f.title;
      docContent = f.raw;
    }
    const llmsText = cleanDocPath ? '' : await renderLlmsTxt(id);

    let gitDiff = '';
    if (includeDiff) {
      try {
        const d = await execFn('git', ['-C', bb.rootPath, 'diff', 'HEAD'], {
          cwd: bb.rootPath,
          timeoutMs: 15_000,
        });
        gitDiff = d.stdout.trim();
      } catch {}
    }

    const prompt = buildAdversarialReviewPrompt({
      blackboard: bb,
      docPath: cleanDocPath,
      docTitle,
      docContent,
      constitutionText: constitutionParts.join('\n\n'),
      llmsText,
      gitDiff,
      focus,
    });

    const effectiveModel = String(model || (cleanProvider === 'codex' ? 'gpt-6-luna' : '')).trim();
    const spec = adapter?.missionExecSpec?.(prompt, {
      cwd: bb.rootPath,
      mode: 'readonly',
      model: effectiveModel,
    }) || adapter?.councilExecSpec?.(prompt, bb.rootPath);
    if (!spec) throw bbError(400, `引擎 ${cleanProvider} 不支持只读对抗审查`);

    const { stdout, stderr } = await execFn(spec.command, spec.args, {
      cwd: bb.rootPath,
      timeoutMs: Math.min(Math.max(15_000, Number(timeoutMs) || DEFAULT_REVIEW_TIMEOUT_MS), 600_000),
      env: spec.env || {},
    });
    const reviewMarkdown = String(stdout || '').trim() || String(stderr || '').trim();
    if (!reviewMarkdown) throw bbError(502, `审稿引擎 ${cleanProvider} 返回空输出`);

    const savedNote = await addNote(id, {
      docPath: cleanDocPath,
      text: reviewMarkdown.slice(0, MAX_NOTE_CHARS),
      kind: 'review',
      provider: effectiveModel ? `${cleanProvider}/${effectiveModel}` : cleanProvider,
    });

    let page = null;
    if (publishPage && pageStore?.publish) {
      const targetLabel = cleanDocPath || '项目总览';
      const title = `[对抗Review · ${cleanProvider}] ${bb.name} · ${targetLabel}`;
      const bodyMd = [
        `# ${title}`,
        '',
        `> 黑板：\`${bb.id}\`（\`${bb.rootPath}\`） · 审稿引擎：\`${savedNote.provider}\` · 时间：${savedNote.createdAt}`,
        ...(focus ? [`> 审查重点：${focus}`] : []),
        '',
        reviewMarkdown,
      ].join('\n');
      const published = await pageStore.publish({
        title,
        layout: 'markdown',
        markdown: bodyMd,
        folder: folder || 'blackboard-reviews',
        source: { key: `blackboard-review:${bb.id}:${cleanDocPath || 'overview'}:${savedNote.id}` },
      });
      page = { id: published.id, url: `/pages/${published.id}`, title: published.title, folder: published.folder || null };
    }

    return {
      blackboardId: bb.id,
      docPath: cleanDocPath || null,
      provider: cleanProvider,
      model: effectiveModel || null,
      note: savedNote,
      reviewMarkdown,
      page,
    };
  }

  function recordNoteDispatch(id, noteId, { commandId, session, provider = null, threadId = null, status = 'accepted', error = '' } = {}) {
    return serialized(async () => {
      if (!VALID_BB_ID.test(id || '') || !VALID_NOTE_ID.test(noteId || '')) return null;
      const all = await readAll();
      const idx = all.findIndex((b) => b.id === id);
      if (idx === -1) return null;
      const bb = all[idx];
      const notes = Array.isArray(bb.notes) ? bb.notes : [];
      const nIdx = notes.findIndex((n) => n.id === noteId);
      if (nIdx === -1) return null;
      const at = new Date(now()).toISOString();
      const updatedNote = {
        ...notes[nIdx],
        dispatch: {
          commandId,
          session,
          provider,
          threadId,
          status,
          ...(error ? { error: String(error).slice(0, 400) } : {}),
          at,
        },
        reply: null,
      };
      const nextNotes = [...notes];
      nextNotes[nIdx] = updatedNote;
      all[idx] = { ...bb, notes: nextNotes, updatedAt: at };
      await writeAll(all);
      return updatedNote;
    });
  }

  function recordNoteReply(id, noteId, { commandId, status = 'completed', text = '', error = '', turnId = null } = {}) {
    return serialized(async () => {
      if (!VALID_BB_ID.test(id || '') || !VALID_NOTE_ID.test(noteId || '')) return null;
      const all = await readAll();
      const idx = all.findIndex((b) => b.id === id);
      if (idx === -1) return null;
      const bb = all[idx];
      const notes = Array.isArray(bb.notes) ? bb.notes : [];
      const nIdx = notes.findIndex((n) => n.id === noteId && n.dispatch?.commandId === commandId);
      if (nIdx === -1) return null;
      const prev = notes[nIdx];
      if (prev.reply?.status === 'completed') return { note: prev, changed: false };
      const cleanText = String(text || '').trim().slice(0, 12_000);
      const cleanErr = error ? String(error).slice(0, 600) : '';
      const cleanTurnId = turnId ? String(turnId) : '';
      const prevRep = prev.reply;
      const unchanged = Boolean(
        prevRep
        && prevRep.commandId === commandId
        && prevRep.status === status
        && (prevRep.text || '') === cleanText
        && (prevRep.error || '') === cleanErr
        && (prevRep.turnId || '') === cleanTurnId,
      );
      if (unchanged) return { note: prev, changed: false };
      const at = new Date(now()).toISOString();
      const updatedNote = {
        ...prev,
        dispatch: prev.dispatch.status === 'unknown' && status === 'completed'
          ? { ...prev.dispatch, status: 'accepted' }
          : prev.dispatch,
        reply: {
          commandId,
          status,
          text: cleanText,
          ...(cleanErr ? { error: cleanErr } : {}),
          ...(cleanTurnId ? { turnId: cleanTurnId } : {}),
          at,
        },
      };
      const nextNotes = [...notes];
      nextNotes[nIdx] = updatedNote;
      all[idx] = { ...bb, notes: nextNotes, updatedAt: at };
      await writeAll(all);
      return { note: updatedNote, changed: true };
    });
  }

  async function buildDispatchPrompt(id, { docPath = '', noteId = '', instruction = '', commandId = '' } = {}) {
    const bb = await get(id);
    let selectedNote = null;
    if (noteId) {
      if (!VALID_NOTE_ID.test(noteId)) throw bbError(400, '批注 ID 格式无效');
      selectedNote = (bb.notes || []).find((n) => n.id === noteId) || null;
      if (!selectedNote) throw bbError(404, '指定的黑板批注不存在');
    }
    const effectiveDocPath = String(docPath || selectedNote?.docPath || '').trim();
    const anchor = await buildAnchorPrompt(id, {
      docPath: effectiveDocPath,
      goal: String(instruction || '').trim(),
    });
    const lines = [anchor];
    if (selectedNote) {
      const label = selectedNote.kind === 'review'
        ? `冷启动对抗 Review（${selectedNote.provider || 'critic'}）`
        : '人工黑板批注';
      lines.push(
        '',
        `### 待处理的${label}${selectedNote.docPath ? ` · ${selectedNote.docPath}` : ''}`,
        String(selectedNote.text || '').trim().slice(0, 6_000),
      );
    }
    lines.push(
      '',
      '请先阅读上述黑板宪法与相关 `arch / spec / adr` 文档，逐项核实并处理；完成后把关键架构结论、契约变更或运维更新写回黑板对应栏目。',
      ...(commandId ? [`（黑板派发标识：${commandId}）`] : []),
    );
    return {
      blackboardId: bb.id,
      docPath: effectiveDocPath || null,
      noteId: selectedNote?.id || null,
      prompt: lines.join('\n').trim(),
    };
  }

  async function searchInBlackboard(bb, { clean, phrase, terms }, { limit = 30 } = {}) {
    const cap = Math.min(100, Math.max(1, Number(limit) || 30));
    const results = [];

    // 1. Search sidecar human notes & adversarial reviews first (highest signal!)
    for (const note of (bb.notes || [])) {
      const combined = `${note.docPath || ''} ${note.text || ''}`;
      const hit = matchTerms(combined, terms, phrase);
      if (!hit) continue;
      const bodyHit = matchTerms(note.text || '', terms, phrase);
      const snippet = bodyHit
        ? buildTextExcerpt(note.text || '', bodyHit.pos, clean.length)
        : { line: 1, excerpt: String(note.text || '').replace(/\s+/gu, ' ').trim().slice(0, 220) };
      results.push({
        subKind: 'note',
        blackboardId: bb.id,
        blackboardName: bb.name,
        docPath: note.docPath || '',
        noteId: note.id,
        noteKind: note.kind || 'note',
        provider: note.provider || null,
        title: note.kind === 'review' ? `对抗Review · ${note.docPath || '全局'}` : `黑板批注 · ${note.docPath || '全局'}`,
        line: snippet.line,
        excerpt: snippet.excerpt,
        updatedAt: note.createdAt || bb.updatedAt,
        score: (hit.exact ? 115 : 95) + (note.kind === 'review' ? 5 : 0),
      });
    }

    // 2. Search mounted documents (title, path, AND full body text)
    const scanned = await scanFiles(bb);
    const bodyReadLimit = 250; // cap disk reads per blackboard to stay fast
    let reads = 0;
    for (const f of scanned.files) {
      const metaText = `${f.title || ''} ${f.path || ''}`;
      const metaHit = matchTerms(metaText, terms, phrase);
      let bodyHit = null;
      let rawText = '';
      if (f.bytes <= MAX_FILE_BYTES && reads < bodyReadLimit) {
        reads += 1;
        try {
          rawText = await fs.readFile(f.absPath, 'utf8');
          bodyHit = matchTerms(rawText, terms, phrase);
        } catch {
          rawText = '';
        }
      }
      if (!metaHit && !bodyHit) continue;
      const snippet = bodyHit
        ? buildTextExcerpt(rawText, bodyHit.pos, clean.length)
        : { line: 1, excerpt: (rawText || f.path).replace(/\s+/gu, ' ').trim().slice(0, 220) };
      let score = 70;
      if (f.isConstitution) score += 20;
      if (metaHit?.exact) score += 25;
      else if (metaHit) score += 12;
      if (bodyHit?.exact) score += 18;
      results.push({
        subKind: 'file',
        blackboardId: bb.id,
        blackboardName: bb.name,
        docPath: f.path,
        absPath: f.absPath,
        isConstitution: Boolean(f.isConstitution),
        title: f.title || f.name,
        line: snippet.line,
        excerpt: snippet.excerpt,
        updatedAt: f.updatedAt,
        viewUrl: `/blackboards/${encodeURIComponent(bb.id)}/doc/${f.path.split('/').map(encodeURIComponent).join('/')}`,
        score,
      });
    }

    results.sort((a, b) => (b.score - a.score) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return results.slice(0, cap);
  }

  async function search(id, query, { limit = 30 } = {}) {
    const parsed = parseSearchQuery(query);
    const bb = await get(id);
    const results = await searchInBlackboard(bb, parsed, { limit });
    return {
      blackboard: summarizeBlackboard(bb),
      query: parsed.clean,
      total: results.length,
      results,
    };
  }

  async function searchAll(query, { blackboardId = '', limit = 30 } = {}) {
    const parsed = parseSearchQuery(query);
    const cap = Math.min(100, Math.max(1, Number(limit) || 30));
    const all = blackboardId ? [await get(blackboardId)] : await readAll();
    const batches = await Promise.all(all.map((bb) => searchInBlackboard(bb, parsed, { limit: cap }).catch(() => [])));
    const merged = batches.flat();
    merged.sort((a, b) => (b.score - a.score) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return {
      query: parsed.clean,
      total: merged.length,
      results: merged.slice(0, cap),
    };
  }

  return {
    list,
    get,
    findByCwd,
    create,
    update,
    remove,
    tree,
    readFile,
    watchFile,
    search,
    searchAll,
    renderLlmsTxt,
    buildAnchorPrompt,
    buildDispatchPrompt,
    addNote,
    removeNote,
    recordNoteDispatch,
    recordNoteReply,
    runAdversarialReview,
  };
}

export function mountBlackboardRoutes(app, {
  store,
  ownerOnly,
  pageAuth,
  pageStore = null,
  listSessions = null,
  resolveTarget = null,
  sendToSession = null,
  openThread = null,
}) {
  const run = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch((error) => {
    if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message });
    if (error.status === 502) return res.status(502).json({ error: error.message });
    next(error);
  });

  const noCache = (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  };

  app.get('/api/blackboards', ownerOnly, noCache, run(async (_req, res) => {
    res.json({ blackboards: await store.list() });
  }));

  app.post('/api/blackboards', ownerOnly, noCache, run(async (req, res) => {
    const body = req.body || {};
    const created = await store.create({
      id: body.id,
      name: body.name,
      rootPath: body.rootPath,
      docPaths: Array.isArray(body.docPaths) ? body.docPaths : null,
      sectionMap: body.sectionMap,
      description: body.description,
    });
    res.status(201).json(created);
  }));

  app.get('/api/blackboards/:id', ownerOnly, noCache, run(async (req, res) => {
    res.json(await store.tree(req.params.id));
  }));

  app.patch('/api/blackboards/:id', ownerOnly, noCache, run(async (req, res) => {
    res.json(await store.update(req.params.id, req.body || {}));
  }));

  app.delete('/api/blackboards/:id', ownerOnly, noCache, run(async (req, res) => {
    await store.remove(req.params.id);
    res.sendStatus(204);
  }));

  app.get('/api/blackboards/:id/file', ownerOnly, noCache, run(async (req, res) => {
    res.json(await store.readFile(req.params.id, String(req.query.path || ''), {
      forSite: req.query.forSite === '1',
    }));
  }));

  app.get('/api/blackboards/:id/search', ownerOnly, noCache, run(async (req, res) => {
    res.json(await store.search(req.params.id, String(req.query.q || ''), { limit: req.query.limit }));
  }));

  app.get('/api/blackboards/:id/llms.txt', ownerOnly, noCache, run(async (req, res) => {
    const text = await store.renderLlmsTxt(req.params.id);
    if (req.query.format === 'json') return res.json({ id: req.params.id, llmsTxt: text });
    return res.type('text/plain; charset=utf-8').send(text);
  }));

  app.get('/api/blackboards/:id/anchor', ownerOnly, noCache, run(async (req, res) => {
    const prompt = await store.buildAnchorPrompt(req.params.id, {
      docPath: String(req.query.path || ''),
      goal: String(req.query.goal || ''),
    });
    res.json({ id: req.params.id, prompt });
  }));

  app.post('/api/blackboards/:id/notes', ownerOnly, noCache, run(async (req, res) => {
    const body = req.body || {};
    const note = await store.addNote(req.params.id, {
      docPath: body.docPath || '',
      text: body.text,
      kind: body.kind || 'note',
      provider: body.provider || null,
    });
    res.status(201).json(note);
  }));

  app.delete('/api/blackboards/:id/notes/:noteId', ownerOnly, noCache, run(async (req, res) => {
    await store.removeNote(req.params.id, req.params.noteId);
    res.sendStatus(204);
  }));

  app.post('/api/blackboards/:id/review', ownerOnly, noCache, run(async (req, res) => {
    const body = req.body || {};
    const result = await store.runAdversarialReview(req.params.id, {
      docPath: body.docPath || '',
      provider: body.provider || 'codex',
      model: body.model || '',
      focus: body.focus || '',
      includeDiff: Boolean(body.includeDiff),
      timeoutMs: body.timeoutMs,
      publishPage: Boolean(body.publishPage),
      folder: body.folder || 'blackboard-reviews',
      pageStore,
    });
    res.status(201).json(result);
  }));

  const dispatchBlackboard = async (bbId, body) => {
    if (typeof resolveTarget !== 'function' || typeof sendToSession !== 'function') {
      throw bbError(501, '当前服务未启用会话派发通道');
    }
    const sessionName = String(body?.session || '').trim();
    if (!sessionName) throw bbError(400, '请指定目标会话名（session）');
    const commandId = `bb-${crypto.randomUUID().slice(0, 12)}`;
    const built = await store.buildDispatchPrompt(bbId, {
      docPath: body.docPath || '',
      noteId: body.noteId || '',
      instruction: body.instruction || '',
      commandId,
    });
    let target;
    try {
      target = await resolveTarget(sessionName);
    } catch (error) {
      throw bbError(400, error.message || `无法解析会话：${sessionName}`);
    }
    if (built.noteId && typeof store.recordNoteDispatch === 'function') {
      await store.recordNoteDispatch(bbId, built.noteId, {
        commandId,
        session: target.tmuxSession || sessionName,
        provider: target.provider || null,
        threadId: target.threadId || null,
        status: 'dispatching',
      }).catch(() => {});
    }
    let delivery = null;
    let deliveryStatus = 'accepted';
    let deliveryError = '';
    try {
      delivery = await sendToSession(target, built.prompt, commandId);
      if (delivery?.submissionStatus === 'unconfirmed') {
        deliveryStatus = 'unknown';
        deliveryError = '投递未确认，请前往原会话核实，勿重复派发';
      }
    } catch (error) {
      deliveryStatus = 'unknown';
      deliveryError = String(error?.message || '派发通信异常，结果待核实，请勿重复派发').slice(0, 400);
    }
    if (built.noteId && typeof store.recordNoteDispatch === 'function') {
      await store.recordNoteDispatch(bbId, built.noteId, {
        commandId,
        session: target.tmuxSession || sessionName,
        provider: target.provider || null,
        threadId: target.threadId || null,
        status: deliveryStatus,
        error: deliveryError,
      }).catch(() => {});
    }
    return {
      dispatched: true,
      blackboardId: built.blackboardId,
      docPath: built.docPath,
      noteId: built.noteId,
      session: target.tmuxSession || sessionName,
      provider: target.provider || null,
      commandId,
      deliveryStatus,
      ...(deliveryError ? { error: deliveryError } : {}),
      delivery: delivery || null,
      promptPreview: built.prompt.slice(0, 400),
    };
  };

  const syncBlackboardNoteReplies = async (bbId) => {
    const bb = await store.get(bbId);
    if (typeof openThread !== 'function') return { synced: 0, pending: 0, notes: bb.notes || [] };
    const candidates = (bb.notes || []).filter((n) => n?.dispatch?.commandId && n.dispatch.provider && n.dispatch.threadId && n.reply?.status !== 'completed');
    let synced = 0;
    const threadCache = new Map();
    for (const note of candidates) {
      const key = `${note.dispatch.provider}:${note.dispatch.threadId}`;
      let thread = threadCache.get(key);
      if (thread === undefined) {
        try {
          const opened = await openThread(note.dispatch.provider, note.dispatch.threadId, {
            readOnly: true,
            turnLimit: 30,
            waitForReady: true,
          });
          thread = opened?.thread || null;
        } catch {
          thread = null;
        }
        threadCache.set(key, thread);
      }
      if (!thread) continue;
      const extracted = extractFeedbackReplyFromThread(thread, note.dispatch.commandId);
      if (!extracted.found) continue;
      if (extracted.isTerminalStatus || extracted.hasLaterTurn) {
        const saved = await store.recordNoteReply(bbId, note.id, {
          commandId: note.dispatch.commandId,
          status: extracted.isErrorTurn ? 'error' : 'completed',
          text: extracted.text,
          error: extracted.isErrorTurn ? (extracted.errorText || 'Agent 执行出错') : '',
          turnId: extracted.turnId,
        });
        if (saved?.changed) synced += 1;
      }
    }
    const fresh = await store.get(bbId);
    const pendingCount = (fresh.notes || []).filter((n) => (
      n?.dispatch?.commandId && n.dispatch.provider && n.dispatch.threadId
      && n.reply?.status !== 'completed' && n.reply?.status !== 'error'
    )).length;
    return { synced, pending: pendingCount, notes: fresh.notes || [] };
  };

  app.post('/api/blackboards/:id/notes/sync', ownerOnly, noCache, run(async (req, res) => {
    res.json(await syncBlackboardNoteReplies(req.params.id));
  }));

  app.post('/api/blackboards/:id/dispatch', ownerOnly, noCache, run(async (req, res) => {
    res.status(201).json(await dispatchBlackboard(req.params.id, req.body || {}));
  }));

  if (pageAuth) {
    const CONTENT_SANDBOX_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; frame-ancestors 'self'; form-action 'none'; base-uri 'none'";

    // Strict anti-CSRF guard for all mutating Docs Site requests (matches /pages/:id/comments security model).
    const siteAction = (req, res, next) => {
      if (req.get('Sec-Fetch-Site') === 'cross-site') {
        return res.status(403).json({ error: '禁止跨站写操作' });
      }
      if (!req.headers.authorization && req.get('X-Codeck-Blackboard-Action') !== 'site') {
        return res.status(403).json({ error: '缺少防 CSRF 请求头' });
      }
      next();
    };

    const sendSiteShell = async (req, res, initialDocPath = '') => {
      const bb = await store.get(req.params.id);
      const nonce = crypto.randomBytes(18).toString('base64');
      res.set({
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; style-src 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      res.type('html').send(renderBlackboardSiteHtml({ blackboard: bb, initialDocPath, nonce }));
    };

    app.get('/blackboards', pageAuth, noCache, run(async (_req, res) => {
      const list = await store.list();
      res.set({
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      res.type('html').send(renderBlackboardIndexHtml(list));
    }));

    app.get('/blackboards/:id', pageAuth, noCache, run((req, res) => sendSiteShell(req, res, String(req.query.path || ''))));
    app.get('/blackboards/:id/', pageAuth, noCache, run((req, res) => sendSiteShell(req, res, String(req.query.path || ''))));
    app.get('/blackboards/:id/doc/*', pageAuth, noCache, run((req, res) => {
      const docPath = String(req.params[0] || '');
      return sendSiteShell(req, res, docPath);
    }));

    const sendSandboxedContent = run(async (req, res) => {
      const forSite = req.query.site === '1';
      res.set({
        'Content-Security-Policy': CONTENT_SANDBOX_CSP,
        'X-Frame-Options': 'SAMEORIGIN',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      try {
        const file = await store.readFile(req.params.id, String(req.query.path || ''), { forSite });
        res.type('html').send(file.html);
      } catch (err) {
        if (forSite && err.status >= 400 && err.status < 500) {
          const msg = String(err.message || '无法预览该文件')
            .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
          return res.status(err.status).type('html').send(
            `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{margin:0;padding:36px 24px;font:14px/1.6 system-ui,sans-serif;color:#52525b;background:#fafafa}.box{max-width:520px;margin:0 auto;padding:18px 20px;background:#fff;border:1px solid #e4e4e7;border-radius:10px}strong{display:block;color:#18181b;margin-bottom:6px}</style></head><body><div class="box"><strong>该文件不支持文档站预览</strong><span>${msg}</span></div></body></html>`,
          );
        }
        throw err;
      }
    });
    app.get('/blackboards/:id/content', pageAuth, noCache, sendSandboxedContent);
    app.get('/blackboards/:id/view', pageAuth, noCache, sendSandboxedContent);

    app.get('/blackboards/:id/llms.txt', pageAuth, noCache, run(async (req, res) => {
      const text = await store.renderLlmsTxt(req.params.id);
      res.set('X-Content-Type-Options', 'nosniff');
      res.type('text/plain; charset=utf-8').send(text);
    }));

    app.get('/blackboards/:id/raw', pageAuth, noCache, run(async (req, res) => {
      const file = await store.readFile(req.params.id, String(req.query.path || ''));
      res.set('X-Content-Type-Options', 'nosniff');
      res.type('text/plain; charset=utf-8').send(file.raw);
    }));

    app.get('/blackboards/:id/data/list', pageAuth, noCache, run(async (_req, res) => {
      res.json({ blackboards: await store.list() });
    }));
    app.get('/blackboards/:id/data/tree', pageAuth, noCache, run(async (req, res) => {
      res.json(await store.tree(req.params.id));
    }));
    app.get('/blackboards/:id/data/search', pageAuth, noCache, run(async (req, res) => {
      res.json(await store.search(req.params.id, String(req.query.q || ''), { limit: req.query.limit }));
    }));
    app.get('/blackboards/:id/data/watch', pageAuth, noCache, run(async (req, res) => {
      res.json(await store.watchFile(req.params.id, String(req.query.path || '')));
    }));
    app.get('/blackboards/:id/data/anchor', pageAuth, noCache, run(async (req, res) => {
      const prompt = await store.buildAnchorPrompt(req.params.id, {
        docPath: String(req.query.path || ''),
        goal: String(req.query.goal || ''),
      });
      res.json({ id: req.params.id, prompt });
    }));
    app.get('/blackboards/:id/data/sessions', pageAuth, noCache, run(async (_req, res) => {
      const raw = typeof listSessions === 'function' ? await listSessions() : [];
      const sessions = (raw || [])
        .filter((s) => s?.agent?.id && s?.agent?.kind)
        .map((s) => ({ name: s.name, provider: s.agent.kind, cwd: s.agent.cwd || s.cwd || '' }));
      res.json({ sessions });
    }));

    app.post('/blackboards/:id/notes', pageAuth, siteAction, noCache, run(async (req, res) => {
      const body = req.body || {};
      const note = await store.addNote(req.params.id, {
        docPath: body.docPath || '',
        text: body.text,
        kind: body.kind || 'note',
        provider: body.provider || null,
      });
      res.status(201).json(note);
    }));
    app.delete('/blackboards/:id/notes/:noteId', pageAuth, siteAction, noCache, run(async (req, res) => {
      await store.removeNote(req.params.id, req.params.noteId);
      res.sendStatus(204);
    }));
    app.post('/blackboards/:id/review', pageAuth, siteAction, noCache, run(async (req, res) => {
      const body = req.body || {};
      const result = await store.runAdversarialReview(req.params.id, {
        docPath: body.docPath || '',
        provider: body.provider || 'codex',
        model: body.model || '',
        focus: body.focus || '',
        includeDiff: Boolean(body.includeDiff),
        timeoutMs: body.timeoutMs,
        publishPage: Boolean(body.publishPage),
        folder: body.folder || 'blackboard-reviews',
        pageStore,
      });
      res.status(201).json(result);
    }));
    app.post('/blackboards/:id/notes/sync', pageAuth, siteAction, noCache, run(async (req, res) => {
      res.json(await syncBlackboardNoteReplies(req.params.id));
    }));
    app.post('/blackboards/:id/dispatch', pageAuth, siteAction, noCache, run(async (req, res) => {
      res.status(201).json(await dispatchBlackboard(req.params.id, req.body || {}));
    }));
  }
}
