import { sessionExecutionState, executionLabel } from '../public/execution-status.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';
import { sessionRpc } from './session-rpc.js';
import { sessionTarget } from './telegram-sessions.js';
import { runBotCommand } from './codeck-bot-client.js';
import { extractLocalImageRefs } from './page-markdown.js';
import { isAgentProvider, isValidClient } from './provider-registry.js';

const IMAGE_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_INLINE_IMAGE_COUNT = 50;

async function inlineLocalMarkdownImages(markdownFile, markdown) {
  const refs = extractLocalImageRefs(markdown).slice(0, MAX_INLINE_IMAGE_COUNT);
  if (!refs.length) return undefined;
  const realBase = await fs.realpath(path.dirname(path.resolve(markdownFile)));
  const images = {};
  for (const ref of refs) {
    const cleanRef = ref.split(/[?#]/)[0];
    if (path.isAbsolute(cleanRef)) {
      throw new Error(`Markdown 本地图片禁止使用绝对路径：${ref}`);
    }
    const candidate = path.resolve(realBase, cleanRef);
    if (candidate !== realBase && !candidate.startsWith(`${realBase}${path.sep}`)) {
      throw new Error(`Markdown 本地图片路径越界：${ref}`);
    }
    const resolved = await fs.realpath(candidate);
    if (resolved !== realBase && !resolved.startsWith(`${realBase}${path.sep}`)) {
      throw new Error(`Markdown 本地图片符号链接越界：${ref}`);
    }
    const mime = IMAGE_MIMES[path.extname(resolved).toLowerCase()];
    if (!mime) {
      throw new Error(`Markdown 本地图片目标类型不受支持：${ref}`);
    }
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      throw new Error(`Markdown 本地图片不是普通文件：${ref}`);
    }
    if (stat.size > MAX_INLINE_IMAGE_BYTES) {
      throw new Error(`Markdown 本地图片超过 5 MiB 限制：${ref}`);
    }
    const bytes = await fs.readFile(resolved);
    images[ref] = `data:${mime};base64,${bytes.toString('base64')}`;
  }
  return Object.keys(images).length ? images : undefined;
}

export const CLI_GROUP_HELP = Object.freeze({
  session: `codeck session — 原生 Agent 会话控制面（tmux + 进度便签 + 工作文件 + 提交关联）
  codeck session list
  codeck session read NAME
  codeck session create NAME --provider codex|claude|agy|qodercli --cwd /project [--worktree /path]
  codeck session send NAME --file PROMPT.txt [--allow-agy]
  codeck session checkpoint NAME (--file NOTE.txt | --record NOTE.json)
  codeck session handoff NAME [--to NEW_NAME] [--provider agy] [--fallback codex,claude] [--cwd /project] [--blackboard BB_ID] [--doc REL_PATH] [--note TEXT]
  codeck session workfiles list NAME
  codeck session workfiles add NAME --record FILE.json
  codeck session link NAME --repo /project --commit SHA [--provider agy|codex|claude|qodercli]`,

  blackboard: `codeck blackboard（简称 bb）— 项目公共黑板与内置文档站（严格只读用户仓库）
  codeck bb list
  codeck bb add NAME --root /project [--id bb-proj] [--docs AGENTS.md,docs,spec] [--desc TEXT] [--section-map FILE.json]
  codeck bb update ID [--name NAME] [--docs AGENTS.md,docs,spec] [--desc TEXT] [--section-map FILE.json]
  codeck bb remove ID
  codeck bb tree ID
  codeck bb read ID --path REL_PATH
  codeck bb search ID --text QUERY
  codeck bb llms ID
  codeck bb anchor ID [--path REL_PATH] [--goal TEXT]
  codeck bb note ID (--text TEXT | --file FILE) [--path REL_PATH]
  codeck bb review ID [--path REL_PATH] [--provider codex|claude|agy] [--model MODEL] [--focus TEXT] [--diff] [--publish] [--folder NAME] [--timeout SECONDS]
  codeck bb dispatch ID --session NAME [--path REL_PATH] [--note-id NOTE_ID] [--text INSTRUCTION]`,

  context: `codeck context — 统一跨库白盒检索（对话历史 / 黑板 / Pages / 剪贴板 / Bot SOUL）
  codeck context overview
  codeck context search QUERY [--scope all|history|blackboard|page|clipboard|soul] [--provider agy|codex|claude|qodercli] [--blackboard ID]
  codeck context read RESULT_ID`,

  page: `codeck page — 已发布只读页面与系统剪贴板
  codeck page list [--folder NAME|/]
  codeck page read ID
  codeck page export ID [--out FILE.html]
  codeck page publish FILE.md|FILE.html --title TITLE [--layout report] [--folder NAME|/] [--id ID | --source-key KEY] [--session NAME] [--revision VERSION] [--evidence RECORD.json]
  codeck page share ID [--ttl 24h|7d|30d]
  codeck page revoke ID
  codeck page delete ID
  codeck page cleanup [--folder NAME|/] [--older-than-days N] [--keep-latest N] [--dry-run]
  codeck page clipboard list|get ID|add (--text TEXT|--file FILE) [--title TITLE] [--pinned]|update ID ...|delete ID`,

  inbox: `codeck inbox — 统一待办、提案收件箱与夜间复盘/周期精炼审批
  codeck inbox list
  codeck inbox propose TITLE [--kind task|finding] [--summary TEXT] [--prompt TEXT | --file PROMPT.txt] [--evidence TEXT] [--url URL] [--source SOURCE] [--source-session NAME] [--provider codex|claude|qodercli] [--cwd /project] [--session NAME] [--bot NAME_OR_ID] [--dedupe-key KEY]
  codeck inbox accept ID [--note TEXT] [--provider codex|claude|qodercli] [--cwd /project] [--session NAME] [--prompt TEXT]
  codeck inbox dismiss ID [--note TEXT]
  codeck inbox review list|run [DATE] [--mode auto|semantic|heuristic] [--provider agy|claude|codex] [--model MODEL] [--ignore-watermark]|show DATE|approve DATE --id P1 [--apply-soul] [--note TEXT]|reject DATE --id P1 [--note TEXT]
  codeck inbox review meditate [DATE] [--list] [--show DATE] [--provider agy|claude|codex] [--model MODEL] [--force]`,

  worktree: `codeck worktree — 仓外隔离 Worktree、串行合并队列与 Trust Dial 门禁（零污染业务仓）
  codeck worktree list [--repo /project]
  codeck worktree create NAME --repo /project [--base main] [--branch codeck/NAME] [--test-cmd "npm test"]
  codeck worktree merge ID [--approve] [--test-cmd CMD] [--no-test] [--timeout SECONDS]
  codeck worktree cleanup ID [--force]
  codeck worktree mode --repo /project --set manual|supervised|auto [--reason TEXT] [--test-cmd CMD] [--base BRANCH]
  codeck worktree scan --repo /project`,

  bot: `codeck bot — 工作台 Bot、组织层级、SOUL 与 Telegram 通道绑定
  codeck bot list
  codeck bot show NAME_OR_ID
  codeck bot create NAME --session SESSION [--purpose TEXT] [--role lead|worker|critic] [--parent NAME_OR_ID] [--mission-file FILE.json]
  codeck bot update NAME_OR_ID [--session SESSION] [--purpose TEXT] [--role lead|worker|critic] [--parent NAME_OR_ID|none] [--mission-file FILE.json]
  codeck bot org NAME_OR_ID
  codeck bot soul NAME_OR_ID [--file SOUL.md]
  codeck bot soul-backups NAME_OR_ID
  codeck bot telegram
  codeck bot bind-telegram NAME_OR_ID --telegram @USERNAME_OR_ID
  codeck bot unbind-telegram NAME_OR_ID --telegram @USERNAME_OR_ID`,

  mission: `codeck mission — 自主闭环、实例 Mission Packs 与多引擎决策会诊
  codeck mission list [--bot NAME_OR_ID] [--escalated-only]
  codeck mission show ID
  codeck mission run --title TITLE (--prompt TEXT | --file BRIEF.md) [--bot NAME_OR_ID] [--cwd /project] [--lead codex] [--worker codex] [--critic claude | --no-critic] [--max-rounds 2] [--escalation major_only|always_page|always_inbox] [--folder missions] [--timeout SECONDS] [--dry-run]
  codeck mission pack list [--json]
  codeck mission pack run NAME_OR_PATH [--mode NAME] [--dry-run] [--force] [--approve-dispatch] [--max-silent-hours N] [--opt K=V] [--json]
  codeck mission pack status [--json]
  codeck mission pack mise PACK_ID [--json]
  codeck mission pack mode PACK_ID --set manual|supervised|auto [--reason TEXT]
  codeck mission council list|show ID|run --title TITLE (--prompt TEXT|--file BRIEF.md) [--providers codex,claude,agy] [--cwd /project] [--publish] [--folder council] [--timeout SECONDS]`,

  health: `codeck health — 宿主机节点健康与过载体检
  codeck health [--refresh]`,

  legacy: `历史兼容命令（冻结的 Always-On 层与旧平铺别名，继续向后兼容但不推荐新脚本依赖）：
  旧平铺别名（均已收口至上方 8 大领域）：
    codeck workfiles ...    → codeck session workfiles ...
    codeck history ...      → codeck context search|read / codeck session link
    codeck clipboard ...    → codeck page clipboard ...
    codeck review ...       → codeck inbox review ...
    codeck telegram list    → codeck bot telegram
    codeck council ...      → codeck mission council ...
  历史 Always-On 兼容层：
    codeck task list | put ID --file TASK.json | remove ID
    codeck timer list | followup --in 30m --reason TEXT [--session NAME] | pause|resume|remove ID
    codeck memory list | read PATH | write PATH --file CONTENT.md | dream
    codeck blueprint list | get SLUG | put SLUG --file BLUEPRINT.json | dry-run SLUG
    codeck entity timeline KEY
    codeck proposal list | accept ID | reject ID`,
});

const HELP_ALIASES = Object.freeze({
  bb: 'blackboard',
  workfiles: 'session',
  history: 'context',
  clipboard: 'page',
  review: 'inbox',
  telegram: 'bot',
  council: 'mission',
  wt: 'worktree',
  system: 'health',
  task: 'legacy',
  timer: 'legacy',
  memory: 'legacy',
  blueprint: 'legacy',
  entity: 'legacy',
  proposal: 'legacy',
});

export const CLI_HELP = `Codeck 统一 CLI — 原生 Agent 控制面、公共黑板与自主闭环

用法：codeck <领域> <子命令> [参数] [--json]
详情：codeck <领域> --help  或  codeck help <领域>

核心领域（9 组）：
  session      原生会话控制（list / read / create / send / checkpoint / handoff / workfiles / link）
  worktree     仓外 Worktree 与串行合并队列（list / create / merge / cleanup / mode / scan；简称 wt）
  blackboard   项目公共黑板（list / add / update / tree / read / search / llms / anchor / note / review / dispatch；简称 bb）
  context      跨库白盒检索（overview / search / read）
  page         发布页面与剪贴板（list / read / export / publish / share / revoke / delete / cleanup / clipboard）
  inbox        待办收件箱与复盘（list / propose / accept / dismiss / review）
  bot          Bot 组织、SOUL 与 Telegram（list / show / create / update / org / soul / telegram / bind-telegram）
  mission      自主任务、Mission Packs 与多引擎会诊（list / show / run / pack / council）
  health       宿主机节点健康体检（health [--refresh]）

兼容层：
  codeck help legacy   查看冻结的 Always-On 历史命令与旧平铺别名（全部保持向后兼容）

配置：~/.config/codeck/client.json（url、tokenFile、caFile），或 CODECK_URL / CODECK_TOKEN / CODECK_CA_FILE。
可加 --json。发送不自动重试；返回 accepted 仅代表提交路径完成，不代表 Agent 收到或任务完成。`;

export function formatCliHelp(topic = '') {
  const clean = String(topic || '').trim().toLowerCase();
  if (!clean) return CLI_HELP;
  const resolved = HELP_ALIASES[clean] || clean;
  return CLI_GROUP_HELP[resolved] || `未知帮助主题：${topic}\n\n${CLI_HELP}`;
}

export function normalizeCliArgv(argv) {
  const list = Array.isArray(argv) ? [...argv] : [];
  if (!list.length) return list;
  const [first, second, ...rest] = list;
  if (first === 'bb') return ['blackboard', ...(second !== undefined ? [second, ...rest] : [])];
  if (first === 'wt') return ['worktree', ...(second !== undefined ? [second, ...rest] : [])];
  if (first === 'session' && second === 'workfiles') return ['workfiles', ...rest];
  if (first === 'session' && second === 'link') return ['history', 'link', ...rest];
  if (first === 'context' && second === 'read') return ['history', 'context', ...rest];
  if (first === 'page' && second === 'clipboard') return ['clipboard', ...rest];
  if (first === 'inbox' && second === 'review') return ['review', ...rest];
  if (first === 'bot' && second === 'telegram') {
    if (!rest.length || rest[0].startsWith('--')) return ['telegram', 'list', ...rest];
    return ['telegram', ...rest];
  }
  if (first === 'mission' && second === 'council') return ['council', ...rest];
  if (first === 'mission' && second === 'pack' && ['status', 'mise', 'mode'].includes(rest[0])) {
    return ['mission-pack', ...rest];
  }
  return list;
}

export async function loadClientConnection(env = process.env) {
  const file = env.CODECK_CLIENT_CONFIG || path.join(os.homedir(), '.config/codeck/client.json');
  let config = {};
  try { config = JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT' || env.CODECK_CLIENT_CONFIG) throw error; }
  const url = env.CODECK_URL || config.url || 'https://127.0.0.1:4310';
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') throw new Error('CODECK_URL 必须是 HTTPS 服务根地址');
  const token = env.CODECK_TOKEN || (config.tokenFile && (await fs.readFile(config.tokenFile, 'utf8')).trim());
  if (!token) throw new Error('请配置 CODECK_TOKEN 或 client.json 的 tokenFile');
  const caFile = env.CODECK_CA_FILE || config.caFile;
  return { url: parsed.origin, token, ...(caFile ? { ca: await fs.readFile(caFile, 'utf8') } : {}) };
}

export function clientRequest(connection, endpoint, method = 'GET', body, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = https.request(new URL(endpoint, connection.url), { method, ca: connection.ca,
      headers: { Authorization: `Bearer ${connection.token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, res => {
      let text = '';
      res.setEncoding('utf8'); res.on('data', part => { text += part; });
      res.on('error', reject);
      res.on('end', () => {
        let value; try { value = text ? JSON.parse(text) : {}; } catch { return reject(new Error(`HTTP ${res.statusCode} 返回非 JSON，结果需核实`)); }
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(value.error || `HTTP ${res.statusCode}`));
        resolve(value);
      });
    });
    req.setTimeout(Math.max(5_000, Number(timeoutMs) || 60_000), () => req.destroy(new Error('请求超时；结果未确认，请查询状态，勿重复发送')));
    req.on('error', error => reject(new Error(`连接失败或结果未确认：${error.message}；请核实状态，勿重复发送`)));
    req.end(data);
  });
}

const CODECK_SITE_PATH_RE = /^\/(?:pages|blackboards)\/[a-zA-Z0-9._-]+(?:\/|$)/u;
const CODECK_SOURCE_PAGE_RE = /^\/pages\/source-[a-f0-9]{16,}(?:\/|$)/u;

function toRelativeCodeckUrl(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (['http:', 'https:'].includes(parsed.protocol) && CODECK_SITE_PATH_RE.test(parsed.pathname)) {
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
      const localHost = host === 'localhost' || host === '::1'
        || /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[0-1])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/u.test(host)
        || /\.(?:local|lan|internal|home\.arpa)$/u.test(host)
        || CODECK_SOURCE_PAGE_RE.test(parsed.pathname);
      if (localHost) return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch {}
  return trimmed;
}

function normalizePageResultUrl(result) {
  if (!result || typeof result !== 'object') return result;
  if (result.page?.url) {
    return { ...result, page: { ...result.page, url: toRelativeCodeckUrl(result.page.url) } };
  }
  return result;
}

export async function runCodeck(argv, connection, { request = clientRequest, rpc = sessionRpc } = {}) {
  const cleaned = normalizeCliArgv(argv.filter(a => a !== '--json'));
  let [area, action, ...args] = cleaned;
  if (area === 'health' && (!action || action.startsWith('--'))) {
    if (action) args = [action, ...args];
    action = 'show';
  }
  const positional = [], options = {};
  const allowed = new Set(['layout', 'folder', 'file', 'record', 'repo', 'commit', 'evidence', 'provider', 'providers', 'fallback', 'worktree', 'cwd', 'title', 'id', 'source-key', 'session', 'purpose', 'role', 'parent', 'mission-file', 'lead', 'worker', 'critic', 'no-critic', 'max-rounds', 'escalation', 'escalated-only', 'dry-run', 'older-than-days', 'keep-latest', 'text', 'pinned', 'telegram', 'revision', 'in', 'at', 'reason', 'to', 'note', 'ttl', 'out', 'kind', 'summary', 'prompt', 'bot', 'dedupe-key', 'url', 'source', 'source-session', 'allow-agy', 'refresh', 'publish', 'timeout', 'apply-soul', 'root', 'docs', 'desc', 'path', 'goal', 'focus', 'model', 'diff', 'blackboard', 'doc', 'note-id', 'scope', 'section-map', 'name', 'mode', 'ignore-watermark', 'list', 'show', 'force', 'base', 'branch', 'test-cmd', 'approve', 'no-test', 'set']);
  const booleanFlags = new Set(['allow-agy', 'refresh', 'publish', 'apply-soul', 'escalated-only', 'dry-run', 'pinned', 'diff', 'no-critic', 'ignore-watermark', 'list', 'force', 'approve', 'no-test']);
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) { positional.push(args[i]); continue; }
    const key = args[i].slice(2);
    if (!allowed.has(key) || Object.hasOwn(options, key)) throw new Error('无效或重复的命令参数');
    if (booleanFlags.has(key)) { options[key] = true; continue; }
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error('无效或重复的命令参数');
    options[key] = value;
  }
  const commandOptions = {
    'telegram:list': [], 'bot:list': [], 'bot:create': ['session', 'purpose', 'role', 'parent', 'mission-file'], 'bot:update': ['session', 'purpose', 'role', 'parent', 'mission-file'], 'bot:org': [], 'bot:show': [], 'bot:soul': ['file'], 'bot:soul-backups': [],
    'bot:bind-telegram': ['telegram'], 'bot:unbind-telegram': ['telegram'],
    'session:checkpoint': ['file', 'record'], 'session:list': [], 'session:read': [], 'session:send': ['file', 'allow-agy'], 'session:create': ['provider', 'cwd', 'worktree'], 'session:handoff': ['to', 'provider', 'fallback', 'cwd', 'blackboard', 'doc', 'note'],
    'health:show': ['refresh'], 'system:health': ['refresh'],
    'council:list': [], 'council:show': [], 'council:run': ['title', 'prompt', 'file', 'providers', 'cwd', 'publish', 'folder', 'timeout'],
    'mission:list': ['bot', 'escalated-only'], 'mission:show': [], 'mission:run': ['title', 'prompt', 'file', 'bot', 'cwd', 'lead', 'worker', 'critic', 'no-critic', 'max-rounds', 'escalation', 'folder', 'timeout', 'dry-run'],
    'mission-pack:status': [], 'mission-pack:mise': [], 'mission-pack:mode': ['set', 'reason'],
    'workfiles:list': [], 'workfiles:add': ['record'],
    'history:search': ['provider'], 'history:context': [], 'history:link': ['repo', 'commit', 'provider'],
    'context:search': ['scope', 'provider', 'blackboard'], 'context:overview': [],
    'task:list': [], 'task:put': ['file'], 'task:remove': [],
    'timer:list': [], 'timer:followup': ['in', 'at', 'reason', 'session', 'id'], 'timer:pause': [], 'timer:resume': [], 'timer:remove': [],
    'memory:list': [], 'memory:read': [], 'memory:write': ['file'], 'memory:dream': [],
    'blueprint:list': [], 'blueprint:get': [], 'blueprint:put': ['file'], 'blueprint:dry-run': [],
    'entity:timeline': [],
    'proposal:list': [], 'proposal:accept': [], 'proposal:reject': [],
    'inbox:list': [],
    'inbox:propose': ['kind', 'summary', 'prompt', 'file', 'evidence', 'url', 'source', 'source-session', 'provider', 'cwd', 'session', 'bot', 'dedupe-key'],
    'inbox:accept': ['note', 'provider', 'cwd', 'session', 'prompt'],
    'inbox:dismiss': ['note'],
    'review:list': [], 'review:run': ['mode', 'provider', 'model', 'ignore-watermark'], 'review:show': [], 'review:approve': ['id', 'apply-soul', 'note'], 'review:reject': ['id', 'note'], 'review:meditate': ['list', 'show', 'provider', 'model', 'force'],
    'worktree:list': ['repo'], 'worktree:create': ['repo', 'base', 'branch', 'test-cmd'], 'worktree:merge': ['approve', 'test-cmd', 'no-test', 'timeout'], 'worktree:cleanup': ['force'], 'worktree:mode': ['repo', 'set', 'reason', 'test-cmd', 'base'], 'worktree:scan': ['repo'],
    'page:list': ['folder'], 'page:read': [], 'page:export': ['out'], 'page:publish': ['layout', 'folder', 'title', 'id', 'source-key', 'session', 'revision', 'evidence'], 'page:share': ['ttl'], 'page:revoke': [], 'page:delete': [], 'page:cleanup': ['folder', 'older-than-days', 'keep-latest', 'dry-run'],
    'clipboard:list': [], 'clipboard:get': [], 'clipboard:add': ['title', 'text', 'file', 'pinned'], 'clipboard:update': ['title', 'text', 'file', 'pinned'], 'clipboard:delete': [],
    'blackboard:list': [], 'blackboard:add': ['root', 'id', 'docs', 'desc', 'section-map'], 'blackboard:update': ['name', 'docs', 'desc', 'section-map'], 'blackboard:remove': [], 'blackboard:tree': [], 'blackboard:read': ['path'], 'blackboard:search': ['text'], 'blackboard:llms': [], 'blackboard:anchor': ['path', 'goal'], 'blackboard:note': ['text', 'file', 'path'], 'blackboard:review': ['path', 'provider', 'model', 'focus', 'diff', 'publish', 'folder', 'timeout'], 'blackboard:dispatch': ['session', 'path', 'note-id', 'text'],
  }[area + ':' + action];
  if (!commandOptions || Object.keys(options).some(key => !commandOptions.includes(key))) throw new Error('未知命令或该命令不支持此参数');
  const name = positional[0];
  if (positional.length > 1) throw new Error('参数过多；正文请使用 --file');
  const call = (endpoint, method, body, reqOpts) => request(connection, endpoint, method, body, reqOpts);
  if (area === 'health' || (area === 'system' && action === 'health')) {
    return call(`/api/system/health${options.refresh ? '?refresh=1' : ''}`);
  }
  if (area === 'council') {
    if (action === 'list') return call('/api/council');
    if (action === 'show') {
      if (!name) throw new Error('请指定会诊 ID');
      return call(`/api/council/${encodeURIComponent(name)}`);
    }
    if (action === 'run') {
      if (options.prompt && options.file) throw new Error('--prompt 与 --file 请只选一个');
      const promptText = options.file ? await fs.readFile(options.file, 'utf8') : (options.prompt || '');
      if (!promptText.trim()) throw new Error('会诊需要 --prompt 或 --file 提供议题内容');
      const providers = options.providers
        ? options.providers.split(',').map((item) => item.trim()).filter(Boolean)
        : undefined;
      const timeoutMs = options.timeout ? Math.round(Number(options.timeout) * 1000) : undefined;
      const requestTimeoutMs = Math.max(60_000, (Number.isFinite(timeoutMs) ? timeoutMs : 120_000) + 15_000);
      const result = await call('/api/council', 'POST', {
        title: options.title || name || '',
        prompt: promptText,
        ...(providers ? { providers } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.publish ? { publish: true } : {}),
        ...(options.folder ? { folder: options.folder } : {}),
        ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
      }, { timeoutMs: requestTimeoutMs });
      return normalizePageResultUrl(result);
    }
    throw new Error('未知 council 命令');
  }
  if (area === 'mission-pack') {
    if (action === 'status') return call('/api/missions/packs');
    if (!name) throw new Error('请指定 Mission Pack ID');
    if (action === 'mise') return call(`/api/missions/packs/${encodeURIComponent(name)}/mise`);
    if (action === 'mode') {
      if (!options.set) throw new Error('请用 --set 指定信任模式（manual | supervised | auto）');
      return call(`/api/missions/packs/${encodeURIComponent(name)}/mode`, 'POST', {
        mode: options.set,
        ...(options.reason ? { reason: options.reason } : {}),
      });
    }
    throw new Error('未知 mission pack 命令');
  }
  if (area === 'mission') {
    if (action === 'list') {
      const q = new URLSearchParams();
      if (options.bot) q.set('botId', options.bot);
      if (options['escalated-only']) q.set('escalatedOnly', '1');
      const suffix = q.toString() ? `?${q.toString()}` : '';
      return call(`/api/missions${suffix}`);
    }
    if (action === 'show') {
      if (!name) throw new Error('请指定 Mission ID');
      return call(`/api/missions/${encodeURIComponent(name)}`);
    }
    if (action === 'run') {
      if (options.prompt && options.file) throw new Error('--prompt 与 --file 请只选一个');
      const objective = options.file ? await fs.readFile(options.file, 'utf8') : (options.prompt || '');
      if (!objective.trim() && !options.bot) throw new Error('执行 mission 需要 --prompt、--file 或 --bot');
      const timeoutMs = options.timeout ? Math.round(Number(options.timeout) * 1000) : undefined;
      const maxRounds = options['max-rounds'] ? Math.max(1, Number(options['max-rounds']) || 2) : 2;
      const perRoleMs = Number.isFinite(timeoutMs) ? timeoutMs : 300_000;
      const requestTimeoutMs = Math.max(60_000, perRoleMs * (maxRounds * 2 + 2) + 30_000);
      const result = await call('/api/missions', 'POST', {
        title: options.title || name || '',
        ...(objective.trim() ? { objective } : {}),
        ...(options.bot ? { botId: options.bot } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.lead ? { leadProvider: options.lead } : {}),
        ...(options.worker ? { workerProvider: options.worker } : {}),
        ...(options.critic ? { criticProvider: options.critic } : {}),
        ...(options['no-critic'] ? { skipCritic: true } : {}),
        ...(options['max-rounds'] ? { maxReviewRounds: Number(options['max-rounds']) } : {}),
        ...(options.escalation ? { escalationPolicy: options.escalation } : {}),
        ...(options.folder ? { folder: options.folder } : {}),
        ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        ...(options['dry-run'] ? { dryRun: true } : {}),
      }, { timeoutMs: requestTimeoutMs });
      return normalizePageResultUrl(result);
    }
    throw new Error('未知 mission 命令');
  }
  if (area === 'bot' || area === 'telegram') return runBotCommand(call, area, action, name, options);
  if (area === 'workfiles') {
    if (!name) throw new Error('请指定会话名');
    const endpoint = `/api/sessions/${encodeURIComponent(name)}/workfiles`;
    const current = await call(endpoint);
    if (action === 'list') return current;
    if (!options.record) throw new Error('请用 --record 指定资料或成果记录');
    return call(endpoint, 'POST', { ...JSON.parse(await fs.readFile(options.record, 'utf8')), identity: current.identity });
  }
  if (area === 'session') {
    if (action === 'list') return call('/api/sessions');
    if (!name) throw new Error('请指定会话名');
    if (action === 'create') {
      if (!isAgentProvider(options.provider || 'codex')) throw new Error('未知 provider');
      return call('/api/sessions', 'POST', { name, client: options.provider || 'codex', cwd: options.cwd || process.cwd(), ...(options.worktree ? { worktree: options.worktree } : {}) });
    }
    if (action === 'handoff') {
      if (options.provider && !isValidClient(options.provider)) throw new Error('未知 provider');
      const fallbackProviders = options.fallback
        ? options.fallback.split(',').map((item) => item.trim()).filter(Boolean)
        : [];
      for (const candidate of fallbackProviders) {
        if (!isValidClient(candidate)) throw new Error(`未知 fallback provider：${candidate}`);
      }
      return call(`/api/sessions/${encodeURIComponent(name)}/handoff`, 'POST', {
        ...(options.to ? { targetName: options.to } : {}),
        ...(options.provider ? { client: options.provider } : {}),
        ...(fallbackProviders.length ? { fallbackProviders } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.blackboard ? { blackboard: options.blackboard } : {}),
        ...(options.doc ? { blackboardDoc: options.doc } : {}),
        ...(options.note ? { note: options.note } : {}),
      });
    }
    if (!['read', 'send', 'checkpoint'].includes(action)) throw new Error('未知 session 命令');
    const target = sessionTarget((await call('/api/sessions')).sessions, name, {
      allowAgy: action !== 'send' || Boolean(options['allow-agy']),
      allowPending: action === 'send',
    });
    if (action === 'checkpoint') {
      if (Boolean(options.file) === Boolean(options.record)) throw new Error('进度需指定 --file NOTE.txt 或 --record NOTE.json');
      const value = options.record ? JSON.parse(await fs.readFile(options.record, 'utf8')) : { text: await fs.readFile(options.file, 'utf8') };
      return call(`/api/sessions/${encodeURIComponent(name)}/checkpoint`, 'PUT', { ...value, threadId: target.threadId });
    }
    if (action === 'read') return rpc(connection, { type: 'openThread', ...target, readOnly: true });
    if (!options.file) throw new Error('发送需 --file 指定正文文件');
    const text = await fs.readFile(options.file, 'utf8');
    if (!text.trim()) throw new Error('消息不能为空');
    const commandId = `cli-${crypto.randomUUID()}`;
    try { return await rpc(connection, { type: 'sendSessionMessage', ...target, text, commandId }); }
    catch (error) { throw new Error(`${error.message}（commandId: ${commandId}）；未自动重发`); }
  }
  if (area === 'history') {
    if (!name) throw new Error('请提供搜索词、记录 ID 或会话名');
    if (action === 'search') return call('/api/history/search?' + new URLSearchParams({ q: name, ...(options.provider ? { provider: options.provider } : {}) }));
    if (action === 'context') return call('/api/history/context/' + encodeURIComponent(name));
    const target = options.provider ? { provider: options.provider, threadId: name } : sessionTarget((await call('/api/sessions')).sessions, name, { allowAgy: true });
    return call('/api/history/commits', 'POST', { provider: target.provider, threadId: target.threadId, repo: options.repo, commit: options.commit });
  }
  if (area === 'context') {
    if (action === 'overview') return call('/api/context/overview');
    if (action === 'search') {
      if (!name) throw new Error('请提供检索关键词');
      const q = new URLSearchParams({
        q: name,
        ...(options.scope ? { scope: options.scope } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.blackboard ? { blackboardId: options.blackboard } : {}),
      });
      return call(`/api/context/search?${q}`);
    }
    throw new Error('未知 context 命令');
  }
  if (area === 'task') {
    if (action === 'list') return call('/api/tasks');
    if (!name) throw new Error('请指定任务 ID');
    if (action === 'remove') { await call(`/api/tasks/${encodeURIComponent(name)}`, 'DELETE'); return { removed: name }; }
    if (!options.file) throw new Error('任务配置需 --file');
    return call(`/api/tasks/${encodeURIComponent(name)}`, 'PUT', JSON.parse(await fs.readFile(options.file, 'utf8')));
  }
  if (area === 'timer') {
    if (action === 'list') return call('/api/always-on/timers');
    if (action === 'followup') {
      if (!options.reason || (!options.in && !options.at)) throw new Error('followup 需要 --reason，以及 --in 或 --at');
      return call('/api/always-on/timers/followup', 'POST', {
        ...(options.id ? { id: options.id } : {}),
        ...(options.in ? { in: options.in } : {}),
        ...(options.at ? { at: options.at } : {}),
        reason: options.reason,
        ...(options.session ? { session: options.session } : {}),
      });
    }
    if (!name) throw new Error('请指定定时器 ID');
    if (action === 'remove') { await call(`/api/always-on/timers/${encodeURIComponent(name)}`, 'DELETE'); return { removed: name }; }
    if (action === 'pause' || action === 'resume') return call(`/api/always-on/timers/${encodeURIComponent(name)}`, 'PATCH', { action });
    throw new Error('未知 timer 命令');
  }
  if (area === 'memory') {
    if (action === 'list') return call('/api/always-on/memory');
    if (action === 'dream') return call('/api/always-on/memory/dream', 'POST');
    if (!name) throw new Error('请指定记忆路径（如 instructions.md 或 notes/prefs.md）');
    if (action === 'read') return call('/api/always-on/memory/file?' + new URLSearchParams({ path: name }));
    if (action === 'write') {
      if (!options.file) throw new Error('写入记忆需 --file');
      return call('/api/always-on/memory/file', 'PUT', { path: name, content: await fs.readFile(options.file, 'utf8') });
    }
    throw new Error('未知 memory 命令');
  }
  if (area === 'blueprint') {
    if (action === 'list') return call('/api/always-on/blueprints');
    if (!name) throw new Error('请指定蓝图 slug');
    if (action === 'get') return call(`/api/always-on/blueprints/${encodeURIComponent(name)}`);
    if (action === 'dry-run') return call(`/api/always-on/blueprints/${encodeURIComponent(name)}/dry-run`, 'POST');
    if (action === 'put') {
      if (!options.file) throw new Error('更新蓝图需 --file');
      return call(`/api/always-on/blueprints/${encodeURIComponent(name)}`, 'PUT', JSON.parse(await fs.readFile(options.file, 'utf8')));
    }
    throw new Error('未知 blueprint 命令');
  }
  if (area === 'entity') {
    if (action === 'timeline') {
      if (!name) throw new Error('请指定 entityKey');
      return call(`/api/always-on/entities/${encodeURIComponent(name)}/timeline`);
    }
    throw new Error('未知 entity 命令');
  }
  if (area === 'proposal') {
    if (action === 'list') return call('/api/always-on/proposals');
    if (!name) throw new Error('请指定提案 ID');
    if (action === 'accept' || action === 'reject') {
      return call(`/api/always-on/proposals/${encodeURIComponent(name)}/resolve`, 'POST', { decision: action === 'accept' ? 'accepted' : 'rejected' });
    }
    throw new Error('未知 proposal 命令');
  }
  if (area === 'inbox') {
    if (action === 'list') return call('/api/workstation/inbox');
    if (action === 'propose') {
      if (!name) throw new Error('请指定提议标题');
      if (options.prompt && options.file) throw new Error('--prompt 与 --file 请只选一个');
      const prompt = options.file ? await fs.readFile(options.file, 'utf8') : (options.prompt || '');
      const hasProject = Boolean(options.provider || options.cwd);
      const hasSession = Boolean(options.session);
      if (hasProject && hasSession) throw new Error('--provider/--cwd 与 --session 请只选一种派工方式');
      const dispatchMode = hasProject ? 'project' : hasSession ? 'session' : 'none';
      return call('/api/workstation/proposals', 'POST', {
        title: name,
        kind: options.kind || 'task',
        summary: options.summary || '',
        prompt,
        evidence: options.evidence || '',
        source: options.source || 'cli',
        dispatchMode,
        ...(options.url ? { url: options.url } : {}),
        ...(options['source-session'] ? { sourceSession: options['source-session'] } : {}),
        ...(options.bot ? { bot: options.bot } : {}),
        ...(options['dedupe-key'] ? { dedupeKey: options['dedupe-key'] } : {}),
        ...(hasProject ? { project: { provider: options.provider || 'codex', cwd: options.cwd || process.cwd() } } : {}),
        ...(hasSession ? { session: options.session } : {}),
      });
    }
    if (!name) throw new Error('请指定提议 ID');
    if (action === 'accept') {
      const hasProject = Boolean(options.provider || options.cwd);
      const hasSession = Boolean(options.session);
      if (hasProject && hasSession) throw new Error('--provider/--cwd 与 --session 请只选一种派工方式');
      return call(`/api/workstation/proposals/${encodeURIComponent(name)}/accept`, 'POST', {
        ...(options.note ? { note: options.note } : {}),
        ...(options.prompt ? { prompt: options.prompt } : {}),
        ...(hasProject ? { dispatchMode: 'project', provider: options.provider, cwd: options.cwd } : {}),
        ...(hasSession ? { dispatchMode: 'session', session: options.session } : {}),
      });
    }
    if (action === 'dismiss') {
      return call(`/api/workstation/proposals/${encodeURIComponent(name)}/dismiss`, 'POST', {
        ...(options.note ? { note: options.note } : {}),
      });
    }
    throw new Error('未知 inbox 命令');
  }
  if (area === 'review') {
    if (action === 'list') return call('/api/nightly-reviews');
    if (action === 'run') {
      return call('/api/nightly-reviews/run', 'POST', {
        ...(name ? { date: name } : {}),
        force: true,
        ...(options.mode ? { mode: options.mode } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options['ignore-watermark'] ? { ignoreWatermark: true } : {}),
      }, { timeoutMs: 120_000 });
    }
    if (action === 'meditate') {
      if (options.list) return call('/api/nightly-reviews/meditate');
      if (options.show) return call(`/api/nightly-reviews/meditate/${encodeURIComponent(options.show)}`);
      return call('/api/nightly-reviews/meditate/run', 'POST', {
        ...(name ? { date: name } : {}),
        force: Boolean(options.force),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.model ? { model: options.model } : {}),
      }, { timeoutMs: 150_000 });
    }
    if (!name) throw new Error('请指定日期（YYYY-MM-DD）');
    if (action === 'show') return call(`/api/nightly-reviews/${encodeURIComponent(name)}`);
    if (!options.id) throw new Error('请用 --id 指定提案编号（如 P1）');
    return call(`/api/nightly-reviews/${encodeURIComponent(name)}/decisions`, 'POST', {
      id: options.id,
      status: action === 'approve' ? 'approved' : 'rejected',
      ...(action === 'approve' && options['apply-soul'] ? { applyToSoul: true } : {}),
      ...(options.note ? { note: options.note } : {}),
    });
  }
  if (area === 'worktree') {
    if (action === 'list') {
      const q = options.repo ? `?repo=${encodeURIComponent(path.resolve(options.repo))}` : '';
      return call(`/api/worktrees${q}`);
    }
    if (action === 'create') {
      if (!name) throw new Error('请指定 worktree 名称（如 feat-foo）');
      return call('/api/worktrees', 'POST', {
        name,
        repoPath: path.resolve(options.repo || process.cwd()),
        ...(options.base ? { baseBranch: options.base } : {}),
        ...(options.branch ? { branch: options.branch } : {}),
        ...(options['test-cmd'] !== undefined ? { testCommand: options['test-cmd'] } : {}),
      });
    }
    if (action === 'merge') {
      if (!name) throw new Error('请指定 worktree ID（可用 codeck worktree list 查看）');
      const timeoutMs = options.timeout ? Math.round(Number(options.timeout) * 1000) : undefined;
      const reqTimeout = Math.max(60_000, (Number.isFinite(timeoutMs) ? timeoutMs : 300_000) + 20_000);
      return call(`/api/worktrees/${encodeURIComponent(name)}/merge`, 'POST', {
        approve: Boolean(options.approve),
        skipTests: Boolean(options['no-test']),
        ...(options['test-cmd'] !== undefined ? { testCommand: options['test-cmd'] } : {}),
        ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
      }, { timeoutMs: reqTimeout });
    }
    if (action === 'cleanup') {
      if (!name) throw new Error('请指定 worktree ID');
      return call(`/api/worktrees/${encodeURIComponent(name)}/cleanup`, 'POST', {
        force: Boolean(options.force),
      });
    }
    if (action === 'mode') {
      return call('/api/worktrees/mode', 'POST', {
        repoPath: path.resolve(options.repo || process.cwd()),
        ...(options.set ? { mode: options.set } : {}),
        ...(options.reason ? { reason: options.reason } : {}),
        ...(options['test-cmd'] !== undefined ? { defaultTestCommand: options['test-cmd'] } : {}),
        ...(options.base ? { defaultBaseBranch: options.base } : {}),
      });
    }
    if (action === 'scan') {
      return call('/api/worktrees/scan', 'POST', {
        repoPath: path.resolve(options.repo || process.cwd()),
      });
    }
    throw new Error('未知 worktree 命令');
  }
  if (area === 'page') {
    if (action === 'list') {
      const result = await call('/api/pages');
      return options.folder ? { pages: result.pages.filter(page => (page.folder || '/') === options.folder) } : result;
    }
    if (action === 'read') {
      if (!name) throw new Error('请指定页面 ID');
      return call(`/api/pages/${encodeURIComponent(name)}`);
    }
    if (action === 'export') {
      if (!name) throw new Error('请指定页面 ID');
      const page = await call(`/api/pages/${encodeURIComponent(name)}`);
      if (options.out) {
        const outPath = path.resolve(options.out);
        await fs.mkdir(path.dirname(outPath), { recursive: true });
        await fs.writeFile(outPath, page.html, 'utf8');
        return { exported: true, id: name, path: outPath, bytes: Buffer.byteLength(page.html, 'utf8') };
      }
      return { exportedHtml: page.html };
    }
    if (action === 'publish') {
      if (!name || !options.title || (!options.id && !options['source-key'])) throw new Error('发布需文件、--title，以及 --id 或 --source-key');
      if (options.id && options['source-key']) throw new Error('--id 与 --source-key 请选择一个');
      if (!options['source-key'] && (options.session || options.revision)) throw new Error('来源信息需要 --source-key');
      const content = await fs.readFile(name, 'utf8');
      const isMarkdownFile = /\.(?:md|markdown)$/i.test(name);
      const renderAsMarkdown = options.layout === 'markdown'
        || (isMarkdownFile && (!options.layout || options.layout === 'report'));
      const inferredLayout = renderAsMarkdown ? 'markdown' : options.layout;
      const images = renderAsMarkdown ? await inlineLocalMarkdownImages(name, content) : undefined;
      const body = {
        title: options.title,
        ...(inferredLayout ? { layout: inferredLayout } : {}),
        ...(options.folder ? { folder: options.folder === '/' ? null : options.folder } : {}),
        ...(renderAsMarkdown ? { markdown: content, ...(images ? { images } : {}) } : { html: content }),
        ...(options.evidence ? { evidence: JSON.parse(await fs.readFile(options.evidence, 'utf8')) } : {}),
        ...(options['source-key'] ? { source: { key: options['source-key'], session: options.session, revision: options.revision } } : {}),
      };
      const result = options.id ? await call(`/api/pages/${encodeURIComponent(options.id)}`, 'PUT', body)
        : await call('/api/pages/publish', 'POST', body);
      return result.url ? { ...result, url: toRelativeCodeckUrl(result.url) } : result;
    }
    if (action === 'delete') {
      if (!name) throw new Error('请指定要删除的页面 ID');
      await call(`/api/pages/${encodeURIComponent(name)}`, 'DELETE');
      return { deleted: true, id: name };
    }
    if (action === 'cleanup') {
      const body = {};
      if (options.folder !== undefined) body.folder = options.folder === '/' ? '' : options.folder;
      if (options['older-than-days'] !== undefined) body.olderThanDays = Number(options['older-than-days']);
      if (options['keep-latest'] !== undefined) body.keepLatest = Number(options['keep-latest']);
      if (options['dry-run']) body.dryRun = true;
      return call('/api/pages/cleanup', 'POST', body);
    }
    if (!name || !['share', 'revoke'].includes(action)) throw new Error('未知 page 命令或缺少页面 ID');
    const result = await call(
      `/api/pages/${encodeURIComponent(name)}/share`,
      action === 'share' ? 'POST' : 'DELETE',
      action === 'share' && options.ttl ? { ttl: options.ttl } : undefined,
    );
    return result.url ? { ...result, url: toRelativeCodeckUrl(result.url) } : { revoked: true, id: name };
  }
  if (area === 'clipboard') {
    if (action === 'list') return call('/api/clipboards');
    if (action === 'get') {
      if (!name) throw new Error('请指定剪贴板 ID');
      return call(`/api/clipboards/${encodeURIComponent(name)}`);
    }
    if (action === 'add') {
      if (options.text && options.file) throw new Error('--text 与 --file 请只选一个');
      const content = options.file ? await fs.readFile(options.file, 'utf8') : (options.text || '');
      if (!content) throw new Error('新建剪贴板需要 --text 或 --file');
      return call('/api/clipboards', 'POST', {
        ...(options.title ? { title: options.title } : {}),
        content,
        ...(options.pinned ? { pinned: true } : {}),
      });
    }
    if (action === 'update') {
      if (!name) throw new Error('请指定剪贴板 ID');
      if (options.text && options.file) throw new Error('--text 与 --file 请只选一个');
      const patch = {};
      if (options.title !== undefined) patch.title = options.title;
      if (options.file) patch.content = await fs.readFile(options.file, 'utf8');
      else if (options.text !== undefined) patch.content = options.text;
      if (options.pinned) patch.pinned = true;
      return call(`/api/clipboards/${encodeURIComponent(name)}`, 'PATCH', patch);
    }
    if (action === 'delete') {
      if (!name) throw new Error('请指定要删除的剪贴板 ID');
      await call(`/api/clipboards/${encodeURIComponent(name)}`, 'DELETE');
      return { deletedClipboard: true, id: name };
    }
    throw new Error('未知 clipboard 命令');
  }
  if (area === 'blackboard') {
    const readSectionMapFile = async (file) => {
      if (!file) return undefined;
      let parsed;
      try {
        parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      } catch (error) {
        throw new Error(`无法读取或解析 sectionMap 文件（${file}）：${error.message}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('sectionMap JSON 必须是 { 相对路径或前缀: 栏目 } 对象');
      }
      return parsed;
    };
    if (action === 'list') return call('/api/blackboards');
    if (action === 'add') {
      if (!options.root) throw new Error('挂载项目黑板需提供 --root /abs/path');
      const docPaths = options.docs
        ? options.docs.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const sectionMap = await readSectionMapFile(options['section-map']);
      return call('/api/blackboards', 'POST', {
        ...(name ? { name } : {}),
        ...(options.id ? { id: options.id } : {}),
        rootPath: options.root,
        ...(docPaths ? { docPaths } : {}),
        ...(sectionMap ? { sectionMap } : {}),
        ...(options.desc ? { description: options.desc } : {}),
      });
    }
    if (!name) throw new Error('请指定项目黑板 ID');
    if (action === 'update') {
      const patch = {};
      if (options.name) patch.name = options.name;
      if (options.docs) patch.docPaths = options.docs.split(',').map((s) => s.trim()).filter(Boolean);
      if (options.desc !== undefined) patch.description = options.desc;
      if (options['section-map']) patch.sectionMap = await readSectionMapFile(options['section-map']);
      if (!Object.keys(patch).length) throw new Error('请至少提供 --name / --docs / --desc / --section-map 之一');
      return call(`/api/blackboards/${encodeURIComponent(name)}`, 'PATCH', patch);
    }
    if (action === 'remove') {
      await call(`/api/blackboards/${encodeURIComponent(name)}`, 'DELETE');
      return { deletedBlackboard: true, id: name };
    }
    if (action === 'tree') return call(`/api/blackboards/${encodeURIComponent(name)}`);
    if (action === 'read') {
      if (!options.path) throw new Error('读取黑板文档需提供 --path 相对路径');
      return call(`/api/blackboards/${encodeURIComponent(name)}/file?${new URLSearchParams({ path: options.path })}`);
    }
    if (action === 'search') {
      if (!options.text) throw new Error('黑板全文搜索需提供 --text 关键词');
      return call(`/api/blackboards/${encodeURIComponent(name)}/search?${new URLSearchParams({ q: options.text })}`);
    }
    if (action === 'llms') {
      return call(`/api/blackboards/${encodeURIComponent(name)}/llms.txt?format=json`);
    }
    if (action === 'anchor') {
      const q = new URLSearchParams();
      if (options.path) q.set('path', options.path);
      if (options.goal) q.set('goal', options.goal);
      return call(`/api/blackboards/${encodeURIComponent(name)}/anchor${q.toString() ? `?${q}` : ''}`);
    }
    if (action === 'note') {
      if (options.text && options.file) throw new Error('--text 与 --file 请只选一个');
      const text = options.file ? await fs.readFile(options.file, 'utf8') : (options.text || '');
      if (!text.trim()) throw new Error('请提供 --text 或 --file 批注内容');
      return call(`/api/blackboards/${encodeURIComponent(name)}/notes`, 'POST', {
        text,
        ...(options.path ? { docPath: options.path } : {}),
      });
    }
    if (action === 'review') {
      const timeoutMs = options.timeout ? Math.round(Number(options.timeout) * 1000) : 240_000;
      const result = await call(`/api/blackboards/${encodeURIComponent(name)}/review`, 'POST', {
        ...(options.path ? { docPath: options.path } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.focus ? { focus: options.focus } : {}),
        ...(options.diff ? { includeDiff: true } : {}),
        ...(options.publish ? { publishPage: true } : {}),
        ...(options.folder ? { folder: options.folder } : {}),
        timeoutMs,
      }, { timeoutMs: timeoutMs + 15_000 });
      return normalizePageResultUrl(result);
    }
    if (action === 'dispatch') {
      if (!options.session) throw new Error('派发黑板任务需指定 --session 目标会话名');
      return call(`/api/blackboards/${encodeURIComponent(name)}/dispatch`, 'POST', {
        session: options.session,
        ...(options.path ? { docPath: options.path } : {}),
        ...(options['note-id'] ? { noteId: options['note-id'] } : {}),
        ...(options.text ? { instruction: options.text } : {}),
      });
    }
    throw new Error('未知 blackboard 命令');
  }
  throw new Error(CLI_HELP);
}

export function formatClientResult(value) {
  if (value.botId && typeof value.content === 'string') {
    const header = `# ${value.botName || value.botId} · ${value.path}${value.backupFile ? `（已备份：${value.backupFile}）` : ''}`;
    return `${header}\n\n${value.content.trim()}`;
  }
  if (value.botId && Array.isArray(value.backups)) {
    return value.backups.map((b) => `${b.fileName}\t${b.bytes}B\t${b.createdAt}`).join('\n') || '暂无 SOUL.md 历史备份';
  }
  if (value.missions) {
    return value.missions.map((m) => `${m.id}\t${m.outcome}\t${m.escalation?.escalated ? 'ESCALATED' : 'silent'}\t${m.rounds}轮\t${m.title}${m.page?.url ? `\t${m.page.url}` : ''}`).join('\n') || '暂无自主任务记录';
  }
  if (value.outcome && value.providers && value.escalation) {
    const hasCritic = Boolean(value.providers.critic?.requested);
    const criticText = value.providers.critic?.requested || 'off';
    const roundText = hasCritic ? `共 ${(value.rounds || []).length} 轮互审` : `共 ${(value.rounds || []).length} 轮执行`;
    const lines = [
      `Mission ${value.id}：${value.title}`,
      `终态：${value.outcome}（${value.escalation.escalated ? '已升级 Inbox' : '静默归档'} · ${value.escalation.reason}）`,
      `角色：Lead=${value.providers.lead?.requested} / Worker=${value.providers.worker?.requested} / Critic=${criticText}（${roundText}）`,
      `摘要：${value.summary || '—'}`,
    ];
    if (value.page?.url) lines.push(`Page：${value.page.url}`);
    if (value.inbox?.id) lines.push(`Inbox：${value.inbox.id}`);
    return lines.join('\n');
  }
  if (value.bot && Array.isArray(value.subordinates)) {
    const lines = [
      `Bot ${value.bot.name}（${value.bot.id}） · 角色 ${value.bot.role || 'worker'}`,
      `上级：${value.parent ? `${value.parent.name}（${value.parent.id}）` : '无（顶层）'}`,
      `下属（${value.subordinates.length}）：${value.subordinates.map((s) => `${s.name}[${s.role}]`).join(', ') || '无'}`,
    ];
    return lines.join('\n');
  }
  if (value.councils) {
    return value.councils.map((c) => `${c.id}\t${c.completedCount}/${(c.requestedProviders || []).length}\t${c.title}${c.page?.url ? `\t${c.page.url}` : ''}`).join('\n') || '暂无会诊记录';
  }
  if (value.seats && value.requestedProviders) {
    const lines = [
      `会诊 ${value.id}：${value.title}（${value.completedCount}/${value.seats.length} 完成）`,
      ...value.seats.map((s) => `- ${s.requestedProvider} → ${s.realizedProvider || '失败'} [${s.status}] ${s.status === 'completed' ? s.summary : s.error}`),
    ];
    if (value.page?.url) lines.push(`Page：${value.page.url}`);
    return lines.join('\n');
  }
  if (value.cpu && value.memory && value.sessions && Object.hasOwn(value, 'deferNonUrgent')) {
    const lines = [
      `节点状态：${value.status}${value.deferNonUrgent ? '（非紧急调度暂缓）' : ''}`,
      `CPU：1m=${value.cpu.load1}（${value.cpu.loadPerCore}x/${value.cpu.cores}核） · 内存：${Math.round(value.memory.usedRatio * 100)}%`,
      `会话：总计 ${value.sessions.total}（运行 ${value.sessions.working}，空闲 ${value.sessions.idle}，僵尸 pane ${value.sessions.zombiePanes?.length || 0}）`,
    ];
    if (value.warnings?.length) lines.push(`告警：${value.warnings.join('；')}`);
    return lines.join('\n');
  }
  if (value.todos && value.updates && value.counts) {
    const clipLine = (s, max = 96) => {
      const clean = String(s || '').replace(/\s+/gu, ' ').trim();
      return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
    };
    const lines = [`Inbox：${value.counts.todos} 项待处理 · ${value.counts.updates} 个运行中会话`];
    for (const item of value.todos.interactions || []) {
      lines.push(`[${item.label}] ${item.target?.session || '-'}\t${clipLine(item.text, 110)}`);
    }
    for (const item of value.todos.approvals || []) {
      lines.push(`[审批] ${item.id}\t${clipLine(item.summary, 100)}`);
    }
    for (const item of value.todos.proposals || []) {
      const tag = item.kind === 'finding' ? '发现' : '提议';
      const title = clipLine(item.title, 80);
      lines.push(`[${tag}] ${item.id}\t${title}\t${item.status}`);
      if (item.summary) {
        const firstLine = String(item.summary)
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l && !/^【(?:终态|信号判定|核心摘要)】$/u.test(l) && !/^【(?:终态|信号判定)】/u.test(l));
        if (firstLine) lines.push(`       ${clipLine(firstLine.replace(/^【[^】]+】\s*/u, ''), 100)}`);
      }
    }
    const reviews = value.todos.nightlyReviews || [];
    if (reviews.length) {
      for (const item of reviews.slice(0, 5)) {
        lines.push(`[复盘 ${item.date}/${item.id}] ${item.botName || item.target}\t${clipLine(item.evidence, 84)}`);
      }
      if (reviews.length > 5) {
        lines.push(`       … 另有 ${reviews.length - 5} 条夜间复盘提案（使用 codeck inbox review show ${reviews[0].date} 查看完整列表）`);
      }
    }
    if (value.updates.length) {
      lines.push('', '动态：');
      for (const u of value.updates) lines.push(`${u.session}\t${u.statusLabel}\t${clipLine(u.summary || '运行中', 90)}`);
    }
    return lines.join('\n');
  }
  if (value.proposal) {
    const p = value.proposal;
    const extra = p.dispatchResult?.sessionName ? ` → 会话 ${p.dispatchResult.sessionName}（${p.dispatchResult.status}）` : '';
    return `${p.id}\t${p.status}\t${p.title}${extra}`;
  }
  if (value.channels) return value.channels.map(c => `@${c.username}\t${c.id}\t${c.status}\t${c.botId || '未绑定'}`).join('\n') || '暂无已接入的 Telegram 机器人';
  if (value.bots) return value.bots.map(b => `${b.name}\t${b.role || 'worker'}\t${b.target.session}\t${b.id}`).join('\n') || '暂无工作台 Bot';
  if (value.bot) {
    const lines = [`Bot ${value.bot.name}（${value.bot.id}）`, `角色 ${value.bot.role || 'worker'} · 主会话 ${value.bot.target.session} · ${value.bot.target.provider}`];
    if (value.bot.parentBotId) lines.push(`上级 Bot ID：${value.bot.parentBotId}`);
    if (Object.hasOwn(value, 'telegram')) lines.push(value.telegram ? `Telegram @${value.telegram.username} · ${value.telegram.status}` : 'Telegram 未绑定');
    if (value.bot.purpose) lines.push(value.bot.purpose);
    return lines.join('\n');
  }
  if (value.architecture && value.layers) {
    const l = value.layers;
    const prov = Object.entries(l.history?.filesByProvider || {}).map(([k, v]) => `${k}:${v}`).join(', ') || '索引中';
    return [
      `Codeck 白盒上下文总览（${value.architecture}）`,
      `- 项目黑板：${l.blackboards?.count ?? 0} 个（批注 ${l.blackboards?.totalNotes ?? 0} 条）`,
      `- 历史全文库：${l.history?.totalFiles ?? 0} 份对话 / ${l.history?.totalChunks ?? 0} 切片 / ${l.history?.totalCommits ?? 0} 关联提交（${prov}）`,
      `- 已发布页面：${l.pages?.count ?? 0} 篇`,
      `- 系统剪贴板：${l.clipboards?.count ?? 0} 条（置顶 ${l.clipboards?.pinnedCount ?? 0}）`,
      `- Bot SOUL：${l.botSouls?.withSoul ?? 0}/${l.botSouls?.bots ?? 0} 已就绪`,
      `- 旧 Always-On 记忆层：${l.legacyMemory?.status || 'frozen'}（自定义文件 ${l.legacyMemory?.customFiles ?? 0}）`,
    ].join('\n');
  }
  if (value.scope && Array.isArray(value.results) && value.counts) {
    const head = `全局上下文检索「${value.query}」(${value.scope})：共 ${value.results.length} 条（黑板:${value.counts.blackboard || 0} 历史:${value.counts.history || 0} 页面:${value.counts.page || 0} 剪贴板:${value.counts.clipboard || 0} SOUL:${value.counts.soul || 0}）`;
    const body = value.results.map((r) => `[${r.kind}${r.provider ? `/${r.provider}` : ''}] ${r.title} · ${r.subtitle}\n  ${r.excerpt}`).join('\n\n');
    return body ? `${head}\n\n${body}` : head;
  }
  if (value.blackboard && Array.isArray(value.results) && typeof value.query === 'string') {
    const head = `黑板检索 ${value.blackboard.name}「${value.query}」：共 ${value.results.length} 条`;
    const body = value.results.map((r) => `[${r.subKind}] ${r.docPath || '全局'}${r.line ? `:L${r.line}` : ''}\t${r.title}\n  ${r.excerpt}`).join('\n\n');
    return body ? `${head}\n\n${body}` : head;
  }
  if (value.results) return [value.status?.indexing ? '索引中，结果尚不完整' : value.status?.error || '', ...value.results.map(r => `${r.id}\t${r.provider}/${r.threadId}\n${r.excerpt}`)].filter(Boolean).join('\n\n');
  if (value.exportedHtml) return value.exportedHtml;
  if (value.exported && value.path) return value.path;
  if (value.markdown) return value.markdown;
  if (value.url) return value.url;
  if (value.sessions) return value.sessions.map(s => `${s.name}\t${s.agent?.kind || 'shell'}\t${executionLabel(sessionExecutionState(s))}`).join('\n') || '暂无会话';
  if (value.pages) return value.pages.map(p => `${p.id}\t${p.title}\t${p.url}`).join('\n') || '暂无页面';
  if (value.timers) return value.timers.map(t => `${t.id}\t${t.kind}\t${t.status}\t${new Date(t.dueAt).toISOString()}\t${t.scopeKey}\t${t.reason}`).join('\n') || '暂无定时器';
  if (value.thread) {
    if (value.thread.historyError) return `历史读取失败：${value.thread.historyError}`;
    if (value.thread.historyLoading) return '历史正在读取，请稍后查询；未发送任何输入';
    return (value.thread.turns || []).map(t => (t.items || []).filter(i => i.type === 'agentMessage').map(i => i.text).join('\n')).filter(Boolean).join('\n\n') || '暂无模型回复';
  }
  if (value.command) return `提交路径已返回；请读取会话核实接收和结果。commandId: ${value.command.id}`;
  if (value.clipboards) {
    return value.clipboards.map((c) => {
      const parts = [];
      if (c.image) parts.push(`图片(${Math.max(1, Math.round((c.image.size || 0) / 1024))}KB)`);
      if ((c.content || '').length || !c.image) parts.push(`${(c.content || '').length}字`);
      return `${c.id}\t${c.pinned ? '★' : '-'}\t${c.title}\t${parts.join('+')}`;
    }).join('\n') || '暂无剪贴板条目';
  }
  if (value.id && typeof value.content === 'string' && Object.hasOwn(value, 'pinned')) {
    const imgLine = value.image
      ? `[图片 · ${Math.max(1, Math.round((value.image.size || 0) / 1024))}KB · ${value.image.url || value.image.fileName || ''}]`
      : '';
    const body = [imgLine, value.content].filter(Boolean).join('\n\n');
    return `${value.id}${value.pinned ? ' ★' : ''} · ${value.title}${body ? `\n\n${body}` : ''}`;
  }
  if (value.deletedClipboard && value.id) return `已删除剪贴板 ${value.id}`;
  if (value.deletedBlackboard && value.id) return `已移除项目黑板 ${value.id}`;
  if (value.id && value.rootPath && Array.isArray(value.docPaths) && !value.files) {
    const mapCount = value.sectionMap ? Object.keys(value.sectionMap).length : 0;
    return `${value.id}\t${value.name}\t${value.rootPath}\tdocs:${value.docPaths.join(',')}\tsectionMap:${mapCount}条\t/blackboards/${value.id}/`;
  }
  if (value.blackboards) {
    return value.blackboards.map((b) => `${b.id}\t${b.name}\t${b.rootPath}\t批注:${b.noteCount || 0}\t/blackboards/${b.id}/`).join('\n') || '暂无已挂载的项目黑板';
  }
  if (typeof value.llmsTxt === 'string') return value.llmsTxt.trimEnd();
  if (value.id && typeof value.prompt === 'string' && !value.proposal) return value.prompt;
  if (value.blackboard && Array.isArray(value.files)) {
    const lines = [
      `项目黑板 ${value.blackboard.name}（${value.blackboard.id}） · ${value.blackboard.rootPath}`,
      `共 ${value.stats?.totalFiles ?? value.files.length} 份文档（宪法 ${value.stats?.constitutionCount ?? 0} · 批注 ${value.stats?.noteCount ?? 0}）`,
      '',
      ...value.files.map((f) => `${f.isConstitution ? '[宪法] ' : ''}${f.path}\t${f.title}${f.noteCount ? ` (${f.noteCount}注)` : ''}`),
    ];
    return lines.join('\n');
  }
  if (value.blackboard && typeof value.raw === 'string' && value.path) {
    return `# ${value.blackboard.name} · ${value.path}\n\n${value.raw}`;
  }
  if (value.blackboardId && typeof value.reviewMarkdown === 'string') {
    const lines = [
      `对抗 Review（${value.blackboardId}${value.docPath ? ` · ${value.docPath}` : ''} · ${value.provider}${value.model ? `/${value.model}` : ''}）`,
      ...(value.page?.url ? [`Page：${value.page.url}`] : []),
      '',
      value.reviewMarkdown,
    ];
    return lines.join('\n');
  }
  if (value.dispatched && value.blackboardId && value.session) {
    return `已派发黑板 ${value.blackboardId}${value.docPath ? ` (${value.docPath})` : ''} → 会话 ${value.session}（commandId: ${value.commandId}）`;
  }
  if (value.deleted && value.id) return `已删除页面 ${value.id}`;
  if (Object.hasOwn(value, 'deletedCount') && Object.hasOwn(value, 'matchedCount')) {
    if (value.dryRun) {
      const preview = (value.matched || []).slice(0, 10).map((p) => `- ${p.id}\t${p.title}`).join('\n');
      return `试算匹配 ${value.matchedCount} 个页面（未删除）${preview ? `\n${preview}` : ''}`;
    }
    return `已清理 ${value.deletedCount}/${value.matchedCount} 个页面`;
  }
  if (Array.isArray(value.meditates)) {
    return value.meditates.map((m) => `${m.date}\t发现:${m.actionableCount}\tBots:${m.scannedBots}\t${m.realizedProvider || '-'}\t${m.markdownPath}`).join('\n') || '暂无周期精炼审计记录';
  }
  if (Array.isArray(value.soulFindings) && Array.isArray(value.proposalAudits)) {
    const lines = [
      `周期精炼审计（${value.date} · ${value.realizedProvider || value.requestedProvider || '-'} · 可执行项 ${value.actionableCount}）`,
      value.summary || '',
      ...value.soulFindings.map((f) => `- [SOUL/${f.botName || f.botId}/${f.type}] ${f.finding} → ${f.suggestedAction}`),
      ...value.proposalAudits.map((a) => `- [提案 ${a.date}/${a.proposalId} → ${a.action}] ${a.reason}`),
    ].filter(Boolean);
    return lines.join('\n');
  }
  if (Array.isArray(value.repos) && Array.isArray(value.worktrees)) {
    const lines = [];
    for (const r of value.repos) {
      lines.push(`[仓库] ${r.repoRoot} · mode=${r.mode?.effectiveMode || 'supervised'}(e${r.mode?.epoch || 1}) · base=${r.defaultBaseBranch || '-'} · test=${r.defaultTestCommand || '(none)'}`);
    }
    for (const w of value.worktrees) {
      lines.push(`  ${w.id}\t${w.status}\t${w.branch}→${w.baseBranch}\t${w.worktreeDir}`);
    }
    return lines.join('\n') || '暂无托管的仓外 worktree';
  }
  if (value.repoRoot && Array.isArray(value.worktrees) && Object.hasOwn(value, 'pollutionCount')) {
    const lines = [
      `Worktree 扫描：${value.repoRoot}（linked=${value.linkedCount} · 仓内污染=${value.pollutionCount}）`,
      ...value.worktrees.map((w) => `  ${w.isPrimary ? '[主仓]' : (w.insideRepo ? '[污染!]' : '[仓外]')} ${w.branch || '(detached)'}\tdirty=${w.dirtyCount}\tahead=${w.aheadCount}\t${w.path}`),
      ...(value.warnings?.length ? ['', ...value.warnings.map((x) => `⚠ ${x}`)] : []),
    ];
    return lines.join('\n');
  }
  if (value.worktree && value.worktree.id) {
    const w = value.worktree;
    if (value.status) {
      return `${w.id}\t${value.status}\t${w.branch}→${w.baseBranch}${value.mergedSha ? `\tsha=${value.mergedSha.slice(0, 8)}` : ''}${value.reason ? `\n${value.reason}` : ''}`;
    }
    return `${w.id}\t${w.status}\t${w.branch}→${w.baseBranch}\t${w.worktreeDir}`;
  }
  if (Array.isArray(value.packs) && value.packs.every((p) => p && typeof p.id === 'string')) {
    return value.packs.map((p) => {
      const tm = p.trustMode ? `${p.trustMode.effectiveMode}(e${p.trustMode.epoch})` : '-';
      const mh = p.mise ? `mise:${p.mise.contentHash}` : 'mise:未生成';
      const quiet = p.silenceState?.consecutiveQuietSkips ? ` quietSkips:${p.silenceState.consecutiveQuietSkips}` : '';
      return `${p.id}\t${tm}\t${mh}${quiet}\t${p.title || ''}`;
    }).join('\n') || '暂无已安装的 Mission Pack';
  }
  if (value.packId && value.trustMode && Object.hasOwn(value, 'mise')) {
    const lines = [
      `Mission Pack ${value.packId} · mode=${value.trustMode.effectiveMode}(e${value.trustMode.epoch})`,
    ];
    if (value.mise) {
      lines.push(`mise.json (${value.mise.contentHash}) · generatedAt=${value.mise.generatedAt}`);
      if (value.mise.repoState) {
        lines.push(`repo: ${value.mise.repoState.repoRoot} (${value.mise.repoState.branch}@${value.mise.repoState.head}) linked=${value.mise.repoState.linkedWorktrees} pollution=${value.mise.repoState.pollutionCount}`);
      }
      if (value.mise.sensor?.headline) lines.push(`sensor(${value.mise.sensor.status}): ${value.mise.sensor.headline}`);
      if (value.mise.warnings?.length) lines.push(`warnings: ${value.mise.warnings.join('; ')}`);
    } else {
      lines.push('mise.json 尚未生成（运行一次 mission pack 后自动写入）');
    }
    return lines.join('\n');
  }
  if (value.packId && value.trustMode) {
    return `${value.packId}\tmode=${value.trustMode.effectiveMode}\tepoch=${value.trustMode.epoch}`;
  }
  if (value.repoKey && value.mode && Object.hasOwn(value.mode, 'epoch')) {
    return `${value.repoRoot}\tmode=${value.mode.effectiveMode}\tepoch=${value.mode.epoch}\ttest=${value.defaultTestCommand || '(none)'}`;
  }
  if (value.revoked) return '已取消分享';
  return JSON.stringify(value, null, 2);
}
