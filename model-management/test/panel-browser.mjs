import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAssignments, assignmentRevision } from '../src/assignments.mjs';
import { goProfile } from '../src/providers.mjs';
import { searchOrder } from '../src/search.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const panel = await readFile(process.env.FAIRY_MODEL_SETTINGS_PANEL || new URL('../web/dist/panel.js', import.meta.url));
const origin = 'http://127.0.0.1';
const selection = id => ({ models: [id], defaultModel: id });
const settings = {
  catalog: [{ id: 'live', model: 'live', provider: 'opencode-go', contextWindow: 128_000, memorySupported: true }],
  providers: [{ id: 'opencode-go', name: 'OpenCode Go' }],
  assignments: { chat: selection('missing'), ambient: { models: [], defaultModel: null }, memory: selection('missing') },
  assignmentRevision: 'initial',
  searchProviders: {
    order: ['codex'],
    items: ['codex', 'deepseek'].map(id => ({ id, name: id, available: true, unavailableUntil: null })),
  },
  applied: true,
};
const writes = [];
const home = await mkdtemp(join(tmpdir(), 'model-panel-'));
const store = openAssignments(join(home, 'assignments.json'), { provider: 'opencode-go', piProfiles: { 'opencode-go': goProfile } });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL });
try {
  const page = await browser.newPage({ viewport: { width: 375, height: 750 } });
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => {
    const request = route.request();
    if (request.url() === origin + '/') return route.fulfill({ contentType: 'text/html',
      body: `<main></main><script type="module">import {mountModelSettings} from "/panel.js";
        mountModelSettings(document.querySelector('main'), '/v1/settings');</script>`,
    });
    if (request.url() === origin + '/panel.js') return route.fulfill({ contentType: 'text/javascript', body: panel });
    if (request.url() !== origin + '/v1/settings') return route.abort();
    if (request.method() === 'PATCH') {
      const change = request.postDataJSON();
      writes.push(change);
      if (change.assignments && change.assignmentRevision !== settings.assignmentRevision) {
        return route.fulfill({ status: 409, json: { error: 'Model access changed. Reload settings before editing again.' } });
      }
      if (change.assignments) {
        const catalog = settings.catalog;
        store.update(catalog, change.assignments, change.searchProviders, change.assignmentRevision);
        settings.assignments = store.current(catalog);
        settings.assignmentRevision = assignmentRevision(settings.assignments);
      }
      if (change.searchProviders) settings.searchProviders.order = searchOrder(change.searchProviders.order);
      if (change.retryPublish) settings.applied = true;
    }
    return route.fulfill({ json: settings });
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const rows = page.locator('.search-provider-row .search-provider-name');
  async function save(order) {
    await button('Save search order').click();
    await page.getByText('Search order saved.', { exact: true }).waitFor();
    assert.deepEqual(writes.at(-1), { searchProviders: { order } });
    assert.deepEqual(await rows.allTextContents(), order.filter(id => settings.searchProviders.items.some(item => item.id === id)));
  }
  const valid = structuredClone(settings);
  for (const incomplete of [{ assignmentRevision: undefined }, { assignments: { ...valid.assignments, memory: undefined } },
    { searchProviders: undefined }]) {
    Object.assign(settings, valid, incomplete);
    await page.goto(origin);
    await page.getByText('Could not load model settings.').waitFor();
  }
  assert.deepEqual(writes, []);
  Object.assign(settings, valid);
  await page.goto(origin);
  await button('Add deepseek').waitFor();
  assert.deepEqual(await rows.allTextContents(), ['codex']);
  await button('Remove codex from search order').click();
  settings.assignmentRevision = 'newer';
  settings.assignments.chat = selection('live');
  settings.assignments.ambient = selection('live');
  await save([]);
  await page.getByRole('checkbox', { name: 'Use live in Ambient' }).uncheck();
  settings.assignmentRevision = 'latest';
  await button('Save model access').click();
  await button('Discard changes and reload').waitFor();
  assert.equal(writes.at(-1).assignmentRevision, 'newer');
  assert.equal('searchProviders' in writes.at(-1), false);
  await button('Discard changes and reload').click();
  await page.getByText('No configured providers are in the search order.').waitFor();
  await button('Add deepseek').click();
  await save(['deepseek']);
  await button('Add codex').click();
  await page.locator('.search-provider-row').filter({ hasText: 'codex' }).press('ArrowUp');
  await save(['codex', 'deepseek']);
  settings.searchProviders.items.shift();
  settings.applied = false;
  await page.reload();
  await button('Retry').click();
  await button('Retry').waitFor({ state: 'detached' });
  assert.deepEqual(writes.at(-1), { retryPublish: true });
  await button('Remove deepseek from search order').click();
  await save(['codex']);
  const id = 'openai-codex:gpt-6.3-astra';
  settings.catalog.push({ id, name: 'Astra', model: 'gpt-6.3-astra', provider: 'openai-codex',
    contextWindow: 128_000, memorySupported: true, memoryDefaultEffort: 'high', efforts: [{ id: 'low' }, { id: 'high' }] });
  settings.assignments.memory = { models: [], defaultModel: null };
  // From here the panel writes against the real catalogue and persisted assignment revision.
  store.update(settings.catalog, settings.assignments, undefined, assignmentRevision(store.current(settings.catalog)));
  settings.assignmentRevision = assignmentRevision(store.current(settings.catalog));
  await page.reload();
  const astra = page.getByRole('checkbox', { name: 'Use Astra in Memory' });
  const effort = page.locator('#memory-effort');
  const saveAccess = async expected => {
    await button('Save model access').click();
    await page.getByText('Model access saved.', { exact: true }).waitFor();
    assert.deepEqual(writes.at(-1).assignments.memory, expected);
  };
  await astra.check();
  await saveAccess({ ...selection(id), reasoningEffort: 'high' });
  await effort.click();
  assert.deepEqual(await page.getByRole('option').allTextContents().then(labels => labels.map(label => label.trim())), ['low', 'high']);
  await page.getByRole('option', { name: 'low' }).click();
  await saveAccess({ ...selection(id), reasoningEffort: 'low' });
  await page.reload();
  await page.getByRole('checkbox', { name: 'Use live in Memory' }).check();
  await saveAccess({ models: [id, 'live'], defaultModel: id, reasoningEffort: 'low' });
  await astra.uncheck();
  await effort.waitFor({ state: 'detached' });
  await saveAccess(selection('live'));
  console.log('Panel passed: search order, conflict, retry, Codex, effort-only save, reload and model switch.');
} finally {
  await browser.close();
  await rm(home, { recursive: true, force: true });
}
