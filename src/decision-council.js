import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { COUNCIL_PROVIDER_IDS, getProviderAdapter, isCouncilProvider } from './provider-registry.js';
import { execWithTimeout, summarizeStderrTail } from './spawn-exec.js';

const VALID_COUNCIL_ID = /^council-[a-z0-9-]+$/i;
const MAX_PROMPT_CHARS = 24_000;
const MAX_OUTPUT_CHARS = 60_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_CONCURRENCY = 4;

function councilError(status, message) {
  return Object.assign(new Error(message), { status });
}

function buildSeatPrompt(title, prompt) {
  return [
    `你正在参与一次独立的多引擎关键决策会诊（Decision Council），请仅基于给定上下文给出独立、坦诚、可证伪的专业判断。`,
    `主题：${title}`,
    '',
    '请按以下简洁结构输出：',
    '1. 核心结论与推荐方案（明确立场）',
    '2. 关键依据与前提条件',
    '3. 主要风险、反例与回退条件',
    '',
    '---',
    prompt,
  ].join('\n');
}

function isCouncilTimeoutError(error) {
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error?.name === 'AbortError') return false;
  return error?.timedOut === true
    || error?.killed === true
    || error?.code === 'ETIMEDOUT'
    || /timed?\s*out/i.test(String(error?.message || ''));
}

function formatCouncilError(error, provider, timeoutMs) {
  if (isCouncilTimeoutError(error)) {
    const sec = Math.max(1, Math.round((Number(timeoutMs) || DEFAULT_TIMEOUT_MS) / 1000));
    return `${provider} 执行超时（>${sec}s）`;
  }
  const rawMsg = String(error?.message || error || '未知错误').trim();
  const stderr = String(error?.stderr || '').trim();
  let detail = stderr ? summarizeStderrTail(stderr, 240) : '';
  if (!detail) {
    if (/^Command failed:/u.test(rawMsg)) {
      detail = error?.code != null ? `子进程异常退出（退出码 ${error.code}）` : '子进程异常终止';
    } else {
      detail = rawMsg.split('\n')[0].trim();
    }
  }
  return detail.length > 240 ? `${detail.slice(0, 239)}…` : detail;
}

async function defaultProviderRunner({ provider, prompt, cwd, timeoutMs }) {
  const adapter = getProviderAdapter(provider);
  const spec = adapter?.missionExecSpec?.(prompt, { cwd, mode: 'readonly' }) || adapter?.councilExecSpec?.(prompt, cwd);
  if (!spec) throw new Error(`Provider ${provider} 不支持非交互会诊执行`);
  let stdout = '';
  let stderr = '';
  try {
    const out = await execWithTimeout(spec.command, spec.args, {
      cwd: cwd || process.cwd(),
      timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, ...spec.env },
    });
    stdout = out.stdout;
    stderr = out.stderr;
  } catch (error) {
    const wrapped = new Error(formatCouncilError(error, provider, timeoutMs));
    wrapped.timedOut = Boolean(error?.timedOut);
    wrapped.killed = Boolean(error?.killed);
    wrapped.code = error?.code ?? null;
    throw wrapped;
  }
  const text = String(stdout || '').trim() || String(stderr || '').trim();
  if (!text) throw new Error(`${provider} 返回空输出`);
  return { output: text.slice(0, MAX_OUTPUT_CHARS), model: null };
}

