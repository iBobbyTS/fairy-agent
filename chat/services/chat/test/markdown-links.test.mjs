import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';

const chatRoot = fileURLToPath(new URL('..', import.meta.url));
const posix = path => path.replaceAll('\\', '/');

// The same Markdown shape as a delivery reply: prose names a file, but the destination is a path
// inside the execution sandbox, not a URL. Several delivered revisions can share a display name,
// so a filename cannot choose a card for the prose.
const sandboxReply = '做好了：[示例登记表.docx](sandbox:/out/example-form.docx)（A4 竖版，单页，双语，供手写）';

test('assistant Markdown shows sandbox download filenames as text, without anchors', async t => {
  let browser;
  for (const options of [{ channel: 'chrome' }, {}]) {
    try { browser = await chromium.launch({ headless: true, ...options }); break; } catch { /* try the bundled browser */ }
  }
  if (!browser) { t.skip('No headless Chrome or Chromium is available to exercise Markdown.'); return; }

  const directory = await mkdtemp(join(tmpdir(), 'markdown-links-'));
  t.after(async () => {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  });
  const harness = join(directory, 'harness.js');
  await writeFile(harness, [
    "import { mount } from 'svelte';",
    'import Markdown from ' + JSON.stringify(posix(join(chatRoot, 'src/ui/Markdown.svelte'))) + ';',
    'import ' + JSON.stringify(posix(join(chatRoot, 'src/ui/chat.css'))) + ';',
    "window.mountMarkdown = text => {",
    "  const target = document.createElement('section');",
    "  document.getElementById('app').append(target);",
    "  mount(Markdown, { target, props: { text, apiBase: '/api/chat' } });",
    "  return target;",
    "};",
  ].join('\n'));

  const result = await build({
    root: chatRoot, configFile: false, logLevel: 'error', plugins: [svelte()],
    build: { write: false, minify: false, rollupOptions: { input: harness } },
  });
  const output = [result].flat().flatMap(item => item.output);
  const files = new Map(output.map(item => ['/' + item.fileName, item.type === 'chunk' ? item.code : item.source]));
  const script = output.find(item => item.type === 'chunk' && item.isEntry);
  assert.ok(script, 'The Markdown harness emitted a JavaScript entry.');
  const styles = output.filter(item => item.type === 'asset' && item.fileName.endsWith('.css'));
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    styles.map(item => '<link rel="stylesheet" href="/' + item.fileName + '">').join('') +
    '</head><body><div id="app"></div><script type="module" src="/' + script.fileName + '"></script></body></html>';

  const page = await browser.newPage({ viewport: { width: 900, height: 900 }, locale: 'zh-CN' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://markdown-links.test/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    if (files.has(url.pathname)) {
      const contentType = url.pathname.endsWith('.css') ? 'text/css'
        : url.pathname.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
      const body = files.get(url.pathname);
      return route.fulfill({ status: 200, contentType, body: typeof body === 'string' ? body : Buffer.from(body) });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('https://markdown-links.test/');
  await page.waitForFunction(() => typeof window.mountMarkdown === 'function');
  const render = source => page.evaluate(async source => {
    const target = window.mountMarkdown(source);
    await new Promise(resolve => requestAnimationFrame(resolve));
    return {
      html: target.innerHTML,
      text: target.innerText,
      anchors: [...target.querySelectorAll('a')].map(link => ({ text: link.textContent, href: link.getAttribute('href'), download: link.hasAttribute('download') })),
      paragraphs: [...target.querySelectorAll('.ac-markdown-text > p')].map(paragraph => paragraph.innerHTML),
      blocks: [...target.querySelectorAll('pre code')].map(code => code.textContent),
      inline: [...target.querySelectorAll('.ac-markdown-text code:not(pre code)')].map(code => code.textContent),
    };
  }, source);

  const reply = await render(sandboxReply);
  assert.equal(reply.anchors.length, 0, 'the sandbox file link must not render as an anchor');
  assert.equal(reply.paragraphs[0], '做好了：示例登记表.docx（A4 竖版，单页，双语，供手写）');
  assert.equal(reply.text.includes('sandbox:/out/'), false, 'the unsupported destination path is not shown to the reader');

  const mixed = await render([
    '已生成：[报告.csv](sandbox:/mnt/data/report.csv)，另见[**汇总**](sandbox:/out/summary.xlsx "下载")。',
    '',
    '备用：[打印版](<sandbox:/out/print copy.docx>) 与 <sandbox:/out/autolink.txt>',
    '',
    '查看 [帮助](https://example.test/help?q=1#part)、[站内](/api/chat/files/00000000-0000-0000-0000-000000000000) 和 <https://example.test/plain>。',
    '',
    '```md',
    '[代码块](sandbox:/out/kept.txt)',
    '```',
    '',
    '内联 `[内联代码](sandbox:/mnt/data/kept.txt)`。',
  ].join('\n'));
  assert.deepEqual(mixed.anchors, [
    { text: '帮助', href: 'https://example.test/help?q=1#part', download: false },
    { text: '站内', href: '/api/chat/files/00000000-0000-0000-0000-000000000000', download: false },
    { text: 'https://example.test/plain', href: 'https://example.test/plain', download: false },
  ], 'only ordinary links become anchors and their destinations are unchanged');
  assert.equal(mixed.anchors.some(link => link.href?.toLowerCase().startsWith('sandbox:')), false);
  assert.equal(mixed.anchors.some(link => link.download), false, 'assistant text never mints a download link');
  assert.ok(mixed.text.includes('已生成：报告.csv，另见汇总。'), 'sandbox link labels remain as readable text');
  assert.ok(mixed.html.includes('<strong>汇总</strong>'), 'formatting inside a label survives removing its anchor');
  assert.ok(mixed.text.includes('备用：打印版 与 sandbox:/out/autolink.txt'), 'angle-bracket sandbox links stay plain text, not anchors');
  assert.ok(mixed.text.includes('内联 [内联代码](sandbox:/mnt/data/kept.txt)。'), 'inline code is not treated as Markdown');
  assert.match(mixed.blocks[0], /\[代码块\]\(sandbox:\/out\/kept\.txt\n?\)/, 'fenced code keeps its literal pseudo link');
  assert.equal(mixed.anchors.length, 3);
  assert.deepEqual(errors, [], 'no page errors');
});
