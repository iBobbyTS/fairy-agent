// Opt-in, real Desktop smoke test. No prompt, start, file changes, or upload.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
import {localFairy} from '../services/gateway/direct.mjs';

const id = process.platform === 'darwin' ? 'mac1' : 'pc1';
const file = process.env.FAIRY_BRIDGE_KEY_FILE || join(homedir(),'.dsh-cloudflare','bridge.key');
const bridgeKey = (await readFile(file,'utf8')).trim();
const app = await localFairy(id,{bridgeKey,port:Number(process.env.FAIRY_BRIDGE_PORT || 39391)});
let browser;
const counts = {status:0, list:0, events:0, code:0, sent:0, received:0, cloud:0, external:0};
const failures = new Set();
const sockets = new Set();
let online;
const connected = new Promise(resolve => {online=resolve;});
function check() { if (counts.sent && counts.received) online(); }
function category(url) {
  const path = new URL(url).pathname;
  if (path.startsWith('/devices/')) return 'code';
  return path.split('/').at(-1);
}
let timer;
try {
  browser = await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL || 'chrome'});
  const context = await browser.newContext({locale:'zh-CN',serviceWorkers:'block'});
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (!['http:','https:'].includes(url.protocol)) return route.continue();
    if (![app.portal,app.origin].includes(url.origin)) { counts.external++; return route.abort(); }
    if (url.origin === app.portal && url.pathname.startsWith('/api/devices')) counts.cloud++;
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('response', r => {
    const key = category(r.url());
    // Notifications are intentionally not hosted by the offline test Portal.
    if (r.status() >= 400 && !r.url().startsWith(app.portal+'/api/notifications/')) failures.add(key+':'+r.status());
    if (r.ok() && r.url().startsWith(app.origin+'/') && Object.hasOwn(counts,key)) counts[key]++;
  });
  page.on('websocket', ws => {
    if (!ws.url().startsWith(app.origin.replace('http:', 'ws:')+'/devices/'+id+'/')) { counts.external++; return; }
    sockets.add(ws);
    ws.on('framesent', () => { counts.sent++; check(); });
    ws.on('framereceived', () => { counts.received++; check(); });
  });
  await page.goto(app.link, {waitUntil:'commit'});
  await page.waitForURL(app.portal+'/#code');
  const row = page.locator(`[data-device="${id}"][data-state="ready"]`);
  await row.locator('[data-route=lan]').waitFor();
  await page.locator('#connection-mode').selectOption('lan');
  await row.locator('[data-route=lan]').waitFor();
  if (!counts.list) await page.waitForResponse(r=>r.url()===app.origin+'/api/devices/'+id+'/activity/list' && r.ok());
  await row.click();
  await page.locator('#detail [data-route=lan]').waitFor();
  await Promise.race([connected,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('No bidirectional Code WebSocket')),20000);})]);
  assert.equal(await page.locator('#frame').getAttribute('src'),app.origin+'/devices/'+id+'/');
  assert.ok(counts.list && counts.status && counts.code && counts.sent && counts.received);
  assert.equal(counts.cloud,0);
  assert.equal(counts.external,0);
  const refresh = page.waitForResponse(r=>r.url()===app.origin+'/api/devices/'+id+'/status' && r.ok(),{timeout:38000});
  await refresh;
  assert.ok([...sockets].some(ws=>!ws.isClosed()));
  assert.equal(counts.cloud,0);
  assert.equal(counts.external,0);
  assert.deepEqual([...failures],[]);
  console.log('PASS: local Fairy shell → local Code HTTP + WS, including periodic refresh');
} finally {
  clearTimeout(timer);
  console.log(counts, [...failures]);
  await browser?.close();
  app.shell.close(); app.direct.close();
  app.shell.closeAllConnections(); app.direct.closeAllConnections();
}
