import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
// Build the real standalone composer including the two buttons to the left of the trigger.
const result = await build({root, configFile: join(root, 'vite.config.ts'), build: {write: false}});
const files = new Map([result].flat().flatMap(({output}) => output.map(file =>
  ['/' + file.fileName, file.type === 'chunk' ? file.code : file.source])));
files.set('/', await readFile(join(root, 'src/ui/index.html')));
files.set('/standalone.js', await readFile(join(root, 'src/ui/standalone.js')));
const catalog = {defaultModel: 'flash', models: [{id: 'flash', name: 'DeepSeek Flash', defaultEffort: 'high',
  efforts: [{id: 'low', name: 'Low'}, {id: 'medium', name: 'Medium'}, {id: 'high', name: 'High'}]}]};
const origin = 'https://chat.test';
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHANNEL ? {channel: process.env.PLAYWRIGHT_CHANNEL} : {channel: 'chrome'}),
});

try {
  for (const width of [320, 360, 375]) {
    const page = await browser.newPage({viewport: {width, height: 740}, locale: 'en-US'});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const path = url.pathname;
      if (path === '/api/chat/models') return route.fulfill({json: catalog});
      if (path === '/api/chat/collections') return route.fulfill({json: []});
      if (path === '/api/chat/threads') return route.fulfill({json: {items: [], next: null, searchRevision: 1}});
      if (!files.has(path)) return route.fulfill({status: 404});
      const contentType = path === '/' ? 'text/html' : path.endsWith('.css') ? 'text/css' : 'text/javascript';
      return route.fulfill({body: files.get(path), contentType});
    });
    await page.goto(origin + '/');
    const trigger = page.locator('.ac-model-trigger');
    await trigger.waitFor();
    await trigger.click();
    const panel = page.locator('.ac-options');
    await panel.waitFor();
    const geometry = await page.evaluate(() => {
      const panel = document.querySelector('.ac-options').getBoundingClientRect();
      const trigger = document.querySelector('.ac-model-trigger').getBoundingClientRect();
      const slider = document.querySelector('.ac-effort-slider input').getBoundingClientRect();
      return {panel: {left: panel.left, right: panel.right}, trigger: {left: trigger.left}, slider: {left: slider.left, right: slider.right},
        viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth};
    });
    assert.ok(geometry.panel.left >= 0 && geometry.panel.right <= geometry.viewport + 0.5,
      `The model menu must stay inside the ${width}px viewport: ${JSON.stringify(geometry.panel)}`);
    assert.ok(geometry.slider.left >= 0 && geometry.slider.right <= geometry.viewport + 0.5,
      `The thinking-depth slider must stay inside the ${width}px viewport: ${JSON.stringify(geometry.slider)}`);
    assert.ok(geometry.scrollWidth <= geometry.viewport, 'The page must not scroll horizontally.');
    if (width === 375) {
      assert.ok(Math.abs(geometry.panel.left - geometry.trigger.left) <= 1,
        'The trigger-anchored menu must stay unchanged at 375px.');
    }
    const slider = page.locator('.ac-effort-slider input');
    const box = await slider.boundingBox();
    await slider.click({position: {x: 3, y: box.height / 2}});
    assert.equal(await slider.inputValue(), '0', 'The first thinking depth must be selectable.');
    await slider.click({position: {x: box.width - 3, y: box.height / 2}});
    assert.equal(await slider.inputValue(), '2', 'The last thinking depth must be selectable.');
    assert.deepEqual(errors, []);
    await page.keyboard.press('Escape');
    await panel.waitFor({state: 'detached'});
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('ac-model-trigger')), true,
      'Escape must return focus to the model trigger.');
    if (process.env.CHAT_UI_SCREENSHOT_DIR) {
      await trigger.click();
      await panel.waitFor();
      await page.screenshot({path: join(process.env.CHAT_UI_SCREENSHOT_DIR, `model-menu-${width}.png`)});
    }
    await page.close();
  }
  console.log('Model menu stayed in view at 320, 360 and 375px; both slider ends and Escape focus passed.');
} finally {
  await browser.close();
}
