import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';

const chatRoot = fileURLToPath(new URL('..', import.meta.url));

const program = [
  'root = Col([filterRow, addRow, centerRow, startRow, stretchRow, plainRow], 4)',
  '$search = ""',
  '$category = "all"',
  '$sort = "total"',
  '$direction = "desc"',
  '$name = ""',
  '$price = 0',
  '$center = ""',
  '$start = ""',
  '$stretch = ""',
  '$plain = ""',
  'filterRow = Row([searchInput, categorySelect, sortSelect, directionControl], 3, "end", "start", true)',
  'searchInput = Input($search, "Search name", "text", "Keywords")',
  'categorySelect = Select($category, ["all", "office", "electronics"], "Category")',
  'sortSelect = Select($sort, [{value: "total", label: "By amount"}, {value: "qty", label: "By qty"}], "Sort field")',
  'directionControl = SegmentedControl($direction, [{value: "desc", label: "Desc"}, {value: "asc", label: "Asc"}])',
  'addRow = Row([nameInput, priceInput, addButton], 3, "end", "start", true)',
  'nameInput = Input($name, "Name", "text")',
  'priceInput = Input($price, "Unit price", "number")',
  'addButton = Button("Add row", @Set($price, $price + 1), "solid", "primary", "md", "plus")',
  'centerRow = Row([centerInput, centerControl, centerButton], 3, "center")',
  'centerInput = Input($center, "Centered", "text")',
  'centerControl = SegmentedControl("a", [{value: "a", label: "A"}, {value: "b", label: "B"}])',
  'centerButton = Button("Center action", null, "outline", "primary", "md")',
  'startRow = Row([startInput, startControl, startButton], 3, "start")',
  'startInput = Input($start, "Started", "text")',
  'startControl = SegmentedControl("x", [{value: "x", label: "X"}, {value: "y", label: "Y"}])',
  'startButton = Button("Start action", null, "outline", "primary", "md")',
  'stretchRow = Row([stretchInput, stretchControl, stretchButton], 3, "stretch")',
  'stretchInput = Input($stretch, "Stretched", "text")',
  'stretchControl = SegmentedControl("m", [{value: "m", label: "M"}, {value: "n", label: "N"}])',
  'stretchButton = Button("Stretch action", null, "outline", "primary", "md")',
  'plainRow = Row([plainInput, plainControl, plainButton], 3)',
  'plainInput = Input($plain, "Plain", "text")',
  'plainControl = SegmentedControl("p", [{value: "p", label: "P"}, {value: "q", label: "Q"}])',
  'plainButton = Button("Plain action", null, "outline", "primary", "md")',
].join('\n');

async function renderedPage(browser, files, entry, css, width) {
  const html = '<!doctype html><html><head><meta charset="utf-8">' +
    css.map(item => '<link rel="stylesheet" href="/' + item.fileName + '">').join('') +
    '<style>html,body{margin:0;background:#fff}#app{padding:16px;box-sizing:border-box;width:100%}#target{width:100%}</style>' +
    '</head><body><div id="app" class="ac-openui agent-theme" data-openui-theme="light"><div id="target"></div></div>' +
    '<script type="module">import { mountOpenUi } from "/' + entry.fileName + '"; window.mountOpenUi = mountOpenUi;</script></body></html>';
  const page = await browser.newPage({ viewport: { width, height: 900 }, locale: 'en-US' });
  await page.route('https://openui-layout.test/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    if (files.has(url.pathname)) {
      const contentType = url.pathname.endsWith('.css') ? 'text/css' : url.pathname.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
      const body = files.get(url.pathname);
      return route.fulfill({ status: 200, contentType, body: typeof body === 'string' ? body : Buffer.from(body) });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('https://openui-layout.test/');
  await page.waitForFunction(() => typeof window.mountOpenUi === 'function');
  await page.evaluate(program => {
    const view = window.mountOpenUi(document.getElementById('target'), '/api/chat', undefined, () => {}, () => {});
    window.__view = view;
    view.render({ program, streaming: false, dark: false });
  }, program);
  await page.getByText('Add row').waitFor();
  await page.waitForTimeout(100);
  return page;
}

async function geometry(page) {
  return page.evaluate(() => [...document.querySelectorAll('.openui-intelligent-row')].map(row => {
    const box = element => { const rect = element.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height }; };
    const rowBox = box(row);
    const direct = [...row.children];
    const control = child => child.matches('input, button, .openui-select-trigger, .openui-intelligent-segmented-control')
      ? child : child.querySelector('input, button, .openui-select-trigger, .openui-intelligent-segmented-control');
    return {
      alignItems: getComputedStyle(row).alignItems,
      box: rowBox,
      items: direct.map(child => ({
        className: child.className,
        box: box(child),
        alignSelf: getComputedStyle(child).alignSelf,
        control: (() => { const node = control(child); return node ? { className: node.className, box: box(node), alignSelf: getComputedStyle(node).alignSelf } : null; })(),
      })),
    };
  }));
}

