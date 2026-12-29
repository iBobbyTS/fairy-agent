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
const threadPage = (items, next = null) => ({ items, next, searchRevision: 1 });
const browseThread = thread('browse-only', 'Browse only thread');

const original = thread('original', 'Planning notes');
original.branches.push({ id: 'edited', title: 'Edited plan' });
const source = {
  id: 1, threadId: original.id, branchId: 'edited', messageId: 42, title: original.title,
  excerpt: [{ text: 'Meet at ' }, { text: 'noon', match: true }],
};
const done = (sources, incomplete = false) => ({ body: { kind: 'done', result: { sources, incomplete } } });

test('chat search mode strings are translated', () => {
  for (const key of ['searchMode', 'keywordSearch', 'aiSearch', 'describeChat', 'runSearch', 'searchIncomplete', 'aiSearchUnavailable']) {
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
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<style>html, body { margin: 0; height: 100%; } #app { height: 100vh; }</style>' +
    styles.map(item => '<link rel="stylesheet" href="/' + item.fileName + '">').join('') +
    '</head><body><div id="app"></div><script type="module" src="/' + script.fileName + '"></script></body></html>';

  async function mountScenario({ handler, viewport = { width: 1100, height: 800 }, browseNext = null }) {
    const mobile = viewport.width <= 400;
    const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile, locale: 'en-US' });
    pages.push(page);
    const errors = [];
    const requests = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== 'https://chat-ui.test') return route.abort();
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
        if (url.pathname === '/api/chat/threads/original') return route.fulfill({ json: original });
        if (url.pathname === '/api/chat/threads/original/branches/edited/events') {
          const snapshot = {
            title: original.title, version: 1, rows: [], before: 80, queued: [], steering: [], interactions: [],
            busy: false, draft: null, outcome: null, limitedTurn: null, retryTurn: null,
          };
          return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(snapshot)}\n\n` });
        }
        if (url.pathname === '/api/chat/threads/original/branches/edited/history' && url.searchParams.get('message') === '42') {
          return route.fulfill({ json: { rows: [{ id: 42, role: 'user', text: 'Meet at noon', canEdit: false }], before: null, after: 80 } });
        }
        const ai = url.pathname === '/api/chat/ai-search' && request.method() === 'POST';
        if (ai || (url.pathname === '/api/chat/threads' && request.method() === 'GET')) {
          const params = ai ? request.postDataJSON() : Object.fromEntries(url.searchParams);
          requests.push({ method: request.method(), path: url.pathname, params });
          if (!ai && !params.q && params.offset === '0') return route.fulfill({ json: threadPage([browseThread], browseNext) });
          const response = await handler(params);
          return route.fulfill({ status: response.status ?? 200, json: response.body });
        }
      }
      return route.fulfill({ status: 404, contentType: 'text/plain', body: '' });
    });
    await page.goto('https://chat-ui.test/');
    await page.getByRole('searchbox', { name: 'Search titles and messages' }).waitFor();
    await page.locator('.ac-history-chat[title="Browse only thread"]').waitFor();
    return {
      page, requests, search: page.getByRole('searchbox'),
      keyword: page.getByRole('button', { name: 'Keyword search', exact: true }),
      ai: page.getByRole('button', { name: 'AI search', exact: true }),
      submit: page.getByRole('button', { name: 'Search', exact: true }),
      results: page.getByRole('navigation', { name: 'Search results' }),
      async finish() {
        assert.ok(requests.every(({ params }) => !('search_type' in params)), 'No user request exposes an agent search type.');
        assert.deepEqual(errors, []);
        await page.close();
        pages.splice(pages.indexOf(page), 1);
      },
    };
  }

  const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));

  const notice = chatText.searchIncomplete.en;
  const empty = chatText.noRelevantChatsFound.en;

  // Keyword queries are live. AI search is an explicit submission, including after a mode switch.
  {
    const { page, requests, search, keyword, ai, submit, results, finish } = await mountScenario({
      handler: params => {
        if (params.q) return { body: threadPage([thread('match', 'Keyword result')]) };
        if (params.revision === 1) return { body: { kind: 'changed', revision: 2 } };
        if (params.step === 0) return { body: { kind: 'pending', step: 1 } };
        return done([source], true);
      },
    });
    assert.deepEqual(await page.locator('.ac-search-mode button').allTextContents(), ['Keyword search', 'AI search']);
    assert.equal(await page.getByRole('switch', { name: 'AI search' }).count(), 0);
    assert.equal(await keyword.getAttribute('aria-pressed'), 'true');
    await search.fill('needle');
    await results.getByText('Keyword result').waitFor();
    assert.deepEqual(requests.at(-1).params, { limit: '30', offset: '0', q: 'needle' });
    const start = requests.length;
    await ai.click();
    assert.equal(await keyword.getAttribute('aria-pressed'), 'false');
    assert.equal(await ai.getAttribute('aria-pressed'), 'true');
    await results.getByText('Keyword result').waitFor({ state: 'detached' });
    await delay(300);
    await search.fill('  our plan  ');
    await delay(300);
    assert.equal(requests.length, start, 'Neither switching modes nor typing runs AI or a hidden keyword query.');
    await search.press('Enter');
    await results.getByText(notice).waitFor();
    assert.deepEqual(requests.slice(start).map(({ params }) => [params.query, params.revision, params.step]), [
      ['our plan', 1, 0], ['our plan', 2, 0], ['our plan', 2, 1],
    ]);
    assert.ok(requests.slice(start).every(item => item.method === 'POST' && item.params.timeZone));
    await search.fill('another query');
    assert.equal(await results.getByText(notice).count(), 0);
    assert.equal(await results.getByText(original.title).count(), 0);
    await search.fill('our plan');
    await delay(300);
    assert.equal(requests.length, start + 3, 'Editing back to a previous query does not resubmit it.');
    assert.equal(await results.getByText(original.title).count(), 0);
    await search.fill('');
    assert.equal(await submit.isDisabled(), true);
    await page.getByText(browseThread.title, { exact: true }).waitFor();
    await finish();
  }

  // Returning to the same query still invalidates the previous keyword request.
  for (const status of [200, 503]) {
    const release = Promise.withResolvers();
    let first = true;
    const { page, search, ai, keyword, results, finish } = await mountScenario({
      handler: async () => {
        if (!first) return { body: threadPage([thread('fresh', 'Current keyword result')]) };
        first = false;
        await release.promise;
        return { status, body: status === 200 ? threadPage([thread('stale', 'Stale result')]) : { error: 'Stale error' } };
      },
    });
    const matchesQuery = item => new URL(item.url()).searchParams.get('q') === 'same';
    const started = page.waitForRequest(matchesQuery);
    await search.fill('same');
    await started;
    await ai.click();
    await keyword.click();
    await results.getByText('Current keyword result').waitFor();
    const stale = page.waitForResponse(matchesQuery);
    release.resolve();
    await stale;
    await frame(page);
    assert.equal(await results.getByRole('alert').count(), 0);
    assert.equal(await results.getByText('Current keyword result').isVisible(), true);
    await finish();
  }

  // Old AI responses cannot advance a job after an edit, or overwrite the next mode with an error.
  for (const change of ['edit', 'mode']) {
    const release = Promise.withResolvers();
    const { page, requests, search, keyword, ai, submit, results, finish } = await mountScenario({
      handler: async params => {
        if (params.q) return { body: threadPage([thread('fresh', 'Fresh keyword result')]) };
        if (params.query === 'new') return done([source]);
        await release.promise;
        return { body: change === 'edit' ? { kind: 'pending', step: 1 } : { kind: 'failed', error: 'Stale failure' } };
      },
    });
    await ai.click();
    await search.fill('old');
    const started = page.waitForRequest('**/api/chat/ai-search');
    await submit.click();
    await started;
    assert.equal(await submit.isDisabled(), true);
    await search.press('Enter');
    if (change === 'edit') {
      await search.fill('new');
      await submit.click();
      await results.getByText(original.title).waitFor();
    } else {
      await keyword.click();
      await results.getByText('Fresh keyword result').waitFor();
    }
    release.resolve();
    await delay(100);
    assert.equal(requests.filter(item => item.params.query === 'old').length, 1);
    assert.equal(await results.getByRole('alert').count(), 0);
    assert.equal(await results.getByText(change === 'edit' ? original.title : 'Fresh keyword result').isVisible(), true);
    await finish();
  }

  // Switching away and back cancels old pagination, even for the very same query.
  {
    const release = Promise.withResolvers();
    let first = true;
    const { page, requests, search, ai, keyword, results, finish } = await mountScenario({
      handler: async params => {
        if (params.offset === '0') return { body: threadPage([thread('one', 'First page')], 1) };
        if (first) {
          first = false;
          await release.promise;
          return { body: threadPage([thread('stale', 'Stale page')]) };
        }
        return { body: threadPage([thread('two', 'Fresh page')]) };
      },
    });
    await search.fill('pages');
    const more = page.getByRole('button', { name: 'Load more chats' });
    const started = page.waitForRequest(request => new URL(request.url()).searchParams.get('offset') === '1');
    await more.click();
    await started;
    await ai.click();
    assert.equal(await more.count(), 0);
    await keyword.click();
    await more.click();
    await results.getByText('Fresh page').waitFor();
    const stale = page.waitForResponse(response => new URL(response.url()).searchParams.get('offset') === '1');
    release.resolve();
    await stale;
    await frame(page);
    assert.equal(await results.getByText('Stale page').count(), 0);
    assert.deepEqual(requests.filter(item => item.params.q).map(item => item.params.offset), ['0', '1', '0', '1']);
    await finish();
  }

  // HTTP and job failures are not empty results or reasons to fall back to keywords.
  {
    const { page, requests, ai, keyword, search, results, submit, finish } = await mountScenario({
      browseNext: 30,
      handler: params => {
        if (params.offset === '30') return { status: 503, body: { error: 'Browse page failure' } };
        if (params.q) return { body: threadPage([thread('one', 'Keyword recovery')]) };
        if (params.query === 'offline') return { status: 503, body: { error: 'AI search is disabled.' } };
        if (params.query === 'failed') return { body: { kind: 'failed', error: 'AI search failed.' } };
        return done([], params.query === 'partial');
      },
    });
    await page.getByRole('button', { name: 'Load more chats' }).click();
    const browseError = page.getByRole('alert').filter({ hasText: 'Browse page failure' });
    await browseError.waitFor();
    await ai.click();
    for (const [query, message] of [['offline', chatText.aiSearchUnavailable.en], ['failed', 'AI search failed.']]) {
      await search.fill(query);
      await submit.click();
      await results.getByRole('alert').filter({ hasText: message }).waitFor();
      assert.equal(await results.getByText(empty).count(), 0);
      assert.equal(await browseError.isVisible(), true);
    }
    await search.fill('partial');
    await submit.click();
    await results.getByText(notice).waitFor();
    assert.equal(await results.getByText(empty).count(), 0);
    await search.fill('complete');
    await submit.click();
    await results.getByText(empty).waitFor();
    assert.equal(await results.getByText(notice).count(), 0);
    assert.equal(requests.some(item => item.params.q), false);
    await keyword.click();
    await results.getByText('Keyword recovery').waitFor();
    assert.equal(await browseError.isVisible(), true);
    await finish();
  }

  // Use the source branch, not the default branch. Seek the original message outside the tail.
  for (const viewport of [{ width: 1100, height: 800 }, { width: 320, height: 720 }]) {
    const { page, search, ai, submit, results, finish } = await mountScenario({
      viewport,
      handler: () => {
        const response = done([source]);
        response.body.result.claims = [{ text: 'Generated answer', citations: [1] }];
        return response;
      },
    });
    if (viewport.width === 320) {
      await page.waitForFunction(() => document.querySelector('.ac-layout')?.getAttribute('data-narrow') === 'true');
    }
    await ai.click();
    await search.fill('meeting');
    await submit.click();
    const hit = results.getByRole('button', { name: 'Planning notes Meet at noon' });
    await hit.waitFor();
    assert.equal(await hit.locator('strong').textContent(), 'noon');
    assert.equal(await results.getByText('Generated answer').count(), 0);
    const geometry = await page.evaluate(() => {
      const root = document.querySelector('.ac');
      const sidebar = document.querySelector('.ac-sidebar');
      const sidebarBox = sidebar.getBoundingClientRect();
      return {
        rootFits: root.scrollWidth <= root.clientWidth,
        sidebarFits: sidebar.scrollWidth <= sidebar.clientWidth,
        sidebar: { left: sidebarBox.left, right: sidebarBox.right },
        buttons: [...sidebar.querySelectorAll('.ac-search-mode button, .ac-ai-submit, .ac-ai-search-source')].map(button => {
          const box = button.getBoundingClientRect();
          return { text: button.textContent, left: box.left, right: box.right, width: box.width, height: box.height };
        }),
      };
    });
    assert.equal(geometry.rootFits, true, 'The chat layout has no horizontal overflow.');
    assert.equal(geometry.sidebarFits, true, 'The sidebar has no horizontal overflow.');
    assert.equal(geometry.buttons.length, 4);
    for (const button of geometry.buttons) {
      assert.ok(button.width >= 44, `${button.text} remains readable on a screen`);
      assert.ok(button.height >= 30, `${button.text} has a usable target size on a screen`);
      assert.ok(button.left >= geometry.sidebar.left && button.right <= geometry.sidebar.right + 1,
        `${button.text} stays inside the sidebar`);
    }
    if (viewport.width === 320) await hit.tap();
    else await hit.click();
    await page.locator('[data-message="42"] .ac-user-text').getByText('Meet at noon', { exact: true }).waitFor();
    assert.equal(await page.locator('.ac').evaluate(root => root.scrollWidth <= root.clientWidth), true);
    await finish();
  }
});
