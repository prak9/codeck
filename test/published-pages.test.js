import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import express from 'express';
import { createPageStore, mountPublishedPages } from '../src/published-pages.js';
import { authenticateToken, createShareToken } from '../src/auth.js';
import { formatClientResult, runCodeck } from '../src/codeck-client.js';

async function fixture(t, extra = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-pages-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = express(); app.use(express.json({ limit: '20mb' }));
  const store = createPageStore(dir);
  mountPublishedPages(app, { store, ...extra,
    apiAuth(req, res, next) { req.auth = authenticateToken('owner-secret', req.headers.authorization?.slice(7)); if (!req.auth) return res.sendStatus(401); next(); },
    pageAuth(req, res, next) { if (req.headers.cookie === 'fixture-login=yes') return next(); return res.redirect('/login.html'); },
  });
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (url, method = 'GET', body, token = 'owner-secret') => fetch(base + url, { method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { dir, base, call, store };
}
test('owner publishes, lists, updates and deletes durable pages; session shares cannot publish or read', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/api/pages', 'POST', { title: '报告', html: '<h1>hello</h1>' }, 'invalid')).status, 401);
  const share = createShareToken('owner-secret', 'research');
  assert.equal((await f.call('/api/pages', 'GET', null, share)).status, 403);
  const response = await f.call('/api/pages/demo', 'PUT', { title: '报告', html: '<h1>hello</h1>' });
  assert.equal(response.status, 200); assert.equal((await response.json()).url, '/pages/demo');
  assert.equal((await (await f.call('/api/pages')).json()).pages.length, 1);
  assert.equal((await createPageStore(f.dir).get('demo')).html, '<h1>hello</h1>');
  await f.call('/api/pages/demo', 'PUT', { title: '更新', html: '<p>updated</p>' });
  assert.equal((await (await f.call('/api/pages/demo')).json()).title, '更新');
  assert.equal((await f.call('/api/pages/demo', 'DELETE')).status, 204);
  assert.equal((await f.call('/api/pages/demo')).status, 404);
});
test('report publication snapshots the styled document, including its title, for readers and version checks', async t => {
  const f = await fixture(t);
  const input = { title: 'A & B', layout: 'report', html: '<h1>结论</h1><p>正文</p>' };
  const publish = value => f.call('/api/pages/brief', 'PUT', value);
  const first = await (await publish(input)).json();
  const { html } = await f.store.get('brief');
  assert.match(html, /<title>A &amp; B<\/title>/);
  assert.match(html, /\[data-theme="dark"\]/);
  assert.match(html, /--chart-indigo:/);
  assert.match(html, /id="themeToggle"/);
  assert.match(html, /@media print/);
  assert.doesNotMatch(html, /https?:\/\/cdn\.|fonts\.googleapis\.com/i);
  assert.ok(html.includes(input.html));
  assert.equal(first.contentHash, createHash('sha256').update(html).digest('hex'));
  const { url } = await f.store.createShare('brief');
  const sharedContent = new URL(url, f.base);
  sharedContent.pathname += '/content';
  assert.equal(await (await fetch(sharedContent)).text(), html);
  assert.equal((await (await publish(input)).json()).contentHash, first.contentHash);
  assert.equal((await publish({ ...input, layout: 'typo' })).status, 400);
  await publish({ title: '原版', html: input.html });
  assert.equal((await f.store.get('brief')).html, input.html);
});
test('published content requires login and carries sandbox CSP; wrapper title cannot inject HTML', async t => {
  const f = await fixture(t);
  await f.call('/api/pages/demo', 'PUT', { title: '</title><script>bad()</script>', html: '<script>window.example=1</script>' });
  const unauth = await fetch(f.base + '/pages/demo', { redirect: 'manual' }); assert.equal(unauth.status, 302);
  const page = await fetch(f.base + '/pages/demo', { headers: { Cookie: 'fixture-login=yes' } });
  const html = await page.text(); assert.ok(!html.includes('<script>bad()')); assert.match(html, /sandbox="allow-scripts"/);
  const content = await fetch(f.base + '/pages/demo/content', { headers: { Cookie: 'fixture-login=yes' } });
  assert.match(content.headers.get('content-security-policy'), /sandbox allow-scripts/);
  assert.match(content.headers.get('content-security-policy'), /connect-src 'none'/);
  assert.equal(content.headers.get('cache-control'), 'no-store');
  assert.match(await content.text(), /window.example=1/);
});
test('page IDs cannot escape storage and larger HTML is accepted without the ordinary 16KB API limit', async t => {
  const f = await fixture(t);
  await assert.rejects(f.store.put('../escape', { title: 'bad', html: 'bad' }), /标识/);
  await assert.rejects(f.store.put('valid', { title: 'missing' }), /HTML/);
  const large = '<p>' + '内容'.repeat(12000) + '</p>';
  assert.equal((await f.call('/api/pages/large', 'PUT', { title: '长文', html: large })).status, 200);
  assert.equal((await f.store.get('large')).html, large);
});

test('page share is scoped, durable, revocable and survives content updates without granting API access', async t => {
  const f = await fixture(t);
  await f.store.put('demo', { title: '报告', html: '<h1>shared</h1>' });
  await f.store.put('other', { title: 'private', html: 'private' });
  const response = await f.call('/api/pages/demo/share', 'POST');
  assert.equal(response.status, 201);
  const { url } = await response.json();
  const token = new URL(url, f.base).searchParams.get('share');
  assert.ok(token?.length >= 40);
  const wrapper = await fetch(f.base + url);
  assert.equal(wrapper.status, 200);
  assert.equal(wrapper.headers.get('referrer-policy'), 'no-referrer');
  assert.match(await wrapper.text(), new RegExp(`/pages/demo/content\\?share=${token}`));
  const contentUrl = `/pages/demo/content?share=${token}`;
  assert.equal(await (await fetch(f.base + contentUrl)).text(), '<h1>shared</h1>');
  assert.equal((await fetch(f.base + `/pages/other?share=${token}`)).status, 404);
  assert.equal((await f.call('/api/pages', 'GET', null, token)).status, 401);
  assert.equal((await f.call('/api/pages/demo/share', 'DELETE', null, token)).status, 401);
  await f.store.put('demo', { title: '更新', html: 'updated' });
  assert.equal(await (await fetch(f.base + contentUrl)).text(), 'updated');
  assert.equal((await createPageStore(f.dir).readSharedPage('demo', token)).html, 'updated');
  const rotated = await (await f.call('/api/pages/demo/share', 'POST')).json();
  assert.equal((await fetch(f.base + url)).status, 404);
  assert.equal((await fetch(f.base + rotated.url)).status, 200);
  assert.equal((await f.call('/api/pages/demo/share', 'DELETE')).status, 204);
  assert.equal((await fetch(f.base + rotated.url)).status, 404);
  const last = await (await f.call('/api/pages/demo/share', 'POST')).json();
  await f.store.remove('demo');
  await f.store.put('demo', { title: '新页面', html: 'new' });
  assert.equal((await fetch(f.base + last.url)).status, 404);
});

test('concurrent content update cannot restore revoked sharing', async t => {
  const f = await fixture(t);
  await f.store.put('demo', { title: 'before', html: 'before' });
  const { url } = await f.store.createShare('demo');
  await Promise.all([
    f.store.put('demo', { title: 'after', html: 'after' }),
    f.store.revokeShare('demo'),
  ]);
  assert.equal((await f.store.get('demo')).html, 'after');
  assert.equal((await fetch(f.base + url)).status, 404);
});

test('owner page has share controls; cookie mutation requires explicit header and rejects share visitors', async t => {
  const f = await fixture(t);
  await f.store.put('demo', { title: '报告', html: 'hello' });
  const ownerPage = await fetch(f.base + '/pages/demo', { headers: { Cookie: 'fixture-login=yes' } });
  assert.match(await ownerPage.text(), /id="share-page"/);
  const request = (headers, method = 'POST', suffix = '') => fetch(f.base + '/pages/demo/share' + suffix, { method, headers, redirect: 'manual' });
  assert.equal((await request({ Cookie: 'fixture-login=yes' })).status, 403);
  const headers = { Cookie: 'fixture-login=yes', 'X-Codeck-Page-Action': 'share' };
  const response = await request(headers);
  assert.equal(response.status, 201);
  const { url } = await response.json();
  assert.doesNotMatch(await (await fetch(f.base + url)).text(), /id="share-page"/);
  assert.equal((await request({ 'X-Codeck-Page-Action': 'share' }, 'DELETE')).status, 302);
  assert.equal((await request(headers, 'DELETE', '?' + url.split('?')[1])).status, 404);
  assert.equal((await request(headers, 'DELETE')).status, 204);
  assert.equal((await fetch(f.base + url)).status, 404);
});

test('publishing the same source concurrently or after restart updates one page and retains sharing', async t => {
  const f = await fixture(t);
  const source = { key: '/project:reports/research.html', session: 'research', revision: 'abc123' };
  const publish = html => f.call('/api/pages/publish', 'POST', { title: '研究', html, source });
  const responses = await Promise.all([publish('first'), publish('second')]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  const [a, b] = await Promise.all(responses.map(r => r.json()));
  assert.equal(a.id, b.id);
  assert.equal((await f.store.list()).length, 1);
  const shared = await f.store.createShare(a.id);
  const restarted = createPageStore(f.dir);
  const updated = await restarted.publish({ title: '更新', html: 'third', source: { ...source, revision: 'def456' } });
  assert.equal(updated.id, a.id);
  assert.equal(updated.source.revision, 'def456');
  assert.equal(updated.contentHash.length, 64);
  assert.equal((await fetch(f.base + shared.url)).status, 200);
  await assert.rejects(restarted.put(a.id, { title: 'bad', html: 'bad', source: { key: 'different' } }), /来源/);
});

test('paragraph feedback is versioned, durable, batched once; unknown delivery is never replayed', async t => {
  const f = await fixture(t);
  const page = await f.store.publish({ title: '报告', html: '<p>原结论</p>', source: { key: 'report', session: 'research' } });
  const target = { tmuxSession: 'research', provider: 'codex', threadId: 'thread1' };
  const comment = await f.store.addComment(page.id, { contentHash: page.contentHash, quote: '原结论', text: '请补证据', paragraph: 0 }, target);
  await f.store.publish({ title: '报告', html: '<p>新结论</p>', source: { key: 'report', session: 'research' } });
  assert.equal((await f.store.get(page.id)).comments[0].contentHash, page.contentHash);
  let calls=0;
  const send=async (_target, text) => { calls++; assert.match(text,/原结论/); throw new Error('lost ack'); };
  await Promise.all([f.store.sendComments(page.id,[comment.id],send), f.store.sendComments(page.id,[comment.id],send)]);
  assert.equal(calls,1);
  const restarted=createPageStore(f.dir);
  await restarted.sendComments(page.id,[comment.id],send); assert.equal(calls,1);
  assert.equal((await restarted.get(page.id)).comments[0].delivery.status,'unknown');
});


test('feedback HTTP requires owner action, refuses stale versions and cannot target a replacement source session', async t => {
  let target = { provider: 'codex', threadId: 'old', tmuxSession: 'research' }, sends = 0;
  const f = await fixture(t, { resolveTarget: async () => target, sendFeedback: async () => { sends++; } });
  const page = await (await f.call('/api/pages/publish', 'POST', { title: 'report', html: '<p>hello</p>', source: { key: 'source', session: 'research' } })).json();
  const body = { contentHash: page.contentHash, quote: 'hello', text: 'verify' };
  const url = `/pages/${page.id}/comments`;
  assert.equal((await fetch(f.base + url, { method: 'POST', headers: { Cookie: 'fixture-login=yes', 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status, 403);
  const headers = { Cookie: 'fixture-login=yes', 'Content-Type': 'application/json', 'X-Codeck-Page-Action': 'feedback' };
  const comment = await (await fetch(f.base + url, { method: 'POST', headers, body: JSON.stringify(body) })).json();
  assert.ok(comment.id);
  assert.equal((await f.call(`/api/pages/${page.id}/comments`, 'POST', { ...body, contentHash: 'stale' })).status, 409);
  const share = await f.store.createShare(page.id);
  assert.equal((await fetch(f.base + url + '?' + share.url.split('?')[1])).status, 404);
  target = { ...target, threadId: 'new' };
  assert.equal((await f.call(`/api/pages/${page.id}/comments`, 'POST', body)).status, 409);
  assert.equal(sends, 0);
});

test('evidence is bound to exact content and revision, escapes markup and stays private on share links', async t => {
  const f = await fixture(t);
  const source = { key: 'evidence-report', revision: 'abc1234' };
  const evidence = { version: 'abc1234', summary: '已验证核心路径', checks: [{ method: 'browser journey', result: 'passed', reference: '/tmp/report.html' }], limitations: ['尚未真机验证 <script>bad()</script>'] };
  const a = await f.store.publish({ title: '结果', html: '<p>v1</p>', source, evidence });
  assert.equal((await f.store.get(a.id)).evidence.contentHash, a.contentHash);
  const body = await (await fetch(f.base + a.url, { headers: { Cookie: 'fixture-login=yes' } })).text();
  assert.match(body, /尚未真机验证/); assert.doesNotMatch(body, /<script>bad\(\)<\/script>/);
  const shared=await f.store.createShare(a.id);assert.doesNotMatch(await (await fetch(f.base+shared.url)).text(), /尚未真机验证/);
  await f.store.publish({ title:'结果', html:'<p>v1</p>', source }); assert.ok((await f.store.get(a.id)).evidence);
  await f.store.publish({ title:'结果', html:'<p>v2</p>', source }); assert.equal((await f.store.get(a.id)).evidence,undefined);
  await f.store.publish({ title:'结果', html:'<p>v2</p>', source, evidence });
  await f.store.publish({ title:'结果', html:'<p>v2</p>', source:{...source,revision:'def5678'} });assert.equal((await f.store.get(a.id)).evidence,undefined);
});

test('folder publications retain their directory, stay login-only by default, and support explicit expiring share links', async t => {
  const f = await fixture(t);
  const value = { title: 'Weekly', html: '<p>report</p>' };
  await f.store.put('week', { ...value, folder: 'weekly_report' });
  await f.store.put('week', value);
  assert.equal((await f.store.list())[0].folder, 'weekly_report');
  for (const route of ['/pages?folder=weekly_report', '/pages/week', '/pages/week/content']) {
    assert.equal((await fetch(f.base + route, { redirect: 'manual' })).status, 302);
  }
  const listing = await fetch(f.base + '/pages?folder=weekly_report', { headers: { Cookie: 'fixture-login=yes' } });
  assert.match(await listing.text(), /href="\/pages\/week"/);

  const ownerView = await (await fetch(f.base + '/pages/week', { headers: { Cookie: 'fixture-login=yes' } })).text();
  assert.match(ownerView, /id="share-page"/);
  assert.match(ownerView, /id="share-ttl"/);

  const shared = await f.store.createShare('week', { ttl: '24h' });
  assert.ok(shared.expiresAt);
  const ttlMs = Date.parse(shared.expiresAt) - Date.now();
  assert.ok(ttlMs > 23 * 60 * 60_000 && ttlMs <= 24 * 60 * 60_000 + 5_000);
  assert.equal((await fetch(f.base + shared.url)).status, 200);
  // Folder listing itself remains strictly login-only even when a page inside it is shared.
  assert.equal((await fetch(f.base + '/pages?folder=weekly_report', { redirect: 'manual' })).status, 302);

  await assert.rejects(f.store.createShare('week', { ttl: '999d' }), { status: 400 });

  // Expired share links are rejected.
  const token = new URL(shared.url, f.base).searchParams.get('share');
  const expired = await f.store.createShare('week', { ttl: '7d', now: Date.now() - 8 * 24 * 60 * 60_000 });
  assert.equal((await fetch(f.base + expired.url)).status, 404);
  assert.equal(await f.store.readSharedPage('week', token), false);
});

test('moving a report to Pages root preserves its direct link and explicit share controls', async t => {
  const f = await fixture(t);
  const report = { title: 'Weekly', html: '<p>data</p>' };
  await f.store.put('week', { ...report, folder: 'weekly_report' });
  await f.store.put('week', { ...report, folder: null });
  await f.store.put('week', report);
  assert.equal((await f.store.list())[0].folder, undefined);
  const shared = await f.store.createShare('week');
  assert.ok(shared.expiresAt);
  assert.equal((await fetch(f.base + shared.url)).status, 200);
  const index = await fetch(f.base + '/pages', { headers: { Cookie: 'fixture-login=yes' } });
  const html = await index.text();
  const reportPage = await fetch(f.base + '/pages/week', { headers: { Cookie: 'fixture-login=yes' } });
  for (const body of [html, await reportPage.text()]) assert.match(body, /href="\/">← 返回主界面<\/a>/);
  assert.match(html, /href="\/pages\/week"/);
  assert.doesNotMatch(html, /未归档|weekly_report/);
});

test('Workstation Pages sidebar exposes direct 7-day secure share and sidebar quick-delete actions', async () => {
  const [source, wsCss] = await Promise.all([
    fs.readFile(new URL('../public/workstation.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/workstation.css', import.meta.url), 'utf8'),
  ]);
  assert.match(source, /station-page-share/);
  assert.match(source, /\/api\/pages\/'\s*\+\s*encodeURIComponent\(page\.id\)\s*\+\s*'\/share/);
  assert.match(source, /ttl:\s*'7d'/);
  assert.match(source, /async function runSidebarQuickDeletePage\(/);
  assert.match(source, /delBtn\.dataset\.quickDeletePage = item\.id/);
  assert.match(source, /workspaceTabs\?\.close\(`page:\$\{item\.id\}`/);
  assert.match(source, /activePagesHandle\?\.removePage\?\.\(item\.id\)/);
  assert.match(wsCss, /\.station-nav \.station-preview-quick-btn\.is-danger:hover/);
  assert.match(wsCss, /@media \(hover: none\), \(pointer: coarse\)[\s\S]*?\.station-preview-item\.has-quick \.station-preview-quick/s);
});

test('markdown layout renders callouts, metrics, wrapped tables, sticky TOC, inlined images, and preserves clean source', async t => {
  const f = await fixture(t);
  const pngDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const markdown = [
    '# 周度实盘复盘',
    '',
    '> [!WARNING]',
    '> 实盘净收益落后模拟盘，主因是开盘前 15 分钟滑点。',
    '',
    '```metrics',
    '实盘净盈亏: -1.82 万 | 5 日合计',
    '模拟净盈亏: +4.35 万 | 同期 MC5',
    '```',
    '',
    '## 一、净值对比',
    '',
    '![5日实盘与模拟净值曲线](./charts/pnl.png)',
    '',
    '## 二、分品种明细',
    '',
    '| 品种 | 实盘 | 模拟 |',
    '|---|---:|---:|',
    '| 铁矿 i | -1.40 万 | +1.90 万 |',
    '',
    '## 三、下周行动项',
    '',
    '1. 收紧开盘前 5 分钟吃单阈值。',
  ].join('\n');

  const res = await f.call('/api/pages/weekly-md', 'PUT', {
    title: '周度实盘复盘',
    layout: 'markdown',
    folder: '期货日报',
    markdown,
    images: { './charts/pnl.png': pngDataUri },
  });
  assert.equal(res.status, 200);
  const saved = await f.store.get('weekly-md');
  assert.equal(saved.layout, 'markdown');
  assert.equal(saved.markdown, markdown, 'stored markdown keeps clean relative image paths without base64 noise');
  assert.match(saved.html, /class="callout callout-warn"/);
  assert.match(saved.html, /<dl class="metrics"><div><dt>实盘净盈亏<\/dt><dd>-1\.82 万<small>5 日合计<\/small><\/dd><\/div>/);
  assert.match(saved.html, /<div class="table-wrap"><table>/);
  assert.match(saved.html, /<aside class="toc-rail"/);
  assert.match(saved.html, /<figure class="md-figure"><img src="data:image\/png;base64,/);
  assert.match(saved.html, /<figcaption>5日实盘与模拟净值曲线<\/figcaption>/);
  assert.match(saved.html, /id="copyMarkdown"/);
  assert.match(saved.html, /id="themeToggle"/);
  assert.equal((await f.call('/api/pages/bad-img', 'PUT', {
    title: 'Bad', layout: 'markdown', markdown: '![x](./x.png)', images: { './x.png': 'javascript:alert(1)' },
  })).status, 400);

  // Download standalone HTML works for owner and share visitors without injecting Codeck's picker script.
  const ownerDownload = await fetch(f.base + '/pages/weekly-md/content?download=1', { headers: { Cookie: 'fixture-login=yes' } });
  assert.equal(ownerDownload.status, 200);
  assert.match(ownerDownload.headers.get('content-disposition') || '', /attachment;.*weekly-md\.html/);
  assert.equal(await ownerDownload.text(), saved.html);
  const shared = await f.store.createShare('weekly-md');
  const shareToken = new URL(shared.url, f.base).searchParams.get('share');
  const sharedDownload = await fetch(`${f.base}/pages/weekly-md/content?share=${shareToken}&download=1`);
  assert.equal(sharedDownload.status, 200);
  assert.equal(await sharedDownload.text(), saved.html);
});

test('owner can delete from reader page and run dry-run/real batch cleanup by ids, folder, age, or keepLatest; share visitors are blocked', async t => {
  const f = await fixture(t);
  await f.store.put('p-old', { title: '旧报告', folder: 'quant', html: '<p>old</p>' });
  await f.store.put('p-mid', { title: '中报告', folder: 'quant', html: '<p>mid</p>' });
  await f.store.put('p-new', { title: '新报告', folder: 'quant', html: '<p>new</p>' });
  await f.store.put('p-other', { title: '其他目录', folder: 'other', html: '<p>other</p>' });
  await f.store.put('p-root', { title: '未归档', html: '<p>root</p>' });

  // Rewrite updatedAt on disk to deterministic timestamps for age/keepLatest sorting.
  const stamps = {
    'p-old': '2026-10-01T00:00:00.000Z',
    'p-mid': '2026-12-10T00:00:00.000Z',
    'p-new': '2026-12-22T00:00:00.000Z',
    'p-other': '2026-10-01T00:00:00.000Z',
    'p-root': '2026-10-01T00:00:00.000Z',
  };
  for (const [id, ts] of Object.entries(stamps)) {
    const filePath = path.join(f.dir, `${id}.json`);
    const data = JSON.parse(await fs.readFile(filePath, 'utf8'));
    data.updatedAt = ts;
    await fs.writeFile(filePath, JSON.stringify(data));
  }

  // Empty cleanup payload is rejected to prevent accidental full wipe.
  assert.equal((await f.call('/api/pages/cleanup', 'POST', {})).status, 400);

  // Share token cannot call cleanup API.
  const share = createShareToken('owner-secret', 'research');
  assert.equal((await f.call('/api/pages/cleanup', 'POST', { folder: 'quant', keepLatest: 1 }, share)).status, 403);

  // Dry-run cleanup by folder + keepLatest previews without deleting.
  const dry = await (await f.call('/api/pages/cleanup', 'POST', { folder: 'quant', keepLatest: 1, dryRun: true })).json();
  assert.equal(dry.dryRun, true);
  assert.equal(dry.matchedCount, 2);
  assert.equal(dry.deletedCount, 0);
  assert.deepEqual(dry.matched.map(p => p.id), ['p-mid', 'p-old']);
  assert.equal((await f.store.list()).length, 5);

  // Real cleanup by folder + olderThanDays deletes only p-old (leaves p-mid, p-new, p-other, p-root intact).
  const ageRes = await f.store.cleanup({
    folder: 'quant',
    olderThanDays: 30,
    now: Date.parse('2026-12-22T12:00:00.000Z'),
  });
  assert.equal(ageRes.deletedCount, 1);
  assert.deepEqual(ageRes.deletedIds, ['p-old']);
  assert.equal((await f.store.list()).length, 4);

  // Reader page HTML shows delete button for owner, never for share guest.
  const ownerHtml = await (await fetch(f.base + '/pages/p-mid', { headers: { Cookie: 'fixture-login=yes' } })).text();
  assert.match(ownerHtml, /id="delete-page"/);
  const { url: shareUrl } = await f.store.createShare('p-mid');
  const guestHtml = await (await fetch(f.base + shareUrl)).text();
  assert.doesNotMatch(guestHtml, /id="delete-page"/);

  // Reader DELETE /pages/:id enforces CSRF header, non-cross-site, and owner session (never share token).
  const shareTok = new URL(shareUrl, f.base).searchParams.get('share');
  assert.equal((await fetch(`${f.base}/pages/p-mid?share=${shareTok}`, { method: 'DELETE', headers: { 'X-Codeck-Page-Action': 'delete' } })).status, 403);
  assert.equal((await fetch(f.base + '/pages/p-mid', { method: 'DELETE', headers: { Cookie: 'fixture-login=yes' } })).status, 403);
  assert.equal((await fetch(f.base + '/pages/p-mid', { method: 'DELETE', headers: { Cookie: 'fixture-login=yes', 'X-Codeck-Page-Action': 'delete', 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await fetch(f.base + '/pages/p-mid', { method: 'DELETE', headers: { Cookie: 'fixture-login=yes', 'X-Codeck-Page-Action': 'delete', 'Sec-Fetch-Site': 'same-origin' } })).status, 204);
  assert.equal((await f.call('/api/pages/p-mid')).status, 404);

  // Batch cleanup by explicit ids + CLI delete/cleanup formatting.
  const byIds = await (await f.call('/api/pages/cleanup', 'POST', { ids: ['p-root'] })).json();
  assert.deepEqual(byIds.deletedIds, ['p-root']);
  assert.equal((await f.store.list()).length, 2);

  const cliCleanup = await runCodeck(['page', 'cleanup', '--folder', 'quant', '--keep-latest', '0', '--dry-run'], { url: 'https://127.0.0.1:4310' }, {
    request: async (_c, endpoint, method, body) => (await f.call(endpoint, method, body)).json(),
  });
  assert.match(formatClientResult(cliCleanup), /试算匹配 1 个页面/);

  const cliDel = await runCodeck(['page', 'delete', 'p-other'], { url: 'https://127.0.0.1:4310' }, {
    request: async (_c, endpoint, method, body) => {
      const res = await f.call(endpoint, method, body);
      assert.equal(res.status, 204);
      return {};
    },
  });
  assert.match(formatClientResult(cliDel), /已删除页面 p-other/);
});

test('sendComments records unknown on unconfirmed delivery, renameSession cascades pages, and uppercase </SCRIPT> is escaped', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-pages-review-fixes-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = createPageStore(dir);
  const page = await store.publish({
    title: 'Script Escape Test',
    layout: 'markdown',
    markdown: 'Example tag: </SCRIPT><script>alert(1)</script>',
    source: { key: 'rename:test', session: 'old-sess', provider: 'agy', threadId: 'th-1' },
  });
  const full = await store.get(page.id);
  const mdSourceBlock = full.html.match(/<script type="text\/plain" id="markdownSource">([\s\S]*?)<\/script>/)?.[1] || '';
  assert.doesNotMatch(mdSourceBlock, /<\/script/i, 'case-insensitive closing script tag inside markdownSource must be escaped');
  assert.match(mdSourceBlock, /<\\\/script/i);
  const comment = await store.addComment(page.id, {
    quote: 'Example tag',
    text: 'Check this',
    paragraph: 0,
    contentHash: full.contentHash,
  }, { provider: 'agy', threadId: 'th-1', tmuxSession: 'old-sess' });

  const moved = await store.renameSession('old-sess', 'new-sess', { provider: 'agy', threadId: 'th-1' });
  assert.equal(moved, 1);
  const afterRename = await store.get(page.id);
  assert.equal(afterRename.source.session, 'new-sess');
  assert.equal(afterRename.comments[0].target.tmuxSession, 'new-sess');

  const delivery = await store.sendComments(page.id, [comment.id], async () => ({ submissionStatus: 'unconfirmed' }));
  assert.equal(delivery.status, 'unknown');
  assert.match(delivery.error, /未确认/);
});

test('renderMarkdownDocument inlines non-ASCII and spaced local images after markdown-it URL encoding', async t => {
  const { renderMarkdownDocument } = await import('../src/page-markdown.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-md-img-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const html = renderMarkdownDocument({
    title: '中文图表报告',
    markdown: '![净值](./charts/净值曲线.png)\n\n![空白](<./charts/my chart.png>)',
    images: {
      './charts/净值曲线.png': 'data:image/png;base64,AAAA',
      './charts/my chart.png': 'data:image/png;base64,BBBB',
    },
  });
  assert.match(html, /src="data:image\/png;base64,AAAA"/);
  assert.match(html, /src="data:image\/png;base64,BBBB"/);
  assert.doesNotMatch(html, /src="\.\/charts\//);

  // Also verify CLI publish -> store.publish end-to-end with real local PNG files on disk
  const chartsDir = path.join(dir, 'charts');
  await fs.mkdir(chartsDir, { recursive: true });
  const tinyPng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  await fs.writeFile(path.join(chartsDir, '净值曲线.png'), tinyPng);
  await fs.writeFile(path.join(chartsDir, 'my chart.png'), tinyPng);
  const mdFile = path.join(dir, 'report.md');
  await fs.writeFile(mdFile, '![净值](./charts/净值曲线.png)\n\n![空白](<./charts/my chart.png>)');
  const store = createPageStore(path.join(dir, 'pages'));
  const published = await runCodeck(['page', 'publish', mdFile, '--title', '实盘图表', '--source-key', 'md-img-test'], { url: 'https://127.0.0.1:4310' }, {
    request: async (_c, _endpoint, _method, body) => store.publish(body),
  });
  const stored = await store.get(published.id);
  const expectedDataUri = `data:image/png;base64,${tinyPng.toString('base64')}`;
  assert.equal(stored.html.split(expectedDataUri).length - 1, 2, 'both non-ASCII and spaced local images must inline');
});

test('mobile Pages keep single-row standalone header, inject non-destructive mobile readability shield for owner views, and prevent vertical table-header crushing', async t => {
  const f = await fixture(t);
  const rawHtml = '<!doctype html><html><head><title>Legacy</title></head><body><div class="shell"><aside class="sidebar">toc</aside><div class="table-wrap"><table><tr><th>内部轮次</th></tr><tr><td>13</td></tr></table></div></div></body></html>';
  await f.store.put('mob-legacy', { title: 'Mobile Legacy Page', html: rawHtml });

  const ownerShell = await (await fetch(f.base + '/pages/mob-legacy', { headers: { Cookie: 'fixture-login=yes' } })).text();
  assert.match(ownerShell, /id="reader-more-toggle"[^>]*aria-controls="reader-more-panel"/);
  assert.match(ownerShell, /id="reader-more-panel"[^>]*class="reader-more-panel"/);
  assert.match(ownerShell, /class="reader-more-pages-link"/);

  const ownerContent = await (await fetch(f.base + '/pages/mob-legacy/content', { headers: { Cookie: 'fixture-login=yes' } })).text();
  assert.match(ownerContent, /name="viewport" content="width=device-width, initial-scale=1"/);
  assert.match(ownerContent, /id="codeck-mobile-style"/);
  assert.match(ownerContent, /overflow-x:clip !important/);
  assert.match(ownerContent, /\.table-wrap th/);

  // Download & share links still preserve exact original stored HTML
  const downloadText = await (await fetch(f.base + '/pages/mob-legacy/content?download=1', { headers: { Cookie: 'fixture-login=yes' } })).text();
  assert.equal(downloadText, rawHtml);
  const shared = await f.store.createShare('mob-legacy');
  const shareToken = new URL(shared.url, f.base).searchParams.get('share');
  const shareContent = await (await fetch(`${f.base}/pages/mob-legacy/content?share=${shareToken}`)).text();
  assert.equal(shareContent, rawHtml);

  const [reportCss, readerCss] = await Promise.all([
    fs.readFile(new URL('../src/page-report.css', import.meta.url), 'utf8'),
    fs.readFile(new URL('../src/page-reader.css', import.meta.url), 'utf8'),
  ]);
  assert.match(reportCss, /th\s*\{\s*white-space:\s*nowrap;/);
  assert.match(reportCss, /@media \(width <= 640px\)/);
  assert.match(readerCss, /\.reader-more-panel\.is-open\s*\{\s*display:\s*flex;\s*\}/);
});
