import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium, webkit } from 'playwright';
import { build } from 'vite';
import { createSandboxServer } from '../runtime/html-sandbox.mjs';

async function buildPage() {
  // Update the same component in place: remounting would hide stale frames on answer changes.
  const entry = fileURLToPath(new URL('./answer.svelte.js', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'error',
    plugins: [{
      name: 'test-answer',
      resolveId(id) { if (id === entry) return id; },
      load(id) {
        if (id === entry) return `
          import { mount, tick } from 'svelte';
          import AssistantContent from '../src/ui/AssistantContent.svelte';
          const props = $state({ text: '', streaming: false, apiBase: '/api/chat', onFollowup: () => {} });
          mount(AssistantContent, { target: document.body, props });
          window.answer = (next) => { Object.assign(props, next); return tick(); };
        `;
      },
    }, svelte({ prebundleSvelteLibraries: false })],
    esbuild: { jsx: 'automatic' },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      write: false, minify: false, copyPublicDir: false,
      lib: { entry, formats: ['es'], fileName: () => 'answer.js', cssFileName: 'answer' },
    },
  });
  return new Map([result].flat().flatMap(r => r.output).map(item => ['/' + item.fileName,
    item.type === 'chunk' ? item.code : item.source]));
}

async function listen(t, server, host) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());
  return `http://${host}:${server.address().port}`;
}

async function serve(t, files) {
  let origin;
  const requests = [];
  const server = createServer((req, res) => {
    const path = req.url;
    requests.push(`${req.method} ${path}`);
    if (path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><link rel="stylesheet" href="/answer.css"><body><script type="module" src="/answer.js"></script>');
    } else if (req.method === 'GET' && path === '/api/chat/html-sandbox') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ origin }));
    } else if (files.has(path)) {
      res.writeHead(200, { 'Content-Type': path.endsWith('.css') ? 'text/css' : 'text/javascript' });
      res.end(files.get(path));
    } else {
      res.writeHead(404).end();
    }
  });
  const parent = await listen(t, server, 'localhost');
  origin = await listen(t, createSandboxServer(parent), '127.0.0.1');
  return { parent, origin, requests };
}

function demo(parent) {
  return `<!doctype html>
<style>button { color: rgb(12, 34, 56) }</style>
<button>Start</button><canvas width="2" height="2"></canvas>
<script>
  const state = document.body.dataset;
  const button = document.querySelector('button');
  const paint = document.querySelector('canvas').getContext('2d');
  paint.fillStyle = '#00ff00';
  paint.fillRect(0, 0, 1, 1);
  try { void parent.document; } catch (e) { state.parent = e.name; }
  try { void top.document; } catch (e) { state.top = e.name; }
  try { void localStorage; } catch (e) { state.local = e.name; }
  try { void sessionStorage; } catch (e) { state.session = e.name; }
  document.addEventListener('securitypolicyviolation', e => {
    if (e.disposition === 'enforce') state.csp = e.effectiveDirective;
  });
  fetch('${parent}/demo-data', { mode: 'no-cors', credentials: 'omit' })
    .catch(() => { state.fetch = 'blocked'; });
  button.onclick = async event => {
    if (!event.isTrusted) return;
    const audio = new AudioContext();
    const gain = audio.createGain();
    gain.gain.value = 0;
    const tone = audio.createOscillator();
    tone.connect(gain).connect(audio.destination);
    tone.start();
    await audio.resume();
    state.audio = audio.state;
    tone.stop();
    await audio.close();
    button.textContent = audio.state;
  };
</script>`;
}

