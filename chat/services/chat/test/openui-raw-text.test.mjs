import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';

const chatRoot = fileURLToPath(new URL('..', import.meta.url));

// Synthetic programs only: evaluated string expressions used directly as layout children.
const program = [
  'root = Col([pairCard, colStack, singleCard, emptyCard, flowSingleCard, flowPairCard, spacedCard, textCard, row, rowBox, colBox], 4)',
  'pairCard = Card([Title("Pair"), first, second], "outline", 3, 4)',
  'first = "First block"',
  'second = "Second block"',
  'colStack = Col(["One", "Two"], 3)',
  'singleCard = Card([Title("Single"), alone], "outline", 3, 4)',
  'alone = "Only line"',
  'emptyCard = Card([Title("Empty"), placeholder, alone2], "outline", 3, 4)',
  'placeholder = 1 > 2 ? "Hidden" : ""',
  'alone2 = "Still one line"',
  'flowSingleCard = Card([Title("Flow single"), flowAlone])',
  'flowAlone = "One flowing line"',
  'flowPairCard = Card([Title("Flow pair"), flowFirst, flowSecond])',
  'flowFirst = "Flow first"',
  'flowSecond = "Flow second"',
  'spacedCard = Card([Title("Spaced"), "Left", " ", "Right"], "outline", 3, 4)',
  'textCard = Card([Title("Inline"), Text(["Keep ", "inline"])], "outline", 3, 4)',
  'row = Row(["Alpha ", "Beta"], 3)',
  'rowBox = Box(["Gamma ", "Delta"], "row", 3, 4, "surface")',
  'colBox = Box(["Epsilon", "Zeta"], "col", 3, 4, "surface")',
].join('\n');

async function openPage(browser, files, entry, css, width) {
  const html = '<!doctype html><html><head><meta charset="utf-8">' +
    css.map(item => '<link rel="stylesheet" href="/' + item.fileName + '">').join('') +
    '<style>html,body{margin:0;background:#fff}#app{padding:16px;box-sizing:border-box;width:100%}#target{width:100%}</style>' +
    '</head><body><div id="app" class="ac-openui agent-theme" data-openui-theme="light"><div id="target"></div></div>' +
    '<script type="module">import { mountOpenUi } from "/' + entry.fileName + '"; window.mountOpenUi = mountOpenUi;</script></body></html>';
  const page = await browser.newPage({ viewport: { width, height: 1400 }, locale: 'en-US' });
  await page.route('https://openui-raw-text.test/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    const body = files.get(url.pathname);
    if (body === undefined) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript', body: typeof body === 'string' ? body : Buffer.from(body) });
  });
  await page.goto('https://openui-raw-text.test/');
  await page.waitForFunction(() => typeof window.mountOpenUi === 'function');
  await page.evaluate(program => {
    const view = window.mountOpenUi(document.getElementById('target'), '/api/chat', undefined, () => {}, () => {});
    window.__view = view;
    view.render({ program, streaming: false, dark: false });
  }, program);
  await page.locator('.openui-intelligent-card').first().waitFor();
  await page.waitForTimeout(100);
  return page;
}

