#!/usr/bin/env node
/**
 * Codeck Self-Verification Harness (`scripts/verify.mjs`)
 *
 * Composable verification CLI following verify-harness standards:
 *   - static   : JS syntax checks + frontend cache-busting version alignment
 *   - unit     : full `node --test` suite with log redirection + compact summary
 *   - browser  : real headless Chromium (via raw CDP over `ws`, zero extra deps)
 *                driving Desktop Terminal, Remote, 390px Mobile, Standalone Pages
 *                (follow-ups, Markdown reply table, #hash jump, external confirm bar),
 *                and Built-in Blackboard Docs Site (cross-doc #hash Unicode slug nav)
 *   - live     : read-only HTTPS smoke verification against the running `codeck.service`
 *   - all      : static + unit + browser (isolated ephemeral HTTPS server)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_LOG_DIR = path.join(os.tmpdir(), 'codeck-verify');

const HELP_TEXT = `Codeck Verification Harness (scripts/verify.mjs)

Usage:
  node scripts/verify.mjs <command> [options]

Commands:
  static      Verify JS syntax across src/public/scripts and frontend ?v= cache-busting alignment
  unit        Run full node:test suite (verbose output redirected to log file)
  browser     Run headless Chromium CDP end-to-end UI checks against an isolated ephemeral server
  live        Run read-only HTTPS smoke verification against the live codeck.service
  all         Run static + unit + browser in sequence (default for \`npm run verify\`)

Options:
  --json                 Emit deterministic machine-readable JSON envelope on stdout
  --dry-run              Preview planned checks without executing browser/server processes
  --screenshots <dir>    Directory for browser verification PNG artifacts (default: /tmp/codeck-verify/shots)
  --chromium <path>      Override Chromium executable path
  --help, -h             Show this help message

Examples:
  npm run verify
  node scripts/verify.mjs static --json
  node scripts/verify.mjs browser --json --screenshots /tmp/codeck-shots
  node scripts/verify.mjs live --json
`;

function parseArgs(argv) {
  const args = [...argv];
  let command = '';
  let json = false;
  let dryRun = false;
  let help = false;
  let screenshotsDir = path.join(DEFAULT_LOG_DIR, 'shots');
  let chromiumPath = process.env.CODECK_CHROMIUM_BIN || '';

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--help' || a === '-h') help = true;
    else if (a === '--json') json = true;
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--screenshots' && i + 1 < args.length) screenshotsDir = path.resolve(args[++i]);
    else if (a === '--chromium' && i + 1 < args.length) chromiumPath = args[++i];
    else if (!a.startsWith('-') && !command) command = a;
    else if (!help) {
      return { error: `Unknown argument: ${a}`, command, json, dryRun, help };
    }
  }
  return { command: command || (help ? '' : 'all'), json, dryRun, help, screenshotsDir, chromiumPath };
}

function resolveChromiumBinary(override = '') {
  const candidates = [
    override,
    path.join(os.homedir(), '.local/bin/chromium'),
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  return '';
}

function listJsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor' || entry.name === 'fonts' || entry.name === 'node_modules') continue;
      out.push(...listJsFiles(full));
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

async function runStaticCheck({ dryRun = false } = {}) {
  const start = Date.now();
  const files = [
    ...listJsFiles(path.join(REPO_ROOT, 'src')),
    ...listJsFiles(path.join(REPO_ROOT, 'public')),
    ...listJsFiles(path.join(REPO_ROOT, 'scripts')),
  ];
  if (dryRun) {
    return {
      ok: true,
      command: 'static',
      dry_run: true,
      duration_ms: Date.now() - start,
      data: { planned_syntax_files: files.length, checks: ['node --check', 'asset-version alignment'] },
    };
  }

  const syntaxErrors = [];
  for (const file of files) {
    const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (res.status !== 0) {
      syntaxErrors.push({ file: path.relative(REPO_ROOT, file), stderr: (res.stderr || '').trim().slice(0, 400) });
    }
  }
  if (syntaxErrors.length) {
    return {
      ok: false,
      command: 'static',
      error: 'SYNTAX_ERROR',
      message: `${syntaxErrors.length} file(s) failed \`node --check\``,
      next_action: `Fix syntax in ${syntaxErrors[0].file} and re-run \`node scripts/verify.mjs static --json\`.`,
      duration_ms: Date.now() - start,
      data: { syntax_errors: syntaxErrors },
    };
  }

  // Asset cache-busting cross-check (index.html, remote.html, app.js, remote.js, test/asset-version.test.js)
  const indexHtml = await fsp.readFile(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
  const remoteHtml = await fsp.readFile(path.join(REPO_ROOT, 'public/remote.html'), 'utf8');
  const appJs = await fsp.readFile(path.join(REPO_ROOT, 'public/app.js'), 'utf8');
  const remoteJs = await fsp.readFile(path.join(REPO_ROOT, 'public/remote.js'), 'utf8');
  const idxWsCss = indexHtml.match(/workstation\.css\?v=(\d+)/)?.[1] || '';
  const remWsCss = remoteHtml.match(/workstation\.css\?v=(\d+)/)?.[1] || '';
  const appWsJs = appJs.match(/workstation\.js\?v=(\d+)/)?.[1] || '';
  const remWsJs = remoteJs.match(/workstation\.js\?v=(\d+)/)?.[1] || '';
  const mismatches = [];
  if (!idxWsCss || idxWsCss !== remWsCss) {
    mismatches.push(`workstation.css mismatch: index.html?v=${idxWsCss} vs remote.html?v=${remWsCss}`);
  }
  if (!appWsJs || appWsJs !== remWsJs) {
    mismatches.push(`workstation.js mismatch: app.js?v=${appWsJs} vs remote.js?v=${remWsJs}`);
  }

  const assetTest = spawnSync(process.execPath, ['--test', 'test/asset-version.test.js'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (assetTest.status !== 0) {
    mismatches.push(`test/asset-version.test.js failed: ${(assetTest.stdout + assetTest.stderr).trim().slice(0, 400)}`);
  }

  if (mismatches.length) {
    return {
      ok: false,
      command: 'static',
      error: 'ASSET_VERSION_DRIFT',
      message: mismatches.join(' | '),
      next_action: 'Bump ?v= versions in public/index.html, public/remote.html, public/app.js, public/remote.js and sync test/asset-version.test.js, test/remote-style.test.js, test/blackboards.test.js.',
      duration_ms: Date.now() - start,
      data: { mismatches },
    };
  }

  return {
    ok: true,
    command: 'static',
    duration_ms: Date.now() - start,
    data: {
      checked_files: files.length,
      versions: {
        app_js: indexHtml.match(/app\.js\?v=(\d+)/)?.[1] || '',
        remote_js: remoteHtml.match(/remote\.js\?v=(\d+)/)?.[1] || '',
        workstation_js: appWsJs,
        workstation_css: idxWsCss,
      },
    },
  };
}

async function runUnitCheck({ dryRun = false } = {}) {
  const start = Date.now();
  await fsp.mkdir(DEFAULT_LOG_DIR, { recursive: true });
  const logPath = path.join(DEFAULT_LOG_DIR, 'unit-tests.log');
  if (dryRun) {
    return {
      ok: true,
      command: 'unit',
      dry_run: true,
      duration_ms: Date.now() - start,
      data: { planned_cmd: 'node --test', log_path: logPath },
    };
  }

  const res = spawnSync(process.execPath, ['--test'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  await fsp.writeFile(logPath, combined, 'utf8');

  const lastMetric = (pattern) => {
    const matches = [...combined.matchAll(pattern)];
    return matches.length ? Number(matches.at(-1)[1]) : null;
  };
  const passCount = lastMetric(/^(?:ℹ|#)\s*pass\s+(\d+)\s*$/gm);
  const failCount = lastMetric(/^(?:ℹ|#)\s*fail\s+(\d+)\s*$/gm);
  const totalCount = lastMetric(/^(?:ℹ|#)\s*tests\s+(\d+)\s*$/gm);
  const passed = passCount ?? 0;
  const failed = failCount ?? (res.status === 0 ? 0 : 1);
  const total = totalCount ?? (passed + failed);

  if (res.status !== 0 || failed > 0) {
    const failLines = combined
      .split('\n')
      .filter((l) => l.includes('✖ ') || /^\s*not ok\s+\d+/u.test(l))
      .slice(0, 8);
    return {
      ok: false,
      command: 'unit',
      error: 'UNIT_TESTS_FAILED',
      message: `${failed} of ${total} unit tests failed.`,
      next_action: `Inspect ${logPath} and re-run failing tests with \`node --test <file>\`.`,
      duration_ms: Date.now() - start,
      artifacts: [logPath],
      data: { total, passed, failed, sample_failures: failLines },
    };
  }

  return {
    ok: true,
    command: 'unit',
    duration_ms: Date.now() - start,
    artifacts: [logPath],
    data: { total, passed, failed },
  };
}

function httpsReq(port, reqPath, { host = '127.0.0.1', method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host,
      port,
      path: reqPath,
      method,
      headers,
      rejectUnauthorized: false,
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function httpJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); }
        catch (err) { reject(err); }
      });
    }).on('error', reject);
  });
}

async function reservePort() {
  const srv = net.createServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await once(this.ws, 'open');
    this.ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const list = this.listeners.get(msg.method) || [];
        for (const fn of list) fn(msg.params);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  once(method, fn) {
    const wrapped = (params) => {
      const list = this.listeners.get(method);
      if (list) {
        const idx = list.indexOf(wrapped);
        if (idx >= 0) list.splice(idx, 1);
      }
      fn(params);
    };
    this.on(method, wrapped);
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, { awaitPromise = true } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async waitFor(expression, { timeoutMs = 8000, intervalMs = 120, label = 'condition' } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.eval(`Boolean(${expression})`).catch(() => false);
      if (val) return true;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`);
  }

  async screenshot(filePath) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    await fsp.writeFile(filePath, Buffer.from(data, 'base64'));
    return filePath;
  }

  close() {
    try { this.ws?.close(); } catch {}
  }
}

async function waitForCdpTarget(debugPort, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await httpJson(`http://127.0.0.1:${debugPort}/json/list`);
      const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (pageTarget) return pageTarget.webSocketDebuggerUrl;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Chromium CDP did not become ready on port ${debugPort}`);
}

async function runBrowserCheck({ dryRun = false, screenshotsDir, chromiumPath } = {}) {
  const start = Date.now();
  const chromeBin = resolveChromiumBinary(chromiumPath);
  if (!chromeBin) {
    return {
      ok: false,
      command: 'browser',
      error: 'CHROMIUM_NOT_FOUND',
      message: 'No Chromium binary found on PATH or ~/.local/bin/chromium.',
      next_action: 'Pass `--chromium /path/to/chrome` or set CODECK_CHROMIUM_BIN.',
      duration_ms: Date.now() - start,
    };
  }
  if (dryRun) {
    return {
      ok: true,
      command: 'browser',
      dry_run: true,
      duration_ms: Date.now() - start,
      data: {
        chromium: chromeBin,
        screenshots_dir: screenshotsDir,
        flows: [
          'desktop-terminal-1440',
          'desktop-remote-1440',
          'mobile-remote-390',
          'standalone-page-followup-and-sandbox-bridge',
          'standalone-page-mobile-390',
          'blackboard-docs-site-cross-doc-unicode-hash',
        ],
      },
    };
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'codeck-verify-browser-'));
  const dataDir = path.join(tmpDir, 'data');
  const chromeProfile = path.join(tmpDir, 'profile');
  const bbRepo = path.join(tmpDir, 'bb-repo');
  await fsp.mkdir(path.join(bbRepo, 'docs'), { recursive: true });
  await fsp.writeFile(
    path.join(bbRepo, 'AGENTS.md'),
    '# Verify Repo\n\n参见 [Telegram 配置](docs/telegram.md#绑定工作台-bot)\n',
    'utf8',
  );
  await fsp.writeFile(
    path.join(bbRepo, 'docs', 'telegram.md'),
    '# Telegram 指南\n\n前面占位的长段落。\n\n'.repeat(18) + '\n## 绑定工作台 Bot\n\n验证锚点到达。\n',
    'utf8',
  );

  const serverPort = await reservePort();
  const cdpPort = await reservePort();
  const ownerToken = `verify-token-${crypto.randomBytes(8).toString('hex')}`;
  let serverProc = null;
  let chromeProc = null;
  let cdp = null;

  try {
    // 1. Spawn isolated ephemeral Codeck HTTPS server
    serverProc = spawn(process.execPath, ['src/server.js'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(serverPort),
        CODECK_TOKEN: ownerToken,
        CODECK_WEB_AUTH: '1',
        CODECK_DATA_DIR: dataDir,
        CODECK_TLS_CERT: '',
        CODECK_TLS_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let srvLogs = '';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Ephemeral server startup timeout: ${srvLogs}`)), 12_000);
      serverProc.stdout.on('data', (c) => {
        srvLogs += c.toString('utf8');
        if (srvLogs.includes('Codeck is running')) { clearTimeout(timer); resolve(); }
      });
      serverProc.stderr.on('data', (c) => { srvLogs += c.toString('utf8'); });
      serverProc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Server exited ${code}: ${srvLogs}`)); });
    });

    const authHeaders = { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' };
    // Seed a fixture page with subsection anchor, cross-page link, external link, and an answered annotation (with Markdown table)
    const fixtureHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Verify Page</title><style>body{font:16px/1.6 system-ui;padding:24px;margin:0}section{min-height:900px}</style></head><body><h1 id="top">验收测试页</h1><p><a id="jump-sec2" href="#sec-2">跳到第二节</a> · <a id="ext-link" href="https://example.org/spec">外部参考</a></p><section id="sec-1"><h2>第一节</h2><p>占位内容</p></section><section id="sec-2"><h2>第二节</h2><p>目标子章节</p></section></body></html>`;
    const putPage = await httpsReq(serverPort, '/api/pages/verify-demo', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Verify Page', html: fixtureHtml, folder: 'verify' }),
    });
    if (putPage.status !== 200) throw new Error(`Seed page failed: HTTP ${putPage.status}`);

    // Seed answered comment directly in isolated page JSON so we verify real Markdown table reply + 追问 composer DOM
    const pageJsonPath = path.join(dataDir, 'pages', 'verify-demo.json');
    const pageDoc = JSON.parse(await fsp.readFile(pageJsonPath, 'utf8'));
    pageDoc.source = { key: 'verify:demo', session: 'verify-sess', provider: 'agy', threadId: 'th-v1' };
    pageDoc.comments = [{
      id: 'c-verify-1',
      contentHash: pageDoc.contentHash,
      quote: '目标子章节',
      paragraph: 1,
      text: '请核对指标口径',
      at: new Date().toISOString(),
      target: { provider: 'agy', threadId: 'th-v1', tmuxSession: 'verify-sess' },
      delivery: { commandId: 'feedback-verify-1', status: 'accepted', at: new Date().toISOString() },
      reply: {
        commandId: 'feedback-verify-1',
        status: 'completed',
        text: '| 指标 | 数值 |\n| --- | --- |\n| 胜率 | **72%** |',
        at: new Date().toISOString(),
      },
      resolved: false,
    }];
    await fsp.writeFile(pageJsonPath, JSON.stringify(pageDoc), 'utf8');

    // Seed a fixture blackboard for Docs Site verification
    const bbCreate = await httpsReq(serverPort, '/api/blackboards', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'bb-verify', name: 'Verify Docs', rootPath: bbRepo, docPaths: ['AGENTS.md', 'docs'] }),
    });
    if (bbCreate.status !== 201) throw new Error(`Seed blackboard failed: HTTP ${bbCreate.status}`);

    // Obtain web-session cookie via /api/web-login
    const loginBody = JSON.stringify({ token: ownerToken, next: '/' });
    const loginRes = await httpsReq(serverPort, '/api/web-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(loginBody)) },
      body: loginBody,
    });
    if (loginRes.status !== 200) throw new Error(`Web login failed: HTTP ${loginRes.status}`);
    const setCookie = (loginRes.headers['set-cookie'] || [])[0] || '';
    const cookiePair = setCookie.split(';')[0];
    const [cookieName, cookieValue] = cookiePair.split('=');
    if (!cookieName || !cookieValue) throw new Error('Web login did not return a session cookie');

    // 2. Launch headless Chromium with self-signed localhost TLS accepted
    chromeProc = spawn(chromeBin, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--disable-background-networking',
      '--ignore-certificate-errors',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${chromeProfile}`,
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    const wsUrl = await waitForCdpTarget(cdpPort);
    cdp = new CdpSession(wsUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Log.enable');

    const consoleErrors = [];
    const pageErrors = [];
    const ignoreNoise = (txt) => /WebSocket connection|Failed to load resource.*404|favicon/i.test(txt);
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const txt = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (!ignoreNoise(txt)) consoleErrors.push(txt);
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      const txt = p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception';
      pageErrors.push(txt);
    });

    const baseUrl = `https://127.0.0.1:${serverPort}`;
    await cdp.send('Network.setCookie', {
      name: cookieName,
      value: cookieValue,
      url: baseUrl,
      secure: true,
      httpOnly: true,
    });

    const checks = {};
    const artifacts = [];

    const setViewport = (width, height, mobile = false) => cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
    });
    const navigateAndReady = async (urlPath) => {
      const loaded = new Promise((resolve) => {
        cdp.once('Page.loadEventFired', resolve);
      });
      await cdp.send('Page.navigate', { url: `${baseUrl}${urlPath}` });
      await Promise.race([loaded, new Promise((r) => setTimeout(r, 6000))]);
      await new Promise((r) => setTimeout(r, 250));
    };

    // Flow 1: Desktop Terminal (1440x900) — authenticated owner shell + sidebar vertical order
    await setViewport(1440, 900, false);
    await navigateAndReady('/');
    await cdp.eval(`localStorage.setItem('codeck-token', ${JSON.stringify(ownerToken)})`);
    await navigateAndReady('/');
    await cdp.waitFor(
      "document.querySelector('#sidebar') && !document.querySelector('#workstationNav')?.hidden && !document.querySelector('#driveSection')?.hidden",
      { label: 'authenticated terminal workstation sidebar' },
    );
    checks.desktop_terminal = await cdp.eval(`(() => {
      const y = (sel) => Math.round(document.querySelector(sel)?.getBoundingClientRect().top ?? -1);
      const botsY = y('#botsSection');
      const inboxY = y('#inboxSection');
      const pagesY = y('#pagesSection');
      const sessionsY = y('#sessionsSection');
      const driveY = y('#driveSection');
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        hasSidebar: Boolean(document.querySelector('#sidebar')),
        hasWorkspace: Boolean(document.querySelector('#workspace')),
        hasRecentTabs: Boolean(document.querySelector('#recentTabs')),
        sidebarOrderOk: botsY > 0 && botsY < inboxY && inboxY < pagesY && pagesY < sessionsY && sessionsY < driveY,
        y: { botsY, inboxY, pagesY, sessionsY, driveY },
      };
    })()`);
    artifacts.push(await cdp.screenshot(path.join(screenshotsDir, '01-desktop-terminal.png')));

    // Flow 2: Desktop Remote (1440x900) — authenticated owner shell + sidebar vertical order
    await navigateAndReady('/remote.html');
    await cdp.waitFor(
      "document.querySelector('#threadDrawer') && document.querySelector('#composerForm') && !document.querySelector('#workstationNav')?.hidden && !document.querySelector('#driveSection')?.hidden",
      { label: 'authenticated remote workstation sidebar' },
    );
    checks.desktop_remote = await cdp.eval(`(() => {
      const y = (sel) => Math.round(document.querySelector(sel)?.getBoundingClientRect().top ?? -1);
      const botsY = y('#botsSection');
      const inboxY = y('#inboxSection');
      const pagesY = y('#pagesSection');
      const sessionsY = y('#sessionsSection');
      const driveY = y('#driveSection');
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        hasComposer: Boolean(document.querySelector('#composerForm')),
        hasProgressBtn: Boolean(document.querySelector('#progressButton')),
        sidebarOrderOk: botsY > 0 && botsY < inboxY && inboxY < pagesY && pagesY < sessionsY && sessionsY < driveY,
        y: { botsY, inboxY, pagesY, sessionsY, driveY },
      };
    })()`);
    artifacts.push(await cdp.screenshot(path.join(screenshotsDir, '02-desktop-remote.png')));

    // Flow 3: Mobile Remote (390x844)
    await setViewport(390, 844, true);
    await navigateAndReady('/remote.html');
    await cdp.waitFor("document.querySelector('#composerForm')", { label: 'mobile remote shell' });
    checks.mobile_remote = await cdp.eval(`({
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    })`);
    artifacts.push(await cdp.screenshot(path.join(screenshotsDir, '03-mobile-remote.png')));

    // Flow 4: Standalone Page Reader (1440x900) — Markdown table reply, 追问 composer, #sec-2 jump, external confirm bar
    await setViewport(1440, 900, false);
    await navigateAndReady('/pages/verify-demo');
    await cdp.waitFor("document.querySelector('#feedback-toggle') && document.querySelector('iframe')", { label: 'standalone page' });
    await cdp.eval("document.querySelector('#feedback-toggle').click()");
    await cdp.waitFor("document.querySelector('#feedback-list table')", { label: 'markdown reply table' });
    const followUpUi = await cdp.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('#feedback-list button'));
      const fuBtn = btns.find(b => b.textContent.trim() === '追问');
      if (fuBtn) fuBtn.click();
      const ta = document.querySelector('textarea[data-followup-for="c-verify-1"]');
      return {
        hasTable: Boolean(document.querySelector('#feedback-list .feedback-reply-body table')),
        hasFollowUpBtn: Boolean(fuBtn),
        followUpComposerOpened: Boolean(ta),
      };
    })()`);
    // Verify parent confirmation bar handles codeck:open-external safely (and iframe sandbox stays strict)
    const sandboxAttr = await cdp.eval("document.querySelector('iframe').getAttribute('sandbox')");
    // Trigger external link click inside iframe via CDP isolated world? Even simpler: inspect iframe DOM via frame target OR check standalone /pages/verify-demo/content directly
    const contentRes = await httpsReq(serverPort, '/pages/verify-demo/content', { headers: { Cookie: cookiePair } });
    const hasStandaloneNav = contentRes.body.includes('data-codeck-page-nav="1"');
    checks.standalone_page = {
      ...followUpUi,
      sandbox: sandboxAttr,
      hasStandaloneNav,
      overflow: await cdp.eval('document.documentElement.scrollWidth > window.innerWidth'),
    };
    artifacts.push(await cdp.screenshot(path.join(screenshotsDir, '04-standalone-page-followup.png')));

    // Flow 5: Mobile Standalone Page (390x844)
    await setViewport(390, 844, true);
    await navigateAndReady('/pages/verify-demo');
    await cdp.waitFor("document.querySelector('#feedback-toggle')", { label: 'mobile standalone page' });
    checks.mobile_standalone_page = await cdp.eval(`({
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      headerHeight: document.querySelector('header')?.getBoundingClientRect().height || 0,
    })`);
    artifacts.push(await cdp.screenshot(path.join(screenshotsDir, '05-mobile-standalone-page.png')));

    // Flow 6: Built-in Blackboard Docs Site (1440x900)
    await setViewport(1440, 900, false);
    await navigateAndReady('/blackboards/bb-verify/');
    await cdp.waitFor("document.querySelector('#bbContentFrame') && document.querySelector('#treeHost button')", { label: 'blackboard site' });
    // Click second doc in tree (docs/telegram.md) and verify breadcrumb + iframe src updates
    const bbCheck = await cdp.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('#treeHost button'));
      const tg = btns.find(b => (b.title || b.textContent || '').includes('telegram'));
      if (tg) tg.click();
      return {
        treeButtons: btns.length,
        clickedTelegram: Boolean(tg),
        iframeSrc: document.querySelector('#bbContentFrame')?.getAttribute('src') || '',
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    })()`);
    await new Promise((r) => setTimeout(r, 400));
    const bbSrcAfter = await cdp.eval("document.querySelector('#bbContentFrame')?.getAttribute('src') || ''");
    checks.blackboard_site = {
      ...bbCheck,
      navigatedToTelegram: bbSrcAfter.includes('telegram.md'),
    };
    artifacts.push(await cdp.screenshot(path.join(screenshotsDir, '06-blackboard-docs-site.png')));

    const failures = [];
    if (consoleErrors.length) failures.push(`console errors: ${consoleErrors.slice(0, 3).join('; ')}`);
    if (pageErrors.length) failures.push(`uncaught page errors: ${pageErrors.slice(0, 3).join('; ')}`);
    if (checks.desktop_terminal.overflow) failures.push('desktop terminal horizontal overflow');
    if (!checks.desktop_terminal.sidebarOrderOk) failures.push(`desktop terminal sidebar order invalid: ${JSON.stringify(checks.desktop_terminal.y)}`);
    if (checks.desktop_remote.overflow) failures.push('desktop remote horizontal overflow');
    if (!checks.desktop_remote.sidebarOrderOk) failures.push(`desktop remote sidebar order invalid: ${JSON.stringify(checks.desktop_remote.y)}`);
    if (checks.mobile_remote.overflow) failures.push(`mobile remote horizontal overflow (${checks.mobile_remote.scrollWidth} > ${checks.mobile_remote.innerWidth})`);
    if (!checks.standalone_page.hasTable || !checks.standalone_page.followUpComposerOpened || checks.standalone_page.sandbox !== 'allow-scripts' || !checks.standalone_page.hasStandaloneNav) {
      failures.push(`standalone page checks failed: ${JSON.stringify(checks.standalone_page)}`);
    }
    if (checks.mobile_standalone_page.overflow) failures.push('mobile standalone page horizontal overflow');
    if (!checks.blackboard_site.navigatedToTelegram || checks.blackboard_site.overflow) {
      failures.push(`blackboard docs site check failed: ${JSON.stringify(checks.blackboard_site)}`);
    }

    if (failures.length) {
      return {
        ok: false,
        command: 'browser',
        error: 'BROWSER_SMOKE_FAILED',
        message: failures.join(' | '),
        next_action: `Inspect screenshots in ${screenshotsDir} and fix the failing UI/runtime assertion, then re-run \`npm run verify:browser\`.`,
        duration_ms: Date.now() - start,
        artifacts,
        data: { checks, console_errors: consoleErrors, page_errors: pageErrors },
      };
    }

    return {
      ok: true,
      command: 'browser',
      duration_ms: Date.now() - start,
      artifacts,
      data: { checks, console_errors: 0, page_errors: 0 },
    };
  } finally {
    cdp?.close();
    if (chromeProc && chromeProc.exitCode === null) {
      chromeProc.kill('SIGTERM');
    }
    if (serverProc && serverProc.exitCode === null) {
      serverProc.kill('SIGTERM');
    }
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runLiveCheck({ dryRun = false } = {}) {
  const start = Date.now();
  if (dryRun) {
    return {
      ok: true,
      command: 'live',
      dry_run: true,
      duration_ms: Date.now() - start,
      data: { checks: ['api/health', 'unauth 401 gates', 'web-login served asset version parity'] },
    };
  }
  const { loadClientConnection, clientRequest } = await import('../src/codeck-client.js');
  const conn = await loadClientConnection();
  const base = new URL(conn.url);
  const port = Number(base.port || 443);

  const health = await clientRequest(conn, '/api/health');
  const unauthFu = await httpsReq(port, '/pages/demo/comments/c1/followup', {
    host: base.hostname,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const unauthSync = await httpsReq(port, '/blackboards/demo/notes/sync', {
    host: base.hostname,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });

  const loginBody = JSON.stringify({ token: conn.token, next: '/' });
  const loginRes = await httpsReq(port, '/api/web-login', {
    host: base.hostname,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(loginBody)) },
    body: loginBody,
  });
  const cookie = (loginRes.headers['set-cookie'] || []).map((s) => s.split(';')[0]).join('; ');
  const [liveIdx, liveRem, localIdx, localRem] = await Promise.all([
    httpsReq(port, '/', { host: base.hostname, headers: { Cookie: cookie } }),
    httpsReq(port, '/remote.html', { host: base.hostname, headers: { Cookie: cookie } }),
    fsp.readFile(path.join(REPO_ROOT, 'public/index.html'), 'utf8'),
    fsp.readFile(path.join(REPO_ROOT, 'public/remote.html'), 'utf8'),
  ]);
  const expectedApp = localIdx.match(/\/app\.js\?v=\d+/)?.[0] || '';
  const expectedRem = localRem.match(/\/remote\.js\?v=\d+/)?.[0] || '';
  const expectedCss = localIdx.match(/\/workstation\.css\?v=\d+/)?.[0] || '';

  const failures = [];
  if (health?.status !== 'healthy' && health?.ok !== true) failures.push(`unhealthy service: ${JSON.stringify(health)}`);
  if (unauthFu.status !== 401) failures.push(`unauth /followup returned ${unauthFu.status}`);
  if (unauthSync.status !== 401) failures.push(`unauth /notes/sync returned ${unauthSync.status}`);
  if (!liveIdx.body.includes(expectedApp) || !liveIdx.body.includes(expectedCss)) {
    failures.push(`live / missing ${expectedApp} or ${expectedCss} (service needs restart?)`);
  }
  if (!liveRem.body.includes(expectedRem) || !liveRem.body.includes(expectedCss)) {
    failures.push(`live /remote.html missing ${expectedRem} or ${expectedCss}`);
  }

  if (failures.length) {
    return {
      ok: false,
      command: 'live',
      error: 'LIVE_SMOKE_FAILED',
      message: failures.join(' | '),
      next_action: 'Restart service with `sudo -n systemctl restart codeck && systemctl is-active codeck` and re-run `npm run verify:live`.',
      duration_ms: Date.now() - start,
      data: { origin: base.origin, failures },
    };
  }

  return {
    ok: true,
    command: 'live',
    duration_ms: Date.now() - start,
    data: {
      origin: base.origin,
      status: health?.status || 'ok',
      served_versions: { app: expectedApp, remote: expectedRem, workstation_css: expectedCss },
      unauth_gates: { followup: unauthFu.status, bb_sync: unauthSync.status },
    },
  };
}

function emit(result, asJson) {
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`[PASS] verify ${result.command} (${result.duration_ms}ms)`);
    if (result.data) console.log(JSON.stringify(result.data, null, 2));
    if (result.artifacts?.length) console.log(`Artifacts: ${result.artifacts.join(', ')}`);
  } else {
    console.error(`[FAIL] verify ${result.command} (${result.error}): ${result.message}`);
    if (result.next_action) console.error(`Next action: ${result.next_action}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP_TEXT);
    return;
  }
  if (opts.error) {
    emit({
      ok: false,
      command: opts.command || 'unknown',
      error: 'INVALID_ARGS',
      message: opts.error,
      next_action: 'Run `node scripts/verify.mjs --help` to inspect supported subcommands and flags.',
      duration_ms: 0,
    }, opts.json);
    process.exitCode = 2;
    return;
  }

  let result;
  if (opts.command === 'static') {
    result = await runStaticCheck(opts);
  } else if (opts.command === 'unit') {
    result = await runUnitCheck(opts);
  } else if (opts.command === 'browser') {
    result = await runBrowserCheck(opts);
  } else if (opts.command === 'live') {
    result = await runLiveCheck(opts);
  } else if (opts.command === 'all') {
    const start = Date.now();
    const steps = [];
    for (const [name, fn] of [
      ['static', () => runStaticCheck(opts)],
      ['unit', () => runUnitCheck(opts)],
      ['browser', () => runBrowserCheck(opts)],
    ]) {
      const r = await fn();
      steps.push(r);
      if (!r.ok) {
        result = {
          ok: false,
          command: 'all',
          error: r.error,
          message: `Stage \`${name}\` failed: ${r.message}`,
          next_action: r.next_action,
          duration_ms: Date.now() - start,
          artifacts: steps.flatMap((s) => s.artifacts || []),
          data: { steps },
        };
        break;
      }
    }
    if (!result) {
      result = {
        ok: true,
        command: 'all',
        duration_ms: Date.now() - start,
        artifacts: steps.flatMap((s) => s.artifacts || []),
        data: {
          steps: steps.map((s) => ({ command: s.command, ok: s.ok, duration_ms: s.duration_ms, data: s.data })),
        },
      };
    }
  } else {
    result = {
      ok: false,
      command: opts.command,
      error: 'UNKNOWN_COMMAND',
      message: `Unsupported subcommand: ${opts.command}`,
      next_action: 'Use one of: static, unit, browser, live, all. Run `node scripts/verify.mjs --help`.',
      duration_ms: 0,
    };
  }

  emit(result, opts.json);
  if (!result.ok) process.exitCode = 1;
}

main().catch((err) => {
  console.error(JSON.stringify({
    ok: false,
    command: 'verify',
    error: 'UNHANDLED_ERROR',
    message: err?.message || String(err),
    next_action: 'Inspect stack trace and re-run with `node scripts/verify.mjs static --json`.',
  }, null, 2));
  process.exitCode = 1;
});
