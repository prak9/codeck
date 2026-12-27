import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadClientConnection, runCodeck } from './codeck-client.js';

export const FILING_DEFAULT_MODEL = 'gemini-4-neon-medium';
export const FILING_DEFAULT_FOLDER = 'filings';

export function resolveInvestFilingScript(env = process.env) {
  const candidates = [];
  if (env.CODECK_FILING_SCRIPT) candidates.push(env.CODECK_FILING_SCRIPT);
  if (env.INVEST_SKILL_DIR) {
    candidates.push(path.join(env.INVEST_SKILL_DIR, 'scripts', 'read_filing.py'));
  }
  candidates.push(
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'skills', 'invest', 'scripts', 'read_filing.py'),
    '/data/code/skills/invest/scripts/read_filing.py',
  );
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    '未找到 invest skill 内置财报脚本 read_filing.py；请设置 INVEST_SKILL_DIR 或 CODECK_FILING_SCRIPT',
  );
}

export function parseFilingArgs(argv) {
  const cleaned = (Array.isArray(argv) ? argv : []).filter(a => a !== '--json');
  const [action, ...rest] = cleaned;
  if (!action || !['list', 'read'].includes(action)) {
    throw new Error('用法：codeck filing list <TICKER> ... 或 codeck filing read <TICKER> [PERIOD] ...');
  }

  const allowedByAction = {
    list: new Set(['market', 'form', 'limit', 'archive', 'data-dir']),
    read: new Set([
      'market', 'form', 'mode', 'full', 'section', 'model',
      'concurrency', 'timeout', 'limit', 'data-dir',
      'force-fetch', 'no-translate', 'no-publish',
      'folder', 'session',
    ]),
  };
  const booleanFlags = new Set(['archive', 'full', 'force-fetch', 'no-translate', 'no-publish']);

  const positional = [];
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const key = token.slice(2);
    if (!allowedByAction[action].has(key) || Object.hasOwn(options, key)) {
      throw new Error(`filing ${action} 不支持或重复的参数：--${key}`);
    }
    if (booleanFlags.has(key)) {
      options[key] = true;
      continue;
    }
    const val = rest[++i];
    if (!val || val.startsWith('--')) {
      throw new Error(`参数 --${key} 缺少取值`);
    }
    options[key] = val;
  }

  if (!positional.length) {
    throw new Error(`请提供股票代码，例如：codeck filing ${action} NVDA${action === 'read' ? ' FY26-10K' : ''}`);
  }
  if (action === 'list' && positional.length > 1) {
    throw new Error('filing list 仅接受 1 个位置参数（股票代码）');
  }
  if (action === 'read' && positional.length > 2) {
    throw new Error('filing read 最多接受 2 个位置参数（股票代码 [财期]）');
  }
  if (options.full) {
    if (options.mode && options.mode !== 'full') {
      throw new Error('--full 不能与 --mode core 同时使用');
    }
    options.mode = 'full';
  }
  if (options.mode && !['core', 'full'].includes(options.mode)) {
    throw new Error('--mode 仅支持 core 或 full');
  }

  return {
    action,
    ticker: positional[0],
    period: positional[1] || 'latest',
    options,
  };
}

export function buildPythonScriptArgs(parsed) {
  const { action, ticker, period, options } = parsed;
  const pyArgs = [action, ticker];
  if (action === 'read') pyArgs.push(period);

  const pushOpt = (flag, val) => {
    if (val !== undefined && val !== null && val !== '') pyArgs.push(flag, String(val));
  };
  pushOpt('--market', options.market);
  pushOpt('--form', options.form);
  pushOpt('--limit', options.limit);
  pushOpt('--data-dir', options['data-dir']);

  if (action === 'list') {
    if (options.archive) pyArgs.push('--archive');
  } else {
    pushOpt('--mode', options.mode || 'core');
    pushOpt('--section', options.section);
    pushOpt('--model', options.model || FILING_DEFAULT_MODEL);
    pushOpt('--concurrency', options.concurrency);
    pushOpt('--timeout', options.timeout);
    if (options['force-fetch']) pyArgs.push('--force-fetch');
    if (options['no-translate']) pyArgs.push('--no-translate');
  }
  pyArgs.push('--json');
  return pyArgs;
}