function observation(page) {
  return page.evaluate(() => {
    const box = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
    const cards = [...document.querySelectorAll('.openui-intelligent-card')];
    const byTitle = title => cards.find(card => card.querySelector('.openui-intelligent-title')?.textContent === title);
    const describe = card => ({
      innerText: card.innerText,
      gaps: [...card.querySelectorAll(':scope > .openui-raw-text')].map(box),
      rawTextNodes: [...card.childNodes].filter(node => node.nodeType === 3 && node.textContent.trim()).map(node => {
        const range = document.createRange(); range.selectNodeContents(node); return { text: node.textContent, box: range.getBoundingClientRect().toJSON() };
      }),
      textContents: [...card.childNodes].filter(node => node.nodeType === 3 && node.textContent.length > 0).map(node => node.textContent),
      gapStyle: getComputedStyle(card).gap,
      children: [...card.children].map(child => ({ className: child.className, top: child.getBoundingClientRect().top, bottom: child.getBoundingClientRect().bottom })),
    });
    const select = el => { const range = document.createRange(); range.selectNodeContents(el); const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range); const text = selection.toString(); selection.removeAllRanges(); return text; };
    const pair = byTitle('Pair');
    const single = byTitle('Single');
    const empty = byTitle('Empty');
    const colStack = document.querySelector('.openui-intelligent-col > .openui-intelligent-col');
    const horizontal = [[...document.querySelectorAll('.openui-intelligent-row')].find(el => el.innerText.includes('Alpha')), [...document.querySelectorAll('.openui-intelligent-box')].find(el => el.innerText.includes('Gamma'))];
    return {
      pair: describe(pair),
      pairCopy: select(pair),
      colStack: { innerText: colStack.innerText, gaps: [...colStack.querySelectorAll(':scope > .openui-raw-text')].map(box), directText: [...colStack.childNodes].filter(node => node.nodeType === 3 && node.textContent.trim()).length },
      single: describe(single),
      empty: describe(empty),
      flowSingle: describe(byTitle('Flow single')),
      flowPair: describe(byTitle('Flow pair')),
      spaced: describe(byTitle('Spaced')),
      text: { innerText: byTitle('Inline').querySelector('.openui-intelligent-text').innerText, gaps: byTitle('Inline').querySelectorAll('.openui-raw-text').length },
      horizontal: horizontal.map(el => ({ innerText: el.innerText, gaps: el.querySelectorAll('.openui-raw-text').length, directText: [...el.childNodes].filter(node => node.nodeType === 3 && node.textContent.trim()).length, box: box(el) })),
      colBox: (() => { const el = [...document.querySelectorAll('.openui-intelligent-box')].find(el => el.innerText.includes('Epsilon')); return { innerText: el.innerText, gaps: [...el.querySelectorAll(':scope > .openui-raw-text')].map(box), directText: [...el.childNodes].filter(node => node.nodeType === 3 && node.textContent.trim()).length }; })(),
    };
  });
}

const near = (a, b, message) => assert.ok(Math.abs(a - b) <= 0.8, `${message}: ${a} vs ${b}`);

