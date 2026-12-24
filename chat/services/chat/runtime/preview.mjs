// Runs only inside the networkless preview worker. No Chat storage, cookies or host APIs.
import { createServer } from 'node:http';
import { chmodSync, unlinkSync } from 'node:fs';
import { chromium } from 'playwright-core';

const socket = '/run/chat-preview/preview.sock';
const origin = 'https://preview.invalid';
const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/openui/renderer.css>';
const types = { js: 'text/javascript', css: 'text/css', woff2: 'font/woff2', woff: 'font/woff' };

async function preview(program, signal) {
  // Discard the entire browser between programs. No persistent profile or shared page.
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-headless-shell', timeout: 5000 });
  const close = () => { void browser.close().catch(() => {}); };
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 }, acceptDownloads: false, serviceWorkers: 'block',
    });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html, headers: {
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src data: blob:; base-uri 'none'; form-action 'none'",
      } });
      const asset = /^\/openui\/([a-zA-Z0-9_-][a-zA-Z0-9._-]*\.(js|css|woff2?))$/.exec(url.pathname);
      if (!asset) return route.abort();
      return route.fulfill({ path: '/app/openui/' + asset[1], contentType: types[asset[2]] }).catch(() => route.abort());
    });
    await page.goto(origin, { timeout: 5000 });
    let failed = false;
    page.on('pageerror', () => { failed = true; });
    const result = await page.evaluate(async source => {
      const { previewOpenUi } = await import('/openui/renderer.js');
      return previewOpenUi(source);
    }, program);
    if (failed) result.issues.push('Uncaught error while rendering or interacting.');
    return result;
  } finally {
    signal.removeEventListener('abort', close);
    await browser.close();
  }
}

let busy = false;
const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
  const fail = status => res.writeHead(status).end();
  if (req.method !== 'POST' || req.url !== '/preview') return fail(404);
  const bytes = Number(req.headers['content-length']);
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > 48 * 1024) return fail(413);
  if (busy) return fail(503);
  busy = true;
  const cancel = new AbortController();
  res.on('close', () => cancel.abort());
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const result = await preview(Buffer.concat(chunks).toString('utf8'),
      AbortSignal.any([cancel.signal, AbortSignal.timeout(15000)]));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  } catch {
    if (!res.destroyed) fail(500);
  } finally { busy = false; }
});
try { unlinkSync(socket); } catch (error) { if (error.code !== 'ENOENT') throw error; }
server.listen(socket, () => chmodSync(socket, 0o600));
