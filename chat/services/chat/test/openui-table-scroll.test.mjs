import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';

const chatRoot = fileURLToPath(new URL('..', import.meta.url));

// Synthetic rows wide enough to overflow a phone-width table while fitting a desktop one.
const program = [
  'root = Col([tableCard, tools], 4)',
  '$rows = [{id:1,name:"Sample alpha item 0001",cat:"Category A",qty:12,price:26.5},{id:2,name:"Sample beta item 0002",cat:"Category B",qty:50,price:2.8},{id:3,name:"Sample gamma item 0003",cat:"Category A",qty:6,price:89},{id:4,name:"Sample delta item 0004",cat:"Category C",qty:10,price:24}]',
  'tableCard = Card([table], "outline", 2, 4)',
  'table = Table(["Product name", "Category", "数量（件）", "Unit price", "Line total", "Action"], @Each($rows, "r", [r.name, r.cat, "" + r.qty, "$" + r.price, "$" + (r.qty * r.price), Button("Remove", @Set($rows, @Remove($rows, "id", r.id)), "ghost", "danger", "sm")]))',
  'tools = Row([restore], 3)',
  'restore = Button("Restore sample rows", @Reset($rows), "outline", "primary", "md")',
].join('\n');

async function renderedPage(browser, files, entry, css, options, lang = 'en') {
  const html = '<!doctype html><html lang="' + lang + '"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    css.map(item => '<link rel="stylesheet" href="/' + item.fileName + '">').join('') +
    '<style>html,body{margin:0;background:#fff}#app{padding:16px;box-sizing:border-box;width:100%}#target{width:100%}</style>' +
    '</head><body><div id="app" class="ac-openui agent-theme" data-openui-theme="light"><div id="target"></div></div>' +
    '<script type="module">import { mountOpenUi } from "/' + entry.fileName + '"; window.mountOpenUi = mountOpenUi;</script></body></html>';
  const page = await browser.newPage({ ...options, locale: lang === 'zh-CN' ? 'zh-CN' : 'en-US' });
  await page.route('https://openui-table-scroll.test/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    if (files.has(url.pathname)) {
      const contentType = url.pathname.endsWith('.css') ? 'text/css' : url.pathname.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
      const body = files.get(url.pathname);
      return route.fulfill({ status: 200, contentType, body: typeof body === 'string' ? body : Buffer.from(body) });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('https://openui-table-scroll.test/');
  await page.waitForFunction(() => typeof window.mountOpenUi === 'function');
  await page.evaluate(code => {
    const view = window.mountOpenUi(document.getElementById('target'), '/api/chat', undefined, () => {}, () => {});
    window.__view = view;
    view.render({ program: code, streaming: false, dark: false });
  }, program);
  await page.getByRole('button', { name: 'Restore sample rows' }).waitFor();
  await page.waitForTimeout(100);
  return page;
}

const geometry = container => container.evaluate(node => {
  const rect = node.getBoundingClientRect();
  const first = node.querySelector('th');
  return {
    scrollLeft: node.scrollLeft,
    scrollWidth: node.scrollWidth,
    clientWidth: node.clientWidth,
    overflowX: getComputedStyle(node).overflowX,
    touchAction: getComputedStyle(node).touchAction,
    left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
    firstHeaderLeft: first.getBoundingClientRect().left,
  };
});

const layout = page => page.evaluate(() => {
  const node = document.querySelector('.openui-table-container');
  const rect = node.getBoundingClientRect();
  const row = document.querySelector('.ac-openui-table-return-row');
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, pageHeight: document.documentElement.scrollHeight,
    rowHeight: row ? row.getBoundingClientRect().height : 0 };
});

const near = (a, b, label) => assert.ok(Math.abs(a - b) <= 0.6, label + ': ' + a + ' vs ' + b);
function assertUnchanged(before, after, label) {
  for (const key of ['left', 'top', 'width', 'height', 'pageHeight', 'rowHeight']) near(before[key], after[key], label + ' keeps ' + key);
}

