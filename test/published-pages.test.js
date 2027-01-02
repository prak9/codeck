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

test('page feedback auto-captures Agent replies under each annotation, tracks page republish, supports sync/recover, and isolates share visitors', async t => {
  const {
    createPageFeedbackTracker,
    extractFeedbackReplyFromThread,
    splitBatchReplyByIndex,
  } = await import('../src/page-feedback-tracker.js');

  // 1. Unit tests for batch reply splitting & thread reply extraction
  assert.deepEqual(splitBatchReplyByIndex('1. first bullet\n2. second bullet', 1), {
    perItem: ['1. first bullet\n2. second bullet'],
    split: false,
  });
  const split2 = splitBatchReplyByIndex('[1] 结论一：已核对数据。\n```txt\n2. 代码块里不应拆分\n```\n[2] 结论二：已更新图表。', 2);
  assert.equal(split2.split, true);
  assert.match(split2.perItem[0], /结论一：已核对数据/);
  assert.match(split2.perItem[0], /代码块里不应拆分/);
  assert.equal(split2.perItem[1], '结论二：已更新图表。');
  const unified = splitBatchReplyByIndex('已统一修改两处并重新发布页面。', 2);
  assert.equal(unified.split, false);
  assert.deepEqual(unified.perItem, ['已统一修改两处并重新发布页面。', '已统一修改两处并重新发布页面。']);

  // Thread extraction prefers final_answer and handles deliveryConfirmations
  const extractedFinal = extractFeedbackReplyFromThread({
    id: 'th-1',
    deliveryConfirmations: [{ commandId: 'feedback-abc', itemId: 'u-1' }],
    turns: [{
      id: 'turn-1',
      status: 'completed',
      items: [
        { id: 'u-1', type: 'userMessage', content: [{ type: 'text', text: 'raw prompt' }] },
        { id: 'a-1', type: 'agentMessage', phase: 'commentary', text: 'checking...' },
        { id: 'a-2', type: 'agentMessage', phase: 'final_answer', text: '最终结论：OK' },
      ],
    }],
  }, 'feedback-abc');
  assert.equal(extractedFinal.found, true);
  assert.equal(extractedFinal.text, '最终结论：OK');
  assert.equal(extractedFinal.isTerminalStatus, true);

  // 2. End-to-end tracker + HTTP routes + page republish + multi-comment reply split
  const target = { tmuxSession: 'research', provider: 'agy', threadId: 'th-agy-1' };
  let liveSessions = [{ name: 'research', agent: { kind: 'agy', id: 'th-agy-1' }, hasRunningProcess: true }];
  let threadState = { id: 'th-agy-1', turns: [] };
  let sentPrompts = [];
  let nowMs = Date.parse('2027-01-02T08:00:00Z');

  let tracker;
  const f = await fixture(t, {
    resolveTarget: async () => target,
    sendFeedback: async (_tgt, text, commandId) => {
      sentPrompts.push({ text, commandId });
      return { submissionStatus: 'submitted', inputReceived: true };
    },
    feedbackTracker: {
      track: (...args) => tracker.track(...args),
      syncPage: (...args) => tracker.syncPage(...args),
    },
  });
  tracker = createPageFeedbackTracker({
    store: f.store,
    listSessions: async () => liveSessions,
    openThread: async () => ({ thread: threadState }),
    isSessionBusy: (s) => Boolean(s?.hasRunningProcess),
    now: () => nowMs,
    pollIntervalMs: 60_000,
    postSendGraceMs: 0,
  });
  t.after(() => tracker.stop());

  const page = await (await f.call('/api/pages/publish', 'POST', {
    title: '研究页',
    html: '<p>段落一</p><p>段落二</p>',
    source: { key: 'proj:report', session: 'research' },
  })).json();

  const headers = { Cookie: 'fixture-login=yes', 'Content-Type': 'application/json', 'X-Codeck-Page-Action': 'feedback' };
  const c1 = await (await fetch(`${f.base}/pages/${page.id}/comments`, {
    method: 'POST', headers, body: JSON.stringify({ contentHash: page.contentHash, quote: '段落一', text: '核实指标 A', paragraph: 0 }),
  })).json();
  const c2 = await (await fetch(`${f.base}/pages/${page.id}/comments`, {
    method: 'POST', headers, body: JSON.stringify({ contentHash: page.contentHash, quote: '段落二', text: '把图表改清晰', paragraph: 1 }),
  })).json();

  const delivery = await (await fetch(`${f.base}/pages/${page.id}/feedback`, {
    method: 'POST', headers, body: JSON.stringify({ ids: [c1.id, c2.id] }),
  })).json();
  assert.equal(delivery.status, 'accepted');
  assert.equal(sentPrompts.length, 1);
  assert.match(sentPrompts[0].text, new RegExp(delivery.commandId));
  assert.match(sentPrompts[0].text, new RegExp(page.id));
  assert.match(sentPrompts[0].text, /\[1\]\.\.\[2\]/);
  assert.equal(tracker.activeCount(), 1);

  // While Agent is still running, tracker records running preview without finalizing
  threadState = {
    id: 'th-agy-1',
    turns: [{
      id: 't-10',
      status: 'inProgress',
      items: [
        { id: 'u-10', type: 'userMessage', content: [{ type: 'text', text: sentPrompts[0].text }] },
        { id: 'a-10', type: 'agentMessage', text: '正在核实指标 A…' },
      ],
    }],
  };
  await tracker.tick();
  let mid = await f.store.get(page.id);
  assert.equal(mid.comments[0].reply.status, 'running');
  assert.equal(mid.comments[0].reply.text, '正在核实指标 A…');
  assert.equal(tracker.activeCount(), 1);

  // Agent republishes the page twice (v2 -> v3) while finishing its response
  const v2 = await (await f.call('/api/pages/publish', 'POST', {
    title: '研究页', html: '<p>段落一（v2）</p><p>段落二（v2）</p>', source: { key: 'proj:report', session: 'research' },
  })).json();
  const v3 = await (await f.call('/api/pages/publish', 'POST', {
    title: '研究页', html: '<p>段落一（v3）</p><p>段落二（v3）</p>', source: { key: 'proj:report', session: 'research' },
  })).json();

  // Agent finishes with structured [1]/[2] reply and goes idle
  liveSessions = [{ name: 'research', agent: { kind: 'agy', id: 'th-agy-1' }, hasRunningProcess: false }];
  threadState = {
    id: 'th-agy-1',
    turns: [{
      id: 't-10',
      status: 'completed',
      items: [
        { id: 'u-10', type: 'userMessage', content: [{ type: 'text', text: sentPrompts[0].text }] },
        { id: 'a-10', type: 'agentMessage', text: '[1] 指标 A 已核实，确为 +835 元。\n\n[2] 图表已重绘并重新发布为最新页面。' },
      ],
    }],
  };
  await tracker.tick();
  assert.equal(tracker.activeCount(), 0, 'settled delivery stops polling automatically');

  const done = await f.store.get(page.id);
  assert.equal(done.contentHash, v3.contentHash);
  assert.notEqual(v2.contentHash, v3.contentHash);
  assert.equal(done.comments[0].reply.status, 'completed');
  assert.equal(done.comments[0].reply.text, '指标 A 已核实，确为 +835 元。');
  assert.equal(done.comments[0].reply.pageUpdated, true);
  assert.equal(done.comments[0].reply.updatedContentHash, v3.contentHash);
  assert.equal(done.comments[1].reply.status, 'completed');
  assert.equal(done.comments[1].reply.text, '图表已重绘并重新发布为最新页面。');
  assert.equal(done.comments[1].reply.pageUpdated, true);

  // Sync route security: CSRF header enforced, share links blocked (404), API owner sync works
  assert.equal((await fetch(`${f.base}/pages/${page.id}/feedback/sync`, {
    method: 'POST', headers: { Cookie: 'fixture-login=yes' },
  })).status, 403);
  const share = await f.store.createShare(page.id);
  const shareTok = new URL(share.url, f.base).searchParams.get('share');
  assert.equal((await fetch(`${f.base}/pages/${page.id}/feedback/sync?share=${shareTok}`, {
    method: 'POST', headers: { 'X-Codeck-Page-Action': 'feedback' },
  })).status, 404);
  const syncRes = await (await f.call(`/api/pages/${page.id}/feedback/sync`, 'POST', {})).json();
  assert.equal(syncRes.comments.length, 2);
  assert.equal(syncRes.contentHash, v3.contentHash);

  // 3. Restart recovery & unknown delivery promotion when message actually arrived
  const c3 = await f.store.addComment(page.id, { contentHash: v3.contentHash, quote: '段落一（v3）', text: '再补一句说明', paragraph: 0 }, target);
  const d3 = await f.store.sendComments(page.id, [c3.id], async (_tgt, text, commandId) => {
    sentPrompts.push({ text, commandId });
    return { submissionStatus: 'unconfirmed' };
  });
  assert.equal(d3.status, 'unknown');

  const restartedTracker = createPageFeedbackTracker({
    store: createPageStore(f.dir),
    listSessions: async () => liveSessions,
    openThread: async () => ({
      thread: {
        id: 'th-agy-1',
        turns: [{
          id: 't-11',
          status: 'completed',
          items: [
            { id: 'u-11', type: 'userMessage', content: [{ type: 'text', text: sentPrompts[1].text }] },
            { id: 'a-11', type: 'agentMessage', text: '已补充说明。' },
          ],
        }],
      },
    }),
    isSessionBusy: () => false,
    now: () => nowMs + 60_000,
    pollIntervalMs: 60_000,
    postSendGraceMs: 0,
  });
  t.after(() => restartedTracker.stop());
  assert.equal(await restartedTracker.recover(), 1);
  await restartedTracker.tick();
  const afterRecover = await f.store.get(page.id);
  const c3Done = afterRecover.comments.find(c => c.id === c3.id);
  assert.equal(c3Done.delivery.status, 'accepted', 'confirmed transcript upgrades unknown delivery without replaying');
  assert.equal(c3Done.reply.status, 'completed');
  assert.equal(c3Done.reply.text, '已补充说明。');

  // 4. Transient session misses tolerate 2 hiccups, then 3rd consecutive miss marks session_gone
  const c4 = await f.store.addComment(page.id, { contentHash: v3.contentHash, quote: '', text: '检查会话消失', paragraph: null }, target);
  const d4 = await f.store.sendComments(page.id, [c4.id], async () => ({ submissionStatus: 'submitted' }));
  const goneTracker = createPageFeedbackTracker({
    store: f.store,
    listSessions: async () => [],
    openThread: async () => ({ thread: null }),
    now: () => nowMs + 120_000,
    pollIntervalMs: 60_000,
    postSendGraceMs: 0,
  });
  t.after(() => goneTracker.stop());
  goneTracker.track(page.id, d4, target);
  await goneTracker.tick();
  assert.equal(goneTracker.activeCount(), 1, '1st transient session miss must not prematurely mark session_gone');
  await goneTracker.tick();
  assert.equal(goneTracker.activeCount(), 1, '2nd transient session miss must stay tracked');
  await goneTracker.tick();
  assert.equal(goneTracker.activeCount(), 0, '3rd consecutive session miss settles as session_gone');
  const c4Done = (await f.store.get(page.id)).comments.find(c => c.id === c4.id);
  assert.equal(c4Done.reply.status, 'session_gone');

  // 5. Verify both UI surfaces wire auto-reply, sync button, auto-reload, race guards, and safe textContent rendering
  const [wsJs, fbUiJs] = await Promise.all([
    fs.readFile(new URL('../public/workstation.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../src/page-feedback-ui.js', import.meta.url), 'utf8'),
  ]);
  assert.match(wsJs, /ws-annotate-reply/);
  assert.match(wsJs, /\/feedback\/sync/);
  assert.match(wsJs, /codeck:focus-paragraph/);
  assert.match(wsJs, /scheduleFeedbackPoll/);
  assert.match(wsJs, /myFrameSeq !== frameSeq/);
  assert.match(wsJs, /busyActionSeq/);
  assert.match(fbUiJs, /feedback-reply/);
  assert.match(fbUiJs, /\/feedback\/sync/);
  assert.match(fbUiJs, /codeck:focus-paragraph/);
  assert.match(fbUiJs, /reloadPageFrame/);
  assert.match(fbUiJs, /pendingReloadVerify/);
});

