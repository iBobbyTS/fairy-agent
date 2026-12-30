import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer as createHttpServer} from 'node:http';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer as createViteServer} from 'vite';
import {svelte} from '@sveltejs/vite-plugin-svelte';

const repo = fileURLToPath(new URL('../', import.meta.url));
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const scratch = process.env.UI_REGRESSION_WORK_DIR
  ? await mkdir(process.env.UI_REGRESSION_WORK_DIR, {recursive: true}).then(() => process.env.UI_REGRESSION_WORK_DIR)
  : await mkdtemp(join(tmpdir(), 'fairy-artifact-search-'));
const cacheDir = await mkdtemp(join(scratch, 'vite-'));
if (process.env.UI_SCREENSHOT_DIR) await mkdir(process.env.UI_SCREENSHOT_DIR, {recursive: true});
const [colors, portalCss] = await Promise.all([
  readFile(join(repo, 'packages/ui/colors.css'), 'utf8'),
  readFile(join(repo, 'apps/web/src/portal.css'), 'utf8'),
]);

const http = createHttpServer();
const vite = await createViteServer({
  root: join(repo, 'apps/web'), configFile: false, appType: 'custom', cacheDir, plugins: [svelte()],
  optimizeDeps: {entries: ['src/main.ts']},
  server: {middlewareMode: true, hmr: {server: http}, fs: {allow: [repo, cacheDir]}},
});
const props = {
  devices: [
    {id: 'mac1', label: 'Mac', ui: null, state: 'connector_offline'},
    {id: 'pc1', label: 'PC', ui: null, state: 'ready'},
  ],
  chat: {module: '/__portal/chat.js', apiBase: '/api/chat'},
};
const data = JSON.stringify(props).replace(/</g, '\\u003c');
const pageHtml = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<style>' + colors + '\n' + portalCss + '</style></head>' +
  '<body><div id="portal"></div><script type="application/json" id="portal-data">' + data + '</script>' +
  '<script type="module" src="/src/main.ts"></script></body></html>';
http.on('request', (request, response) => {
  if (request.url === '/') { response.setHeader('content-type', 'text/html'); response.end(pageHtml); return; }
  vite.middlewares(request, response, () => response.writeHead(404).end());
});
http.listen(0, '127.0.0.1');
await once(http, 'listening');
const origin = 'http://127.0.0.1:' + http.address().port;
const browser = await chromium.launch({headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? {channel: process.env.PLAYWRIGHT_CHANNEL} : {})});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise, resolve};
}

function syntheticPage(query, searchType, offset) {
  const label = searchType === 'semantic' ? 'Semantic' : 'Exact';
  const document = (id, title) => ({kind: 'file', id, revisionId: 'revision-' + id, resourceId: 'resource-' + id,
    title, previewKind: 'text', mediaType: 'text/plain', bytes: 1, updatedAt: '2026-12-04T10:00:00Z'});
  if (!query) return {
    items: [document(searchType + '-library-1', 'Library 1'), document(searchType + '-library-2', 'Library 2')],
    nextOffset: null, search_type: searchType, incomplete: false,
  };
  const total = ['partial', 'mislabelled', 'unmarked'].includes(query) ? 1 : 3;
  const items = Array.from({length: Math.max(0, Math.min(2, total - offset))}, (_, index) => {
    const number = offset + index + 1;
    return document(searchType + '-' + query + '-' + number, label + ' ' + query + ' ' + number);
  });
  return {
    items, nextOffset: offset + items.length < total ? offset + items.length : null,
    search_type: searchType, incomplete: query === 'partial',
  };
}

// An independent, synthetic Chat artifacts API. Pages are held only where a race is being exercised.
function artifactSearchFixture() {
  const requests = [];
  const gates = new Map();
  const failures = new Set(['embedding-down']);
  // Test semantic failures independently of successful, labelled exact responses.
  const mislabelled = new Map([['mislabelled', 'exact_text'], ['unmarked', undefined]]);
  return {
    requests, failures, mislabelled,
    hold(key) {
      const gate = deferred();
      gates.set(key, gate);
      return () => { if (gates.delete(key)) gate.resolve(); };
    },
    async handle(route) {
      const url = new URL(route.request().url());
      if (route.request().method() !== 'GET' || url.pathname !== '/api/chat/artifacts') return route.fallback();
      const request = {
        q: url.searchParams.get('q') ?? '', offset: Number(url.searchParams.get('offset') ?? 0),
        search_type: url.searchParams.get('search_type'),
      };
      requests.push(request);
      const key = request.q + '|' + request.search_type + '|' + request.offset;
      const gate = gates.get(key);
      if (gate) { gates.delete(key); await gate.promise; }
      let status = 200;
      let body;
      if (request.search_type === 'semantic' && failures.has(request.q)) {
        status = 503;
        body = {error: 'semantic_search_unavailable'};
      } else {
        body = syntheticPage(request.q, request.search_type, request.offset);
        if (request.search_type === 'semantic' && mislabelled.has(request.q)) {
          const declared = mislabelled.get(request.q);
          if (declared === undefined) delete body.search_type; else body.search_type = declared;
        }
      }
      try {
        await route.fulfill({status, contentType: 'application/json', body: JSON.stringify(body)});
      } catch (error) {
        // A held response for an aborted first page is expected to be refused by the browser.
        if (!gate) throw error;
      }
    },
  };
}