const near = (a, b, message) => assert.ok(Math.abs(a - b) <= 0.6, `${message}: ${a} vs ${b}`);
function assertLineBottom(row, targetClass, context) {
  const target = row.items.find(item => item.control?.className.includes(targetClass));
  assert.ok(target, `${context}: target control ${targetClass} exists`);
  const peers = row.items.filter(item => item.control && item !== target &&
    item.control.box.top < target.control.box.bottom && item.control.box.bottom > target.control.box.top);
  assert.ok(peers.length > 0, `${context}: target shares a flex line with another control`);
  for (const peer of peers) near(peer.control.box.bottom, target.control.box.bottom, `${context}: bottoms of shared-line controls`);
}

test('Row align=end bottom-aligns labeled controls with unlabeled Button and SegmentedControl', async t => {
  let browser;
  for (const options of [{ channel: 'chrome' }, {}]) {
    try { browser = await chromium.launch({ headless: true, ...options }); break; } catch { /* try the bundled browser */ }
  }
  if (!browser) { t.skip('No headless Chrome or Chromium is available to exercise OpenUI layout.'); return; }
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
    const page = await renderedPage(browser, files, entry, css, width);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const rows = await geometry(page);
    assert.equal(rows.length, 6, 'all six rows render');
    assert.match(rows[0].alignItems, /^(?:flow|flex)-end$/);
    assert.match(rows[1].alignItems, /^(?:flow|flex)-end$/);

    // Filter row: the unlabeled seg control sits on the same bottoms as the labeled input/selects on its flex line.
    assertLineBottom(rows[0], 'openui-intelligent-segmented-control', `${viewport} filter row`);
    // Add row: the button shares the price input's line and bottom, including when the row wraps on mobile.
    const addRow = rows[1];
    const button = addRow.items.find(item => item.className.includes('openui-intelligent-button'));
    const price = addRow.items.filter(item => item.control?.className.includes('openui-input')).at(-1);
    assert.ok(button && price, `${viewport}: add button and price input exist`);
    near(button.control.box.bottom, price.control.box.bottom, `${viewport}: add button aligns with price input bottom`);
    assert.ok(button.control.box.top < price.control.box.bottom && button.control.box.bottom > price.control.box.top, `${viewport}: add button shares a flex line with the price input`);

    if (viewport === 'mobile') {
      // The intrinsic width of the native input varies with the installed fonts.
      for (const narrow of [320, 360, 393, width]) {
        await page.setViewportSize({ width: narrow, height: 900 });
        const row = (await geometry(page))[1];
        const [name, price, action] = row.items.map(item => item.control.box);
        near(price.bottom, action.bottom, `${narrow}: price and action share a baseline`);
        assert.ok(price.right <= action.left && action.right <= row.box.right + 1, `${narrow}: controls fit without overlap`);
        assert.ok(name.width > 0 && price.width >= 100, `${narrow}: controls remain usable`);
      }
      await page.getByText('Add row', { exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('.openui-intelligent-row')[1].querySelectorAll('input')[1].value === '1');
    }

    // Other explicit alignments and the default Row keep upstream self alignment and are not stretched or shifted.
    for (const index of [2, 3, 4, 5]) {
      const row = rows[index];
      const seg = row.items.find(item => item.control?.className.includes('openui-intelligent-segmented-control'));
      const btn = row.items.find(item => item.className.includes('openui-intelligent-button'));
      const input = row.items.find(item => item.control?.className.includes('openui-input'));
      assert.ok(seg && btn && input, `${viewport} row ${index}: controls exist`);
      assert.notEqual(seg.control.alignSelf, 'auto', `${viewport} row ${index}: segmented control keeps its own align-self`);
      assert.equal(btn.control.alignSelf, 'center', `${viewport} row ${index}: button keeps centering in non-flex-end rows`);
      assert.ok(seg.control.box.height < row.box.height - 10, `${viewport} row ${index}: segmented control is not stretched`);
      assert.ok(btn.control.box.height < row.box.height - 10, `${viewport} row ${index}: button is not stretched`);
      near(seg.control.box.top, row.items[0].box.top, `${viewport} row ${index}: segmented control keeps its top self alignment`);
      assert.ok(seg.control.box.bottom < input.control.box.bottom - 1,
        `${viewport} row ${index}: segmented control does not follow flex-end`);
    }
    assert.deepEqual(errors, [], `${viewport}: no page errors`);
    await page.evaluate(program => window.__view.render({ program, streaming: false, dark: false }), [
      'root = Col([controls, normal, plain], 16)',
      '$spacing = 16',
      'controls = Card([Slider($spacing, 0, 16, 1, "Spacing"), Row([Text("A"), Text("B")], 12)], "outline", $spacing, 4)',
      'normal = Box([Text("Normal")], "column", 2, 16)',
      'plain = Card([Text("Default")])',
    ].join('\n'));
    const slider = page.getByRole('slider');
    await slider.waitFor();
    const layout = () => page.evaluate(() => [...document.querySelectorAll(
      '.openui-intelligent-col, .openui-intelligent-card, .openui-intelligent-row, .openui-intelligent-box',
    )].map(node => [node.style.gap, node.style.padding]));
    assert.deepEqual(await layout(), [
      ['16px', ''], ['16px', '16px'], ['16px', ''], ['8px', '24px'], ['', ''],
    ], viewport + ': clamp excessive spacing but keep small values and defaults');
    assert.equal(await slider.inputValue(), '16', 'do not clamp the underlying state');
    await slider.press('Home');
    const card = page.locator('.openui-intelligent-card').first();
    await page.waitForFunction(() => document.querySelector('.openui-intelligent-card').style.gap === '0px');
    await slider.press('ArrowRight');
    await page.waitForFunction(() => document.querySelector('.openui-intelligent-card').style.gap === '4px');
    assert.equal(await card.evaluate(node => getComputedStyle(node).gap), '4px');

    await page.evaluate(program => window.__view.render({ program, streaming: false, dark: false }), [
      'root = Row([field, sort, direction], 3, "end")',
      '$keyword = ""',
      'field = Input($keyword, "Find", "text")',
      'sort = SegmentedControl("n", [{value:"n", label:"Name"}, {value:"t", label:"Total"}, {value:"p", label:"Price"}])',
      'direction = SegmentedControl("u", [{value:"u", label:"Up"}, {value:"d", label:"Down"}])',
    ].join('\n'));
    await page.getByRole('radio', { name: 'Down' }).waitFor();
    const groups = await page.getByRole('radiogroup').evaluateAll(nodes => nodes.map(node => ({
      clipped: node.scrollWidth > node.clientWidth + 1,
      outside: node.getBoundingClientRect().right > node.parentElement.getBoundingClientRect().right + 1,
    })));
    assert.equal(groups.length, 2);
    assert.ok(groups.every(group => !group.clipped && !group.outside), viewport + ': choices remain visible without sideways scrolling');
    await page.evaluate(program => window.__view.render({ program, streaming: false, dark: false }), [
      'root = Card([item], "outline", 2, 3)',
      'item = Row([label, category, price, action], 2, "center")',
      'label = Box([Text("Annual service contract", "sm", "ink", "medium", false, false, false, 1)], "row", 0, 0, null, null, null, null, null, 1)',
      'category = Box([Badge("Team", "info")], "row", 0, 0, null, null, null, 80)',
      'price = Box([Text("USD 3,600", "sm", "ink", "medium", false, false, true)], "row", 0, 0, null, null, null, 56)',
      'action = Box([Text("Edit")], "row", 0, 0, null, null, null, 96)',
    ].join('\n'));
    const amount = page.getByText('USD 3,600', { exact: true });
    await amount.waitFor({timeout:5000});
    assert.ok(await amount.evaluate(el => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1 && el.scrollWidth <= el.parentElement.clientWidth + 1), 'amount stays on one line');
    assert.ok(await page.getByText('Annual service contract').evaluate(el => el.scrollHeight <= el.clientHeight + 1), 'name not clipped');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no page overflow');
    assert.deepEqual(errors, [], viewport + ': no layout errors');
    await page.close();
  }
});