async function swipe(page, x1, x2, y) {
  const client = await page.context().newCDPSession(page);
  try {
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y }] });
    for (let step = 1; step <= 10; step++) {
      await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x1 + (x2 - x1) * step / 10, y }] });
      await page.waitForTimeout(16);
    }
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await client.detach();
  }
}

test('a horizontally scrolled OpenUI table offers a way back to its first column and keeps scrolling usable', async t => {
  let browser;
  for (const options of [{ channel: 'chrome' }, {}]) {
    try { browser = await chromium.launch({ headless: true, ...options }); break; } catch { /* try the bundled browser */ }
  }
  if (!browser) { t.skip('No headless Chrome or Chromium is available to exercise OpenUI table scrolling.'); return; }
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

  // Desktop control: the table fits, so no return control is offered and nothing scrolls it.
  {
    const page = await renderedPage(browser, files, entry, css, { viewport: { width: 798, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const container = page.locator('.openui-table-container');
    await container.waitFor();
    const desktop = await geometry(container);
    assert.ok(desktop.scrollWidth <= desktop.clientWidth, 'desktop table is a fitting control: ' + JSON.stringify(desktop));
    assert.equal(desktop.scrollLeft, 0);
    await container.evaluate(node => { node.scrollLeft = 100; });
    assert.equal((await geometry(container)).scrollLeft, 0, 'a fitting table does not scroll');
    assert.equal(await page.locator('.ac-openui-table-return').count(), 0, 'no return control is shown when the table fits');
    assert.equal(await page.locator('.ac-openui-table-return-row').count(), 0, 'a fitting table reserves no return row');
    assert.deepEqual(errors, []);
    await page.close();
  }

  for (const { lang, label, full } of [{ lang: 'en', label: 'Back to first column', full: true }, { lang: 'zh-CN', label: '返回首列', full: false }]) {
    const page = await renderedPage(browser, files, entry, css,
      { viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, lang);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const container = page.locator('.openui-table-container');
    await container.waitFor();
    const start = await geometry(container);
    assert.ok(start.scrollWidth > start.clientWidth, 'the table overflows horizontally: ' + JSON.stringify(start));
    const heading = page.getByText('数量（件）', { exact: true });
    assert.ok(await heading.evaluate(el => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1),
      'a short column label does not wrap into a vertical stack');
    assert.equal(start.scrollLeft, 0);
    assert.equal(await page.locator('.ac-openui-table-return').count(), 0, 'nothing is shown before the table is scrolled');
    const before = await layout(page);

    // Scrolling right to reach the last column is the original interaction; the control appears without reflow.
    await container.evaluate(node => { node.scrollLeft = 122; });
    await page.waitForFunction(() => document.querySelector('.openui-table-container').scrollLeft > 0);
    const returnButton = page.locator('.ac-openui-table-return');
    await returnButton.waitFor({ state: 'visible' });
    assert.equal(await returnButton.getAttribute('aria-label'), label, 'the control name follows the document language');
    assert.equal(await returnButton.getAttribute('title'), label);
    assert.equal((await returnButton.innerText()).trim(), label, 'the visible label is the localized control name');
    assertUnchanged(before, await layout(page), 'showing the control');
    const buttonBox = await returnButton.evaluate(node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
    const tableBox = await container.evaluate(node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
    assert.ok(buttonBox.top >= tableBox.bottom - 0.5 && buttonBox.left >= 0 && buttonBox.right <= 393 && buttonBox.bottom <= 852,
      'the control sits in its own row below, never over, the table: ' + JSON.stringify({ buttonBox, tableBox }));
    assert.ok(before.rowHeight >= 26, 'the return row is reserved before the control appears: ' + before.rowHeight);

    await returnButton.tap();
    await page.waitForFunction(() => document.querySelector('.openui-table-container').scrollLeft <= 1);
    await page.waitForFunction(() => !document.querySelector('.ac-openui-table-return'));
    const returned = await geometry(container);
    assert.ok(returned.firstHeaderLeft >= returned.left - 1 && returned.firstHeaderLeft < returned.left + 30, 'the first column is back in view');
    assertUnchanged(before, await layout(page), 'returning to the first column');
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('openui-table-container')), true, 'focus moves to the table for continued keyboard scrolling');

    // A real touch pan still scrolls the table horizontally, and the control is offered again.
    const swipeY = Math.min(tableBox.bottom - 40, tableBox.top + Math.min(tableBox.bottom - tableBox.top, 240));
    await swipe(page, tableBox.right - 30, tableBox.left + 40, swipeY);
    await page.waitForFunction(() => document.querySelector('.openui-table-container').scrollLeft > 0);
    await returnButton.waitFor({ state: 'visible' });
    await returnButton.tap();
    await page.waitForFunction(() => document.querySelector('.openui-table-container').scrollLeft <= 1);
    await page.waitForFunction(() => !document.querySelector('.ac-openui-table-return'));

    assert.equal(await container.evaluate(node => document.activeElement === node), true, 'return after a pan restores focus');

    if (full) {
      // Finish the last pixel of the smooth return before starting a new gesture.
      await page.waitForFunction(() => document.querySelector('.openui-table-container').scrollLeft === 0);
      // A drag starting on the return control is not a tap. Keyboard activation still works.
      await container.evaluate(node => { node.scrollLeft = 122; });
      await returnButton.waitFor({ state: 'visible' });
      const position = await returnButton.boundingBox();
      await swipe(page, position.x + 20, position.x + position.width + 40, position.y + position.height / 2);
      assert.equal((await geometry(container)).scrollLeft, 122, 'dragging off the button does not return the table');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await returnButton.press('Enter');
      await returnButton.waitFor({ state: 'detached' });
      assert.equal((await geometry(container)).scrollLeft, 0, 'keyboard activation returns to the start');
      await page.emulateMedia({ reducedMotion: 'no-preference' });

      // Rows change (remove, then restore) without the fix forcibly resetting the user's horizontal position.
      await container.evaluate(node => { node.scrollLeft = 122; });
      await returnButton.waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'Remove' }).first().click();
      await page.waitForFunction(() => document.querySelectorAll('.openui-table-container tbody tr').length === 3);
      const removed = await geometry(container);
      assert.ok(removed.scrollLeft > 0, 'changing rows does not forcibly reset horizontal scroll: ' + JSON.stringify(removed));
      await page.getByRole('button', { name: 'Restore sample rows' }).click();
      await page.waitForFunction(() => document.querySelectorAll('.openui-table-container tbody tr').length === 4);
      const restored = await geometry(container);
      assert.ok(restored.scrollLeft > 0, 'restoring rows leaves the existing horizontal position: ' + JSON.stringify(restored));
      assert.ok(restored.firstHeaderLeft < restored.left, 'the first column is off-screen after restoring rows');
      await returnButton.waitFor({ state: 'visible' });
      await returnButton.tap();
      await page.waitForFunction(() => document.querySelector('.openui-table-container').scrollLeft <= 1);
      await page.waitForFunction(() => !document.querySelector('.ac-openui-table-return'));
      const back = await geometry(container);
      assert.ok(back.firstHeaderLeft >= back.left - 1, 'the first column is visible after using the return control');

      // Horizontal scrolling the table itself is still available after the return.
      await container.evaluate(node => { node.scrollLeft = node.scrollWidth; });
      await page.waitForFunction(() => document.querySelector('.openui-table-container').scrollLeft > 0);
      await returnButton.waitFor({ state: 'visible' });
      const lastBox = await page.locator('.openui-table-container th').last().evaluate(node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right }; });
      const currentBox = await container.evaluate(node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right }; });
      assert.ok(lastBox.right <= currentBox.right + 2 && lastBox.left >= currentBox.left - 2, 'the last column is reachable by horizontal scrolling');
      assert.equal((await geometry(container)).overflowX, 'auto');
      assert.equal((await geometry(container)).touchAction, 'auto');
    }
    assert.deepEqual(errors, [], 'no page errors');
    await page.close();
  }
});