async function exercise(t, browser, files) {
  t.after(() => browser.close());
  const { parent, origin, requests } = await serve(t, files);
  const page = await browser.newPage({ acceptDownloads: false });
  page.setDefaultTimeout(10_000);
  const unexpected = [];
  page.on('pageerror', error => unexpected.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === parent || url.origin === origin) return route.continue();
    unexpected.push(url.href);
    return route.abort();
  });
  let attached = 0;
  page.on('frameattached', () => attached++);
  await page.goto(parent);
  const answer = (text, streaming = false) => page.evaluate(props => window.answer(props), { text, streaming });
  const source = demo(parent);
  const fenced = ['```fairy-app-v1', source, '```'].join('\n');
  const card = page.locator('.ac-html-app');
  const run = card.locator('[data-app-run]');
  const frame = card.locator('iframe');
  const runner = frame.contentFrame();
  const inner = runner.locator('iframe');
  const app = inner.contentFrame();
  const start = app.getByRole('button', { name: 'Start' });

  await answer(fenced.replace('fairy-app-v1', 'html'));
  assert.equal(await card.count(), 0);
  await page.evaluate(text => window.answer({ text, partial: true }), fenced);
  assert.equal(await card.count(), 0);
  await page.evaluate(() => window.answer({ partial: false }));
  await answer(fenced.slice(0, -3));
  assert.equal(await card.count(), 0);
  await answer(fenced, true);
  assert.equal(await card.locator('[data-app-run]:enabled').count(), 0);
  assert.equal(await page.locator('iframe').count(), 0);
  await answer(fenced);
  assert.equal(await card.locator('pre').textContent(), source);
  assert.equal(await page.locator('iframe').count(), 0);
  assert.equal(await page.locator('canvas').count(), 0);
  assert.equal(attached, 0);
  await answer(['```fairy-app-v1', '大'.repeat(45000), '```'].join('\n'));
  assert.equal(await run.isDisabled(), true);
  await answer(fenced);
  await page.route('**/api/chat/html-sandbox', route => route.fulfill({ json: { origin: parent } }), { times: 1 });
  await run.click();
  await card.getByRole('status').filter({ hasText: /independent|独立/ }).waitFor();
  assert.equal(attached, 0);

  await run.click();
  await start.waitFor();
  assert.ok(requests.includes('GET /api/chat/html-sandbox'));
  assert.equal(new URL(await frame.getAttribute('src')).origin, origin);
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await inner.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await start.evaluate(el => getComputedStyle(el).color), 'rgb(12, 34, 56)');
  assert.deepEqual(await app.locator('canvas').evaluate(el =>
    [...el.getContext('2d').getImageData(0, 0, 1, 1).data]), [0, 255, 0, 255]);
  const body = app.locator('body');
  for (const key of ['parent', 'top', 'local', 'session']) {
    assert.equal(await body.getAttribute(`data-${key}`), 'SecurityError', key);
  }
  // Require a policy violation, not merely a fetch failure (e.g. CORS or a missing server).
  await app.locator('body[data-csp="connect-src"][data-fetch="blocked"]').waitFor({ state: 'attached' });
  await start.click();
  await app.getByRole('button', { name: 'closed' }).waitFor();
  assert.equal(await body.getAttribute('data-audio'), 'running');

  await card.locator('[data-app-restart]').click();
  await start.waitFor();
  assert.equal(await body.getAttribute('data-audio'), null);
  await card.locator('[data-app-stop]').click();
  await run.waitFor();
  assert.equal(await page.locator('iframe').count(), 0);

  await run.click();
  await start.waitFor();
  const beforeChange = attached;
  await answer(fenced.replace('Start', 'Again'));
  await run.waitFor();
  assert.equal(await card.locator('pre').textContent(), source.replace('Start', 'Again'));
  assert.equal(await page.locator('iframe').count(), 0);
  assert.equal(attached, beforeChange);
  assert.equal(requests.includes('GET /demo-data'), false);
  assert.deepEqual(unexpected, []);
}

test('HTML apps require an explicit run and reset across answer changes', async t => {
  const files = await buildPage();
  for (const engine of [chromium, webkit]) {
    await t.test(engine.name(), async t => {
      let browser;
      for (const options of engine === chromium ? [{ channel: 'chrome' }, {}] : [{}]) {
        try {
          browser = await engine.launch({ headless: true, ...options });
          break;
        } catch (error) {
          if (!/not found|doesn't exist/.test(error.message)) throw error;
        }
      }
      if (!browser) return t.skip(`No local ${engine.name()} browser installed.`);
      await exercise(t, browser, files);
    });
  }
});
