import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const base = 'http://127.0.0.1:18781';
const scratch = process.env.CHAT_BROWSER_WORK_DIR || join(process.cwd(), '.agent-work', 'tmp', 'browser-smoke');
await mkdir(scratch, { recursive: true });
const directory = await mkdtemp(join(scratch, 'profile-'));
const text = 'Write a 260-word Markdown story about a triceratops visiting a lighthouse. Start with the heading ## Lighthouse Visit. Include a fenced JavaScript code block with const lamp = "on";. Do not use tools.';
const open = () => chromium.launchPersistentContext(directory, {
  headless: true,
  ...(process.env.CHAT_CHROME_PATH ? { executablePath: process.env.CHAT_CHROME_PATH } : {}),
  viewport: { width: 1150, height: 760 },
});

let browser;
try {
  browser = await open();
  let page = browser.pages()[0];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  await page.getByRole('heading', { name: 'What can I help with?' }).waitFor();
  const initialThreads = (await (await fetch(base + '/api/chat/threads')).json()).length;
  await page.getByRole('button', { name: 'New chat' }).click();
  const composer = page.getByRole('textbox', { name: 'Message', exact: true });
  assert.equal(await page.getByRole('group', { name: 'Prompt suggestions' }).count(), 0);
  assert.equal((await (await fetch(base + '/api/chat/threads')).json()).length, initialThreads);
  await page.getByRole('button', { name: 'Model and thinking depth' }).click();
  const modelControl = page.getByRole('button', { name: 'Model', exact: true });
  await modelControl.click();
  const modelOption = page.getByRole('listbox', { name: 'Model', exact: true }).getByRole('option').first();
  for (const control of [modelControl, modelOption]) {
    const [left, right] = await control.evaluate(element => {
      const { paddingLeft, paddingRight } = getComputedStyle(element);
      return [parseFloat(paddingLeft), parseFloat(paddingRight)];
    });
    assert.ok(left > 0 && right > 0, 'Dropdown labels must have horizontal padding.');
  }
  await modelControl.press('Escape');
  await modelOption.waitFor({ state: 'hidden' });
  await modelControl.press('Escape');
  await composer.fill('Line one');
  await composer.press('Shift+Enter');
  await composer.press('L');
  assert.match(await composer.inputValue(), /one\nL$/);
  await composer.fill(text);
  const submittedWhileComposing = await composer.evaluate(el => !el.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', isComposing: true, bubbles: true, cancelable: true,
  })));
  assert.equal(submittedWhileComposing, false);
  if (process.env.CHAT_SCREENSHOT_DIR) {
    await composer.fill('');
    await page.screenshot({ path: join(process.env.CHAT_SCREENSHOT_DIR, 'chat-welcome.png') });
    await composer.fill(text);
  }
  const created = page.waitForResponse(response => response.url() === base + '/api/chat/threads' &&
    response.request().method() === 'POST' && response.status() === 201);
  await composer.press('Enter');
  const newThread = await (await created).json();
  await page.waitForFunction(threadId => JSON.parse(localStorage.getItem('agent-chat:/api/chat'))?.threadId === threadId, newThread.id);
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor({ timeout: 20000 });
  const selected = await page.evaluate(() => JSON.parse(localStorage.getItem('agent-chat:/api/chat')));
  const path = `/api/chat/threads/${selected.threadId}/branches/${selected.branchId}`;
  assert.deepEqual(errors, []);
  await browser.close();
  browser = undefined;

  const offline = await (await fetch(base + path)).json();
  assert.equal(offline.busy, true, 'The Fairy turn must still be active after the browser exits.');
  const deadline = Date.now() + 90000;
  let settled;
  do {
    settled = await (await fetch(base + path)).json();
    if (!settled.busy) break;
    await delay(200);
  } while (Date.now() < deadline);
  const messages = settled.rows.filter(row => row.role === 'assistant');
  assert.equal(settled.outcome, 'completed');
  assert.equal(settled.draft, null);
  assert.equal(messages.length, 1);

  browser = await open();
  page = browser.pages()[0];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  const prose = page.locator('.ac-assistant .ac-prose');
  await prose.waitFor();
  const rendered = await prose.innerText();
  assert.match(rendered, /Lighthouse Visit/i);
  await page.reload();
  await prose.waitFor();
  assert.equal(await prose.innerText(), rendered);
  assert.equal(await page.locator('.ac-assistant').count(), 1);
  await browser.grantPermissions(['clipboard-read', 'clipboard-write']);
  const code = page.locator('.ac-code-block').first();
  assert.match(await code.locator('code').innerText(), /const lamp/);
  await code.getByRole('button', { name: 'Copy code' }).click();
  await code.getByRole('button', { name: 'Copied' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await code.locator('code').innerText());
  console.log('Markdown code block rendered from a real model reply and copied to the clipboard.');
  console.log('Browser closed during a streamed turn. A fresh browser and reload each restored one answer.');

  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(
    'Call ask_user_question exactly once with id colour and question "Which colour?" and choices Green and Blue. Reply briefly after my answer.',
  );
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('Which colour?', { exact: true }).waitFor({ timeout: 90000 });
  assert.equal(await page.getByRole('button', { name: 'Allow once' }).count(), 0);
  await page.getByLabel(/^(Green|Blue)$/).first().check();
  await page.getByRole('button', { name: 'Send reply' }).click();
  await page.getByText('Ask a question', { exact: true }).waitFor({ state: 'attached', timeout: 90000 });
  await page.locator('.ac-assistant').last().getByRole('button', { name: 'Retry' }).waitFor({ timeout: 90000 });
  assert.equal(await page.locator('.ac-assistant').last().getByRole('button', { name: 'Fork' }).count(), 1);
  assert.equal(await page.locator('.ac-user').last().getByRole('button', { name: 'Edit' }).count(), 1);
  if (process.env.CHAT_SCREENSHOT_DIR) {
    await page.screenshot({ path: join(process.env.CHAT_SCREENSHOT_DIR, 'chat-desktop.png') });
  }
  await page.setViewportSize({ width: 390, height: 820 });
  await page.getByRole('button', { name: 'Show history' }).click();
  const history = page.getByRole('dialog', { name: 'Chat history' });
  await history.waitFor();
  const filter = history.getByRole('searchbox', { name: 'Filter chats by title' });
  await filter.fill('unmatched-acceptance-q4z2');
  await history.getByText('No matching chats.').waitFor();
  await filter.fill('');
  await filter.press('Escape');
  await history.waitFor({ state: 'detached' });
  assert.ok(await page.getByRole('button', { name: 'Show history' }).evaluate(el => document.activeElement === el));
  assert.ok(await page.locator('.ac').evaluate(root => root.scrollWidth === root.clientWidth));
  if (process.env.CHAT_SCREENSHOT_DIR) {
    await page.getByText('Ask a question · completed', { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(process.env.CHAT_SCREENSHOT_DIR, 'chat-mobile.png') });
  }
  console.log('Question form submitted a choice and the settled tool turn exposed Edit, Retry and Fork. Mobile content fit the viewport.');

  await page.route(base + '/embed-probe', route => route.fulfill({
    contentType: 'text/html',
    body: '<link rel="stylesheet" href="/chat.css"><div id="host" style="height:600px"></div>' +
      '<script type="module">import { mount } from "/chat.js"; mount(document.querySelector("#host"), { apiBase: "/api/chat" });</script>',
  }));
  await page.goto(base + '/embed-probe');
  await page.locator('#host .ac-assistant .ac-prose').first().waitFor();
  assert.equal(await page.locator('#host .ac-assistant .ac-prose').first().innerText(), rendered);
  assert.deepEqual(errors, []);
  console.log('Embeddable mount restored the same thread using the Docker API.');
} finally {
  await browser?.close();
  await rm(directory, { recursive: true, force: true });
}