function waitRequest(page, q, searchType, offset = 0) {
  return page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname === '/api/chat/artifacts' && request.method() === 'GET'
      && url.searchParams.get('q') === q && url.searchParams.get('search_type') === searchType
      && url.searchParams.get('offset') === String(offset);
  });
}

async function openPage(width = 1100, height = 820) {
  const page = await browser.newPage({viewport: {width, height}, locale: 'en-US'});
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  return {page, errors};
}

async function screenshot(page, name) {
  if (process.env.UI_SCREENSHOT_DIR) await page.screenshot({path: join(process.env.UI_SCREENSHOT_DIR, name)});
}

try {
  {
    const fixture = artifactSearchFixture();
    const {page, errors} = await openPage();
    await page.route('**/api/chat/artifacts**', route => fixture.handle(route));
    const initial = waitRequest(page, '', 'exact_text');
    await page.goto(origin + '/#artifacts');
    await initial;
    const shelf = page.locator('.artifact-shelf');
    const search = shelf.locator('input[type=search]');
    const modes = shelf.getByRole('group', {name: 'Search type', exact: true});
    const exact = modes.getByRole('button', {name: 'Exact match', exact: true});
    const semantic = modes.getByRole('button', {name: 'Semantic', exact: true});
    const names = () => shelf.locator('.artifact-row-content strong').allInnerTexts();
    const more = () => shelf.getByRole('button', {name: 'Show more', exact: true});
    const alert = () => shelf.getByRole('alert');
    await shelf.getByText('Library 1', {exact: true}).waitFor();
    assert.deepEqual(await names(), ['Library 1', 'Library 2']);
    assert.equal(await exact.getAttribute('aria-pressed'), 'true', 'Exact text is the default mode.');
    assert.equal(await semantic.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(fixture.requests.at(-1), {q: '', offset: 0, search_type: 'exact_text'});

    let request = waitRequest(page, 'ocean', 'exact_text');
    await search.fill('ocean');
    await request;
    await shelf.getByText('Exact ocean 1', {exact: true}).waitFor();
    assert.deepEqual(await names(), ['Exact ocean 1', 'Exact ocean 2']);
    request = waitRequest(page, 'ocean', 'exact_text', 2);
    await more().click();
    await request;
    await shelf.getByText('Exact ocean 3', {exact: true}).waitFor();
    assert.deepEqual(await names(), ['Exact ocean 1', 'Exact ocean 2', 'Exact ocean 3']);
    assert.equal(await more().count(), 0);

    const beforeSemantic = fixture.requests.length;
    request = waitRequest(page, 'ocean', 'semantic');
    await semantic.click();
    await request;
    await shelf.getByText('Semantic ocean 1', {exact: true}).waitFor();
    assert.deepEqual(await names(), ['Semantic ocean 1', 'Semantic ocean 2']);
    assert.equal(await semantic.getAttribute('aria-pressed'), 'true');
    assert.equal(await exact.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(fixture.requests.slice(beforeSemantic).map(item => item.search_type), ['semantic']);
    request = waitRequest(page, 'ocean', 'semantic', 2);
    await more().click();
    await request;
    await shelf.getByText('Semantic ocean 3', {exact: true}).waitFor();
    assert.deepEqual(await names(), ['Semantic ocean 1', 'Semantic ocean 2', 'Semantic ocean 3']);
    await screenshot(page, 'artifact-search-desktop.png');

    // Empty text only browses the library, even while Semantic remains selected.
    const beforeBrowse = fixture.requests.length;
    request = waitRequest(page, '', 'exact_text');
    await search.fill('');
    await request;
    await shelf.getByText('Library 1', {exact: true}).waitFor();
    assert.equal(fixture.requests.length, beforeBrowse + 1);
    assert.equal(fixture.requests.at(-1).search_type, 'exact_text');
    assert.equal(fixture.requests.some(item => item.q === '' && item.search_type === 'semantic'), false);
    const afterBrowse = fixture.requests.length;
    await exact.click();
    await semantic.click();
    await page.waitForTimeout(350);
    assert.equal(fixture.requests.length, afterBrowse, 'Changing mode with no query does not embed or reload.');
    assert.equal(await semantic.getAttribute('aria-pressed'), 'true');

    request = waitRequest(page, 'partial', 'semantic');
    await search.fill('partial');
    await request;
    await shelf.getByText('Semantic partial 1', {exact: true}).waitFor();
    const incomplete = shelf.getByText('Some items could not be searched. Results may be incomplete.', {exact: true});
    await incomplete.waitFor();
    assert.equal(await shelf.getByRole('status').filter({hasText: 'Some items could not be searched'}).count(), 1);
    request = waitRequest(page, 'partial', 'exact_text');
    await exact.click();
    await request;
    await shelf.getByText('Exact partial 1', {exact: true}).waitFor();
    await incomplete.waitFor();
    request = waitRequest(page, 'partial', 'semantic');
    await semantic.click();
    await request;
    await shelf.getByText('Semantic partial 1', {exact: true}).waitFor();
    await incomplete.waitFor();

    // A 503 semantic failure is an error and never falls back to literal matches.
    const downStart = fixture.requests.length;
    request = waitRequest(page, 'embedding-down', 'semantic');
    await search.fill('embedding-down');
    await request;
    await alert().waitFor();
    assert.match(await alert().innerText(), /Semantic search is unavailable\. Try again or switch to Exact match\./);
    assert.equal(await shelf.locator('.artifact-row').count(), 0);
    assert.equal(await semantic.getAttribute('aria-pressed'), 'true');
    assert.ok(fixture.requests.slice(downStart).every(item => item.q === 'embedding-down' && item.search_type === 'semantic'));
    request = waitRequest(page, 'embedding-down', 'exact_text');
    await exact.click();
    await request;
    await shelf.getByText('Exact embedding-down 1', {exact: true}).waitFor();
    assert.equal(await alert().count(), 0);
    const beforeSemanticFailure = fixture.requests.length;
    request = waitRequest(page, 'embedding-down', 'semantic');
    await semantic.click();
    await request;
    await alert().waitFor();
    assert.equal(await shelf.locator('.artifact-row').count(), 0);
    assert.ok(fixture.requests.slice(beforeSemanticFailure).every(item => item.search_type === 'semantic'));
    request = waitRequest(page, 'embedding-down', 'semantic');
    await shelf.getByRole('button', {name: 'Try again', exact: true}).click();
    await request;
    await page.waitForTimeout(100);
    await alert().waitFor();
    assert.equal(await shelf.locator('.artifact-row').count(), 0);
    fixture.failures.delete('embedding-down');
    request = waitRequest(page, 'embedding-down', 'semantic');
    await shelf.getByRole('button', {name: 'Try again', exact: true}).click();
    await request;
    await shelf.getByText('Semantic embedding-down 1', {exact: true}).waitFor();
    assert.equal(await alert().count(), 0);

    // An old service that omits or mislabels the response mode cannot pass literal results off as semantic.
    for (const query of ['mislabelled', 'unmarked']) {
      request = waitRequest(page, query, 'semantic');
      await search.fill(query);
      await request;
      await alert().waitFor();
      assert.match(await alert().innerText(), /Semantic search is unavailable\./);
      assert.equal(await shelf.locator('.artifact-row').count(), 0, query + ' must not show results.');
      assert.equal(await semantic.getAttribute('aria-pressed'), 'true');
      assert.equal(fixture.requests.some(item => item.q === query && item.search_type === 'exact_text'), false);
    }

    // An earlier first page does not replace the newer mode's results when it settles later.
    request = waitRequest(page, 'unmarked', 'exact_text');
    await exact.click();
    await request;
    await shelf.getByText('Exact unmarked 1', {exact: true}).waitFor();
    const releaseExactRace = fixture.hold('race|exact_text|0');
    request = waitRequest(page, 'race', 'exact_text');
    await search.fill('race');
    await request;
    request = waitRequest(page, 'race', 'semantic');
    await semantic.click();
    await request;
    await shelf.getByText('Semantic race 1', {exact: true}).waitFor();
    assert.deepEqual(await names(), ['Semantic race 1', 'Semantic race 2']);
    releaseExactRace();
    await page.waitForTimeout(250);
    assert.deepEqual(await names(), ['Semantic race 1', 'Semantic race 2']);
    assert.equal(await shelf.getByText('Exact race 1', {exact: true}).count(), 0);

    // An older semantic offset page cannot append to the exact results after a mode switch.
    const releaseSemanticMore = fixture.hold('race|semantic|2');
    request = waitRequest(page, 'race', 'semantic', 2);
    await more().click();
    await request;
    request = waitRequest(page, 'race', 'exact_text');
    await exact.click();
    await request;
    await shelf.getByText('Exact race 1', {exact: true}).waitFor();
    assert.deepEqual(await names(), ['Exact race 1', 'Exact race 2']);
    releaseSemanticMore();
    await page.waitForTimeout(250);
    assert.deepEqual(await names(), ['Exact race 1', 'Exact race 2']);
    request = waitRequest(page, 'race', 'exact_text', 2);
    await more().click();
    await request;
    await shelf.getByText('Exact race 3', {exact: true}).waitFor();
    assert.deepEqual(await names(), ['Exact race 1', 'Exact race 2', 'Exact race 3']);

    // A slow answer for an older query cannot replace the current one either.
    const releaseSlowQuery = fixture.hold('ocean|exact_text|0');
    request = waitRequest(page, 'ocean', 'exact_text');
    await search.fill('ocean');
    await request;
    request = waitRequest(page, 'partial', 'exact_text');
    await search.fill('partial');
    await request;
    await shelf.getByText('Exact partial 1', {exact: true}).waitFor();
    releaseSlowQuery();
    await page.waitForTimeout(250);
    assert.deepEqual(await names(), ['Exact partial 1']);

    assert.deepEqual(errors, []);
    await page.close();
  }
  {
    const fixture = artifactSearchFixture();
    const {page, errors} = await openPage(320, 700);
    await page.route('**/api/chat/artifacts**', route => fixture.handle(route));
    const initial = waitRequest(page, '', 'exact_text');
    await page.goto(origin + '/#artifacts');
    await initial;
    const shelf = page.locator('.artifact-shelf');
    const modes = shelf.getByRole('group', {name: 'Search type', exact: true});
    const exact = modes.getByRole('button', {name: 'Exact match', exact: true});
    const semantic = modes.getByRole('button', {name: 'Semantic', exact: true});
    await shelf.getByText('Library 1', {exact: true}).waitFor();
    const boxes = await modes.getByRole('button').evaluateAll(buttons => buttons.map(button => {
      const box = button.getBoundingClientRect();
      return {x: box.x, right: box.right, y: box.y, bottom: box.bottom, height: box.height};
    }));
    assert.equal(boxes.length, 2);
    for (const box of boxes) {
      assert.ok(box.x >= 0 && box.right <= 320.5, 'Search mode fits the phone width: ' + JSON.stringify(box));
      assert.ok(box.height >= 40, 'Search mode has a touch target: ' + JSON.stringify(box));
    }
    const metrics = () => page.evaluate(() => {
      const list = document.querySelector('.artifact-shelf');
      const view = document.querySelector('[data-view=artifacts]');
      return {listScroll: list.scrollWidth, listClient: list.clientWidth,
        viewScroll: view.scrollWidth, viewClient: view.clientWidth};
    });
    let measured = await metrics();
    assert.ok(measured.listScroll <= measured.listClient, JSON.stringify(measured));
    assert.ok(measured.viewScroll <= measured.viewClient, JSON.stringify(measured));
    const before = fixture.requests.length;
    await semantic.click();
    await page.waitForTimeout(100);
    assert.equal(fixture.requests.length, before, 'Selecting semantic with no query only browses.');
    assert.equal(await semantic.getAttribute('aria-pressed'), 'true');
    const request = waitRequest(page, 'ocean', 'semantic');
    await shelf.locator('input[type=search]').fill('ocean');
    await request;
    await shelf.getByText('Semantic ocean 1', {exact: true}).waitFor();
    measured = await metrics();
    assert.ok(measured.listScroll <= measured.listClient, JSON.stringify(measured));
    assert.ok(measured.viewScroll <= measured.viewClient, JSON.stringify(measured));
    assert.equal(await exact.getAttribute('aria-pressed'), 'false');
    await screenshot(page, 'artifact-search-phone.png');
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('PASS: artifact search modes, race guards, pagination, incomplete and unavailable states at desktop and phone widths');
} finally {
  await browser.close();
  await vite.close();
  await new Promise(resolve => http.close(resolve));
  if (!process.env.UI_REGRESSION_WORK_DIR) await rm(scratch, {recursive: true, force: true});
}