function summarizeOutput(text, max = 260) {
  const clean = String(text || '')
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(' · ');
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function renderCouncilMarkdown(record) {
  const lines = [
    `# 决策会诊：${record.title}`,
    '',
    `- **会诊编号**：\`${record.id}\``,
    `- **执行时间**：${record.createdAt}`,
    `- **完成情况**：${record.completedCount}/${record.seats.length} 个引擎完成${record.failedCount ? `（${record.failedCount} 个失败，未静默替换）` : ''}`,
    ...(record.cwd ? [`- **工作目录**：\`${record.cwd}\``] : []),
    '',
    '## 原始议题',
    '',
    record.prompt,
    '',
    '## 参会引擎与真实执行回执',
    '',
    '| 请求引擎 | 实际执行引擎 | 状态 | 耗时 | 摘要 / 失败原因 |',
    '|---|---|---|---|---|',
  ];

  for (const seat of record.seats) {
    const adapter = getProviderAdapter(seat.requestedProvider);
    const label = adapter?.label || seat.requestedProvider;
    const realized = seat.realizedProvider ? `\`${seat.realizedProvider}\`` : '—（未静默降级）';
    const statusBadge = seat.status === 'completed' ? '✅ 完成' : seat.status === 'timeout' ? '⏱ 超时' : '❌ 失败';
    const latency = `${Math.max(0, Math.round(seat.durationMs))}ms`;
    const note = (seat.status === 'completed' ? summarizeOutput(seat.output, 140) : (seat.error || '未知错误'))
      .replaceAll('|', '\\|')
      .replaceAll('\n', ' ');
    lines.push(`| ${label} (\`${seat.requestedProvider}\`) | ${realized} | ${statusBadge} | ${latency} | ${note} |`);
  }

  lines.push('', '## 各引擎独立意见', '');
  for (const seat of record.seats) {
    const adapter = getProviderAdapter(seat.requestedProvider);
    const heading = adapter ? `${adapter.label} (\`${seat.requestedProvider}\`)` : seat.requestedProvider;
    lines.push(`### ${heading}`);
    if (seat.status === 'completed') {
      if (seat.realizedModel) lines.push(`> 实际模型：\`${seat.realizedModel}\``, '');
      lines.push(seat.output.trim(), '');
    } else {
      lines.push(`> 执行失败（${seat.status}）：${seat.error || '未知原因'}。系统未静默切换至其他引擎。`, '');
    }
  }

  if (record.failedCount > 0) {
    lines.push(
      '## 盲区提示',
      '',
      `- 本次会诊有 ${record.failedCount} 个请求引擎未能产出独立意见，请结合失败原因决定是否单独补跑。`,
      '',
    );
  }
  return lines.join('\n').trim() + '\n';
}

export function createDecisionCouncil({
  directory,
  pageStore = null,
  healthMonitor = null,
  runner = defaultProviderRunner,
  now = () => Date.now(),
} = {}) {
  async function saveRecord(record) {
    if (!directory) return;
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const target = path.join(directory, `${record.id}.json`);
    const temp = path.join(directory, `.${record.id}.${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(temp, JSON.stringify(record, null, 2), { mode: 0o600 });
      await fs.rename(temp, target);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  async function resolveProviders(requested) {
    if (Array.isArray(requested) && requested.length) {
      const unique = [];
      for (const raw of requested) {
        const id = String(raw || '').trim();
        if (!id) continue;
        if (!isCouncilProvider(id)) throw councilError(400, `不支持的会诊引擎：${id}`);
        if (!unique.includes(id)) unique.push(id);
      }
      if (unique.length < 2) throw councilError(400, '会诊至少需要 2 个不同的引擎');
      if (unique.length > MAX_CONCURRENCY) throw councilError(400, `会诊最多同时运行 ${MAX_CONCURRENCY} 个引擎`);
      return unique;
    }
    if (healthMonitor) {
      const snap = await healthMonitor.snapshot().catch(() => null);
      const available = COUNCIL_PROVIDER_IDS.filter((id) => snap?.providers?.[id]?.available);
      if (available.length >= 2) return available.slice(0, 3);
    }
    return ['codex', 'claude', 'agy'];
  }

  async function run({
    title = '',
    prompt = '',
    providers = null,
    cwd = '',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    publish = false,
    folder = 'council',
  } = {}) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) throw councilError(400, '请提供会诊议题内容（prompt）');
    if (cleanPrompt.length > MAX_PROMPT_CHARS) throw councilError(400, `会诊议题不能超过 ${MAX_PROMPT_CHARS} 字`);
    const cleanFolder = String(folder || 'council').trim();
    if (publish && cleanFolder && !/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u.test(cleanFolder)) {
      throw councilError(400, '无效的 Pages 文件夹名（仅允许字母、数字、下划线与连字符）');
    }
    const cleanTitle = String(title || '').trim().slice(0, 160) || cleanPrompt.split('\n')[0].slice(0, 60);
    const boundedTimeout = Math.min(600_000, Math.max(1_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
    const selectedProviders = await resolveProviders(providers);
    const seatPrompt = buildSeatPrompt(cleanTitle, cleanPrompt);
    const startedMs = now();
    const id = `council-${new Date(startedMs).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomUUID().slice(0, 6)}`;

    const seats = await Promise.all(selectedProviders.map(async (provider) => {
      const seatStart = now();
      try {
        const result = await runner({
          provider,
          prompt: seatPrompt,
          rawPrompt: cleanPrompt,
          title: cleanTitle,
          cwd: cwd || '',
          timeoutMs: boundedTimeout,
        });
        const output = typeof result === 'string' ? result : String(result?.output || '');
        if (!output.trim()) throw new Error(`${provider} 返回空内容`);
        return {
          requestedProvider: provider,
          realizedProvider: provider,
          realizedModel: result?.model || null,
          status: 'completed',
          durationMs: Math.max(0, now() - seatStart),
          output: output.slice(0, MAX_OUTPUT_CHARS),
          summary: summarizeOutput(output),
          error: null,
        };
      } catch (error) {
        const isTimeout = isCouncilTimeoutError(error);
        return {
          requestedProvider: provider,
          realizedProvider: null,
          realizedModel: null,
          status: isTimeout ? 'timeout' : 'failed',
          durationMs: Math.max(0, now() - seatStart),
          output: '',
          summary: '',
          error: formatCouncilError(error, provider, boundedTimeout),
        };
      }
    }));

    const completedCount = seats.filter((s) => s.status === 'completed').length;
    const failedCount = seats.length - completedCount;
    const record = {
      id,
      title: cleanTitle,
      prompt: cleanPrompt,
      cwd: cwd || '',
      createdAt: new Date(startedMs).toISOString(),
      durationMs: Math.max(0, now() - startedMs),
      requestedProviders: selectedProviders,
      realizedProviders: seats.filter((s) => s.realizedProvider).map((s) => s.realizedProvider),
      completedCount,
      failedCount,
      seats,
      markdown: '',
      page: null,
    };
    record.markdown = renderCouncilMarkdown(record);

    await saveRecord(record);

    if (publish && pageStore) {
      try {
        const published = await pageStore.publish({
          title: `决策会诊：${cleanTitle}`,
          layout: 'markdown',
          folder: cleanFolder || 'council',
          markdown: record.markdown,
          source: { key: `council:${id}` },
        });
        record.page = { id: published.id, url: published.url, title: published.title, folder: published.folder || null };
      } catch (error) {
        record.page = { error: error.message };
      }
      await saveRecord(record);
    }

    return record;
  }

  async function list({ limit = 30 } = {}) {
    if (!directory) return [];
    let files;
    try {
      files = await fs.readdir(directory);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    const items = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const id = file.slice(0, -5);
      if (!VALID_COUNCIL_ID.test(id)) continue;
      try {
        const parsed = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
        items.push({
          id: parsed.id,
          title: parsed.title,
          createdAt: parsed.createdAt,
          requestedProviders: parsed.requestedProviders || [],
          realizedProviders: parsed.realizedProviders || [],
          completedCount: parsed.completedCount || 0,
          failedCount: parsed.failedCount || 0,
          page: parsed.page || null,
        });
      } catch {
        // Ignore malformed entries.
      }
    }
    const capped = Math.min(200, Math.max(1, Number(limit) || 30));
    return items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, capped);
  }

  async function get(id) {
    if (!VALID_COUNCIL_ID.test(id || '')) throw councilError(400, '会诊 ID 格式无效');
    if (!directory) return null;
    try {
      return JSON.parse(await fs.readFile(path.join(directory, `${id}.json`), 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  return { run, list, get };
}

export function mountDecisionCouncilRoutes(app, { ownerOnly, council }) {
  app.get('/api/council', ownerOnly, async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      res.json({ councils: await council.list({ limit: req.query.limit }) });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/council/:id', ownerOnly, async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const record = await council.get(req.params.id);
      if (!record) return res.status(404).json({ error: '会诊记录不存在' });
      res.json(record);
    } catch (error) {
      if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });

  app.post('/api/council', ownerOnly, async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const body = req.body || {};
      const record = await council.run({
        title: body.title,
        prompt: body.prompt,
        providers: body.providers,
        cwd: body.cwd,
        timeoutMs: body.timeoutMs,
        publish: Boolean(body.publish),
        folder: body.folder,
      });
      res.status(201).json(record);
    } catch (error) {
      if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });
}
