import test from 'node:test';
import assert from 'node:assert/strict';
import { workfileFormat, readPreviewText, normalizeWorkfileUrl, renderWorkfileMarkdown } from '../public/workfile-preview.js';
import { normalizeReplyHref } from '../public/remote-markdown.js';
import { renderMarkdownDocument } from '../src/page-markdown.js';

test('preview types keep HTML inert and unsupported binaries downloadable', () => {
  assert.equal(workfileFormat('report.MD'), 'markdown');
  assert.equal(workfileFormat('chart.png'), 'image');
  assert.equal(workfileFormat('filing.pdf'), 'pdf');
  assert.equal(workfileFormat('untrusted.html'), 'text');
  assert.equal(workfileFormat('model.bin'), 'download');
});

test('Codeck page and blackboard links stay relative across chat markdown, workfiles, and rendered pages', () => {
  assert.equal(normalizeReplyHref('/pages/source-b69574ede57d13e46282a4278ff28dc7'), '/pages/source-b69574ede57d13e46282a4278ff28dc7');
  assert.equal(normalizeReplyHref('/blackboards/bb-1/doc/README.md'), '/blackboards/bb-1/doc/README.md');
  assert.equal(
    normalizeReplyHref('https://192.168.1.16:3392/pages/source-b69574ede57d13e46282a4278ff28dc7?rev=1#sec-1'),
    '/pages/source-b69574ede57d13e46282a4278ff28dc7?rev=1#sec-1',
  );
  assert.equal(normalizeReplyHref('https://github.com/pages/getting-started'), 'https://github.com/pages/getting-started');
  assert.equal(normalizeReplyHref('mailto:test@example.com'), 'mailto:test@example.com');
  assert.equal(normalizeReplyHref('javascript:alert(1)'), '');
  assert.equal(normalizeReplyHref('/api/sessions'), '');

  assert.equal(
    normalizeWorkfileUrl('https://192.168.1.16:3392/pages/source-b69574ede57d13e46282a4278ff28dc7'),
    '/pages/source-b69574ede57d13e46282a4278ff28dc7',
  );
  assert.equal(normalizeWorkfileUrl('https://example.com/pages/docs'), 'https://example.com/pages/docs');
  assert.equal(normalizeWorkfileUrl('javascript:alert(1)'), '');
  assert.equal(normalizeWorkfileUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(normalizeWorkfileUrl('file:///etc/passwd'), '');

  const html = renderMarkdownDocument({
    title: '测试报告',
    markdown: '见 [完整报告](https://192.168.1.16:3392/pages/source-b69574ede57d13e46282a4278ff28dc7) 与 [外链](https://github.com/pages/guide)',
  });
  assert.match(html, /href="\/pages\/source-b69574ede57d13e46282a4278ff28dc7"/);
  assert.match(html, /href="https:\/\/github\.com\/pages\/guide"/);
});

test('text preview is bounded, cancels excess bytes, and never emits a partial UTF-8 character', async () => {
  let cancelled = false;
  const content = new TextEncoder().encode('报告\nnext');
  const response = new Response(new ReadableStream({ start(controller) { controller.enqueue(content); }, cancel() { cancelled = true; } }));
  const result = await readPreviewText(response, 4);
  assert.deepEqual(result, { text: '报', truncated: true }); assert.equal(cancelled, true);
  assert.deepEqual(await readPreviewText(new Response('完整报告')), { text: '完整报告', truncated: false });
});

test('renderWorkfileMarkdown keeps empty/invalid/javascript links as inert text and preserves standard link titles', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const makeNode = (tag) => ({
    tag,
    children: [],
    textContent: '',
    append(...nodes) { this.children.push(...nodes); },
  });
  globalThis.location = { href: 'https://codeck.local/remote.html', origin: 'https://codeck.local' };
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ tag: '#text', text }),
    createDocumentFragment: () => makeNode('#fragment'),
  };
  try {
    const host = makeNode('div');
    host.replaceChildren = () => { host.children = []; };
    renderWorkfileMarkdown(
      host,
      '[TODO]() | [bad](javascript:alert(1)) | [spaced](javascript: alert(1)) | [Report](https://example.com/q3 "Q3")',
    );
    const anchors = [];
    const walk = (n) => {
      if (n.tag === 'a') anchors.push(n);
      for (const child of n.children || []) walk(child);
    };
    walk(host);
    assert.equal(anchors.length, 1, 'only the valid https link with title should render as an anchor');
    assert.equal(anchors[0].textContent, 'Report');
    assert.equal(anchors[0].href, 'https://example.com/q3');
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test('remote-markdown guards inline ref slice without dropping images when display text is shortened', async () => {
  const fs = await import('node:fs/promises');
  const src = await fs.readFile(new URL('../public/remote-markdown.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /if\s*\(\s*ref\.end\s*>\s*text\.length\s*\)\s*return;/);
  assert.match(src, /ref\.end\s*<=\s*text\.length/);
  assert.match(src, /ref\.path\s*&&\s*byTarget\.get\(ref\.path\)/);
});