test('page feedback red-team regressions: monotonic terminal guard, Claude/Qoder inProgress tool guard, strict batch splitting, session rename, and no retroactive pageUpdated', async t => {
  const {
    createPageFeedbackTracker,
    extractFeedbackReplyFromThread,
    splitBatchReplyByIndex,
  } = await import('../src/page-feedback-tracker.js');

  // P1#3: Numbered preamble steps must NOT hijack explicit [1]..[N] answers
  const preambleCase = [
    '我按以下步骤处理：',
    '1. 先读取了文件',
    '2. 修改了参数',
    '3. 重新发布了页面',
    '',
    '[1] 指标 A 核实无误。',
    '[2] 图表已更新。',
  ].join('\n');
  const splitPreamble = splitBatchReplyByIndex(preambleCase, 2);
  assert.equal(splitPreamble.split, true);
  assert.equal(splitPreamble.perItem[0], '指标 A 核实无误。');
  assert.equal(splitPreamble.perItem[1], '图表已更新。');

  // Indented sublist 2. and ~~~ fences must not split falsely; overflow 3. fails safe to split:false
  const sublistCase = '1. 批注一：\n  1. 子步骤一\n  2. 子步骤二\n2. 批注二真回复';
  const splitSub = splitBatchReplyByIndex(sublistCase, 2);
  assert.equal(splitSub.split, true);
  assert.match(splitSub.perItem[0], /子步骤二/);
  assert.equal(splitSub.perItem[1], '批注二真回复');

  const tildeFence = '[1] 结论一\n~~~\n[2] 代码块内不拆\n~~~\n[2] 真正结论二';
  const splitTilde = splitBatchReplyByIndex(tildeFence, 2);
  assert.equal(splitTilde.split, true);
  assert.match(splitTilde.perItem[0], /代码块内不拆/);
  assert.equal(splitTilde.perItem[1], '真正结论二');

  assert.equal(splitBatchReplyByIndex('1. 步骤一\n2. 步骤二\n3. 步骤三', 2).split, false);
  const cnNoSpace = splitBatchReplyByIndex('批注 1：已修复\n批注 2：已核实', 2);
  assert.equal(cnNoSpace.split, true);
  assert.deepEqual(cnNoSpace.perItem, ['已修复', '已核实']);
  const nestedFence = '[1] 结论一\n````md\n```\n[2] 内层不拆\n```\n````\n[2] 真结论二';
  const splitNested = splitBatchReplyByIndex(nestedFence, 2);
  assert.equal(splitNested.split, true);
  assert.match(splitNested.perItem[0], /内层不拆/);
  assert.equal(splitNested.perItem[1], '真结论二');

  // Markdown heading sections (`### 1.` / `### 2.`) with inner body `1. 2. 3.` list still split cleanly
  const headingWithBodyList = [
    '两项反馈回复如下：',
    '### 1. 有息负债占多少？',
    '占总资产 54%。',
    '### 2. 库存股负数是什么含义？',
    '1. 会计含义：回购股票记为股东权益减项。',
    '2. 对应关系：见合并资产负债表。',
    '3. 结果：导致净资产为负。',
  ].join('\n');
  const splitHeading = splitBatchReplyByIndex(headingWithBodyList, 2);
  assert.equal(splitHeading.split, true);
  assert.match(splitHeading.perItem[0], /占总资产 54%/);
  assert.doesNotMatch(splitHeading.perItem[0], /库存股/);
  assert.match(splitHeading.perItem[1], /会计含义/);
  assert.match(splitHeading.perItem[1], /导致净资产为负/);

  // Legacy fallback matcher recovers pre-upgrade feedback turns lacking commandId in prompt text
  const legacyTurn = extractFeedbackReplyFromThread({
    id: 'th-legacy',
    turns: [{
      id: 't-146',
      status: 'completed',
      items: [
        { id: 'u-146', type: 'userMessage', content: [{ type: 'text', text: '请处理页面“BKNG 10-Q”的以下反馈。\n1. 反馈：有息负债占多少\n2. 反馈：库存股负数' }] },
        { id: 'a-146', type: 'agentMessage', text: headingWithBodyList },
      ],
    }],
  }, 'feedback-old-no-marker', {
    fallbackMatch: { pageTitle: 'BKNG 10-Q', commentTexts: ['有息负债占多少', '库存股负数'] },
  });
  assert.equal(legacyTurn.found, true);
  assert.equal(legacyTurn.turnId, 't-146');

  // Reasoning items between multi-part agentMessages must not drop earlier answer parts
  const reasoningTurn = extractFeedbackReplyFromThread({
    id: 'th-r',
    turns: [{
      id: 'tr-1',
      status: 'completed',
      items: [
        { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'feedback-r1' }] },
        { id: 'a1', type: 'agentMessage', text: '[1] 第一条' },
        { id: 'r1', type: 'reasoning', text: 'thinking...' },
        { id: 'a2', type: 'agentMessage', text: '[2] 第二条' },
      ],
    }],
  }, 'feedback-r1');
  assert.equal(reasoningTurn.text, '[1] 第一条\n\n[2] 第二条');

  // P1#2: Claude/Qoder turn with status='completed' but inProgress mcpToolCall is NOT terminal,
  // and trailing agentMessage after tool calls overrides pre-tool commentary.
  const claudeInFlight = extractFeedbackReplyFromThread({
    id: 'th-claude',
    turns: [{
      id: 't-1',
      status: 'completed',
      items: [
        { id: 'u-1', type: 'userMessage', content: [{ type: 'text', text: 'feedback-xyz' }] },
        { id: 'a-1', type: 'agentMessage', text: '1. 我先查一下\n2. 稍等' },
        { id: 'tool-1', type: 'mcpToolCall', status: 'inProgress' },
      ],
    }],
  }, 'feedback-xyz');
  assert.equal(claudeInFlight.found, true);
  assert.equal(claudeInFlight.hasInProgressItem, true);
  assert.equal(claudeInFlight.isTerminalStatus, false);

  const claudeDone = extractFeedbackReplyFromThread({
    id: 'th-claude',
    turns: [{
      id: 't-1',
      status: 'completed',
      items: [
        { id: 'u-1', type: 'userMessage', content: [{ type: 'text', text: 'feedback-xyz' }] },
        { id: 'a-1', type: 'agentMessage', text: '1. 我先查一下\n2. 稍等' },
        { id: 'tool-1', type: 'mcpToolCall', status: 'completed' },
        { id: 'a-2', type: 'agentMessage', text: '最终核实结论：无误。' },
      ],
    }],
  }, 'feedback-xyz');
  assert.equal(claudeDone.isTerminalStatus, true);
  assert.equal(claudeDone.text, '最终核实结论：无误。');

  // P1#1, P2#1, P2#2, P2#5, P2#6 integration tests
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-fb-reg-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = createPageStore(dir);
  const target = { tmuxSession: 'orig-sess', provider: 'claude', threadId: 'th-c-1' };
  const p1 = await store.publish({ title: 'T', html: '<p>v1</p>', source: { key: 'reg:1', session: 'orig-sess' } });
  const c1 = await store.addComment(p1.id, { contentHash: p1.contentHash, quote: 'v1', text: '问个问题', paragraph: 0 }, target);
  const d1 = await store.sendComments(p1.id, [c1.id], async () => ({ submissionStatus: 'submitted' }));

  const openCalls = [];
  let nowMs = Date.parse(d1.at) + 500;
  const renamedSession = { name: 'renamed-sess', agent: { kind: 'claude', id: 'th-c-1' }, hasRunningProcess: false };
  const tracker = createPageFeedbackTracker({
    store,
    listSessions: async () => [renamedSession],
    openThread: async (_p, _id, opts) => {
      openCalls.push(opts);
      return {
        thread: {
          id: 'th-c-1',
          turns: [{
            id: 'turn-c1',
            status: 'completed',
            items: [
              { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: d1.commandId }] },
              { id: 'a1', type: 'agentMessage', text: '无需修改页面，回答如上。' },
            ],
          }],
        },
      };
    },
    isSessionBusy: () => false,
    now: () => nowMs,
    postSendGraceMs: 2000,
    pollIntervalMs: 60_000,
  });
  t.after(() => tracker.stop());

  // Grace window prevents premature settle within <2000ms of send
  tracker.track(p1.id, d1, target);
  await tracker.tick();
  assert.equal((await store.get(p1.id)).comments[0].reply.status, 'running', 'within post-send grace window stays running');

  // After grace window, renamed session still matches by provider+threadId and settles completed!
  nowMs += 3000;
  await tracker.tick();
  const afterSettle = await store.get(p1.id);
  assert.equal(afterSettle.comments[0].reply.status, 'completed');
  assert.equal(afterSettle.comments[0].reply.text, '无需修改页面，回答如上。');
  assert.equal(afterSettle.comments[0].reply.pageUpdated, undefined);
  assert.equal(openCalls.at(-1).turnLimit, 20);

  // P1#1: Stale running/timeout write can NEVER downgrade settled completed reply
  await store.recordCommentReplies(p1.id, d1.commandId, { status: 'running', text: 'stale partial' });
  await store.recordCommentReplies(p1.id, d1.commandId, { status: 'timeout', text: '', error: 'stale timeout' });
  const afterStale = await store.get(p1.id);
  assert.equal(afterStale.comments[0].reply.status, 'completed');
  assert.equal(afterStale.comments[0].reply.text, '无需修改页面，回答如上。');

  // P2#5: Later unrelated page publish must NOT retroactively mark no-edit completed reply as pageUpdated
  const p2 = await store.publish({ title: 'T', html: '<p>v2</p>', source: { key: 'reg:1', session: 'orig-sess' } });
  const afterLaterPub = await store.get(p1.id);
  assert.equal(afterLaterPub.comments[0].reply.pageUpdated, undefined);

  // P2#6: Resolving an active comment stops polling and skips reply overwrite
  const c2 = await store.addComment(p1.id, { contentHash: p2.contentHash, quote: 'v2', text: '马上解决', paragraph: 0 }, target);
  const d2 = await store.sendComments(p1.id, [c2.id], async () => ({ submissionStatus: 'submitted' }));
  tracker.track(p1.id, d2, target);
  assert.equal(tracker.activeCount(), 1);
  const resolvedC2 = await store.resolveComment(p1.id, c2.id, true);
  await tracker.onCommentResolved(p1.id, resolvedC2);
  assert.equal(tracker.activeCount(), 0);
  await store.recordCommentReplies(p1.id, d2.commandId, { status: 'completed', text: 'late reply' });
  assert.equal((await store.get(p1.id)).comments.find(c => c.id === c2.id).reply, undefined);

  // P2#1: Explicit syncPage passes waitForReady: true and turnLimit: 40 (and retries session_gone)
  const c3 = await store.addComment(p1.id, { contentHash: p2.contentHash, quote: 'v2', text: '恢复同步', paragraph: 0 }, target);
  const d3 = await store.sendComments(p1.id, [c3.id], async () => ({ submissionStatus: 'submitted' }));
  await store.recordCommentReplies(p1.id, d3.commandId, { status: 'session_gone', error: 'gone' });
  openCalls.length = 0;
  await tracker.syncPage(p1.id, { includeTimedOut: true });
  assert.equal(openCalls[0].waitForReady, true);
  assert.equal(openCalls[0].turnLimit, 40);
});

