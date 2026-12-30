// Isolated HTTPS Portal + real private listeners. Only Access and the NAS upstreams are fixtures.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {generateKeyPairSync, X509Certificate, createHash} from 'node:crypto';
import {once} from 'node:events';
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
import worker from '../services/gateway/src/index.ts';
import {listener} from '../services/gateway/direct-server.mjs';
import {nasServer} from '../services/gateway/nas-server.mjs';

const pem = execFileSync('openssl',['req','-config','-','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
  '-nodes','-subj','/CN=*.fairy.test','-days','1','-addext','subjectAltName=DNS:*.fairy.test','-keyout','-','-out','-'],
  {encoding:'utf8',input:'[req]\ndistinguished_name=dn\n[dn]\n',stdio:'pipe'});
const tls = {key:pem, cert:pem.slice(pem.indexOf('-----BEGIN CERTIFICATE'))};
const pin = createHash('sha256').update(new X509Certificate(tls.cert).publicKey.export({type:'spki',format:'der'})).digest('base64');
const signing = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const encryption = generateKeyPairSync('rsa',{modulusLength:2048});
const jwk = key => key.export({format:'jwk'});
const portal = 'https://portal.fairy.test';
const assertion = 'fixture.access.assertion';
const calls = [], tickets = [], hosts = [], servers = [];
const env = {APP_HOST:'portal.fairy.test',FAIRY_DIRECT_ACCESS_AUD:'test',
  FAIRY_DIRECT_SIGNING_JWK:JSON.stringify(jwk(signing.privateKey)),FAIRY_NAS_ENCRYPTION_JWK:JSON.stringify(jwk(encryption.publicKey)),
  FAIRY_DIRECT_ORIGINS:JSON.stringify({'nas:lan':'https://lan.fairy.test','nas:vpn':'https://vpn.fairy.test'}),
  NAS_CHAT:{fetch:async()=>Response.json({route:'cloud'})}};
