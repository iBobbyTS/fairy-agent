import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';

async function previewPage(t) {
  let browser;
  for (const options of [{ channel: 'chrome' }, {}]) {
    try { browser = await chromium.launch({ headless: true, ...options }); break; } catch { /* try bundled Chromium */ }
  }
  if (!browser) return t.skip('No headless Chrome or Chromium available for OpenUI preview.');
  t.after(() => browser.close());
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'error', copyPublicDir: false,
    plugins: [svelte({ prebundleSvelteLibraries: false })],
    esbuild: { jsx: 'automatic' },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      write: false, minify: false,
      lib: { entry: 'src/openui/renderer.ts', formats: ['es'], fileName: () => 'renderer.js', cssFileName: 'renderer' },
    },
  });
  const files = new Map([result].flat().flatMap(r => r.output).map(item => ['/' + item.fileName,
    item.type === 'chunk' ? item.code : item.source]));
  const page = await browser.newPage({ acceptDownloads: false });
  const sideEffects = [];
  page.on('download', () => sideEffects.push('download'));
  page.on('popup', () => sideEffects.push('popup'));
  page.on('pageerror', error => sideEffects.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === 'https://preview.test' && url.pathname === '/') return route.fulfill({
      contentType: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/renderer.css"><body></body>',
    });
    if (url.origin !== 'https://preview.test' || !files.has(url.pathname)) {
      sideEffects.push(url.href);
      return route.abort();
    }
    return route.fulfill({
      contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
      body: files.get(url.pathname),
    });
  });
  await page.goto('https://preview.test/');
  await page.evaluate(async () => {
    window.preview = (await import('/renderer.js')).previewOpenUi;
    window.writes = [];
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => window.writes.push(text) } });
    window.open = url => window.writes.push(url);
  });
  return async (source, values = []) => {
    const program = Array.isArray(source) ? source.join('\n') : source;
    const report = await page.evaluate(({ program, values }) => window.preview(program, { values }), { program, values });
    assert.deepEqual(sideEffects, []);
    assert.deepEqual(await page.evaluate(() => window.writes), []);
    assert.equal(await page.locator('.ac-openui').count(), 0);
    return report;
  };
}

function editableList(safe) {
  return [
    'root = Col([Input($draft, "Item", "text"), save, edit, remove, copy, Text(@Join($rows.name, ","))])',
    '$rows = [{id: 1, name: "Rent"}]',
    '$editing = null',
    '$draft = ""',
    'edit = Button("Edit row", Action([@Set($editing, 1), @Set($draft, "Rent")]))',
    'save = $editing == null ? null : Button("Save", Action([@Set($rows, @Append(@Remove($rows, "id", $editing), {id: $editing, name: $draft})), @Set($editing, null)]))',
    safe ? 'remove = Button("Delete", Action([@Set($rows, []), @Set($editing, null)]))'
      : 'remove = Button("Delete", @Set($rows, []))',
    safe ? 'csv = @Join(@Each($rows, "r", @CsvRow([r.id, r.name])), "\\n")'
      : 'csv = @Join(@Each($rows, "r", r.id + "," + r.name), "\\n")',
    'copy = Button("Copy CSV", @CopyToClipboard(csv))',
  ];
}

test('OpenUI preview exercises isolated render, numeric boundaries, edits and action failures', async t => {
  const preview = await previewPage(t);
  if (!preview) return;
  const program = [
    'root = Col([Slider($n, 0, 20, 1, "Term"), Text("Total: " + $n * 2)])',
    '$n = 3',
  ];
  const result = await preview(program, [14]);
  assert.deepEqual(result.issues, []);
  for (const n of [0, 20, 14, 10]) {
    const sample = result.samples.find(item => item.input === `Term=${n}`);
    assert.ok(sample?.text.includes(`Total: ${n * 2}`));
  }
  assert.ok(result.interactions >= 4 && result.interactions <= 24);
  const outside = await preview([program[0], '$n = 42']);
  assert.match(outside.issues.join(), /Slider value outside range/);
  const numeric = await preview([
    'root = Col([Input($amount, "Amount", "number"), Text("Due: " + @Default($amount, 7))])',
    '$amount = 4',
  ]);
  assert.ok(numeric.samples.some(s => s.input.endsWith('=(empty)') && s.text.includes('Due: 7')));
  assert.ok(numeric.samples.some(s => s.text.includes('Due: -1')));
  const invalid = await preview([
    'root = Col([Slider($n, 0, 5, 1, "A"), Text($n == 0 ? "NaN" : "fine")])',
    '$n = 3',
  ]);
  assert.deepEqual(invalid.issues, ['Invalid output: A=0']);
  const threshold = await preview([
    'root = Col([Slider($n, 1, 100, 1, "Units"), Text($n >= 14 ? "after" : "before")])',
    '$n = 4',
  ]);
  assert.ok(threshold.samples.some(s => s.input === 'Units=13' && s.text.includes('before')));
  assert.ok(threshold.samples.some(s => s.input === 'Units=14' && s.text.includes('after')));
  assert.ok(threshold.samples.some(s => s.input === 'Units=15' && s.text.includes('after')));
  const aggregates = await preview('root = Col([Text("@Avg(1,2)" + @Max(1, 2) + @Sum(1, 2))])');
  assert.deepEqual(aggregates.issues, ['root: @Sum expects one numeric array']);
  const runtime = await preview('root = Col([Text("OK"), Text(@Format(@Range(0, 5, 0)))])');
  assert.match(runtime.issues.join(), /runtime-error.*step/);
  const bad = await preview('root = Col([Slider(4, 8, 1, -1), Text("Example", "xl"), Unknown()])');
  for (const pattern of [/Invalid Slider range/, /type-mismatch/, /unknown-component/]) assert.match(bad.issues.join(), pattern);
  const overflow = await preview('root = Col([Box([Text("Example")], "row", 0, 0, null, null, null, 660)])');
  assert.match(overflow.issues.join(), /Horizontal overflow at 320px/);
  assert.doesNotMatch(overflow.issues.join(), /720px/);
  const table = await preview('root = Col([Table(["Product name", "Category", "Quantity", "Unit price", "Line total", "Action"], [["Sample alpha", "Category A", "12", "$26.5", "$318", "Remove"]])])');
  assert.deepEqual(table.issues, [], 'intentional local scrolling is not page overflow');
  const marks = await preview('root = Col([Slider(0, 0, 100, 1, "Factor", "", [{value:50,label:"Middle"},{value:51,label:"Next"}])])');
  assert.match(marks.issues.join(), /Overlapping slider marks at 320px/);
  const blank = await preview('root = Col([])');
  assert.match(blank.issues.join(), /Empty render/);

  const unsafe = await preview(editableList(false));
  assert.match(unsafe.issues.join(), /Unescaped comma/);
  assert.match(unsafe.issues.join(), /restored a deleted row/);
  const safe = await preview(editableList(true));
  assert.deepEqual(safe.issues, []);
  assert.ok(safe.samples.some(item => item.input === 'Copy CSV' && item.text.includes('preview,field')));
  const actions = await preview([
    'root = Col([Code("not for the clipboard"), copy, link, followup, change, Text($message)])',
    '$message = "ok"',
    'copy = Button("Copy", @CopyToClipboard("never write"))',
    'link = Button("Visit", @OpenUrl("https://example.org"))',
    'followup = Button("Ask", @ToAssistant("do not send"))',
    'change = Button("Calculate", @Set($message, "Infinity"))',
  ]);
  assert.equal(actions.interactions, 4);
  assert.deepEqual(actions.issues, ['Invalid output: Calculate']);
});