function defaultExecScript(scriptPath, pyArgs, env) {
  const pythonBin = env.CODECK_FILING_PYTHON || 'python3';
  const childEnv = { ...env };
  if (env.CODECK_FILING_PROXY && !childEnv.HTTPS_PROXY && !childEnv.HTTP_PROXY) {
    childEnv.HTTP_PROXY = env.CODECK_FILING_PROXY;
    childEnv.HTTPS_PROXY = env.CODECK_FILING_PROXY;
  }
  const res = spawnSync(pythonBin, [scriptPath, ...pyArgs], {
    encoding: 'utf8',
    env: childEnv,
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  const raw = (res.stdout || '').trim();
  let data = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      const lastLine = raw.split(/\r?\n/).filter(Boolean).at(-1) || '';
      try { data = JSON.parse(lastLine); } catch {}
    }
  }
  if (res.status !== 0) {
    throw new Error(data?.error || `财报处理脚本执行失败（exit=${res.status}）`);
  }
  if (!data || typeof data !== 'object') {
    throw new Error('财报处理脚本未返回有效 JSON 结果');
  }
  return data;
}

function findMatchingInvestSession(sessions, ticker) {
  if (!Array.isArray(sessions) || !ticker) return null;
  const clean = String(ticker).toLowerCase().replace(/\.(us|hk|sh|sz|ss|bj)$/i, '');
  const exact = `invest-${clean}`;
  const hit = sessions.find(s => String(s?.name || '').toLowerCase() === exact);
  return hit ? hit.name : null;
}

export async function runFilingCommand(
  argv,
  {
    env = process.env,
    scriptPath = null,
    execScript = defaultExecScript,
    loadConnection = () => loadClientConnection(env),
    runCli = runCodeck,
  } = {},
) {
  const parsed = parseFilingArgs(argv);
  const resolvedScript = scriptPath || resolveInvestFilingScript(env);
  const pyArgs = buildPythonScriptArgs(parsed);
  const result = await execScript(resolvedScript, pyArgs, env);

  if (parsed.action === 'list' || parsed.options['no-publish']) {
    return result;
  }

  const htmlPath = result?.artifacts?.html_path;
  if (!htmlPath) {
    throw new Error('财报渲染未产出 reader.html，无法发布到 Outbox');
  }

  const connection = await loadConnection();
  let matchedSession = parsed.options.session || null;
  if (!matchedSession) {
    try {
      const listRes = await runCli(['session', 'list'], connection);
      matchedSession = findMatchingInvestSession(listRes?.sessions, result.ticker);
    } catch {
      matchedSession = null;
    }
  }

  const folder = parsed.options.folder || FILING_DEFAULT_FOLDER;
  const publishArgs = [
    'page', 'publish', htmlPath,
    '--title', result.title || `${result.ticker} ${result.period_key} 中英对照财报`,
    '--folder', folder,
    '--source-key', result.source_key || `filing:${result.ticker}:${result.period_key}`,
    '--revision', result.revision || `${result.filing_date || 'latest'}-${parsed.options.mode || 'core'}`,
    ...(matchedSession ? ['--session', matchedSession] : []),
  ];
  const published = await runCli(publishArgs, connection);
  return {
    ...result,
    outbox: {
      id: published.id,
      url: published.url,
      folder,
      session: matchedSession,
      revision: result.revision,
    },
  };
}

export function formatFilingResult(result) {
  if (!result || typeof result !== 'object') return String(result ?? '');
  if (Array.isArray(result.filings)) {
    if (!result.filings.length) return '未查询到任何财报记录';
    const header = `${result.company || result.ticker}（${result.ticker} · ${String(result.market || '').toUpperCase()}）共 ${result.filings.length} 份财报：`;
    const rows = result.filings.map(f => {
      const zhTag = f.companion_zh_url ? '\t[含官方中文]' : '';
      return `${f.period_key}\t${f.form}\t报告期:${f.report_date || '—'}\t披露:${f.filing_date || '—'}${zhTag}`;
    });
    return [header, ...rows].join('\n');
  }
  const st = result.stats || {};
  const lines = [
    `已完成：${result.title || `${result.ticker} ${result.period_key}`}`,
    `章节与表格：已译 ${st.selected_sections ?? 0}/${st.sections ?? 0} 章 · 正文 ${st.translated_prose_blocks ?? 0}/${st.selected_prose_blocks ?? 0} 段 · 表格 ${st.tables ?? 0} 张（数字 100% 锁定）`,
    `翻译引擎：${st.model || FILING_DEFAULT_MODEL}（模式 ${st.mode || 'core'} · 缓存命中 ${st.cache_hits ?? 0} · 耗时 ${st.elapsed_sec ?? 0}s）`,
  ];
  if (result.outbox?.url) {
    const sessNote = result.outbox.session ? ` · 已关联会话 ${result.outbox.session}` : '';
    lines.push(`Outbox 阅读页：${result.outbox.url}（目录 ${result.outbox.folder}${sessNote}）`);
  }
  if (result.artifacts?.html_path) lines.push(`本地 HTML：${result.artifacts.html_path}`);
  if (result.artifacts?.markdown_path) lines.push(`本地双语 MD：${result.artifacts.markdown_path}`);
  return lines.join('\n');
}
