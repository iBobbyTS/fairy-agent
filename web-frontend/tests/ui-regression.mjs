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
  : await mkdtemp(join(tmpdir(), 'fairy-ui-regression-'));
const cacheDir = await mkdtemp(join(scratch, 'vite-'));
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
const browser = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome',
});

function contrast(foreground, background) {
  const rgb = value => {
    const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(value);
    if (!match) throw Error('Unexpected color: ' + value);
    return match.slice(1, 4).map(Number);
  };
  const luminance = value => {
    const [r, g, b] = rgb(value).map(channel => channel / 255).map(channel =>
      channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const first = luminance(foreground), second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

async function openPage(options = {}) {
  const page = await browser.newPage({viewport: {width: options.width ?? 375, height: options.height ?? 740},
    locale: 'en-US', colorScheme: options.colorScheme ?? 'light'});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.errors = errors;
  return page;
}

async function screenshot(page, name) {
  if (process.env.UI_SCREENSHOT_DIR) await page.screenshot({path: join(process.env.UI_SCREENSHOT_DIR, name)});
}

function memoryFixture() {
  const state = {
    enabled: true,
    preferences: {content: '', revision: 0},
    preferenceRequests: [],
    preferenceFailure: null,
    spaces: [
      // Even if a stale server advertises the read-only projection, it is not an editable space.
      {id: 'code:global', label: 'code:global'},
      {id: 'ambient:global', label: 'ambient:global'},
      {id: 'chat:unit:unfiled', label: 'chat:unit:unfiled'},
      {id: 'chat:unit:research', label: 'Research'},
      {id: 'chat:unit:abcd1234-0000-0000-0000-000000000000', label: 'chat:unit:abcd1234-0000-0000-0000-000000000000'},
      {id: 'code:unit:design', label: 'code:unit:design'},
      {id: 'code:unit:git:0123456789abcdef0123456789abcdef01234567', label: 'code:unit:git:0123456789abcdef0123456789abcdef01234567'},
      {id: 'code:unit:local:fedcba9876543210fedcba9876543210fedcba98', label: 'code:unit:local:fedcba9876543210fedcba9876543210fedcba98'},
      {id: 'ambient:unit:ava', label: 'ambient:unit:ava'},
      {id: 'ambient:other:ava', label: 'ambient:other:ava'},
      {id: 'chat:global', label: 'chat:global'},
    ],
    entries: new Map([
      ['chat:global', [
        {id: 'm1', title: 'Communication', content: 'Prefers concise replies', updatedAt: '2026-11-25T00:00:00+00:00'},
        {id: 'm2', title: 'Release', content: 'Launch is on Friday', updatedAt: '2026-11-26T09:30:00+00:00'},
        {id: 'm3', title: 'main', content: 'Avoids phone calls', updatedAt: '2026-11-20T08:00:00+00:00'},
      ]],
      ['code:unit:design', [
        {id: 'overview', title: '项目简介', content: 'Design toolkit', updatedAt: '2026-12-01T12:00:00+00:00'},
        {id: 'goals', title: '近期目标', content: 'Support tablets', updatedAt: '2026-12-01T12:00:00+00:00'},
        {id: 'structure', title: '目录导航', content: 'Components live in src/ui', updatedAt: '2026-12-01T12:00:00+00:00'},
        {id: 'history', title: '近期时间线', content: 'Published design tokens', updatedAt: '2026-12-01T12:00:00+00:00'},
      ]],
      ['chat:unit:research', [
        {id: 'r1', title: 'main', content: 'Research notes', updatedAt: '2026-12-01T12:00:00+00:00'},
      ]],
    ]),
    requests: [],
    failure: null,
  };
  state.handle = async route => {
    const request = route.request();
    const method = request.method();
    const params = new URL(request.url()).searchParams;
    const body = method === 'GET' ? undefined : request.postDataJSON();
    if (new URL(request.url()).pathname === '/api/chat/memory/preferences') {
      state.preferenceRequests.push({method, params: Object.fromEntries(params), body});
      if (state.preferenceFailure) {
        const failure = state.preferenceFailure;
        state.preferenceFailure = null;
        return route.fulfill(failure);
      }
      if (method === 'PUT') {
        if (body?.revision !== state.preferences.revision) return route.fulfill({status: 409, json: {error: 'conflict'}});
        state.preferences = {content: body.content.trim(), revision: body.revision + 1};
      } else if (method !== 'GET') return route.fulfill({status: 405});
      return route.fulfill({json: state.preferences});
    }
    state.requests.push({method, params: Object.fromEntries(params), body});
    if (state.failure?.match({method, params, body})) {
      const failure = state.failure;
      state.failure = null;
      await route.fulfill({status: failure.status ?? 503, json: failure.json});
      return;
    }
    if (method === 'GET') {
      const space = params.get('space');
      if (space === null) {
        await route.fulfill({json: {enabled: state.enabled, spaces: state.spaces}});
        return;
      }
      const query = (params.get('q') ?? '').trim().toLowerCase();
      if (!state.spaces.some(item => item.id === space) || params.size !== 2 || !params.has('q')) {
        await route.fulfill({status: 400, json: {error: 'Invalid memory request.'}});
        return;
      }
      const items = (state.entries.get(space) ?? []).filter(item => !query || (item.title + ' ' + item.content).toLowerCase().includes(query));
      await route.fulfill({json: {items}});
      return;
    }
    const keys = Object.keys(body ?? {}).sort().join(',');
    if (method === 'PATCH') {
      const entry = state.entries.get(body?.space)?.find(item => item.id === body.id);
      if (!entry) {
        await route.fulfill({status: 404, json: {error: 'Memory not found.'}});
        return;
      }
      if (body.action === 'save' && keys === 'action,content,id,space' && typeof body.content === 'string' && body.content.trim()) {
        entry.content = body.content.trim();
        entry.updatedAt = '2026-12-01T12:00:00+00:00';
      } else if (body.action === 'forget' && keys === 'action,id,space') {
        if (entry.title === 'main' && state.entries.get(body.space).length > 1) entry.content = '';
        else state.entries.set(body.space, state.entries.get(body.space).filter(item => item.id !== body.id));
      } else {
        await route.fulfill({status: 400, json: {error: 'Invalid memory change.'}});
        return;
      }
      await route.fulfill({json: {ok: true}});
      return;
    }
    await route.fulfill({status: 405, json: {error: 'Method not allowed.'}});
  };
  return state;
}

try {
  {
    const page = await openPage();
    let calls = 0;
    await page.route('**/api/port-forward*', route => {
      calls++;
      const body = calls === 1
        ? {services: [{device: 'pc1', title: 'Docs', port: 3000, url: 'http://127.0.0.1:3000/'}],
            unavailable: true, unavailableDevices: ['mac1']}
        : {services: [{device: 'pc1', title: 'Docs', port: 3000, url: 'http://127.0.0.1:3000/'},
            {device: 'pc1', title: 'API', port: 4000, url: 'http://127.0.0.1:4000/'}], unavailable: false, unavailableDevices: []};
      route.fulfill({json: body});
    });
    await page.goto(origin + '/#port-forward');
    const status = page.locator('.forward-status');
    await status.waitFor();
    assert.match(await status.innerText(), /Could not load ports from some computers\./);
    assert.match(await status.innerText(), /Ports unavailable from: Mac/);
    assert.equal(await page.getByRole('button', {name: 'Retry'}).count(), 1);
    assert.equal(await page.getByRole('link', {name: 'Open Devices'}).getAttribute('href'), '#code');
    assert.deepEqual(await page.locator('[data-view="port-forward"] .list-row-title').allInnerTexts(), ['Docs']);
    await screenshot(page, 'port-forward-partial.png');
    const hash = await page.evaluate(() => location.hash);
    await page.getByRole('button', {name: 'Retry'}).click();
    await page.getByText('API', {exact: true}).waitFor();
    assert.equal(await status.count(), 0, 'A recovered retry must clear the warning.');
    assert.deepEqual(await page.locator('[data-view="port-forward"] .list-row-title').allInnerTexts(), ['Docs', 'API']);
    assert.equal(await page.evaluate(() => location.hash), hash, 'Retry must stay on the port-forward tab.');
    assert.equal(calls, 2);
    assert.deepEqual(page.errors, []);
    await screenshot(page, 'port-forward-retry.png');
    await page.close();
  }
  {
    const page = await openPage();
    await page.route('**/api/port-forward*', route => route.fulfill({json: {
      services: [{device: 'pc1', title: 'Docs', port: 3000, url: 'http://127.0.0.1:3000/'}],
      unavailable: true,
    }}));
    await page.goto(origin + '/#port-forward');
    const status = page.locator('.forward-status');
    await status.waitFor();
    assert.match(await status.innerText(), /Could not load forwarded ports/);
    assert.equal(await page.getByText('Docs', {exact: true}).count(), 0);
    assert.equal(await page.getByRole('button', {name: 'Retry'}).count(), 1);
    assert.deepEqual(page.errors, []);
    await page.close();
  }
  {
    const page = await openPage();
    await page.route('**/api/port-forward*', route => route.fulfill({json: {services: [], unavailable: false, unavailableDevices: []}}));
    await page.goto(origin + '/#port-forward');
    const status = page.locator('.forward-status');
    await status.waitFor();
    assert.match(await status.innerText(), /No forwarded ports configured/);
    assert.equal(await page.getByRole('button', {name: 'Retry'}).count(), 1);
    assert.equal(await page.getByRole('link', {name: 'Open Devices'}).getAttribute('href'), '#code');
    assert.deepEqual(page.errors, []);
    await page.close();
  }
  {
    const page = await openPage();
    const accounts = [
      {id: 'a1', label: 'Work', email: 'work@example.test', provider: 'outlook', pollIntervalMinutes: 5, calendarPollIntervalMinutes: 1, status: 'connected',
        permissions: {mailRead: true, mailDraft: true, mailSend: true, calendarRead: true, calendarWrite: false},
        chatPermissions: {mailRead: true, mailDraft: true, mailSend: true, calendarRead: true, calendarWrite: false},
        mailWriteGranted: true, calendarWriteGranted: true},
      {id: 'a2', label: 'Work', email: 'personal.account@gmail.example.test', provider: 'gmail', pollIntervalMinutes: 5, status: 'connected',
        permissions: {mailRead: true, mailDraft: true, mailSend: true},
        chatPermissions: {mailRead: true, mailDraft: true, mailSend: true},
        mailWriteGranted: true},
    ];
    const writes = [];
    await page.route('**/api/connectors/accounts**', route => {
      const request = route.request();
      const url = new URL(request.url());
      const id = url.pathname.split('/').at(-1);
      const account = accounts.find(item => item.id === id);
      if (request.method() === 'PATCH' && account) {
        const patch = request.postDataJSON();
        writes.push({id, patch});
        if (patch.permissions && patch.consumer) Object.assign(account[patch.consumer === 'chat' ? 'chatPermissions' : 'permissions'], patch.permissions);
        route.fulfill({json: {account}});
      } else if (request.method() === 'GET') {
        route.fulfill({json: {accounts}});
      } else {
        route.fulfill({status: 404, json: {error: 'unexpected'}});
      }
    });
    await page.goto(origin + '/#connectors/outlook/a1');
    await page.locator('.account-email').waitFor();
    assert.equal(await page.locator('.account-email').innerText(), 'work@example.test');
    assert.equal(await page.locator('.account-service').innerText(), 'Outlook');
    const chatRead = page.getByRole('checkbox', {name: 'Chat · Read email'});
    const ambientRead = page.getByRole('checkbox', {name: 'Ambient · Read email'});
    const toggle = chatRead.locator('xpath=..');
    const box = await toggle.boundingBox();
    assert.ok(box.width >= 44 && box.height >= 44, `Permission hit area is ${box.width}x${box.height}`);
    const patched = page.waitForRequest(request => request.method() === 'PATCH');
    await toggle.click({position: {x: 2, y: 2}});
    await patched;
    assert.equal(await chatRead.isChecked(), false);
    assert.equal(await ambientRead.isChecked(), true, 'Only the clicked consumer changes.');
    assert.deepEqual(writes, [{id: 'a1', patch: {consumer: 'chat', permissions: {mailRead: false}}}]);
    await screenshot(page, 'connector-account-375.png');
    await page.goto(origin + '/#connectors/gmail/a2');
    await page.locator('.account-email').waitFor();
    assert.equal(await page.locator('.account-email').innerText(), 'personal.account@gmail.example.test');
    assert.equal(await page.locator('.account-service').innerText(), 'Gmail');
    await page.goto(origin + '/#connectors/outlook/a1');
    await page.locator('.account-email').waitFor();
    assert.equal(await page.locator('.account-email').innerText(), 'work@example.test');
    for (const invalid of [{provider: undefined}, {permissions: undefined, allowAutoReply: true}, {chatPermissions: {}}]) {
      await page.route('**/api/connectors/accounts', route => route.fulfill({json: {accounts: [{...accounts[0], ...invalid}]}}), {times: 1});
      await page.reload();
      await page.getByRole('alert').filter({hasText: 'Could not load accounts.'}).waitFor();
      assert.equal(await page.getByRole('checkbox').count(), 0);
    }
    assert.deepEqual(page.errors, []);
    await page.close();
  }
  {
    const page = await openPage();
    const memory = memoryFixture();
    await page.route('**/api/chat/memory**', memory.handle);
    await page.goto(origin + '/#settings/memory');
    const panel = page.locator('.memory-panel');
    await panel.waitFor();
    const rows = panel.locator('.setting-row');
    const spaceButton = page.getByRole('button', {name: 'Memory space', exact: true});
    await panel.getByText('Prefers concise replies', {exact: true}).waitFor();
    assert.equal(await spaceButton.innerText(), 'All chats', 'chat:global is preferred over the first available space.');
    assert.deepEqual(memory.requests.slice(0, 2).map(request => [request.method, request.params]), [
      ['GET', {}],
      ['GET', {space: 'chat:global', q: ''}],
    ]);

    await spaceButton.click();
    let listbox = page.getByRole('listbox', {name: 'Memory space', exact: true});
    await listbox.waitFor();
    const scopeMenu = await listbox.boundingBox();
    assert.ok(scopeMenu && scopeMenu.x >= 0 && scopeMenu.x + scopeMenu.width <= 375 && scopeMenu.y >= 0 && scopeMenu.y + scopeMenu.height <= 740,
      'The scope menu stays inside the phone viewport.');
    assert.deepEqual((await listbox.getByRole('option').allInnerTexts()).map(text => text.trim()), [
      'All Ambient assistants',
      'Unfiled chats',
      'Chat group · Research',
      'Chat group · abcd1234…',
      'Code project · design',
      'Code project · git:01234567…',
      'Code project · local:fedcba98…',
      'Ambient assistant · ava',
      'Other Ambient assistants · ava',
      'All chats',
    ]);
    await screenshot(page, 'memory-scopes-phone.png');
    const researchRequest = page.waitForRequest(request => {
      if (request.method() !== 'GET') return false;
      const url = new URL(request.url());
      return url.pathname === '/api/chat/memory' && url.searchParams.get('space') === 'chat:unit:research';
    });
    await listbox.getByRole('option', {name: 'Chat group · Research', exact: true}).click();
    await researchRequest;
    await panel.getByText('Research notes', {exact: true}).waitFor();
    const preferences = page.getByRole('textbox', {name: 'Memory preferences'});
    await preferences.fill('Keep project decisions.');
    assert.equal(await spaceButton.innerText(), 'Chat group · Research');
    assert.ok(await panel.getByText('Main entry', {exact: true}).isVisible());

    await spaceButton.click();
    listbox = page.getByRole('listbox', {name: 'Memory space', exact: true});
    await listbox.waitFor();
    const designRequest = page.waitForRequest(request => {
      if (request.method() !== 'GET') return false;
      const url = new URL(request.url());
      return url.pathname === '/api/chat/memory' && url.searchParams.get('space') === 'code:unit:design';
    });
    await listbox.getByRole('option', {name: 'Code project · design', exact: true}).click();
    await designRequest;
    await panel.getByText('Project overview · Code, Chat and Ambient', {exact: true}).waitFor();
    assert.ok(await panel.getByText(/read-only access/).isVisible());
    assert.equal(await preferences.inputValue(), 'Keep project decisions.');
    assert.equal(memory.preferenceRequests.length, 1, 'Space changes do not reload or save shared preferences.');
    await panel.getByText('Design toolkit', {exact: true}).click();
    assert.equal(await panel.locator('a[href^="#chat/"]').count(), 0);
    await panel.getByText('Current goals · Code, Chat and Ambient', {exact: true}).waitFor();
    assert.equal(memory.requests.filter(request => request.params.space === 'code:unit:design').length, 1);
    await panel.getByText('Directory guide · Code only', {exact: true}).waitFor();
    const timeline = rows.filter({hasText: 'Published design tokens'});
    await timeline.getByText('Recent timeline · Chat and Ambient only', {exact: true}).waitFor();
    assert.ok(await timeline.getByText(/Updated automatically/).isVisible());
    assert.equal(await timeline.getByRole('button', {name: 'Edit topic'}).count(), 0);
    assert.equal(await panel.getByRole('button', {name: 'Edit topic'}).count(), 3);
    await rows.filter({hasText: 'Directory guide'}).getByRole('button', {name: 'Edit topic'}).click();
    await panel.getByRole('textbox', {name: 'Topic text'}).fill('Components live in packages/ui');
    await panel.getByRole('button', {name: 'Save', exact: true}).click();
    await panel.getByText('Components live in packages/ui', {exact: true}).waitFor();
    assert.deepEqual(memory.requests.at(-2).body, {space: 'code:unit:design', id: 'structure', action: 'save', content: 'Components live in packages/ui'});
    assert.deepEqual(await timeline.getByRole('button').allInnerTexts(), ['Delete']);
    await timeline.scrollIntoViewIfNeeded();
    await screenshot(page, 'memory-code-phone.png');
    page.once('dialog', dialog => void dialog.accept());
    await timeline.getByRole('button', {name: 'Delete'}).click();
    await timeline.waitFor({state: 'detached'});
    assert.equal(memory.entries.get('code:unit:design').some(item => item.id === 'history'), false);
    await page.getByText(/Project topic deleted.*not Code/).waitFor();
    const update = page.getByRole('button', {name: 'Update memory preferences', exact: true});
    await update.waitFor();
    assert.deepEqual(memory.requests.findLast(request => request.method === 'PATCH').body,
      {space: 'code:unit:design', id: 'history', action: 'forget'});

    await spaceButton.click();
    listbox = page.getByRole('listbox', {name: 'Memory space', exact: true});
    await listbox.waitFor();
    const backRequest = page.waitForRequest(request => {
      if (request.method() !== 'GET') return false;
      const url = new URL(request.url());
      return url.pathname === '/api/chat/memory' && url.searchParams.get('space') === 'chat:global';
    });
    await listbox.getByRole('option', {name: 'All chats', exact: true}).click();
    await backRequest;
    await panel.getByText('Prefers concise replies', {exact: true}).waitFor();
    assert.equal(await rows.count(), 3);
    assert.equal(await update.count(), 0, 'Switching spaces clears the deletion prompt.');

    const m1 = rows.filter({hasText: 'Prefers concise replies'});
    assert.ok(await m1.getByText('Communication', {exact: true}).isVisible());
    await m1.locator('summary').click();
    assert.equal(await m1.locator('time').getAttribute('datetime'), '2026-11-25T00:00:00.000Z');
    const m2 = rows.filter({hasText: 'Launch is on Friday'});
    assert.ok(await m2.getByText('Release', {exact: true}).isVisible());
    await m2.locator('summary').click();
    assert.equal(await panel.getByRole('link').count(), 0);
    assert.doesNotMatch(await panel.innerText(), /Sources|No linked chat messages/);

    assert.equal(await page.getByRole('button', {name: 'Load more memories', exact: true}).count(), 0);
    const m3 = rows.filter({hasText: 'Avoids phone calls'});
    assert.ok(await m3.getByText('Main entry', {exact: true}).isVisible());
    assert.deepEqual(await m3.getByRole('button').allInnerTexts(), ['Edit topic', 'Delete']);
    assert.equal(await panel.locator('details[open]').count(), 2);

    await m1.getByRole('button', {name: 'Edit topic', exact: true}).click();
    const editRow = panel.locator('.setting-row').filter({has: page.locator('textarea')});
    const editor = editRow.getByRole('textbox', {name: 'Topic text', exact: true});
    await editor.waitFor();
    assert.equal(await editor.inputValue(), 'Prefers concise replies');
    const saveButton = () => editRow.getByRole('button', {name: 'Save', exact: true});
    assert.ok(await panel.getByRole('button', {name: 'Search', exact: true}).isDisabled());
    await editor.fill('📒'.repeat(1200));
    assert.equal(await saveButton().isEnabled(), true, 'The limit counts Unicode code points, not UTF-16 units.');
    await editor.fill('📒'.repeat(1200) + 'a');
    assert.equal(await saveButton().isDisabled(), true);
    assert.equal(await editor.getAttribute('aria-invalid'), 'true');
    await editRow.getByText('Over the limit: 1,201 / 1,200 characters', {exact: true}).waitFor();
    await editor.fill('   ');
    assert.equal(await saveButton().isDisabled(), true);
    await editor.fill('Prefers concise replies');
    assert.equal(await saveButton().isDisabled(), true);
    await editor.fill('New summary');
    assert.equal(await saveButton().isDisabled(), false);
    memory.failure = {match: ({method, body}) => method === 'PATCH' && body?.action === 'save' && body.id === 'm1', status: 503, json: {error: 'save upstream unavailable'}};
    await saveButton().click();
    const saveAlert = editRow.getByRole('alert');
    await saveAlert.waitFor();
    assert.match(await saveAlert.innerText(), /Could not save the memory\./);
    assert.match(await saveAlert.innerText(), /save upstream unavailable/);
    assert.equal(await editor.inputValue(), 'New summary');
    assert.equal(await editor.isDisabled(), false);
    assert.deepEqual(memory.requests.at(-1).body, {space: 'chat:global', id: 'm1', action: 'save', content: 'New summary'});
    assert.equal(await panel.getByText('Prefers concise replies', {exact: true}).count(), 0);
    memory.failure = {match: ({method, body}) => method === 'PATCH' && body?.action === 'save' && body.id === 'm1', status: 200, json: {ok: false}};
    await saveButton().click();
    await editRow.getByText('Could not save the memory.', {exact: true}).waitFor();
    assert.equal(await editRow.getByText('save upstream unavailable', {exact: true}).count(), 0);
    assert.equal(await editor.inputValue(), 'New summary', 'A 200 response without ok:true keeps the draft open.');
    assert.equal(await panel.locator('textarea').count(), 1);
    await saveButton().click();
    await panel.getByText('New summary', {exact: true}).waitFor();
    assert.equal(await panel.locator('textarea').count(), 0);
    assert.equal(await panel.getByText('Prefers concise replies', {exact: true}).count(), 0);
    assert.deepEqual(memory.requests.at(-2).body, {space: 'chat:global', id: 'm1', action: 'save', content: 'New summary'});
    assert.deepEqual(memory.requests.at(-1).params, {space: 'chat:global', q: ''});

    const editedRow = rows.filter({hasText: 'New summary'});
    assert.ok(await editedRow.getByText('Communication', {exact: true}).isVisible());
    await editedRow.locator('summary').click();
    assert.equal(await editedRow.locator('time').getAttribute('datetime'), '2026-12-01T12:00:00.000Z');
    assert.equal(await editedRow.getByRole('link').count(), 0);
    const patchCount = memory.requests.filter(request => request.method === 'PATCH').length;
    await editedRow.getByRole('button', {name: 'Edit topic', exact: true}).click();
    await editor.waitFor();
    assert.equal(await editor.inputValue(), 'New summary');
    await editor.fill('Discard this draft');
    await editRow.getByRole('button', {name: 'Cancel', exact: true}).click();
    await editedRow.getByText('New summary', {exact: true}).waitFor();
    assert.equal(await page.getByText('Discard this draft', {exact: true}).count(), 0);
    assert.equal(memory.requests.filter(request => request.method === 'PATCH').length, patchCount);

    page.once('dialog', dialog => void dialog.dismiss());
    await m2.getByRole('button', {name: 'Delete', exact: true}).click();
    assert.equal(memory.requests.filter(request => request.method === 'PATCH').length, patchCount);
    assert.equal(await update.count(), 0);
    let dialogMessage = '';
    page.once('dialog', dialog => { dialogMessage = dialog.message(); void dialog.accept(); });
    memory.failure = {match: ({method, body}) => method === 'PATCH' && body?.action === 'forget' && body.id === 'm2', status: 503, json: {error: 'delete unavailable'}};
    await m2.getByRole('button', {name: 'Delete', exact: true}).click();
    const deleteAlert = m2.getByRole('alert');
    await deleteAlert.waitFor();
    assert.match(await deleteAlert.innerText(), /Could not delete the memory\./);
    assert.match(await deleteAlert.innerText(), /delete unavailable/);
    assert.equal(dialogMessage, 'Delete this topic? It may be added again in the future.');
    assert.deepEqual(memory.requests.at(-1), {method: 'PATCH', params: {}, body: {space: 'chat:global', id: 'm2', action: 'forget'}});
    assert.equal(await m2.count(), 1, 'A failed delete must leave the memory listed.');
    assert.equal(memory.entries.get('chat:global').some(item => item.id === 'm2'), true);
    assert.equal(await update.count(), 0, 'A failed delete must not offer preference changes.');
    page.once('dialog', dialog => void dialog.accept());
    await m2.getByRole('button', {name: 'Delete', exact: true}).click();
    await panel.getByText('Launch is on Friday', {exact: true}).waitFor({state: 'detached'});
    await page.waitForFunction(() => {
      const button = document.querySelector('.memory-panel .memory-search button');
      return button && !button.disabled && document.querySelectorAll('.memory-panel .setting-row').length === 2;
    });
    assert.equal(await panel.getByText('Launch is on Friday', {exact: true}).count(), 0);
    assert.deepEqual(memory.requests.at(-1), {method: 'GET', params: {space: 'chat:global', q: ''}, body: undefined});
    await page.getByText(/Topic deleted.*future memories/).waitFor();
    const buttonBox = await update.boundingBox();
    assert.ok(buttonBox && buttonBox.height >= 44 && buttonBox.y >= 0 && buttonBox.y + buttonBox.height <= 740 &&
      buttonBox.x >= 0 && buttonBox.x + buttonBox.width <= 375, 'The preference action is visible and tappable after deletion.');
    await screenshot(page, 'memory-deleted-phone.png');
    await update.click();
    assert.ok(await preferences.evaluate(node => node === document.activeElement && node.getBoundingClientRect().top >= 0));
    assert.equal(await preferences.inputValue(), 'Keep project decisions.');
    assert.equal(memory.preferenceRequests.length, 1, 'Jumping to preferences neither reloads nor saves the draft.');
    assert.equal(await panel.getByText('Avoids phone calls', {exact: true}).count(), 1);

    const search = panel.locator('input[type="search"]');
    await search.fill('no such memory');
    const missingRequest = page.waitForRequest(request => {
      if (request.method() !== 'GET') return false;
      const params = new URL(request.url()).searchParams;
      return params.get('space') === 'chat:global' && params.get('q') === 'no such memory';
    });
    await page.getByRole('button', {name: 'Search', exact: true}).click();
    await missingRequest;
    await panel.getByText('No memories match this search.', {exact: true}).waitFor();
    assert.equal(await rows.count(), 0);
    assert.deepEqual(memory.requests.at(-1).params, {space: 'chat:global', q: 'no such memory'});

    await search.fill('  New summary  ');
    const matchingRequest = page.waitForRequest(request => {
      if (request.method() !== 'GET') return false;
      const params = new URL(request.url()).searchParams;
      return params.get('space') === 'chat:global' && params.get('q') === 'New summary';
    });
    await page.getByRole('button', {name: 'Search', exact: true}).click();
    await matchingRequest;
    await rows.filter({hasText: 'New summary'}).waitFor();
    assert.equal(await rows.count(), 1);
    assert.equal(await panel.getByText('Avoids phone calls', {exact: true}).count(), 0);
    await editedRow.getByRole('button', {name: 'Edit topic', exact: true}).click();
    await editor.fill('Updated preference');
    await saveButton().click();
    await panel.getByText('No memories match this search.', {exact: true}).waitFor();
    assert.deepEqual(memory.requests.at(-1).params, {space: 'chat:global', q: 'New summary'});
    await search.fill('Communication');
    await page.getByRole('button', {name: 'Search', exact: true}).click();
    await panel.getByText('Updated preference', {exact: true}).waitFor();
    assert.equal(await rows.count(), 1, 'The title is still searchable after editing the content.');

    await search.fill('');
    const clearedRequest = page.waitForRequest(request => {
      if (request.method() !== 'GET') return false;
      const params = new URL(request.url()).searchParams;
      return params.get('space') === 'chat:global' && params.get('q') === '';
    });
    await page.getByRole('button', {name: 'Search', exact: true}).click();
    await clearedRequest;
    await panel.getByText('Avoids phone calls', {exact: true}).waitFor();
    await page.waitForFunction(() => !document.querySelector('.memory-panel .memory-search button')?.disabled);
    assert.equal(await rows.count(), 2);
    assert.equal(await panel.getByText('No memories match this search.', {exact: true}).count(), 0);
    const phoneMetrics = await page.locator('[data-view="settings"]').evaluate(view => ({content: view.scrollWidth, viewport: view.clientWidth}));
    assert.ok(phoneMetrics.content <= phoneMetrics.viewport, `Memory settings overflow at 375px: ${phoneMetrics.content} > ${phoneMetrics.viewport}`);
    await screenshot(page, 'memory-settings-phone.png');
    assert.deepEqual(page.errors, []);
    await page.close();
  }
  {
    const page = await openPage();
    const memory = memoryFixture();
    memory.failure = {match: ({method, params}) => method === 'GET' && params.get('space') === 'chat:global', status: 503, json: {error: 'memory list offline'}};
    await page.route('**/api/chat/memory**', memory.handle);
    await page.goto(origin + '/#settings/memory');
    const alert = page.getByRole('alert');
    await alert.waitFor();
    assert.match(await alert.innerText(), /Could not load memories\./);
    assert.match(await alert.innerText(), /memory list offline/);
    assert.equal(await page.locator('.memory-panel .setting-row').count(), 0);
    assert.equal(await page.getByRole('button', {name: 'Memory space', exact: true}).innerText(), 'All chats');
    assert.equal(memory.failure, null);
    await page.getByRole('button', {name: 'Retry', exact: true}).click();
    await page.getByText('Prefers concise replies', {exact: true}).waitFor();
    assert.equal(memory.requests.filter(request => request.method === 'GET').length, 3);
    assert.deepEqual(memory.requests.at(-1).params, {space: 'chat:global', q: ''});
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.deepEqual(page.errors, []);
    await page.close();
  }
  {
    const page = await openPage();
    const memory = memoryFixture();
    memory.enabled = false;
    await page.route('**/api/chat/memory**', memory.handle);
    await page.goto(origin + '/#settings/memory');
    await page.getByText('Memory is disabled in the Chat configuration.').waitFor();
    assert.deepEqual(memory.preferenceRequests, []);
    assert.equal(await page.getByRole('region', {name: 'Memory preferences'}).count(), 0);
    await page.close();
  }
  {
    const page = await openPage();
    const memory = memoryFixture();
    memory.spaces = [];
    await page.route('**/api/chat/memory**', memory.handle);
    await page.goto(origin + '/#settings/memory');
    await page.getByText('No memory spaces are available.', {exact: true}).waitFor();
    assert.equal(await page.locator('.memory-panel').count(), 0);
    assert.equal(await page.getByText('Loading memories…', {exact: true}).count(), 0);
    assert.deepEqual(memory.requests.map(request => request.method), ['GET']);
    const preferences = page.getByRole('region', {name: 'Memory preferences', exact: true});
    const editor = preferences.getByRole('textbox', {name: 'Memory preferences'});
    const save = preferences.getByRole('button', {name: 'Save preferences'});
    await editor.waitFor();
    assert.equal(await editor.inputValue(), '');
    assert.ok(await save.isDisabled());
    assert.match(await preferences.innerText(), /Chat and Ambient.*Code.*existing memories.*chat history/);
    assert.deepEqual(memory.preferenceRequests, [{method: 'GET', params: {}, body: undefined}]);
    await screenshot(page, 'memory-settings-empty.png');
    assert.ok(await editor.evaluate(node => node !== document.activeElement));
    await page.evaluate(() => { location.hash = '#settings/memory/preferences'; });
    await preferences.locator('textarea:focus').waitFor();
    await editor.fill('📒'.repeat(1200));
    assert.ok(await save.isEnabled());
    await editor.fill('📒'.repeat(1201));
    assert.ok(await save.isDisabled());
    assert.equal(await editor.getAttribute('aria-invalid'), 'true');
    await editor.fill('  Remember decisions.  ');
    memory.preferenceFailure = {status: 503, json: {error: 'offline'}};
    await save.click();
    await preferences.getByRole('alert').waitFor();
    assert.equal(await editor.inputValue(), '  Remember decisions.  ');
    await save.click();
    await preferences.getByText('Saved', {exact: true}).waitFor();
    assert.deepEqual(memory.preferenceRequests.at(-1), {method: 'PUT', params: {}, body: {content: 'Remember decisions.', revision: 0}});
    assert.equal(await editor.inputValue(), 'Remember decisions.');
    assert.ok(await save.isDisabled());
    assert.ok(await preferences.evaluate(node => node.scrollWidth <= node.clientWidth));
    await screenshot(page, 'memory-preferences-phone.png');
    const clear = preferences.getByRole('button', {name: 'Clear preferences'});
    page.once('dialog', dialog => dialog.dismiss());
    await clear.click();
    assert.equal(memory.preferenceRequests.length, 3);
    page.once('dialog', dialog => dialog.accept());
    await clear.click();
    await clear.waitFor({state: 'detached'});
    assert.deepEqual(memory.preferenceRequests.at(-1), {method: 'PUT', params: {}, body: {content: '', revision: 1}});
    assert.equal(await editor.inputValue(), '');
    await editor.fill('Invalid preference');
    memory.preferenceFailure = {status: 400, json: {error: 'invalid'}};
    await save.click();
    await preferences.getByText(/remove any passwords or keys/).waitFor();
    assert.equal(await editor.inputValue(), 'Invalid preference');
    assert.deepEqual(memory.requests.map(request => request.method), ['GET']);
    assert.deepEqual(page.errors, []);
    await page.close();
  }
  {
    const page = await openPage({width: 1100, height: 820});
    const memory = memoryFixture();
    memory.spaces = [{id: 'ambient:global', label: 'Ambient'}];
    memory.preferences = {content: '保留决策', revision: 4};
    memory.preferenceFailure = {status: 200, json: {content: '缺少版本'}};
    await page.addInitScript(() => localStorage.setItem('fairy.language', 'zh-CN'));
    await page.route('**/api/chat/memory**', memory.handle);
    await page.goto(origin + '/#settings/memory/preferences');
    await page.getByText('未找到记忆。', {exact: true}).waitFor();
    const preferences = page.getByRole('region', {name: '记忆偏好'});
    const editor = preferences.getByRole('textbox', {name: '记忆偏好'});
    await preferences.getByText('无法加载记忆偏好。').waitFor();
    assert.equal(await editor.count(), 0);
    assert.ok(await preferences.getByRole('button', {name: '重试'}).evaluate(node => node === document.activeElement));
    await preferences.getByRole('button', {name: '重试'}).click();
    assert.equal(await editor.inputValue(), '保留决策');
    assert.ok(await editor.evaluate(node => node === document.activeElement));
    await editor.fill('保留决策，忽略临时安排');
    memory.preferences = {content: '保留决策与长期计划', revision: 5};
    await preferences.getByRole('button', {name: '保存偏好'}).click();
    await preferences.getByText(memory.preferences.content, {exact: true}).waitFor();
    assert.equal(await editor.inputValue(), '保留决策，忽略临时安排');
    assert.deepEqual(memory.preferenceRequests.map(({method}) => method), ['GET', 'GET', 'PUT', 'GET']);
    assert.equal(memory.preferenceRequests[2].body.revision, 4);
    assert.ok(await preferences.evaluate(node => node.scrollWidth <= node.clientWidth));
    await screenshot(page, 'memory-preferences-conflict-desktop.png');
    await editor.fill('保留决策与长期计划，忽略临时安排');
    const replace = preferences.getByRole('button', {name: '覆盖最新内容'});
    page.once('dialog', dialog => dialog.dismiss());
    await replace.click();
    assert.equal(memory.preferenceRequests.length, 4);
    page.once('dialog', dialog => dialog.accept());
    await replace.click();
    await preferences.getByText('已保存', {exact: true}).waitFor();
    assert.deepEqual(memory.preferenceRequests.at(-1).body, {content: '保留决策与长期计划，忽略临时安排', revision: 5});
    memory.preferences = {content: '保留最新决策', revision: 7};
    page.once('dialog', dialog => dialog.accept());
    await preferences.getByRole('button', {name: '清空偏好'}).click();
    await preferences.getByRole('button', {name: '采用最新内容'}).click();
    assert.equal(await editor.inputValue(), '保留最新决策');
    assert.deepEqual(memory.preferenceRequests.slice(-2).map(({method}) => method), ['PUT', 'GET']);
    assert.deepEqual(memory.preferenceRequests.at(-2).body, {content: '', revision: 6});
    assert.equal(memory.preferences.revision, 7);
    assert.deepEqual(page.errors, []);
    await page.close();
  }
  {
    const page = await openPage();
    const memory = memoryFixture();
    const entries = memory.entries.get('chat:global');
    const longTopic = '主题'.repeat(24);
    for (let i = 0; i < 5; i++) {
      const topic = i === 0 ? longTopic : '计划' + i;
      entries.push({...entries[1], id: 'plan-' + i, title: topic, content: '📒'.repeat(1100)});
    }
    await page.route('**/api/chat/memory**', memory.handle);
    await page.goto(origin + '/#settings/memory');
    await page.getByText('Main entry', {exact: true}).waitFor();
    await page.getByText('Release', {exact: true}).waitFor();
    await page.evaluate(() => localStorage.setItem('fairy.language', 'zh-CN'));
    await page.reload();
    await page.getByText('主篇', {exact: true}).waitFor();
    await page.getByText('Release', {exact: true}).waitFor();
    await page.getByText(longTopic, {exact: true}).waitFor();
    const view = page.locator('[data-view="settings"]');
    assert.ok(await view.evaluate(node => node.scrollWidth <= node.clientWidth));
    await page.getByRole('button', {name: '编辑主题'}).first().click();
    const editor = page.getByRole('textbox', {name: '主题正文'});
    const save = page.getByRole('button', {name: '保存', exact: true});
    const available = 6000 - entries.slice(1).reduce((sum, item) => sum + Array.from(item.content).length, 0);
    await editor.fill('文'.repeat(available));
    assert.ok(await save.isEnabled());
    await editor.fill('文'.repeat(available + 1));
    assert.ok(await save.isDisabled(), 'All topics count towards the 6,000-character budget.');
    await editor.scrollIntoViewIfNeeded();
    await screenshot(page, 'memory-topics-zh.png');
    await page.getByRole('button', {name: '取消', exact: true}).click();
    page.once('dialog', dialog => void dialog.accept());
    await view.getByRole('button', {name: '删除', exact: true}).last().click();
    await view.getByText(/主题已删除。若不希望这类信息再次写入记忆/).waitFor();
    await view.getByRole('button', {name: '更新记忆偏好'}).click();
    assert.ok(await view.getByRole('textbox', {name: '记忆偏好'}).evaluate(node => node === document.activeElement));
    assert.deepEqual(page.errors, []);
    await page.close();
  }
  {
    const page = await openPage();
    const memory = memoryFixture();
    memory.spaces = memory.spaces.filter(item => item.id !== 'chat:global');
    await page.route('**/api/chat/memory**', memory.handle);
    await page.goto(origin + '/#settings/memory');
    await page.getByText('No memories found.', {exact: true}).waitFor();
    assert.equal(await page.getByRole('button', {name: 'Memory space', exact: true}).innerText(), 'All Ambient assistants',
      'Without chat:global the first manageable scope is selected.');
    assert.deepEqual(memory.requests[1].params, {space: 'ambient:global', q: ''});
    assert.deepEqual(page.errors, []);
    await page.close();
  }
  {
    const page = await openPage();
    const memory = memoryFixture();
    memory.spaces = [{id: 'ambient:global', label: 'Ambient'}];
    memory.entries.set('ambient:global', [
      {id: 'a1', title: 'main', content: 'Prefers mornings', updatedAt: '2026-12-01T12:00:00+00:00'},
      {id: 'a2', title: '近期时间线', content: 'Travel plans', updatedAt: '2026-12-01T12:00:00+00:00'},
    ]);
    await page.route('**/api/chat/memory**', memory.handle);
    await page.goto(origin + '/#settings/memory');
    const rows = page.locator('.memory-panel .setting-row');
    const main = rows.filter({hasText: 'Main entry'});
    const other = rows.filter({hasText: '近期时间线'});
    await main.getByText('Prefers mornings').waitFor();
    assert.ok(await other.getByRole('button', {name: 'Edit topic'}).isEnabled(), 'Only Code timelines are read-only.');
    const remove = main.getByRole('button', {name: 'Delete'});
    page.once('dialog', dialog => void dialog.accept());
    await remove.click();
    await main.getByText('No content yet.').waitFor();
    assert.ok(await remove.isDisabled());
    assert.deepEqual(memory.requests.at(-2).body, {space: 'ambient:global', id: 'a1', action: 'forget'});
    await page.getByText(/Main entry cleared.*memory preferences/).waitFor();
    await page.getByRole('button', {name: 'Update memory preferences'}).waitFor();
    await other.getByText('Travel plans').waitFor();
    await screenshot(page, 'memory-main-cleared.png');
    await main.getByRole('button', {name: 'Edit topic'}).click();
    const editor = main.getByRole('textbox', {name: 'Topic text'});
    assert.equal(await editor.inputValue(), '');
    await editor.fill('Prefers afternoons');
    await main.getByRole('button', {name: 'Save'}).click();
    await main.getByText('Prefers afternoons').waitFor();
    assert.deepEqual(memory.requests.at(-2).body, {space: 'ambient:global', id: 'a1', action: 'save', content: 'Prefers afternoons'});
    assert.deepEqual(page.errors, []);
    await page.close();
  }
  {
    const page = await openPage();
    const memory = memoryFixture();
    memory.spaces = [{id: 'chat:unit:research', label: 'Research'}];
    await page.route('**/api/chat/memory**', memory.handle);
    await page.goto(origin + '/#settings/memory');
    await page.getByText('Research notes', {exact: true}).waitFor();
    page.once('dialog', dialog => void dialog.accept());
    memory.failure = {match: ({method, params}) => method === 'GET' && params.get('space') === null, status: 503, json: {error: 'spaces refresh offline'}};
    await page.locator('.memory-panel .setting-row').getByRole('button', {name: 'Delete', exact: true}).click();
    const spacesAlert = page.getByRole('alert');
    await spacesAlert.waitFor();
    assert.match(await spacesAlert.innerText(), /Could not load memory spaces\./);
    assert.match(await spacesAlert.innerText(), /spaces refresh offline/);
    assert.equal(await page.locator('.memory-panel .setting-row').count(), 0, 'A deleted last memory is not shown again when the space refresh fails.');
    await page.getByRole('button', {name: 'Update memory preferences'}).click();
    assert.ok(await page.getByRole('textbox', {name: 'Memory preferences'}).evaluate(node => node === document.activeElement));
    assert.equal(memory.failure, null);
    const beforeRetry = memory.requests.length;
    await page.getByRole('button', {name: 'Retry', exact: true}).click();
    await page.getByText('No memories found.', {exact: true}).waitFor();
    assert.deepEqual(memory.requests.slice(beforeRetry).map(request => [request.method, request.params]), [
      ['GET', {}],
      ['GET', {space: 'chat:unit:research', q: ''}],
    ]);
    assert.deepEqual(page.errors, []);
    await page.close();
  }
  for (const [colorScheme, width] of [['light', 375], ['dark', 375], ['light', 1100]]) {
    const page = await openPage({colorScheme, width});
    const memory = memoryFixture();
    await page.route('**/api/chat/memory**', memory.handle);
    await page.goto(origin + '/#settings/memory');
    const danger = page.locator('button.setting-button.danger').first();
    await danger.waitFor();
    const colors = await danger.evaluate(element => {
      const card = element.closest('.setting-card');
      return {color: getComputedStyle(element).color, background: getComputedStyle(card).backgroundColor};
    });
    const ratio = contrast(colors.color, colors.background);
    assert.ok(ratio >= 4.5, `The danger text contrast is ${ratio.toFixed(2)}:1 in ${colorScheme} at ${width}px.`);
    const metrics = await page.locator('[data-view="settings"]').evaluate(view => ({content: view.scrollWidth, viewport: view.clientWidth}));
    assert.ok(metrics.content <= metrics.viewport, `Memory settings overflow at ${width}px: ${metrics.content} > ${metrics.viewport}`);
    assert.deepEqual(page.errors, []);
    await screenshot(page, `memory-danger-${colorScheme}-${width}.png`);
    await page.close();
  }
  console.log('Port-forward retry, empty and malformed states passed; connector identity and 44px permission target passed; Shared memory preferences, revisions, clearing, Dream memory scopes, main entries, single-response lists, search, edits, deletion, preferences navigation, failure and empty states passed.');
} finally {
  await browser.close();
  await vite.close();
  await new Promise(resolve => http.close(resolve));
  if (!process.env.UI_REGRESSION_WORK_DIR) await rm(scratch, {recursive: true, force: true});
}