test('adjacent raw text children in vertical layouts are separate blocks while inline, lone and blank text keep their nodes', async t => {
  let browser;
  for (const options of [{ channel: 'chrome' }, {}]) {
    try { browser = await chromium.launch({ headless: true, ...options }); break; } catch { /* try the bundled browser */ }
  }
  if (!browser) { t.skip('No headless Chrome or Chromium is available to exercise OpenUI text layout.'); return; }
  t.after(() => browser.close());

  const result = await build({
    root: chatRoot, configFile: false, logLevel: 'error', copyPublicDir: false,
    plugins: [svelte({ prebundleSvelteLibraries: false })],
    esbuild: { jsx: 'automatic' },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      write: false, minify: false,
      lib: { entry: 'src/openui/renderer.ts', formats: ['es'], fileName: () => 'renderer.js', cssFileName: 'renderer' },
    },
  });
  const output = [result].flat().flatMap(item => item.output ?? []);
  const entry = output.find(item => item.type === 'chunk' && item.isEntry);
  const css = output.filter(item => item.type === 'asset' && item.fileName.endsWith('.css'));
  assert.ok(entry && css.length > 0, 'the renderer bundle and stylesheet are emitted');
  const files = new Map(output.map(item => ['/' + item.fileName, item.type === 'chunk' ? item.code : item.source]));

  for (const { width, viewport } of [{ width: 798, viewport: 'desktop' }, { width: 374, viewport: 'mobile' }]) {
    const page = await openPage(browser, files, entry, css, width);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const seen = await observation(page);

    // Adjacent raw expressions in a vertical stack no longer collapse onto one line.
    assert.equal(seen.pair.gaps.length, 2, `${viewport}: each joined paragraph gets a block`);
    assert.equal(seen.pair.rawTextNodes.length, 0, `${viewport}: joined text is no longer direct anonymous text`);
    assert.match(seen.pair.innerText, /First block\s+Second block/, `${viewport}: separated in visible text`);
    assert.match(seen.pairCopy, /First block\s+Second block/, `${viewport}: separated when selected for copy`);
    assert.ok(seen.pair.gaps[0].bottom < seen.pair.gaps[1].top, `${viewport}: joined paragraphs sit on different lines`);
    const cardGap = Number.parseFloat(seen.pair.gapStyle);
    near(seen.pair.gaps[1].top - seen.pair.gaps[0].bottom, cardGap, `${viewport}: paragraphs keep the card gap`);
    near(seen.pair.gaps[0].left, seen.pair.gaps[1].left, `${viewport}: paragraphs share the content edge`);
    near(seen.pair.gaps[0].width, seen.pair.gaps[1].width, `${viewport}: paragraphs keep full row width`);

    assert.equal(seen.colStack.gaps.length, 2, `${viewport}: Col also separates adjacent raw expressions`);
    assert.equal(seen.colStack.directText, 0);
    assert.match(seen.colStack.innerText, /One\s+Two/);
    assert.ok(seen.colStack.gaps[0].bottom < seen.colStack.gaps[1].top);

    // A lone expression keeps its original direct text node and spacing.
    assert.equal(seen.single.gaps.length, 0, `${viewport}: single raw text is not wrapped`);
    assert.equal(seen.single.rawTextNodes.length, 1, `${viewport}: single raw text stays a text node`);
    const singleOffset = seen.single.rawTextNodes[0].box.top - seen.single.children[0].bottom;
    assert.ok(singleOffset > 8 && singleOffset < 20, `${viewport}: single text keeps normal one-gap offset, got ${singleOffset}`);

    // Empty conditional placeholders neither split the lone text nor add flex spacing.
    assert.equal(seen.empty.gaps.length, 0, `${viewport}: blank placeholder is not wrapped`);
    assert.equal(seen.empty.rawTextNodes.length, 1, `${viewport}: only the real text node remains`);
    assert.equal(seen.empty.rawTextNodes[0].text, 'Still one line');
    assert.doesNotMatch(seen.empty.innerText, /Hidden/, `${viewport}: placeholder branch was not rendered`);
    const emptyOffset = seen.empty.rawTextNodes[0].box.top - seen.empty.children[0].bottom;
    near(emptyOffset, singleOffset, `${viewport}: blank placeholder adds no flex spacing`);

    // Cards without an explicit gap use flow margins; a lone text must not gain one by wrapping.
    assert.equal(seen.flowSingle.gaps.length, 0, `${viewport}: lone flow text is not wrapped`);
    assert.equal(seen.flowSingle.rawTextNodes.length, 1);
    const flowOffset = seen.flowSingle.rawTextNodes[0].box.top - seen.flowSingle.children[0].bottom;
    assert.ok(flowOffset < 8, `${viewport}: lone flow text gains no block margin, got ${flowOffset}`);
    assert.equal(seen.flowPair.gaps.length, 2, `${viewport}: joined flow text is split`);
    assert.match(seen.flowPair.innerText, /Flow first\s+Flow second/);
    assert.ok(seen.flowPair.gaps[0].bottom < seen.flowPair.gaps[1].top);
    assert.ok(seen.flowPair.gaps[0].top - seen.flowPair.children[0].bottom < 24, `${viewport}: flow spacing stays bounded`);

    // An explicit space already separates the parts, so nothing changes.
    assert.equal(seen.spaced.gaps.length, 0, `${viewport}: space-separated raw texts stay inline text nodes`);
    assert.deepEqual(seen.spaced.textContents, ['Left', ' ', 'Right'], `${viewport}: explicit space node is preserved`);
    assert.equal(seen.spaced.rawTextNodes.length, 2, `${viewport}: both visible parts stay direct text`);
    assert.match(seen.spaced.innerText, /Left Right/, `${viewport}: explicit space remains visible`);
    const tops = seen.spaced.rawTextNodes.map(node => node.box.top);
    near(tops[1], tops[0], `${viewport}: spaced raw texts share one line`);

    // Text's own mixed inline parts and horizontal layouts are untouched.
    assert.equal(seen.text.gaps, 0, `${viewport}: Text inline children get no raw blocks`);
    assert.equal(seen.text.innerText, 'Keep inline');
    assert.equal(seen.horizontal.length, 2, `${viewport}: Row and row Box exist`);
    for (const [index, item] of seen.horizontal.entries()) {
      assert.equal(item.gaps, 0, `${viewport}: horizontal ${index} keeps inline text`);
      assert.equal(item.directText, 2, `${viewport}: horizontal ${index} keeps raw text nodes`);
      assert.match(item.innerText, index === 0 ? /Alpha Beta/ : /Gamma Delta/);
    }
    assert.equal(seen.colBox.gaps.length, 2, `${viewport}: column Box separates adjacent raw text`);
    assert.equal(seen.colBox.directText, 0);
    assert.match(seen.colBox.innerText, /Epsilon\s+Zeta/);
    assert.ok(seen.colBox.gaps[0].bottom < seen.colBox.gaps[1].top);

    assert.deepEqual(errors, [], `${viewport}: no page errors`);
    await page.close();
  }
});
