import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createShareToken } from '../src/auth.js';
import { createWebSessionToken, WEB_SESSION_COOKIE } from '../src/web-session.js';

function httpsRequest(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers,
      rejectUnauthorized: false,
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('server.js hardening invariants: post-auth JSON limits, webAuthEnabled gate, final error handler', () => {
  const src = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const authIdx = src.indexOf('authenticateApiRequest);');
  const apiJsonIdx = src.indexOf('if (req.auth?.owner)');
  const controlPlaneIdx = src.indexOf('mountControlPlaneRoutes(');
  const errorHandlerIdx = src.indexOf('if (res.headersSent) return next(error);');

  assert.ok(authIdx > 0 && apiJsonIdx > authIdx, 'tiered /api JSON parser must mount after authenticateApiRequest');
  assert.ok(controlPlaneIdx > 0 && errorHandlerIdx > controlPlaneIdx, 'Express error handler must mount after mountControlPlaneRoutes');
  assert.match(src, /const web = evaluateWebSession\(req\);/, 'pageAuth and web gates must honor webAuthEnabled via evaluateWebSession');
  assert.match(src, /allowRawPtyWrite:\s*auth\.owner/, '/ws upgrade must restrict raw PTY writes to owner connections');
});

test('isolated HTTPS server resists malformed WS upgrade, honors webAuthEnabled on pageAuth, enforces post-auth JSON limits and preserves 4xx error statuses', { timeout: 20_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-server-hardening-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const reservation = net.createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));

  const ownerToken = 'hardening-owner-token-12345';
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      CODECK_TOKEN: ownerToken,
      CODECK_WEB_AUTH: '0',
      CODECK_DATA_DIR: dir,
      CODECK_TLS_CERT: '',
      CODECK_TLS_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  });

  let output = '';
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { output += chunk; if (output.includes('Codeck is running')) resolve(); });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Server exited ${code}: ${output}`)));
  });

  // 1. Malformed WebSocket upgrade URL returns 400 Bad Request without crashing server
  const rawUpgradeResponse = await new Promise((resolve, reject) => {
    const sock = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
      sock.write(
        'GET //bad:port/ws HTTP/1.1\r\n'
        + 'Host: 127.0.0.1\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
        + 'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    });
    let buf = '';
    sock.on('data', chunk => { buf += chunk.toString('utf8'); });
    sock.on('end', () => resolve(buf));
    sock.on('close', () => resolve(buf));
    sock.on('error', reject);
  });
  assert.match(rawUpgradeResponse, /^HTTP\/1\.1 400 Bad Request\r\n/);

  // Confirm server is still alive and healthy after malformed upgrade
  const health = await httpsRequest(port, '/api/health', {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(health.status, 200);

  // 2. pageAuth rejects signed web-session cookie when CODECK_WEB_AUTH=0
  const validCookie = `${WEB_SESSION_COOKIE}=${createWebSessionToken(ownerToken)}`;
  const pagesWithCookie = await httpsRequest(port, '/pages', {
    headers: { Cookie: validCookie },
  });
  assert.equal(pagesWithCookie.status, 401);

  // 3. Unauthenticated malformed JSON & oversized (>512KB) payloads to /api/pages, /pages/*, /blackboards/*
  //    MUST be rejected with 401 BEFORE any body parser runs (pre-auth parsing would fail with 400 or 413).
  const malformedJson = '{"broken":';
  const oversizedPayload = JSON.stringify({ title: 'x', html: 'A'.repeat(600_000) });
  for (const endpoint of ['/api/pages', '/pages/demo/comments', '/blackboards/demo/notes']) {
    const badRes = await httpsRequest(port, endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(malformedJson)) },
      body: malformedJson,
    });
    assert.equal(badRes.status, 401, `unauthenticated malformed JSON to ${endpoint} must return 401, not 400`);

    const bigRes = await httpsRequest(port, endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(oversizedPayload)) },
      body: oversizedPayload,
    });
    assert.equal(bigRes.status, 401, `unauthenticated oversized payload to ${endpoint} must return 401, not 413`);
  }

  const largePayload = JSON.stringify({ title: 'x', html: 'A'.repeat(40_000) });

  // Share token cannot use owner-only 20 MiB parser on /api/pages (capped at 16kb -> 413)
  const shareToken = createShareToken(ownerToken, 'research');
  const shareLarge = await httpsRequest(port, '/api/pages', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${shareToken}`,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(largePayload)),
    },
    body: largePayload,
  });
  assert.equal(shareLarge.status, 413);

  // Authenticated owner CAN publish a >16kb page via /api/pages AND submit >16kb UTF-8 owner payloads (e.g. Inbox proposals)
  const ownerLarge = await httpsRequest(port, '/api/pages', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(largePayload)),
    },
    body: largePayload,
  });
  assert.equal(ownerLarge.status, 201);

  const largeProposal = JSON.stringify({
    title: '长中文提案回归',
    summary: '测'.repeat(3_500),
    evidence: '证'.repeat(3_500),
    source: 'mission_loop',
    dispatchMode: 'project',
    project: { provider: 'codex', cwd: dir },
    prompt: '验证长中文提案可正常写入 Inbox',
  });
  assert.ok(Buffer.byteLength(largeProposal) > 20_000, 'test proposal payload must exceed legacy 16kb cap');
  const shareProposal = await httpsRequest(port, '/api/workstation/proposals', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${shareToken}`,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(largeProposal)),
    },
    body: largeProposal,
  });
  assert.equal(shareProposal.status, 413, 'share token must remain capped at 16kb');
  const ownerProposal = await httpsRequest(port, '/api/workstation/proposals', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(largeProposal)),
    },
    body: largeProposal,
  });
  assert.equal(ownerProposal.status, 201, 'owner >16kb Inbox proposal must succeed under 512kb owner parser');
  assert.equal(ownerProposal.headers['cache-control'], 'private, no-store');

  // Core /api/* admin/session/task routes always enforce Cache-Control: private, no-store
  for (const apiPath of ['/api/sessions', '/api/tasks', '/api/services']) {
    const apiRes = await httpsRequest(port, apiPath, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(apiRes.status, 200, `${apiPath} should return 200`);
    assert.equal(apiRes.headers['cache-control'], 'private, no-store', `${apiPath} must enforce private, no-store`);
  }

  // 4. Error handler mounted after mountControlPlaneRoutes preserves JSON 4xx statuses
  const badJson = await httpsRequest(port, '/api/workstation/bots', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      'Content-Type': 'application/json',
    },
    body: '{"broken":',
  });
  assert.equal(badJson.status, 400);
  assert.match(badJson.headers['content-type'] || '', /application\/json/);

  const missingBot = await httpsRequest(port, '/api/workstation/bots/nonexistent-bot-id/org', {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(missingBot.status, 404);
  assert.match(missingBot.headers['content-type'] || '', /application\/json/);

  // 5. Micro-Collector publishes to authenticated /collectors/:slug (outside opaque page sandbox) with nonce CSP + CSRF check
  const pubPayload = JSON.stringify({ title: '周报采集', entityKey: 'mission:smoke-col' });
  const pubCol = await httpsRequest(port, '/api/always-on/collectors/smoke-col/publish', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(pubPayload)),
    },
    body: pubPayload,
  });
  assert.equal(pubCol.status, 201);
  assert.equal(JSON.parse(pubCol.body).url, '/collectors/smoke-col');

  const colPage = await httpsRequest(port, '/collectors/smoke-col', {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(colPage.status, 200);
  assert.match(colPage.headers['content-security-policy'] || '', /connect-src 'self'/);
  assert.match(colPage.headers['content-security-policy'] || '', /script-src 'nonce-/);

  const submitPayload = JSON.stringify({ entityKey: 'mission:smoke-col', data: { observation: 'ok' } });
  const submitNoCsrf = await httpsRequest(port, '/collectors/smoke-col/submit', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(submitPayload)),
    },
    body: submitPayload,
  });
  assert.equal(submitNoCsrf.status, 403);

  const submitOk = await httpsRequest(port, '/collectors/smoke-col/submit', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      'Content-Type': 'application/json',
      'X-Codeck-Collector-Action': 'submit',
      'Content-Length': String(Buffer.byteLength(submitPayload)),
    },
    body: submitPayload,
  });
  assert.equal(submitOk.status, 201);
  assert.equal(JSON.parse(submitOk.body).ok, true);

  // 6. Nightly-review API sets Cache-Control: private, no-store, and uploads stay isolated inside CODECK_DATA_DIR/uploads
  const nrRes = await httpsRequest(port, '/api/nightly-reviews', {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(nrRes.status, 200);
  assert.equal(nrRes.headers['cache-control'], 'private, no-store');

  const uploadBody = Buffer.from('isolated-upload-check');
  const upRes = await httpsRequest(port, '/api/uploads/files?name=iso-check.txt', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(uploadBody.length),
    },
    body: uploadBody,
  });
  assert.equal(upRes.status, 201);
  const uploadedPath = JSON.parse(upRes.body).path;
  assert.ok(uploadedPath.startsWith(fs.realpathSync(path.join(dir, 'uploads'))), 'uploads must stay isolated inside CODECK_DATA_DIR/uploads');
  const dlRes = await httpsRequest(port, `/api/download?path=${encodeURIComponent(uploadedPath)}`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.body, 'isolated-upload-check');
});

test('CODECK_WEB_AUTH=1: pageAuth redirects only GET HTML navigations and returns 401 JSON for fetches and mutations', { timeout: 20_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeck-web-auth-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const reservation = net.createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));

  const ownerToken = 'web-auth-owner-token-67890';
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      CODECK_TOKEN: ownerToken,
      CODECK_WEB_AUTH: '1',
      CODECK_DATA_DIR: dir,
      CODECK_TLS_CERT: '',
      CODECK_TLS_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  });

  let output = '';
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { output += chunk; if (output.includes('Codeck is running')) resolve(); });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Server exited ${code}: ${output}`)));
  });

  // 1. Browser HTML navigations (including /blackboards/:id/doc/* paths containing /data/ or .json) redirect to /login.html?next=...
  for (const navPath of ['/blackboards', '/blackboards/demo/doc/docs/data/metrics.md', '/blackboards/demo/doc/docs/config.json']) {
    const htmlNav = await httpsRequest(port, navPath, {
      headers: { Accept: 'text/html,application/xhtml+xml', 'Sec-Fetch-Mode': 'navigate' },
    });
    assert.equal(htmlNav.status, 302, `${navPath} navigation must redirect to /login.html`);
    assert.equal(htmlNav.headers.location, `/login.html?next=${encodeURIComponent(navPath)}`);
  }

  // 2. Non-navigation JSON data endpoints and iframe content routes return 401 JSON (never 302 login HTML trapped by X-Frame-Options: DENY)
  for (const [dataPath, extraHeaders] of [
    ['/blackboards/demo/data/tree', { Accept: '*/*', 'Sec-Fetch-Mode': 'cors' }],
    ['/blackboards/demo/data/list', { Accept: '*/*', 'Sec-Fetch-Mode': 'cors' }],
    ['/blackboards/demo/data/sessions', { Accept: '*/*', 'Sec-Fetch-Mode': 'cors' }],
    ['/pages/demo/comments', { Accept: '*/*', 'Sec-Fetch-Mode': 'cors' }],
    ['/blackboards/demo/content?path=README.md&site=1', { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' }],
    ['/pages/demo/content', { Accept: 'text/html', 'Sec-Fetch-Mode': 'nested-navigate', 'Sec-Fetch-Dest': 'iframe' }],
  ]) {
    const res = await httpsRequest(port, dataPath, { headers: extraHeaders });
    assert.equal(res.status, 401, `${dataPath} must return 401 JSON without cookie`);
    assert.match(res.headers['content-type'] || '', /application\/json/);
    assert.ok(JSON.parse(res.body).error);
  }

  // 3. Mutating endpoints (notes, dispatch, review, collector submit, page feedback) return 401 JSON even if Accept includes text/html
  const body = JSON.stringify({ text: 'draft note' });
  for (const [method, endpoint] of [
    ['POST', '/blackboards/demo/notes'],
    ['POST', '/blackboards/demo/notes/sync'],
    ['DELETE', '/blackboards/demo/notes/n1'],
    ['POST', '/blackboards/demo/dispatch'],
    ['POST', '/blackboards/demo/review'],
    ['POST', '/collectors/smoke/submit'],
    ['POST', '/pages/demo/feedback'],
    ['POST', '/pages/demo/feedback/sync'],
    ['POST', '/pages/demo/comments/c1/followup'],
  ]) {
    const res = await httpsRequest(port, endpoint, {
      method,
      headers: {
        Accept: 'text/html,application/json',
        'Content-Type': 'application/json',
        ...(method === 'POST' ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}),
      },
      body: method === 'POST' ? body : null,
    });
    assert.equal(res.status, 401, `${method} ${endpoint} must return 401 JSON, never 302`);
    assert.match(res.headers['content-type'] || '', /application\/json/);
  }

  // 4. Web login sets signed cookie that unlocks /blackboards
  const loginBody = JSON.stringify({ token: ownerToken, next: '/blackboards' });
  const login = await httpsRequest(port, '/api/web-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(loginBody)) },
    body: loginBody,
  });
  assert.equal(login.status, 200);
  const setCookie = (login.headers['set-cookie'] || []).find(v => v.startsWith(`${WEB_SESSION_COOKIE}=`));
  assert.ok(setCookie, 'web-login must set signed web-session cookie');
  const cookieHeader = setCookie.split(';')[0];
  const authedBb = await httpsRequest(port, '/blackboards', {
    headers: { Cookie: cookieHeader, Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' },
  });
  assert.equal(authedBb.status, 200);

  // 5. Client-side fetch helpers reject redirects and non-JSON 200 responses
  const bbSiteSrc = fs.readFileSync(new URL('../src/blackboard-site.js', import.meta.url), 'utf8');
  const collectorSrc = fs.readFileSync(new URL('../src/always-on-feedback.js', import.meta.url), 'utf8');
  assert.match(bbSiteSrc, /redirect:\s*'error'/, 'blackboard-site api() must pass redirect: error');
  assert.match(bbSiteSrc, /if \(!isJson \|\| data === null\) throw new Error/, 'blackboard-site api() must reject non-JSON 200 HTML');
  assert.match(collectorSrc, /redirect:\s*'error'/, 'collector submit fetch must pass redirect: error');

  // 6. Expired validly-signed cookie clears stale cookie and does NOT trip authRateLimiter,
  //    whereas forged cookies also clear stale browser cookies AND trigger 429 after 10 attempts.
  const expiredCookie = `${WEB_SESSION_COOKIE}=${createWebSessionToken(ownerToken, Date.now() - 120_000, 60)}`;
  for (let i = 0; i < 12; i += 1) {
    const expRes = await httpsRequest(port, '/login.html', { headers: { Cookie: expiredCookie } });
    assert.equal(expRes.status, 200, 'validly signed expired cookie must never increment rate-limiter');
    if (i === 0) {
      assert.ok(
        (expRes.headers['set-cookie'] || []).some(v => v.startsWith(`${WEB_SESSION_COOKIE}=;`) && v.includes('Max-Age=0')),
        'expired cookie on /login.html must emit Max-Age=0 clear cookie',
      );
    }
  }
  const forgedCookie = `${WEB_SESSION_COOKIE}=${createWebSessionToken('wrong-guess-token', Date.now(), 3600)}`;
  const forgedPageRes = await httpsRequest(port, '/blackboards/demo/data/tree', {
    headers: { Cookie: forgedCookie, Accept: '*/*', 'Sec-Fetch-Mode': 'cors' },
  });
  assert.equal(forgedPageRes.status, 401);
  assert.ok(
    (forgedPageRes.headers['set-cookie'] || []).some(v => v.startsWith(`${WEB_SESSION_COOKIE}=;`) && v.includes('Max-Age=0')),
    'invalid cookie rejected by pageAuth must emit Max-Age=0 clear cookie to prevent browser self-lockout',
  );
  let got429 = false;
  for (let i = 0; i < 12; i += 1) {
    const forgedRes = await httpsRequest(port, '/login.html', { headers: { Cookie: forgedCookie } });
    if (forgedRes.status === 429) {
      got429 = true;
      assert.ok(Number(forgedRes.headers['retry-after']) >= 1);
      break;
    }
  }
  assert.equal(got429, true, 'forged __Host-codeck-web cookies must hit 429 rate-limiter');

  // 7. SIGTERM triggers graceful shutdown with exit code 0 and clean teardown log
  const exitPromise = once(child, 'exit');
  child.kill('SIGTERM');
  const [exitCode, exitSignal] = await exitPromise;
  assert.equal(exitCode, 0, `expected clean exit code 0 on SIGTERM, got code=${exitCode} signal=${exitSignal}`);
  assert.match(output, /Codeck shutdown complete \(SIGTERM\)/);
});