test('sandboxed srcdoc pages intercept subsection #hash anchors and /pages/:id links instead of triggering refused-to-connect iframe navigation', async () => {
  const vm = await import('node:vm');
  const { buildSandboxedPageSrcdoc } = await import('../public/workstation.js');
  const { renderMarkdownDocument } = await import('../src/page-markdown.js');

  const rawHtml = '<!doctype html><html><head><title>BKNG 10-Q</title></head><body><a href="#sec-01">Item 1</a><section id="sec-01">Body</section></body></html>';
  const srcdoc = buildSandboxedPageSrcdoc(rawHtml, { leftAlign: true, enablePicker: true });
  const navMatch = srcdoc.match(/<script data-codeck-embed-nav="1">([\s\S]*?)<\/script>/);
  assert.ok(navMatch, 'buildSandboxedPageSrcdoc must inject embed nav script');

  // Execute the exact injected navigation script inside a minimal DOM mock
  let clickHandler = null;
  const posted = [];
  const scrolled = [];
  const detailsParent = { tagName: 'DETAILS', open: false, parentElement: null };
  const sec01 = {
    id: 'sec-01',
    parentElement: detailsParent,
    scrollIntoView: (opts) => scrolled.push({ id: 'sec-01', opts }),
  };
  const secZh = {
    id: '第一节',
    parentElement: null,
    scrollIntoView: (opts) => scrolled.push({ id: '第一节', opts }),
  };
  let topScrolled = false;
  const ctx = {
    document: {
      addEventListener: (ev, fn) => { if (ev === 'click') clickHandler = fn; },
      getElementById: (id) => (id === 'sec-01' ? sec01 : id === '第一节' ? secZh : null),
      getElementsByName: () => [],
    },
    window: {
      scrollTo: () => { topScrolled = true; },
      parent: { postMessage: (msg, origin) => posted.push({ msg, origin }) },
    },
  };
  vm.runInNewContext(navMatch[1], ctx);
  assert.equal(typeof clickHandler, 'function');

  // 1. Clicking #sec-01 prevents default iframe navigation, opens collapsed <details>, and smooth-scrolls
  let prevented = false;
  clickHandler({
    defaultPrevented: false,
    button: 0,
    preventDefault: () => { prevented = true; },
    target: { closest: () => ({ getAttribute: () => '#sec-01' }) },
  });
  assert.equal(prevented, true);
  assert.equal(detailsParent.open, true);
  assert.equal(scrolled.length, 1);
  assert.equal(scrolled[0].id, 'sec-01');

  // 2. Percent-encoded Chinese hash anchor resolves cleanly
  prevented = false;
  clickHandler({
    defaultPrevented: false,
    button: 0,
    preventDefault: () => { prevented = true; },
    target: { closest: () => ({ getAttribute: () => '#%E7%AC%AC%E4%B8%80%E8%8A%82' }) },
  });
  assert.equal(prevented, true);
  assert.equal(scrolled.at(-1).id, '第一节');

  // 3. Clicking # scrolls to top cleanly
  prevented = false;
  clickHandler({
    defaultPrevented: false,
    button: 0,
    preventDefault: () => { prevented = true; },
    target: { closest: () => ({ getAttribute: () => '#' }) },
  });
  assert.equal(prevented, true);
  assert.equal(topScrolled, true);

  // 4. Clicking /pages/sub-report#sec-2, /blackboards/..., and trusted external URLs posts bridge messages to parent
  prevented = false;
  clickHandler({
    defaultPrevented: false,
    button: 0,
    isTrusted: true,
    preventDefault: () => { prevented = true; },
    target: { closest: () => ({ getAttribute: () => '/pages/sub-report#sec-2' }) },
  });
  assert.equal(prevented, true);
  clickHandler({
    defaultPrevented: false,
    button: 0,
    isTrusted: true,
    preventDefault: () => {},
    target: { closest: () => ({ getAttribute: () => '/blackboards/bb-demo/doc/docs/a.md#top' }) },
  });
  clickHandler({
    defaultPrevented: false,
    button: 0,
    isTrusted: true,
    preventDefault: () => {},
    target: { closest: () => ({ getAttribute: () => 'https://example.org/ref' }) },
  });
  // Synthetic (isTrusted: false) external click must be ignored
  clickHandler({
    defaultPrevented: false,
    button: 0,
    isTrusted: false,
    preventDefault: () => {},
    target: { closest: () => ({ getAttribute: () => 'https://evil.test/pop' }) },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
    { msg: { type: 'codeck:open-page', pageId: 'sub-report', hash: '#sec-2' }, origin: '*' },
    { msg: { type: 'codeck:open-blackboard', bbId: 'bb-demo', docPath: 'docs/a.md', hash: '#top' }, origin: '*' },
    { msg: { type: 'codeck:open-external', url: 'https://example.org/ref' }, origin: '*' },
  ]);

  // 5. Already defaultPrevented clicks are not double-scrolled
  const beforeLen = scrolled.length;
  clickHandler({
    defaultPrevented: true,
    button: 0,
    preventDefault: () => {},
    target: { closest: () => ({ getAttribute: () => '#sec-01' }) },
  });
  assert.equal(scrolled.length, beforeLen);

  // 6. Markdown layout generates Unicode heading slugs for h1-h6 while preserving data-sec="sec-N" on h2
  const mdHtml = renderMarkdownDocument({ title: 'MD', markdown: '# 总览\n\n## 绑定工作台 Bot\n\n### 子章节 1\n\n## 第二节\n\n## 第三节\n' });
  assert.match(mdHtml, /closest\('a\[href\^="#"\]'\)/);
  assert.match(mdHtml, /<h1 id="总览">/);
  assert.match(mdHtml, /<h2 id="绑定工作台-bot" data-sec="sec-1">/);
  assert.match(mdHtml, /<h3 id="子章节-1">/);
});

