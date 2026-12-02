// Real terminal UI with fixture terminals: switch, stale frames and network recovery; no real session input.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { handleTerminalConnection } from '../src/terminal-connection.js';
const { chromium } = await import(process.env.CODECK_PLAYWRIGHT_MODULE || 'playwright');
const root = fileURLToPath(new URL('../', import.meta.url));
const artifacts = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-terminal-stream-'));
let enabled = true;
let emitViewedImage;
const readNotices = [];
const vendors = { '/vendor/xterm/xterm.js': '@xterm/xterm/lib/xterm.js', '/vendor/xterm.css': '@xterm/xterm/css/xterm.css',
  '/vendor/fit/addon-fit.js': '@xterm/addon-fit/lib/addon-fit.js', '/vendor/webgl/addon-webgl.js': '@xterm/addon-webgl/lib/addon-webgl.js',
  '/vendor/web-links/addon-web-links.js': '@xterm/addon-web-links/lib/addon-web-links.js' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture');
  if (url.pathname.endsWith('/attention/read')) { let body = ''; for await (const part of req) body += part; readNotices.push(JSON.parse(body)); res.writeHead(204).end(); return; }
  if (url.pathname === '/api/services/telegram') {
    let body = ''; for await (const chunk of req) body += chunk;
    enabled = JSON.parse(body).enabled; res.setHeader('Content-Type', 'application/json'); return res.end('{}');
  }
  if (url.pathname === '/api/services') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ telegram: { configured: true, status: enabled ? 'connected' : 'disabled' } })); }
  if (url.pathname === '/api/sessions') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ sessions: [{ name: 'first', status: 'done', activityAt: Date.now(), checkpoint: { text: '已复现，正在验证', updatedAt: '2026-11-07T10:00:00Z', attention: { id: 'notice-1', kind: 'ended' } } }, { name: 'second', status: 'done', activityAt: Date.now() }], capabilities: { canManage: true, canWrite: true, canSwitchSession: true } })); }
  let file = path.join(root, 'public', url.pathname === '/' ? 'index.html' : url.pathname);
  if (vendors[url.pathname]) file = path.join(root, 'node_modules', vendors[url.pathname]);
  if (url.pathname.startsWith('/fonts/inter/')) file = path.join(root, 'node_modules/@fontsource-variable/inter', url.pathname.slice(13));
  if (url.pathname.startsWith('/fonts/noto-sans-sc/')) file = path.join(root, 'node_modules/@fontsource-variable/noto-sans-sc', url.pathname.slice(20));
  try { res.setHeader('Content-Type', { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' }[path.extname(file)] || 'application/octet-stream'); res.end(await fs.readFile(file)); }
  catch { res.writeHead(404).end(); }
});
const wss = new WebSocketServer({ server });
const terminalSockets = [], input = [];
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://fixture');
  if (url.pathname !== '/ws') { ws.send(JSON.stringify({ type: 'ready', providers: [] })); return; }
  terminalSockets.push(ws);
  void handleTerminalConnection(ws, url.searchParams.get('session'), { width: Number(url.searchParams.get('cols')), height: Number(url.searchParams.get('rows')) }, {
    canSwitchSession: true, outputFlowControl: true, outputFlowId: url.searchParams.get('flowId'), outputProtocol: 1,
    getLinkedWindowSessions: async () => [], preferLatestClientSize: async () => true,
    clampViewport: (cols, rows) => [cols, rows],
    submitTerminalInput: async (name, data) => input.push({ name, data }),
    writeTerminalInput: async (name, data) => input.push({ name, data }),
    scrollSession: async () => {},
    createTerminal: name => {
      const frame = 'SCREEN:' + name + '/' + terminalSockets.length;
      let timer;
      return { onData(callback) {
        if (name === 'first') emitViewedImage = () => {
          callback('\r\nViewed ');
          timer = setTimeout(() => callback('image fixture.png\r\n'), 75);
        };
        timer = setTimeout(() => callback(frame + '\r\n$ '), 20);
      },
        onExit() {}, write() {}, resize() {}, kill() { clearTimeout(timer); } };
    },
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true, ...(process.env.CODECK_BROWSER_EXECUTABLE ? { executablePath: process.env.CODECK_BROWSER_EXECUTABLE } : {}) });
try {
  for (const width of [390, 1365]) {
    const inputStart = input.length;
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    await context.addInitScript(() => {
      localStorage.setItem('codeck-token', 'fixture');
      let constructor;
      Object.defineProperty(window, 'Terminal', { configurable: true,
        get() { return constructor; },
        set(value) { constructor = new Proxy(value, { construct(target, args) {
          const terminal = new target(...args); window.fixtureTerminal = terminal; return terminal;
        } }); },
      });
    });
    console.log('Viewport', width);
    const page = await context.newPage(); const errors = [];
    page.setDefaultTimeout(15000);
    await page.route('**/api/sessions/*/workfiles?*', route => route.fulfill({ json: { identity: 'fixture', items: [], pages: [], archives: [] } }));
    page.on('pageerror', e => errors.push(e.message));
    const checkImages = process.argv.includes('--turn-images');
    let hasImage = false;
    if (checkImages) {
      await page.addInitScript(() => localStorage.setItem('codeck-local-input', '1'));
      await page.route('**/api/sessions', async route => {
        const response = await route.fetch();
        const snapshot = await response.json();
        snapshot.sessions[0].agent = { kind: 'codex', id: 'fixture-first' };
        if (route.request().headers().authorization === 'Bearer shared-fixture') {
          snapshot.sessions = snapshot.sessions.slice(0, 1);
          snapshot.capabilities = { canManage: false, canWrite: false };
        }
        await route.fulfill({ json: snapshot });
      });
      await page.route('**/api/agent-turn-images?*', async route => {
        const query = new URL(route.request().url()).searchParams;
        assert.equal(query.get('threadId'), 'fixture-first');
        assert.equal(query.get('latest'), '1');
        assert.equal(route.request().headers().authorization, 'Bearer fixture');
        await route.fulfill({ json: { turnId: 'current', settled: hasImage, images: hasImage
          ? [{ alt: 'fixture.png', url: '/api/agent-images/fixture.signature' }] : [] } });
      });
      await page.route('**/api/agent-images/fixture.signature', route => {
        assert.equal(route.request().headers().authorization, 'Bearer fixture');
        // 87×87 QR containing only "codeck fixture".
        return route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAFcAAABXAQAAAABZs+TBAAAA20lEQVR4nM2TMW7CUAyGP0Ok14WXHgApGXqBbkRCypUYEUtKp26cpxudwsYVIuAAeWFppQR3qkBCcbq1njz8+v3bnyzKT+mIa/1Vj9awyFtILv160TZ+Sws1PT/SsCQ8DMz1u19kex7S5FWzr+JPS6MSyTZdS79GFODLYbBAQ9n6PNmU/fdBwza5uHHtrBviuscZYmSO8IwD0SQz98q6Qni997/xEaVZPdVuiLubYmYWbeP38mU2wJ187qlsppp1ByPzCOC8Ock6tbl7jnFhzVKJGubQ7yP/7Ae/AaVjSPD6wAg+AAAAAElFTkSuQmCC', 'base64') });
      });
    }
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const screen = async name => page.waitForFunction(name => {
      const terminal = window.fixtureTerminal;
      if (!terminal) return false;
      return Array.from({ length: terminal.buffer.active.length }, (_, i) => terminal.buffer.active.getLine(i)?.translateToString(true)).join('\n').includes('SCREEN:' + name);
    }, name, { timeout: 20_000 });
    if (checkImages) {
      const firstRead = page.waitForResponse(r => r.url().includes('/api/agent-turn-images?'));
      await page.locator('[data-session="first"]').evaluate(el => el.click());
      await screen('first');
      await firstRead;
      const preview = page.locator('#terminalTurnImages');
      assert.equal(await preview.isHidden(), true);
      const draft = page.locator('#terminalVoiceDraft');
      await draft.fill('图片出现时保留草稿');
      // Codex can flush the image reference after the TUI has already printed the marker.
      const earlyRead = page.waitForResponse(r => r.url().includes('/api/agent-turn-images?'));
      emitViewedImage();
      await earlyRead;
      hasImage = true;
      await preview.locator('img:visible').waitFor();
      assert.equal(await preview.locator('img').evaluate(img => img.naturalWidth), 87);
      assert.equal(await draft.evaluate(el => document.activeElement === el), true);
      assert.equal(await draft.inputValue(), '图片出现时保留草稿');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await preview.locator('summary').click();
      assert.equal(await preview.locator('figure').isVisible(), false);
      await preview.locator('summary').click();
      await preview.locator('img:visible').waitFor();
      await preview.getByRole('button', { name: '放大图片：fixture.png' }).click();
      await page.locator('dialog.remote-image-dialog[open] img').waitFor();
      await page.getByRole('button', { name: '关闭图片预览' }).click();
      await page.screenshot({ path: path.join(artifacts, width + '-turn-image.png') });
      await page.locator('[data-session="second"]').evaluate(el => el.click());
      await screen('second');
      assert.equal(await preview.isVisible(), false);
      assert.equal(await preview.locator('img').count(), 0);
      await page.locator('[data-session="first"]').evaluate(el => el.click());
      await screen('first');
      await preview.locator('img:visible').waitFor();
      await page.goto(`http://127.0.0.1:${server.address().port}/?view=readable&session=first#share=shared-fixture`);
      await screen('first');
      emitViewedImage();
      await page.waitForTimeout(600);
      assert.equal(await preview.isHidden(), true, 'shared terminal never loads owner images');
      assert.equal(input.length, inputStart, 'preview never sends terminal input');
      assert.deepEqual(errors, []);
      await context.close();
      console.log('PASS', width, 'tool-only terminal image, enlarge, collapse, switch');
      continue;
    }
    if (process.argv.includes('--idle-input')) {
      await page.locator('[data-session="second"]').evaluate(el => el.click());
      await screen('second');
      // A suspended tab can return with an apparently open socket that lost its peer.
      const silent = terminalSockets.at(-1);
      const send = silent.send.bind(silent);
      silent.send = (value, ...args) => {
        if (Buffer.isBuffer(value) && value.toString().includes('"type":"pong"')) return;
        return send(value, ...args);
      };
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const expectedSocket = terminalSockets.length + 1;
      // Observe the terminal frame on the new transport; the session feed reconnects independently.
      await page.evaluate(() => {
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await screen('second/' + expectedSocket);
      assert.equal(input.length, inputStart, 'wake and reconnection must not synthesize a key');
      const key = 'k';
      await page.waitForFunction(() => document.activeElement === fixtureTerminal.textarea && !fixtureTerminal.options.disableStdin);
      await page.keyboard.type(key);
      for (let i = 0; i < 100 && input.length === inputStart; i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.deepEqual(input.slice(inputStart), [{ name: 'second', data: key }]);
      await page.screenshot({ path: path.join(artifacts, width + '-idle-input.png') });
      assert.deepEqual(errors, []);
      await context.close();
      console.log('PASS', width, 'background wake and first key on recovered session');
      continue;
    }
    await page.locator('#newButton').evaluate(el => el.click());
    await page.locator('input[name="client"][value="agy"]').check();
    const dialog = page.locator('#newDialog');
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await page.locator('#resumeSessionInput').isDisabled(), false);
    await page.screenshot({ path: path.join(artifacts, `${width}-agy-create.png`) });
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();

    await page.getByText('● 本轮有新结果 · 已复现，正在验证', { exact: true }).waitFor({ state: 'attached' });
    await page.locator('[data-session="first"]').evaluate(el => el.click());
    await screen('first'); console.log(width, 'first frame');
    await page.locator('#workfilesButton').click(); console.log(width, 'files opened');
    await page.getByText('暂无资料。上传文件或添加本次使用的链接。', { exact: true }).waitFor();
    await page.getByRole('button', { name: '关闭工作文件', exact: true }).click();
    assert.equal(readNotices.at(-1)?.id, 'notice-1');
    const socket = terminalSockets.at(-1);
    await page.locator('[data-session="second"]').evaluate(el => el.click());
    await screen('second'); console.log(width, 'second frame');
    // An old clear-screen frame must not unlock an old stream after switching.
    socket.send(Buffer.from(JSON.stringify({ type: 'terminalOutput', flowId: '1', epoch: 999, seq: 2, data: '\x1bc', reset: true })));
    socket.send(Buffer.from(JSON.stringify({ type: 'terminalOutput', flowId: '1', epoch: 999, seq: 7, data: 'STALE' })));
    const before = terminalSockets.length;
    socket.terminate();
    await new Promise(resolve => { const poll = setInterval(() => { if (terminalSockets.length > before) { clearInterval(poll); resolve(); } }, 50); setTimeout(() => { clearInterval(poll); resolve(); }, 5000).unref(); });
    await page.waitForFunction(() => document.querySelector('#terminalDisconnect').hidden, null, { timeout: 15000 });
    await screen('second'); console.log(width, 'second frame');
    assert.ok(terminalSockets.length > before, 'new transport established');
    const text = await page.evaluate(() => Array.from({ length: fixtureTerminal.buffer.active.length }, (_, i) => fixtureTerminal.buffer.active.getLine(i)?.translateToString(true)).join('\n'));
    assert.ok(!text.includes('STALE'));
    assert.equal(input.length, inputStart, 'recovery never injects user input');

    await page.screenshot({ path: path.join(artifacts, `${width}-recovery.png`) });
    assert.deepEqual(errors, []); await context.close();
    console.log(`PASS ${width}: identified output, session switch, stale reset rejected, disconnect recovery without input replay`);
  }
  console.log(`Artifacts: ${artifacts}`);
} finally { await browser.close(); for (const client of wss.clients) client.terminate(); wss.close(); await new Promise(resolve => server.close(resolve)); }
