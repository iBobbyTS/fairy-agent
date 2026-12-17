import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import { chatText } from '../src/ui/locale-text.ts';

const chatRoot = fileURLToPath(new URL('..', import.meta.url));
const posix = path => path.replaceAll('\\', '/');

const thread = (id, title) => ({
  id, searchRevision: 1, title, lastCompletedAt: null, collectionId: null, archived: false,
  branches: [{ id: 'branch-' + id, title }],
});
const threadPage = (items, next = null, extra = {}) => ({ items, next, searchRevision: 1, ...extra });
const browseThread = thread('browse-only', 'Browse only thread');

function deferred() {
  const result = Promise.withResolvers();
  return result;
}

test('chat search mode strings are translated', () => {
  for (const key of ['searchMode', 'exactTextSearch', 'semanticSearch', 'searchIncomplete']) {
    for (const locale of ['en', 'zh-CN']) {
      const value = chatText[key]?.[locale];
      assert.equal(typeof value, 'string', `${key} is missing a ${locale} translation`);
      assert.ok(value.trim().length, `${key} has an empty ${locale} translation`);
    }
  }
});

test('chat history search switches modes, pages, refuses silent fallback, and fits narrow screens', async t => {
  let browser;
  for (const options of [{ channel: 'chrome' }, {}]) {
    try {
      browser = await chromium.launch({ headless: true, ...options });
      break;
    } catch {
      // Match the repository browser scripts: prefer the locally installed Chrome channel.
    }
  }
  if (!browser) {
    t.skip('No headless Chrome or Chromium is available to exercise ChatThread.');
    return;
  }

  const directory = await mkdtemp(join(tmpdir(), 'chat-list-search-ui-'));
  const pages = [];
  t.after(async () => {
    for (const page of pages) await page.close().catch(() => {});
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  });

  const harness = join(directory, 'harness.js');
  await writeFile(harness, [
    "import { mount } from 'svelte';",
    `import ChatThread from ${JSON.stringify(posix(join(chatRoot, 'src/ui/ChatThread.svelte')))};`,
    `import ${JSON.stringify(posix(join(chatRoot, 'src/ui/chat.css')))};`,
    "mount(ChatThread, { target: document.getElementById('app'), props: { apiBase: '/api/chat', startInList: true } });",
  ].join('\n'));

  const result = await build({
    root: chatRoot, configFile: false, logLevel: 'error', plugins: [svelte()],
    build: { write: false, minify: false, rollupOptions: { input: harness } },
  });
  const output = [result].flat().flatMap(item => item.output);
  const files = new Map(output.map(item => ['/' + item.fileName, item.type === 'chunk' ? item.code : item.source]));
  const script = output.find(item => item.type === 'chunk' && item.isEntry) ?? output.find(item => item.type === 'chunk');
  assert.ok(script, 'The test harness produced a JavaScript entry.');
  const styles = output.filter(item => item.type === 'asset' && item.fileName.endsWith('.css'));
  const html = '<!doctype html><html><head><meta charset="utf-8">' +
    '<style>html, body { margin: 0; height: 100%; } #app { height: 100vh; }</style>' +
    styles.map(item => '<link rel="stylesheet" href="/' + item.fileName + '">').join('') +
    '</head><body><div id="app"></div><script type="module" src="/' + script.fileName + '"></script></body></html>';

  async function mountScenario({ handler, viewport = { width: 1100, height: 800 }, browseNext = null }) {
    const page = await browser.newPage({ viewport, locale: 'en-US' });
    pages.push(page);
    const errors = [];
    const requests = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://chat-ui.test/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/') {
        return route.fulfill({ status: 200, contentType: 'text/html', body: html });
      }
      if (files.has(url.pathname)) {
        const contentType = url.pathname.endsWith('.css') ? 'text/css'
          : url.pathname.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
        const body = files.get(url.pathname);
        return route.fulfill({ status: 200, contentType, body: typeof body === 'string' ? body : Buffer.from(body) });
      }
      if (url.pathname.startsWith('/api/chat/')) {
        if (url.pathname === '/api/chat/models') {
          return route.fulfill({ json: { models: [], defaultModel: '' } });
        }
        if (url.pathname === '/api/chat/collections') {
          return route.fulfill({ json: [] });
        }
        if (url.pathname === '/api/chat/ai-search' && request.method() === 'POST') {
          const body = JSON.parse(request.postData() ?? '{}');
          requests.push({ method: request.method(), path: url.pathname, params: body });
          return route.fulfill({ json: { kind: 'done', result: { sources: [], claims: [], answerStatus: 'insufficient' } } });
        }
        if (url.pathname === '/api/chat/threads' && request.method() === 'GET') {
          const params = Object.fromEntries(url.searchParams);
          requests.push({ method: request.method(), path: url.pathname, params });
          if (!params.q && params.offset === '0') {
            return route.fulfill({ json: threadPage([browseThread], browseNext, { search_type: 'exact_text', incomplete: false }) });
          }
          const response = await handler({ params, request, url });
          return route.fulfill({
            status: response.status ?? 200,
            contentType: 'application/json',
            body: JSON.stringify(response.body),
          });
        }
      }
      return route.fulfill({ status: 404, contentType: 'text/plain', body: '' });
    });
    await page.goto('https://chat-ui.test/');
    await page.getByRole('searchbox', { name: 'Search titles and messages' }).waitFor();
    await page.locator('.ac-history-chat[title="Browse only thread"]').waitFor();
    return { page, errors, requests };
  }

  const unexpected = params => Promise.resolve({
    status: 400, body: { error: 'Unexpected fixture search: ' + JSON.stringify(params) },
  });
  const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));

  // The default is exact text; switching reloads the same query in the new mode, and an empty query never searches.
  {
    const scenario = await mountScenario({
      handler: async ({ params }) => {
        if (params.q === 'needle' && params.search_type === 'exact_text') {
          return { body: threadPage([thread('exact-needle', 'Exact needle result')]) };
        }
        if (params.q === 'needle' && params.search_type === 'semantic') {
          return { body: threadPage([thread('semantic-needle', 'Semantic needle result')], null, { search_type: 'semantic' }) };
        }
        return unexpected(params);
      },
    });
    const { page, errors, requests } = scenario;
    const search = page.getByRole('searchbox', { name: 'Search titles and messages' });
    const exactButton = page.getByRole('button', { name: 'Exact match' });
    const semanticButton = page.getByRole('button', { name: 'Semantic search' });
    const aiSearch = page.getByRole('switch', { name: 'AI search' });
    assert.equal(await exactButton.getAttribute('aria-pressed'), 'true');
    assert.equal(await semanticButton.getAttribute('aria-pressed'), 'false');
    const browseRequests = requests.filter(request => request.path === '/api/chat/threads' && !request.params.q);
    assert.ok(browseRequests.length > 0, 'Opening the sidebar loads the chat list.');
    assert.ok(browseRequests.every(request => request.params.search_type === 'exact_text'),
      'An empty query only browses and never sends a semantic request.');
    await search.fill('needle');
    await page.locator('.ac-history-chat[title="Exact needle result"]').waitFor();
    assert.equal(await aiSearch.getAttribute('aria-checked'), 'false');
    const exactRequest = requests.find(request => request.params.q === 'needle');
    assert.ok(exactRequest, 'Typing a query requests search results.');
    assert.equal(exactRequest.params.search_type, 'exact_text');
    assert.equal(exactRequest.params.limit, '30');
    assert.equal(exactRequest.params.offset, '0');
    assert.equal(requests.some(request => request.params.q === 'needle' && request.params.search_type === 'semantic'), false);

    await semanticButton.click();
    await page.locator('.ac-history-chat[title="Semantic needle result"]').waitFor();
    await page.locator('.ac-history-chat[title="Exact needle result"]').waitFor({ state: 'detached' });
    assert.equal(await exactButton.getAttribute('aria-pressed'), 'false');
    assert.equal(await semanticButton.getAttribute('aria-pressed'), 'true');
    assert.equal(await aiSearch.getAttribute('aria-checked'), 'false', 'Choosing a chat search mode does not toggle AI search.');
    const semanticRequest = requests.filter(request => request.params.q === 'needle' && request.params.search_type === 'semantic').at(-1);
    assert.ok(semanticRequest, 'Switching modes searches the same query again with search_type=semantic.');
    assert.equal(semanticRequest.params.limit, '30');
    assert.equal(semanticRequest.params.offset, '0');

    const beforeClear = requests.length;
    await search.fill('');
    await page.locator('.ac-history-chat[title="Browse only thread"]').waitFor();
    await exactButton.click();
    await delay(350);
    const afterClear = requests.slice(beforeClear).filter(request => request.path === '/api/chat/threads');
    assert.equal(afterClear.some(request => request.params.q === 'needle' || request.params.search_type === 'semantic'), false,
      'Clearing the query returns to browsing without another search request.');
    assert.deepEqual(errors, []);
    await page.close();
    pages.splice(pages.indexOf(page), 1);
  }

  // A slow exact response that arrives after switching to semantic may not replace the newer mode's results.
  {
    const exactSeen = deferred();
    const releaseExact = deferred();
    const scenario = await mountScenario({
      handler: async ({ params }) => {
        if (params.q === 'race' && params.search_type === 'exact_text') {
          exactSeen.resolve();
          await releaseExact.promise;
          return { body: threadPage([thread('stale-face', 'Stale exact result')], null, { search_type: 'exact_text', incomplete: true }) };
        }
        if (params.q === 'race' && params.search_type === 'semantic') {
          return { body: threadPage([thread('fresh-semantic', 'Fresh semantic result')], null, { search_type: 'semantic' }) };
        }
        return unexpected(params);
      },
    });
    const { page, errors } = scenario;
    const search = page.getByRole('searchbox', { name: 'Search titles and messages' });
    await search.fill('race');
    await exactSeen.promise;
    await page.getByText('Searching chats…', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Semantic search' }).click();
    const fresh = page.locator('.ac-history-chat[title="Fresh semantic result"]');
    await fresh.waitFor();
    const staleResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/chat/threads' && url.searchParams.get('q') === 'race' &&
        url.searchParams.get('search_type') === 'exact_text';
    });
    releaseExact.resolve();
    await staleResponse;
    await frame(page);
    await delay(50);
    assert.equal(await page.locator('.ac-history-chat[title="Stale exact result"]').count(), 0,
      'The older mode response must not overwrite the newer result list.');
    assert.equal(await fresh.isVisible(), true);
    assert.equal(await page.getByText('Some messages could not be included yet; results may be incomplete.').count(), 0,
      'The stale response\'s incomplete marker must not leak into the newer search.');
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
    pages.splice(pages.indexOf(page), 1);
  }

  // A failure from an older mode is stale too: a semantic result being shown must not acquire an old exact 503.
  {
    const exactSeen = deferred();
    const releaseExact = deferred();
    const scenario = await mountScenario({
      handler: async ({ params }) => {
        if (params.q === 'stale-error' && params.search_type === 'exact_text') {
          exactSeen.resolve();
          await releaseExact.promise;
          return { status: 503, body: { error: 'Stale exact failure' } };
        }
        if (params.q === 'stale-error' && params.search_type === 'semantic') {
          return { body: threadPage([thread('semantic-survives', 'Semantic after stale error')], null, { search_type: 'semantic' }) };
        }
        return unexpected(params);
      },
    });
    const { page, errors } = scenario;
    const search = page.getByRole('searchbox', { name: 'Search titles and messages' });
    await search.fill('stale-error');
    await exactSeen.promise;
    await page.getByRole('button', { name: 'Semantic search' }).click();
    await page.locator('.ac-history-chat[title="Semantic after stale error"]').waitFor();
    const staleResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/chat/threads' && url.searchParams.get('q') === 'stale-error' &&
        url.searchParams.get('search_type') === 'exact_text' && response.status() === 503;
    });
    releaseExact.resolve();
    await staleResponse;
    await frame(page);
    await delay(50);
    assert.equal(await page.getByRole('alert').count(), 0, 'An older request failure must not replace the newer mode\'s state.');
    assert.equal(await page.locator('.ac-history-chat[title="Semantic after stale error"]').isVisible(), true);
    assert.deepEqual(errors, []);
    await page.close();
    pages.splice(pages.indexOf(page), 1);
  }

  // Pagination is tied to its mode. An old load-more response is ignored, and it cannot keep the new mode's next page locked.
  {
    const semanticSecondSeen = deferred();
    const releaseSemanticSecond = deferred();
    const scenario = await mountScenario({
      handler: async ({ params }) => {
        if (params.q === 'pages' && params.search_type === 'semantic' && params.offset === '0') {
          return { body: threadPage([thread('semantic-page-one', 'Semantic page one')], 1, { search_type: 'semantic' }) };
        }
        if (params.q === 'pages' && params.search_type === 'semantic' && params.offset === '1') {
          semanticSecondSeen.resolve();
          await releaseSemanticSecond.promise;
          return { body: threadPage([thread('semantic-page-two', 'Semantic page two')], null, { search_type: 'semantic' }) };
        }
        if (params.q === 'pages' && params.search_type === 'exact_text' && params.offset === '0') {
          return { body: threadPage([thread('exact-page-one', 'Exact page one')], 1, { search_type: 'exact_text' }) };
        }
        if (params.q === 'pages' && params.search_type === 'exact_text' && params.offset === '1') {
          return { body: threadPage([thread('exact-page-two', 'Exact page two')], null, { search_type: 'exact_text' }) };
        }
        return unexpected(params);
      },
    });
    const { page, errors, requests } = scenario;
    const search = page.getByRole('searchbox', { name: 'Search titles and messages' });
    await search.fill('pages');
    await page.locator('.ac-history-chat[title="Exact page one"]').waitFor();
    await page.getByRole('button', { name: 'Semantic search' }).click();
    await page.locator('.ac-history-chat[title="Semantic page one"]').waitFor();
    const more = page.getByRole('button', { name: 'Load more chats' });
    await more.click();
    await semanticSecondSeen.promise;
    await page.getByRole('button', { name: 'Exact match' }).click();
    await page.locator('.ac-history-chat[title="Exact page one"]').waitFor();
    assert.equal(await page.locator('.ac-history-chat[title="Semantic page one"]').count(), 0);
    await frame(page);
    assert.equal(await more.isEnabled(), true, 'Switching modes releases the next-page control from the old request.');
    assert.equal((await more.innerText()).trim(), 'Load more chats');
    await more.click();
    await page.locator('.ac-history-chat[title="Exact page two"]').waitFor();
    assert.equal(await page.locator('.ac-history-chat[title="Semantic page two"]').count(), 0);
    const staleResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/chat/threads' && url.searchParams.get('q') === 'pages' &&
        url.searchParams.get('search_type') === 'semantic' && url.searchParams.get('offset') === '1';
    });
    releaseSemanticSecond.resolve();
    await staleResponse;
    await frame(page);
    await delay(50);
    assert.equal(await page.locator('.ac-history-chat[title="Semantic page two"]').count(), 0,
      'A page requested in the old mode must not append to the new mode\'s rows.');
    assert.equal(await page.locator('.ac-history-chat[title="Exact page one"]').isVisible(), true);
    assert.equal(await page.locator('.ac-history-chat[title="Exact page two"]').isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Load more chats' }).count(), 0);
    const pageRequests = requests.filter(request => request.path === '/api/chat/threads' && request.params.q === 'pages');
    assert.deepEqual(pageRequests.map(request => [request.params.search_type, request.params.offset]), [
      ['exact_text', '0'], ['semantic', '0'], ['semantic', '1'], ['exact_text', '0'], ['exact_text', '1'],
    ]);
    assert.deepEqual(errors, []);
    await page.close();
    pages.splice(pages.indexOf(page), 1);
  }

  // Semantic 503 is shown near the results without replacing an unrelated list error. It never falls back to exact
  // text; an explicit mode switch can search again.
  {
    const scenario = await mountScenario({
      browseNext: 30,
      handler: async ({ params }) => {
        if (!params.q && params.offset === '30') {
          return { status: 503, body: { error: 'Browse page failure' } };
        }
        if (params.q === 'semantic-down' && params.search_type === 'semantic') {
          return { status: 503, body: { error: 'Semantic search is unavailable for this fixture.' } };
        }
        if (params.q === 'semantic-down' && params.search_type === 'exact_text') {
          return { body: threadPage([thread('exact-recovered', 'Exact recovery result')]) };
        }
        return unexpected(params);
      },
    });
    const { page, errors, requests } = scenario;
    const search = page.getByRole('searchbox', { name: 'Search titles and messages' });
    await page.getByRole('button', { name: 'Load more chats' }).click();
    const globalAlert = page.getByRole('alert').filter({ hasText: 'Browse page failure' });
    await globalAlert.waitFor();
    await page.getByRole('button', { name: 'Semantic search' }).click();
    await delay(300);
    assert.equal(requests.some(request => request.path === '/api/chat/threads' && request.params.search_type === 'semantic'), false,
      'Choosing semantic search with an empty query does not embed or search.');
    await search.fill('semantic-down');
    const searchAlert = page.getByRole('navigation', { name: 'Search results' }).getByRole('alert');
    await searchAlert.waitFor();
    assert.equal((await searchAlert.innerText()).trim(), 'Semantic search is unavailable for this fixture.');
    assert.equal(await globalAlert.isVisible(), true, 'A search failure keeps the unrelated list error visible.');
    assert.equal(await page.getByRole('alert').count(), 2);
    assert.equal(await page.locator('.ac-history-chat[title="Exact recovery result"]').count(), 0);
    await delay(300);
    const searches = requests.filter(request => request.path === '/api/chat/threads' && request.params.q === 'semantic-down');
    assert.deepEqual(searches.map(request => request.params.search_type), ['semantic'],
      'A semantic 503 must not silently retry the query as exact text.');
    assert.equal(await page.getByText('No matching chats.', { exact: true }).count(), 0,
      'An error is shown instead of an empty-result message.');
    await page.getByRole('button', { name: 'Exact match' }).click();
    await page.locator('.ac-history-chat[title="Exact recovery result"]').waitFor();
    await searchAlert.waitFor({ state: 'detached' });
    assert.equal(await globalAlert.isVisible(), true, 'Switching search modes does not clear unrelated errors.');
    assert.equal(requests.filter(request => request.path === '/api/chat/threads' && request.params.q === 'semantic-down')
      .at(-1).params.search_type, 'exact_text');
    assert.deepEqual(errors, []);
    await page.close();
    pages.splice(pages.indexOf(page), 1);
  }

  // An incomplete response shows a notice for its own query and mode only.
  {
    const scenario = await mountScenario({
      handler: async ({ params }) => {
        if (params.q === 'partial' && params.search_type === 'exact_text') {
          return { body: threadPage([thread('exact-complete', 'Exact complete result')], null, { search_type: 'exact_text', incomplete: false }) };
        }
        if (params.q === 'pending' && params.search_type === 'semantic') {
          return { body: threadPage([], null, { search_type: 'semantic', incomplete: true }) };
        }
        if (params.q === 'partial' && params.search_type === 'semantic') {
          return { body: threadPage([thread('semantic-partial', 'Semantic partial result')], null, { search_type: 'semantic', incomplete: true }) };
        }
        return unexpected(params);
      },
    });
    const { page, errors } = scenario;
    const search = page.getByRole('searchbox', { name: 'Search titles and messages' });
    const notice = page.getByText('Some messages could not be included yet; results may be incomplete.', { exact: true });
    await search.fill('partial');
    await page.locator('.ac-history-chat[title="Exact complete result"]').waitFor();
    assert.equal(await notice.count(), 0);
    await page.getByRole('button', { name: 'Semantic search' }).click();
    await page.locator('.ac-history-chat[title="Semantic partial result"]').waitFor();
    await notice.waitFor();
    assert.equal(await page.locator('.ac-history-chat[title="Exact complete result"]').count(), 0);
    await page.getByRole('button', { name: 'Exact match' }).click();
    await page.locator('.ac-history-chat[title="Exact complete result"]').waitFor();
    await notice.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Semantic search' }).click();
    await search.fill('pending');
    await notice.waitFor();
    assert.equal(await page.getByText('No matching chats.', { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
    pages.splice(pages.indexOf(page), 1);
  }

  // Semantic responses must be labelled semantic. Exact text stays compatible with an older response that omits
  // the optional mode field, but a wrong or missing label must never pass as semantic results.
  {
    const scenario = await mountScenario({
      handler: async ({ params }) => {
        if (params.q === 'missing-mode' && params.search_type === 'semantic') {
          return { body: threadPage([thread('silent-literal', 'Silent literal result')]) };
        }
        if (params.q === 'wrong-mode' && params.search_type === 'semantic') {
          return { body: threadPage([thread('wrong-mode-literal', 'Wrong mode result')], null, { search_type: 'exact_text' }) };
        }
        if (params.q === 'paged-mismatch' && params.search_type === 'semantic' && params.offset === '0') {
          return { body: threadPage([thread('semantic-paged-first', 'Semantic paged first')], 1, { search_type: 'semantic' }) };
        }
        if (params.q === 'paged-mismatch' && params.search_type === 'semantic' && params.offset === '1') {
          return { body: threadPage([thread('unlabelled-page', 'Unlabelled second page')]) };
        }
        if (params.q === 'legacy-exact' && params.search_type === 'exact_text') {
          return { body: threadPage([thread('legacy-exact', 'Legacy exact result')]) };
        }
        return unexpected(params);
      },
    });
    const { page, errors } = scenario;
    const search = page.getByRole('searchbox', { name: 'Search titles and messages' });
    await page.getByRole('button', { name: 'Semantic search' }).click();
    let response = page.waitForResponse(candidate => {
      const url = new URL(candidate.url());
      return url.pathname === '/api/chat/threads' && url.searchParams.get('q') === 'missing-mode';
    });
    await search.fill('missing-mode');
    await response;
    const searchAlert = page.getByRole('navigation', { name: 'Search results' }).getByRole('alert');
    await searchAlert.waitFor();
    assert.equal((await searchAlert.innerText()).trim(), 'Chat search unavailable.');
    assert.equal(await page.locator('.ac-history-chat[title="Silent literal result"]').count(), 0,
      'A semantic response without search_type=semantic is not shown as semantic results.');
    response = page.waitForResponse(candidate => {
      const url = new URL(candidate.url());
      return url.pathname === '/api/chat/threads' && url.searchParams.get('q') === 'wrong-mode';
    });
    await search.fill('wrong-mode');
    await response;
    await frame(page);
    assert.equal((await searchAlert.innerText()).trim(), 'Chat search unavailable.');
    assert.equal(await page.locator('.ac-history-chat[title="Wrong mode result"]').count(), 0,
      'A result labelled exact_text cannot stand in for a semantic response.');
    let pagedResponse = page.waitForResponse(candidate => {
      const url = new URL(candidate.url());
      return url.pathname === '/api/chat/threads' && url.searchParams.get('q') === 'paged-mismatch' &&
        url.searchParams.get('offset') === '0';
    });
    await search.fill('paged-mismatch');
    await pagedResponse;
    await page.locator('.ac-history-chat[title="Semantic paged first"]').waitFor();
    assert.equal(await searchAlert.count(), 0);
    pagedResponse = page.waitForResponse(candidate => {
      const url = new URL(candidate.url());
      return url.pathname === '/api/chat/threads' && url.searchParams.get('q') === 'paged-mismatch' &&
        url.searchParams.get('offset') === '1';
    });
    await page.getByRole('button', { name: 'Load more chats' }).click();
    await pagedResponse;
    await searchAlert.waitFor();
    assert.equal((await searchAlert.innerText()).trim(), 'Chat search unavailable.');
    assert.equal(await page.locator('.ac-history-chat[title="Unlabelled second page"]').count(), 0,
      'A later semantic page without the matching label is rejected too.');
    assert.equal(await page.locator('.ac-history-chat[title="Semantic paged first"]').isVisible(), true);
    await search.fill('');
    await page.getByRole('button', { name: 'Exact match' }).click();
    await search.fill('legacy-exact');
    await page.locator('.ac-history-chat[title="Legacy exact result"]').waitFor();
    assert.equal(await searchAlert.count(), 0, 'exact_text accepts an older response that omits search_type.');
    assert.deepEqual(errors, []);
    await page.close();
    pages.splice(pages.indexOf(page), 1);
  }

  // While AI search is active it owns the query: mode switches and edits do not send hidden chat searches.
  // Turning AI search off searches the edited query in the selected chat mode again.
  {
    const scenario = await mountScenario({
      handler: async ({ params }) => {
        if (params.q === 'ai-query' && params.search_type === 'exact_text') {
          return { body: threadPage([thread('exact-before-ai', 'Exact before AI')]) };
        }
        if (params.q === 'ai-query' && params.search_type === 'semantic') {
          return { body: threadPage([thread('semantic-before-ai', 'Semantic before AI')], null, { search_type: 'semantic' }) };
        }
        if (params.q === 'ai-hidden' && params.search_type === 'semantic') {
          return { body: threadPage([thread('semantic-after-ai', 'Semantic after AI')], null, { search_type: 'semantic' }) };
        }
        if (params.q === 'ai-hidden' && params.search_type === 'exact_text') {
          return { body: threadPage([thread('exact-after-ai', 'Exact after AI')]) };
        }
        return unexpected(params);
      },
    });
    const { page, errors, requests } = scenario;
    const search = page.getByRole('searchbox', { name: 'Search titles and messages' });
    const aiSearch = page.getByRole('switch', { name: 'AI search' });
    await search.fill('ai-query');
    await page.locator('.ac-history-chat[title="Exact before AI"]').waitFor();
    await page.getByRole('button', { name: 'Semantic search' }).click();
    await page.locator('.ac-history-chat[title="Semantic before AI"]').waitFor();
    const beforeAi = requests.length;
    let aiResponse = page.waitForResponse(response => response.url().endsWith('/api/chat/ai-search'));
    await aiSearch.click();
    await aiResponse;
    await page.getByText('No relevant chats found.', { exact: true }).waitFor();
    await delay(300);
    assert.equal(requests.slice(beforeAi).some(request => request.path === '/api/chat/threads' && request.params.q), false,
      'Enabling AI search does not also run a hidden chat search.');
    assert.equal(await aiSearch.getAttribute('aria-checked'), 'true');

    await page.getByRole('button', { name: 'Exact match' }).click();
    aiResponse = page.waitForResponse(response => response.url().endsWith('/api/chat/ai-search') &&
      (response.request().postData() ?? '').includes('ai-hidden'));
    await search.fill('ai-hidden');
    await aiResponse;
    await delay(350);
    assert.equal(requests.some(request => request.path === '/api/chat/threads' && request.params.q === 'ai-hidden'), false,
      'Switching modes and editing while AI search is on still sends no hidden chat search.');
    await page.getByRole('button', { name: 'Semantic search' }).click();
    await delay(300);
    assert.equal(requests.some(request => request.path === '/api/chat/threads' && request.params.q === 'ai-hidden'), false,
      'Switching chat modes while AI search is on does not search beneath it.');

    await aiSearch.click();
    await page.locator('.ac-history-chat[title="Semantic after AI"]').waitFor();
    const restored = requests.filter(request => request.path === '/api/chat/threads' && request.params.q === 'ai-hidden');
    assert.deepEqual(restored.map(request => request.params.search_type), ['semantic'],
      'Turning AI search off searches the edited query in the selected semantic mode.');
    assert.equal(await page.locator('.ac-history-chat[title="Exact after AI"]').count(), 0);
    assert.equal(await aiSearch.getAttribute('aria-checked'), 'false');
    assert.deepEqual(errors, []);
    await page.close();
    pages.splice(pages.indexOf(page), 1);
  }

  // Both modes stay readable and clickable in a narrow sidebar, with the resulting request still in semantic mode.
  {
    const scenario = await mountScenario({
      viewport: { width: 320, height: 720 },
      handler: async ({ params }) => {
        if (params.q === 'narrow' && params.search_type === 'semantic') {
          return { body: threadPage([thread('narrow-semantic', 'Semantic narrow result')], null, { search_type: 'semantic' }) };
        }
        return unexpected(params);
      },
    });
    const { page, errors } = scenario;
    await page.waitForFunction(() => document.querySelector('.ac-layout')?.getAttribute('data-narrow') === 'true');
    const search = page.getByRole('searchbox', { name: 'Search titles and messages' });
    const exactButton = page.getByRole('button', { name: 'Exact match' });
    const semanticButton = page.getByRole('button', { name: 'Semantic search' });
    await semanticButton.scrollIntoViewIfNeeded();
    const geometry = await page.evaluate(() => {
      const root = document.querySelector('.ac');
      const sidebar = document.querySelector('.ac-sidebar');
      const group = document.querySelector('.ac-search-mode');
      const sidebarBox = sidebar.getBoundingClientRect();
      return {
        rootFits: root.scrollWidth <= root.clientWidth,
        sidebarFits: sidebar.scrollWidth <= sidebar.clientWidth,
        sidebar: { left: sidebarBox.left, right: sidebarBox.right },
        buttons: [...group.querySelectorAll('button')].map(button => {
          const box = button.getBoundingClientRect();
          return { text: button.textContent, left: box.left, right: box.right, width: box.width, height: box.height };
        }),
      };
    });
    assert.equal(geometry.rootFits, true, 'The narrow chat layout has no horizontal overflow.');
    assert.equal(geometry.sidebarFits, true, 'The narrow sidebar has no horizontal overflow.');
    assert.equal(geometry.buttons.length, 2);
    for (const button of geometry.buttons) {
      assert.ok(button.width >= 70, `${button.text} remains readable on a narrow screen`);
      assert.ok(button.height >= 30, `${button.text} has a usable target size on a narrow screen`);
      assert.ok(button.left >= geometry.sidebar.left && button.right <= geometry.sidebar.right + 1,
        `${button.text} stays inside the narrow sidebar`);
    }
    await semanticButton.click();
    assert.equal(await semanticButton.getAttribute('aria-pressed'), 'true');
    assert.equal(await exactButton.getAttribute('aria-pressed'), 'false');
    await search.fill('narrow');
    await page.locator('.ac-history-chat[title="Semantic narrow result"]').waitFor();
    assert.equal(await page.locator('.ac').evaluate(root => root.scrollWidth <= root.clientWidth), true);
    assert.deepEqual(errors, []);
    await page.close();
    pages.splice(pages.indexOf(page), 1);
  }
});