const ctx = {access:{aud:'test',getIdentity:async()=>({user_uuid:'test-user'})}};
const shell = listener(portal,tls,async (request,url) => {
  if (url.pathname === '/api/direct/ticket') {
    request.headers.set('cf-access-jwt-assertion',assertion);
    const response = await worker.fetch(request,env,ctx);
    const {ticket} = await response.clone().json();
    const claims = JSON.parse(Buffer.from(ticket.split('.')[0],'base64url'));
    tickets.push(claims.target);
    assert(!JSON.stringify(claims).includes(assertion));
    return response;
  }
  return worker.fetch(request,env,ctx);
});
async function listen(server,name) {
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  servers.push(server);
  hosts.push('MAP '+name+'.fairy.test 127.0.0.1:'+server.address().port);
}
let browser;
try {
  await listen(shell,'portal');
  for (const route of ['lan','vpn']) {
    const upstream = {async fetch(url,init) {
      const headers = Object.fromEntries(init.headers);
      const body = init.body && await new Response(init.body).text();
      calls.push({route,path:url.pathname,headers,body});
      if (url.pathname.endsWith('/events')) return new Response('data: ready\n\n',{headers:{'content-type':'text/event-stream'}});
      return Response.json({route},{status:url.search === '?denied' ? 403 : 200});
    }};
    await listen(await nasServer({origin:'https://'+route+'.fairy.test',portal,tls,route,
      publicKey:jwk(signing.publicKey),decryptionKey:jwk(encryption.privateKey),interopToken:'interop',modelToken:'model',
      bindings:{NAS_CHAT:upstream,NAS_MODELS:upstream,NAS_AMBIENT:upstream,NAS_CONNECTOR:upstream},
    }),route);
  }
  browser = await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL || 'chrome',
    args:['--no-proxy-server','--host-resolver-rules='+hosts.join(', '),'--ignore-certificate-errors-spki-list='+pin]});
  const page = await browser.newPage({locale:'zh-CN'});
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => console.error(error.message));
  await page.goto(portal+'/#settings');
  const mode = page.locator('#settings-connection-mode');
  await mode.waitFor();
  assert.equal(await page.evaluate(()=>navigator.serviceWorker.controller !== null),true);
  assert.equal(await page.evaluate(async()=> (await fetch('https://lan.fairy.test/api/chat/models',{credentials:'include'})).status),401);
  const denied = await worker.fetch(new Request(portal+'/api/direct/ticket',{method:'POST',
    headers:{origin:portal,'content-type':'application/json'},body:JSON.stringify({target:'nas:lan',nonce:'x'.repeat(43)})}),env,ctx);
  assert.equal(denied.status,403); // No Access assertion, even though the identity fixture is present.
  const get = path => page.evaluate(async path => (await (await fetch(path)).json()).route, path);
  assert.deepEqual(await Promise.all(['/api/chat/models','/api/ambient/models','/api/connectors/accounts','/api/platform/models'].map(get)),Array(4).fill('lan'));
  assert.deepEqual(tickets,['nas:lan']);
  await page.locator('[data-view=settings] [data-nas-route=lan]').waitFor();
  assert.equal(await page.evaluate(async()=> (await fetch('/api/ambient/internal')).status),404);
  assert.equal(await page.evaluate(async()=> (await fetch('/api/notifications/key')).status),503);
  assert.equal(calls.length,4);
  assert.equal(calls.find(x=>x.path==='/api/chat/models').headers['cf-access-jwt-assertion'],assertion);
  assert.equal(calls.find(x=>x.path==='/v1/settings').headers.authorization,'Bearer model');
  assert.equal(calls.find(x=>x.path==='/api/ambient/models').headers.authorization,'Bearer interop');
  assert.equal(calls.find(x=>x.path==='/api/connectors/accounts').headers.authorization,'Bearer interop');
  assert(calls.every(x=>!x.headers.cookie));
  assert.equal(await page.evaluate(async()=>{
    const response = await fetch('/api/chat/models?denied',{method:'POST',body:'once'});
    return response.status;
  }),403);
  assert.equal(calls.filter(x=>x.body==='once').length,1);
  assert.equal(await page.evaluate(()=>new Promise(resolve=>{
    const xhr = new XMLHttpRequest();
    xhr.open('PUT','/api/chat/resources/uploads/abc/parts/0');
    xhr.setRequestHeader('x-chat-part-sha256','digest');
    xhr.onload=()=>resolve(xhr.status); xhr.onerror=()=>resolve(0); xhr.send(new Blob(['chunk']));
  })),200);
  assert.equal(calls.at(-1).body,'chunk');
  assert.equal(calls.at(-1).headers['x-chat-part-sha256'],'digest');
  assert.equal(calls.at(-1).headers['content-length'],'5');
  assert.equal(await page.evaluate(()=>new Promise(resolve=>{
    const stream = new EventSource('/api/chat/thread/events');
    stream.onmessage=e=>{stream.close();resolve(e.data);};stream.onerror=()=>{stream.close();resolve('error');};
  })),'ready');
  await mode.selectOption('vpn');
  assert.equal(await page.locator('#connection-mode').inputValue(),'vpn');
  assert.equal(await get('/api/chat/models'),'vpn');
  await mode.selectOption('cloud');
  assert.equal(await get('/api/chat/models'),'cloud');
  assert.deepEqual(tickets,['nas:lan','nas:vpn']);
  servers[1].close(); servers[1].closeAllConnections();
  await mode.selectOption('auto');
  assert.equal(await get('/api/chat/models'),'vpn');
  servers[2].close(); servers[2].closeAllConnections();
  await mode.selectOption('lan');
  await assert.rejects(get('/api/chat/models'),/Failed to fetch/);
  await mode.selectOption('auto');
  assert.equal(await get('/api/chat/models'),'cloud');
  console.log('NAS: HTTPS, encrypted Access, 4 APIs, POST, XHR upload, EventSource, manual modes and LAN → VPN → cloud passed');
} finally {
  await browser?.close();
  for (const server of servers) if (server.listening) {server.close(); server.closeAllConnections();}
}
