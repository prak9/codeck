import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_LABELS,
  HANDOFF_CLIENT_OPTIONS,
  PROVIDERS,
  PROVIDER_IDS,
  SHELL_PROVIDER,
  createAuthorizedApiClient,
  escapeHtmlText,
  formatHandoffStatusMessage,
  formatRelativeTime,
  migrateOwnerToken,
  normalizeHandoffRequest,
  providerDetails,
  websocketProtocolToken,
} from '../public/session-client-core.js';

test('shared session client core exposes consistent provider descriptors and labels', () => {
  assert.deepEqual(PROVIDER_IDS, ['codex', 'claude', 'qodercli', 'agy']);
  assert.equal(AGENT_LABELS.agy.icon, 'G›');
  assert.equal(AGENT_LABELS.codex.name, 'Codex');
  assert.equal(providerDetails('shell'), SHELL_PROVIDER);
  assert.equal(providerDetails('claude'), PROVIDERS.claude);
  assert.equal(providerDetails('custom').short, 'custom');
  assert.equal(HANDOFF_CLIENT_OPTIONS.length, 5);
});

test('shared encoding, escaping, relative time, token migration, and API client behave deterministically', async () => {
  assert.equal(websocketProtocolToken('secret+token/1='), Buffer.from('secret+token/1=').toString('base64url'));
  assert.equal(escapeHtmlText('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');

  const now = 1_700_000_000_000;
  assert.equal(formatRelativeTime(now - 10_000, { now }), '刚刚');
  assert.equal(formatRelativeTime(0, { now, allowEmpty: true }), '');
  assert.match(formatRelativeTime(now - 5 * 60_000, { now }), /5分钟前/);

  const local = new Map();
  const session = new Map([['codeck-token', 'migrated-secret']]);
  const wrap = (map) => ({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) });
  assert.equal(migrateOwnerToken(wrap(local), wrap(session)), 'migrated-secret');
  assert.equal(local.get('codeck-token'), 'migrated-secret');

  let captured;
  const api = createAuthorizedApiClient({
    getToken: () => 'tok-123',
    fetchImpl: async (url, init) => {
      captured = { url, init };
      if (url === '/401') return new Response('', { status: 401 });
      if (url === '/204') return new Response(null, { status: 204 });
      if (url === '/400') return new Response(JSON.stringify({ error: '参数错误' }), { status: 400 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.deepEqual(await api('/ok'), { ok: true });
  assert.equal(captured.init.headers.Authorization, 'Bearer tok-123');
  assert.equal(await api('/204'), null);
  await assert.rejects(api('/401'), /UNAUTHORIZED/);
  await assert.rejects(api('/400'), /参数错误/);
});

test('shared handoff payload normalizer and status formatter handle cross-provider switches cleanly', () => {
  assert.deepEqual(
    normalizeHandoffRequest({ sourceProvider: 'agy', targetProvider: 'codex', note: '  切到 Codex  ' }),
    { client: 'codex', note: '切到 Codex', crossProvider: true },
  );
  const msg = formatHandoffStatusMessage({
    session: 'alpha',
    reset: true,
    sourceProvider: 'agy',
    realizedProvider: 'codex',
    copiedWorkfiles: 2,
    reboundTasks: 1,
    reboundBots: 1,
    briefSent: true,
  }, 'alpha');
  assert.match(msg, /AGY → Codex/);
  assert.match(msg, /继承 2 份工作文件/);
  assert.match(msg, /1 项任务、1 个 Bot/);
});

test('createAuthorizedApiClient binds default globalThis.fetch to globalThis (no browser Illegal invocation) and app.js initializes api before first use', async (t) => {
  const originalFetch = globalThis.fetch;
  let receivedThis = null;
  globalThis.fetch = async function strictBrowserFetch() {
    receivedThis = this;
    if (this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const api = createAuthorizedApiClient({ getToken: () => 'tok' });
  const result = await api('/api/sessions');
  assert.deepEqual(result, { sessions: [] });
  assert.equal(receivedThis, globalThis);

  const fs = await import('node:fs');
  const appSource = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const apiDeclPos = appSource.indexOf('const apiClient = createAuthorizedApiClient(');
  const firstUsePos = appSource.indexOf('bindTerminalTurnImages(');
  assert.ok(apiDeclPos > 0 && firstUsePos > 0 && apiDeclPos < firstUsePos,
    'app.js must initialize apiClient before bindTerminalTurnImages to avoid TDZ ReferenceError on load');
});
