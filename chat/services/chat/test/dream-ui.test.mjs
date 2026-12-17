import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import { chatText } from '../src/ui/locale-text.ts';

const chatRoot = fileURLToPath(new URL('..', import.meta.url));

test('the retired per-project memory space labels and field are gone from the chat UI', async () => {
  for (const key of ['memorySpace', 'appliesToNewChatsStartedInThisProject', 'sameSpaceAsOtherConversations', 'dedicatedSpace']) {
    assert.equal(Object.hasOwn(chatText, key), false, `chatText still exposes the retired key ${key}`);
  }
  const dialog = await readFile(join(chatRoot, 'src/ui/OrganizerDialog.svelte'), 'utf8');
  const api = await readFile(join(chatRoot, 'src/ui/api.ts'), 'utf8');
  assert.doesNotMatch(dialog, /memorySpace|memory-space|sameSpaceAsOtherConversations|dedicatedSpace|appliesToNewChatsStartedInThisProject/);
  assert.doesNotMatch(dialog, /Memory Space|记忆空间|Same space as other conversations|Dedicated space|与其他对话共用空间|专用空间|适用于此项目中新建的对话/);
  assert.doesNotMatch(api, /memorySpace/);
});

test('project dialogs neither show nor send a memory space choice', async t => {
  let browser;
  for (const options of [{ channel: 'chrome' }, {}]) {
    try {
      browser = await chromium.launch({ headless: true, ...options });
      break;
    } catch {
      // The repository's browser scripts also prefer the locally installed Chrome channel.
    }
  }
  if (!browser) {
    t.skip('No headless Chrome or Chromium is available to exercise OrganizerDialog.');
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'chat-dream-ui-'));
  t.after(async () => {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  });

  const posix = path => path.replaceAll('\\', '/');
  const harness = join(directory, 'harness.js');
  await writeFile(harness, [
    "import { mount, unmount } from 'svelte';",
    `import OrganizerDialog from ${JSON.stringify(posix(join(chatRoot, 'src/ui/OrganizerDialog.svelte')))};`,
    `import { setLanguage } from ${JSON.stringify(posix(join(chatRoot, 'src/ui/i18n.ts')))};`,
    `import ${JSON.stringify(posix(join(chatRoot, 'src/ui/chat.css')))};`,
    'let app;',
    'window.__mountDialog = props => {',
    '  if (app) { void unmount(app); app = undefined; }',
    '  window.__closed = false; window.__saved = undefined;',
    "  const target = document.getElementById('app');",
    '  target.replaceChildren();',
    '  app = mount(OrganizerDialog, { target, props: { ...props,',
    '    onClose: () => { window.__closed = true; },',
    '    onSaved: async (deletedThreadIds, removedCollectionId) => {',
    '      window.__saved = { deletedThreadIds, removedCollectionId };',
    '    },',
    '  }});',
    '};',
    'window.__setLanguage = setLanguage;',
  ].join('\n'));

  const result = await build({
    root: chatRoot, configFile: false, logLevel: 'error', plugins: [svelte()],
    build: { write: false, minify: false, rollupOptions: { input: harness } },
  });
  const output = [result].flat().flatMap(item => item.output);
  const files = new Map(output.map(item => ['/' + item.fileName, item.type === 'chunk' ? item.code : item.source]));
  const script = output.find(item => item.type === 'chunk').fileName;
  const style = output.find(item => item.type === 'asset' && item.fileName.endsWith('.css'));
  const html = '<!doctype html><html><head><meta charset="utf-8">' +
    (style ? '<link rel="stylesheet" href="/' + style.fileName + '">' : '') +
    '</head><body><div id="app"></div><script type="module" src="/' + script + '"></script></body></html>';

  const requests = [];
  const page = await browser.newPage({ viewport: { width: 900, height: 900 }, locale: 'en-US' });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.route('https://chat-ui.test/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    if (url.pathname.startsWith('/api/chat/')) {
      const body = request.postData();
      requests.push({ method: request.method(), path: url.pathname, body: body ? JSON.parse(body) : undefined });
      return route.fulfill({ json: { ok: true } });
    }
    if (files.has(url.pathname)) {
      return route.fulfill({ status: 200, contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
        body: files.get(url.pathname) });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('https://chat-ui.test/');

  // A new project: the dialog offers only the collection's own fields and posts no legacy memory setting.
  await page.evaluate(() => window.__mountDialog({ action: { type: 'create' }, collections: [], threads: [], base: '/api/chat' }));
  await page.locator('dialog[open]').waitFor();
  const english = await page.locator('dialog').innerText();
  assert.match(english, /New collection/);
  assert.doesNotMatch(english, /memory space|same space|dedicated space|applies to new chats/i);
  assert.equal(await page.getByRole('radio', { name: 'Project' }).isChecked(), true);
  await page.getByLabel('Name', { exact: true }).fill('Research notes');
  await page.getByLabel('Description', { exact: true }).fill('Preferences');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.waitForFunction(() => window.__closed === true && window.__saved !== undefined);
  assert.deepEqual(requests, [{ method: 'POST', path: '/api/chat/collections',
    body: { kind: 'project', name: 'Research notes', description: 'Preferences' } }]);

  // An existing project may still carry the retired field from an older store: it is ignored, not written back.
  requests.length = 0;
  await page.evaluate(() => window.__setLanguage('zh-CN'));
  await page.evaluate(() => window.__mountDialog({
    action: { type: 'manage', collection: { id: 'project-123', kind: 'project', name: '研究', description: '说明', memorySpace: 'dedicated' } },
    collections: [{ id: 'project-123', kind: 'project', name: '研究', description: '说明' }], threads: [], base: '/api/chat',
  }));
  await page.locator('dialog[open]').waitFor();
  const chinese = await page.locator('dialog').innerText();
  assert.match(chinese, /管理项目/);
  assert.doesNotMatch(chinese, /记忆空间|共用空间|专用空间|适用于此项目中新建的对话/);
  await page.getByLabel('名称', { exact: true }).fill('新研究');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.waitForFunction(() => window.__closed === true && window.__saved !== undefined);
  assert.deepEqual(requests, [{ method: 'PATCH', path: '/api/chat/collections/project-123',
    body: { name: '新研究', description: '说明' } }]);
  assert.deepEqual(pageErrors, []);
});