test('annotation follow-ups support multi-turn Q&A with auto-reply capture, republish tracking, CSRF/share isolation, and standalone nav bridge', async (t) => {
  const vm = await import('node:vm');
  const { createPageFeedbackTracker } = await import('../src/page-feedback-tracker.js');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-page-followup-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createPageStore(directory);

  const liveSession = { provider: 'agy', threadId: 'th-fu-1', tmuxSession: 'invest-fu' };
  const sentPrompts = [];
  const turns = [];
  const tracker = createPageFeedbackTracker({
    store,
    openThread: async () => ({ thread: { turns } }),
    listSessions: async () => [{ name: liveSession.tmuxSession, agent: { kind: liveSession.provider, id: liveSession.threadId } }],
    pollIntervalMs: 30,
    postSendGraceMs: 0,
  });
  t.after(() => tracker.stop());

  const app = express();
  app.use(express.json());
  mountPublishedPages(app, {
    store,
    feedbackTracker: tracker,
    resolveTarget: async () => liveSession,
    sendFeedback: async (target, prompt, commandId) => {
      sentPrompts.push({ target, prompt, commandId });
      return { submissionStatus: 'submitted', commandId };
    },
    apiAuth(req, _res, next) { req.auth = { owner: req.headers.authorization === 'Bearer fixture' }; next(); },
    pageAuth(req, res, next) {
      if (req.headers.cookie?.includes('login=fixture')) return next();
      res.status(401).json({ error: 'unauthorized' });
    },
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' };

  // 1. Publish page, create comment, send root comment, and capture root reply
  const page = await (await fetch(`${base}/api/pages/publish`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      title: 'BKNG 财报拆解',
      html: '<!doctype html><html><body><p>有息负债说明</p><a href="/pages/other#s1">关联</a></body></html>',
      source: { key: 'bkng:fu', session: 'invest-fu' },
    }),
  })).json();
  const c1 = await (await fetch(`${base}/api/pages/${page.id}/comments`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ contentHash: page.contentHash, quote: '有息负债说明', text: '有息负债占多少？', paragraph: 0 }),
  })).json();

  // Follow-up before sending root comment fails with 409
  const earlyFu = await fetch(`${base}/api/pages/${page.id}/comments/${c1.id}/followup`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ text: '太早追问' }),
  });
  assert.equal(earlyFu.status, 409);

  const rootDisp = await (await fetch(`${base}/api/pages/${page.id}/feedback`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ ids: [c1.id] }),
  })).json();
  turns.push({
    id: 'turn-root',
    status: 'completed',
    items: [
      { type: 'userMessage', content: [{ type: 'text', text: sentPrompts[0].prompt }] },
      { type: 'agentMessage', phase: 'final_answer', text: '有息负债总额约 $18.6B，占总负债约 52%。' },
    ],
  });
  await tracker.syncPage(page.id);

  // Resolve comment first — sending a follow-up must auto-reopen it!
  await fetch(`${base}/api/pages/${page.id}/comments/${c1.id}`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ resolved: true }),
  });

  // 2. Cookie follow-up route enforces CSRF header + Sec-Fetch-Site !== cross-site
  const noCsrf = await fetch(`${base}/pages/${page.id}/comments/${c1.id}/followup`, {
    method: 'POST',
    headers: { Cookie: 'login=fixture', 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '其中多少是2027年到期的？' }),
  });
  assert.equal(noCsrf.status, 403);

  const crossSite = await fetch(`${base}/pages/${page.id}/comments/${c1.id}/followup`, {
    method: 'POST',
    headers: { Cookie: 'login=fixture', 'Content-Type': 'application/json', 'X-Codeck-Page-Action': 'feedback', 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ text: '其中多少是2027年到期的？' }),
  });
  assert.equal(crossSite.status, 403);

  // 3. Valid cookie follow-up dispatches with prior Q&A context, reopens comment, and tracker captures reply
  const fu1Res = await fetch(`${base}/pages/${page.id}/comments/${c1.id}/followup`, {
    method: 'POST',
    headers: { Cookie: 'login=fixture', 'Content-Type': 'application/json', 'X-Codeck-Page-Action': 'feedback', 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify({ text: '其中多少是 2027 年到期的？' }),
  });
  assert.equal(fu1Res.status, 201);
  const fu1Data = await fu1Res.json();
  assert.equal(fu1Data.status, 'accepted');
  assert.match(fu1Data.commandId, /^feedback-fu-/);
  assert.match(sentPrompts[1].prompt, /有息负债占多少/);
  assert.match(sentPrompts[1].prompt, /\$18\.6B/);
  assert.match(sentPrompts[1].prompt, /其中多少是 2027 年到期的/);

  // Concurrent follow-up while awaiting reply is rejected with 409
  const dupFu = await fetch(`${base}/api/pages/${page.id}/comments/${c1.id}/followup`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ text: '不等回复就追问' }),
  });
  assert.equal(dupFu.status, 409);

  // Simulate Agent republishing page while answering follow-up -> stamps awaiting follow-up, NOT already-completed root
  await fetch(`${base}/api/pages/publish`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      title: 'BKNG 财报拆解',
      html: '<!doctype html><html><body><p>有息负债说明（已补充到期分布）</p></body></html>',
      source: { key: 'bkng:fu', session: 'invest-fu' },
    }),
  });
  turns.push({
    id: 'turn-fu-1',
    status: 'completed',
    items: [
      { type: 'userMessage', content: [{ type: 'text', text: sentPrompts[1].prompt }] },
      { type: 'agentMessage', phase: 'final_answer', text: '| 到期年份 | 金额 |\n| --- | --- |\n| 2027 | $2.1B |' },
    ],
  });
  await tracker.syncPage(page.id);

  const afterFu1 = await (await fetch(`${base}/api/pages/${page.id}`, { headers: auth })).json();
  assert.equal(afterFu1.comments[0].resolved, false);
  assert.equal(afterFu1.comments[0].reply.pageUpdated, undefined, 'already-completed root reply must remain frozen on later republish');
  assert.equal(afterFu1.comments[0].followUps.length, 1);
  assert.equal(afterFu1.comments[0].followUps[0].reply.status, 'completed');
  assert.equal(afterFu1.comments[0].followUps[0].reply.pageUpdated, true);
  assert.match(afterFu1.comments[0].followUps[0].reply.text, /\$2\.1B/);

  // 4. Second follow-up carries prior follow-up context; share link stays 100% isolated from comments/follow-ups & nav script
  const fu2Res = await fetch(`${base}/api/pages/${page.id}/comments/${c1.id}/followup`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ text: '再看下平均票面利率？' }),
  });
  assert.equal(fu2Res.status, 201);
  assert.match(sentPrompts[2].prompt, /追问 1：其中多少是 2027 年到期的/);
  assert.match(sentPrompts[2].prompt, /\$2\.1B/);

  // Resolving comment immediately stops tracking active follow-up
  await fetch(`${base}/api/pages/${page.id}/comments/${c1.id}`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ resolved: true }),
  });
  assert.equal(tracker.activeCount(), 0);

  // Share token cannot read/write comments or receive owner nav bridge injection
  const share = await (await fetch(`${base}/api/pages/${page.id}/share`, { method: 'POST', headers: auth, body: JSON.stringify({ ttl: '7d' }) })).json();
  const shareToken = new URL(share.url, base).searchParams.get('share');
  const shareContent = await (await fetch(`${base}/pages/${page.id}/content?share=${encodeURIComponent(shareToken)}`)).text();
  assert.doesNotMatch(shareContent, /data-codeck-page-nav="1"/);
  assert.doesNotMatch(shareContent, /其中多少是 2027 年到期的/);

  // 5. Owner standalone /pages/:id/content injects standaloneNavBridge that intercepts /pages/, /blackboards/, external links & codeck:scroll-hash
  const ownerContent = await (await fetch(`${base}/pages/${page.id}/content`, { headers: { Cookie: 'login=fixture' } })).text();
  const navMatch = ownerContent.match(/<script data-codeck-page-nav="1">([\s\S]*?)<\/script>/);
  assert.ok(navMatch, 'owner standalone content must inject standaloneNavBridge');
  let clickFn = null;
  let msgFn = null;
  const posted = [];
  const scrolled = [];
  const parentWin = { postMessage: (msg, origin) => posted.push({ msg, origin }) };
  vm.runInNewContext(navMatch[1], {
    document: {
      addEventListener: (ev, fn) => { if (ev === 'click') clickFn = fn; },
      getElementById: (id) => (id === 's1' ? { parentElement: null, scrollIntoView: () => scrolled.push('s1') } : null),
      getElementsByName: () => [],
      querySelector: () => null,
    },
    window: {
      parent: parentWin,
      scrollTo() {},
      addEventListener: (ev, fn) => { if (ev === 'message') msgFn = fn; },
    },
  });
  clickFn({ defaultPrevented: false, button: 0, isTrusted: true, preventDefault() {}, target: { closest: () => ({ getAttribute: () => '/pages/other#s1' }) } });
  clickFn({ defaultPrevented: false, button: 0, isTrusted: true, preventDefault() {}, target: { closest: () => ({ getAttribute: () => '/blackboards/bb-1/doc/README.md#intro' }) } });
  clickFn({ defaultPrevented: false, button: 0, isTrusted: true, preventDefault() {}, target: { closest: () => ({ getAttribute: () => 'https://sec.gov/10q' }) } });
  msgFn({ source: parentWin, data: { type: 'codeck:scroll-hash', hash: '#s1' } });
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
    { msg: { type: 'codeck:open-page', pageId: 'other', hash: '#s1' }, origin: '*' },
    { msg: { type: 'codeck:open-blackboard', bbId: 'bb-1', docPath: 'README.md', hash: '#intro' }, origin: '*' },
    { msg: { type: 'codeck:open-external', url: 'https://sec.gov/10q' }, origin: '*' },
  ]);
  assert.deepEqual(scrolled, ['s1']);

  // 6. Parent hosts never call window.open/location.href directly from iframe postMessage (parent-owned confirmation bar)
  const [fbUiSrc, wsSrc] = await Promise.all([
    fs.readFile(new URL('../src/page-feedback-ui.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/workstation.js', import.meta.url), 'utf8'),
  ]);
  assert.match(fbUiSrc, /function showNavConfirmBar/);
  assert.match(fbUiSrc, /function safeRelativeDocPath/);
  assert.doesNotMatch(fbUiSrc, /codeck:open-external[\s\S]{0,400}window\.open/);
  assert.doesNotMatch(wsSrc, /codeck:open-external[\s\S]{0,200}window\.open/);
  assert.match(wsSrc, /function promptExternalLink/);
  assert.match(wsSrc, /function safeRelativeDocPath/);
});
