import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import http from 'node:http';
import https from 'node:https';
import worker from '../services/gateway/src/index.ts';
import {issueTicket, ticketVerifier} from '../services/gateway/src/direct.ts';
import {directServer} from '../services/gateway/direct-server.mjs';

const portal = 'https://fairy.example.test';
const direct = 'https://pc1.direct.example.test';
const keys = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const publicKey = keys.publicKey.export({format:'jwk'});
const ctx = {access:{aud:'fairy',getIdentity:async()=>({user_uuid:'operator'})}};
let tunnel = 0;
const env = {
  APP_HOST:'fairy.example.test', DSH_DEVICE_HOST:'code.example.test', DSH_FORWARD_HOST:'forward.example.test',
  PC1:{fetch(){tunnel++; throw Error('unexpected VPC request');}}, BRIDGE_KEY_PC1:'private-bridge',
  FAIRY_DIRECT_ORIGINS:JSON.stringify({'code:pc1:lan':direct}), FAIRY_DIRECT_ACCESS_AUD:'fairy',
  FAIRY_DIRECT_SIGNING_JWK:JSON.stringify(keys.privateKey.export({format:'jwk'})),
};
function sign(nonce,context=ctx,target='code:pc1:lan',origin=portal) {
  return worker.fetch(new Request(portal+'/api/direct/ticket',{method:'POST',
    headers:{origin,'content-type':'Application/JSON ; charset=UTF-8'},body:JSON.stringify({target,nonce}),
  }),env,context);
}

test('Portal bootstrap does not probe VPC; only the configured Access application may authorize a listed target',async()=>{
  const page = await worker.fetch(new Request(portal),env,ctx);
  const html = await page.text();
  assert.ok(html.includes(direct) && !html.includes('private-bridge') && !html.includes(JSON.parse(env.FAIRY_DIRECT_SIGNING_JWK).d));
  const policy = page.headers.get('content-security-policy');
  for (const directive of ['connect-src','frame-src']) assert.ok(policy.split(';').find(item=>item.trim().startsWith(directive)).includes(direct));
  const nonce = 'x'.repeat(43);
  assert.equal((await sign(nonce,{})).status,403);
  assert.equal((await sign(nonce,{access:{...ctx.access,aud:'wrong'}})).status,403);
  assert.equal((await sign(nonce,{access:{...ctx.access,getIdentity:async()=>undefined}})).status,403);
  assert.equal((await sign(nonce,ctx,'code:mac1:lan')).status,403);
  assert.equal((await sign(nonce,ctx,'code:pc1:lan',direct)).status,403);
  await worker.fetch(new Request(portal),{...env,FAIRY_DIRECT_ORIGINS:undefined},ctx);
  assert.equal(tunnel,0);
});

test('LAN and VPN have separate audiences, hosts and CSP entries',async()=>{
  const lan = 'https://pc1.lan.example.test:9443', vpn = 'https://pc1.vpn.example.test:9443';
  await assert.rejects(directServer({id:'pc1',origin:direct,portal,bridgeKey:'fixture',publicKey}), /Invalid private route/);
  await assert.rejects(worker.fetch(new Request(portal), {...env, FAIRY_DIRECT_ORIGINS:JSON.stringify({'code:pc1':direct})}, ctx), /Invalid private route/);
  await assert.rejects(ticketVerifier(publicKey, portal, lan, 'code:pc1'), /Invalid private target/);
  const noRoute = await issueTicket(new Request(portal + '/api/direct/ticket', {method:'POST',
    headers:{origin:portal,'content-type':'application/json'}, body:JSON.stringify({target:'code:pc1',nonce:'x'.repeat(43)}),
  }),new Map([['code:pc1',lan]]),async()=>({subject:'operator',key:JSON.parse(env.FAIRY_DIRECT_SIGNING_JWK)}));
  assert.equal(noRoute.status,403);
  const origins = {'code:pc1:lan':lan, 'code:pc1:vpn':vpn};
  const config = {...env,FAIRY_DIRECT_ORIGINS:JSON.stringify(origins)};
  const page = await worker.fetch(new Request(portal),config,ctx);
  const html = await page.text();
  for (const name of ['lanOrigin','vpnOrigin']) assert.ok(html.includes(name));
  for (const url of [lan,vpn]) assert.ok(page.headers.get('content-security-policy').includes(url));
  const ver = await ticketVerifier(publicKey,portal,lan,'code:pc1:lan');
  const nonce = ver.challenge();
  const issue = target => worker.fetch(new Request(portal+'/api/direct/ticket',{method:'POST',
    headers:{origin:portal,'content-type':'application/json'},body:JSON.stringify({target,nonce}),
  }),config,ctx);
  assert.equal((await issue('code:pc1')).status,403);
  assert.equal(await ver.redeem((await (await issue('code:pc1:vpn')).json()).ticket),undefined);
  assert.equal(await ver.redeem((await (await issue('code:pc1:lan')).json()).ticket),'operator');
  for (const conflict of [{'code:pc1':direct},{'code:pc1:vpn':lan}]) {
    await assert.rejects(worker.fetch(new Request(portal),{...env,FAIRY_DIRECT_ORIGINS:JSON.stringify({...origins,...conflict})},ctx));
  }
});

test('a ticket requires the exact issuer, destination and target even with a live challenge', async () => {
  for (const [field, issuer, destination, target] of [
    ['issuer', 'https://other.example.test', direct, 'code:pc1:lan'],
    ['destination', portal, 'https://other.direct.example.test', 'code:pc1:lan'],
    ['target', portal, direct, 'code:mac1:lan'],
  ]) {
    const verifier = await ticketVerifier(publicKey, issuer, destination, target);
    const response = await sign(verifier.challenge());
    assert.equal(response.status, 200);
    assert.equal(await verifier.redeem((await response.json()).ticket), undefined, field);
  }
});

test('ticket and challenge expirations are enforced independently', async t => {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const verifier = await ticketVerifier(publicKey, portal, direct, 'code:pc1:lan');
  const earlyNonce = verifier.challenge();
  const lateNonce = verifier.challenge();
  // The issuer's clock can trail the listener's. Only the ticket has expired at redemption.
  now = start - 1_000;
  const early = await sign(earlyNonce);
  assert.equal(early.status, 200);
  now = start + 1_000;
  const late = await sign(lateNonce);
  assert.equal(late.status, 200);
  now = start + 29_000;
  assert.equal(await verifier.redeem((await early.json()).ticket), undefined, 'expired ticket');
  now = start + 30_000;
  assert.equal(await verifier.redeem((await late.json()).ticket), undefined, 'expired challenge');
});

test('only the issuing listener can consume a challenge and only once', async () => {
  const verifier = await ticketVerifier(publicKey, portal, direct, 'code:pc1:lan');
  const other = await ticketVerifier(publicKey, portal, direct, 'code:pc1:lan');
  const {ticket} = await (await sign(verifier.challenge())).json();
  assert.equal(await other.redeem(ticket), undefined);
  const [body, proof] = ticket.split('.');
  const altered = (proof[0] === 'A' ? 'B' : 'A') + proof.slice(1);
  assert.equal(await verifier.redeem(body + '.' + altered), undefined);
  assert.deepEqual((await Promise.all([verifier.redeem(ticket), verifier.redeem(ticket)])).sort(), ['operator', undefined]);
});

test('verified HTTPS listener isolates the Portal controls, Code, WebSocket and Bridge key',async t=>{
  const host = new URL(direct).host;
  const pem = execFileSync('openssl',['req','-config','-','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
    '-nodes','-subj','/CN='+host,'-days','1','-addext','subjectAltName=DNS:'+host,'-keyout','-','-out','-'],
    {encoding:'utf8',input:'[req]\ndistinguished_name=dn\n[dn]\n',stdio:'pipe'});
  const cert = pem.slice(pem.indexOf('-----BEGIN CERTIFICATE'));
  const seen = [];
  const bridge = http.createServer((req,res)=>{
    seen.push({url:req.url,headers:req.headers});
    if (req.url === '/bridge/start') return res.end(JSON.stringify({ok:true}));
    if (req.url === '/bridge/status') return res.end(JSON.stringify({ok:true,profile:'desktop',state:'ready'}));
    res.writeHead(200,{'content-type':'text/html','set-cookie':'host-secret=hidden','x-frame-options':'deny'});
    res.end('<html><head></head><body>Code</body></html>');
  });
  async function run(server) {
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    t.after(()=>{server.close();server.closeAllConnections();});
    return server.address().port;
  }
  const port = await run(await directServer({id:'pc1',route:'lan',origin:direct,portal,bridgeKey:'private-bridge',
    publicKey,port:await run(bridge),tls:{cert,key:pem}}));
  function call(path,headers={},body) {
    return new Promise((resolve,reject)=>{
      const req = https.request({hostname:'127.0.0.1',servername:host,port,path,ca:cert,method:body?'POST':'GET',
        headers:{host,origin:portal,...headers,...(body && {'content-type':'Application/JSON ; charset=UTF-8'})}},res=>{
        let text='';res.on('data',chunk=>{text+=chunk;});
        res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}));
      });
      req.on('error',reject);req.end(body && JSON.stringify(body));
    });
  }
  const path='/devices/pc1/';
  const upgrade={connection:'Upgrade',upgrade:'websocket',origin:direct};
  assert.equal((await call(path,{origin:direct})).status,401);
  assert.equal((await call(path,upgrade)).status,403);
  assert.equal((await call('/direct/challenge',{origin:direct})).status,403);
  assert.equal((await call('/direct/challenge',{host:'other.example.test'})).status,403);
  const {nonce} = JSON.parse((await call('/direct/challenge')).text);
  const ticket = await (await sign(nonce)).json();
  const exchange = await call('/direct/session',{},ticket);
  assert.equal(exchange.status,200);
  assert.equal(exchange.headers['access-control-allow-origin'],portal);
  const [set] = exchange.headers['set-cookie'];
  assert.match(set,/^__Host-.*Path=\/; HttpOnly; SameSite=Strict;.*; Secure$/);
  const cookie = set.split(';')[0];
  assert.equal((await call('/direct/session',{},ticket)).status,403);
  assert.equal((await call(path,{cookie})).status,403);
  assert.equal((await call(path,{...upgrade,cookie,origin:portal})).status,403);
  assert.equal((await call(path+'bridge/start',{...upgrade,cookie})).status,403);
  assert.equal((await call(path+'bridge/status',{cookie,origin:direct})).status,404);
  assert.equal((await call('/api/devices/mac1/status',{cookie})).status,404);
  assert.equal(seen.length,0);
  assert.equal((await call('/api/devices/pc1/start',{cookie},{})).status,200);
  const status = await call('/api/devices/pc1/status',{cookie});
  assert.equal(JSON.parse(status.text).ui,direct+path);
  const code = await call(path,{cookie,origin:direct,authorization:'private','x-dsh-bridge-key':'bad'});
  assert.equal(code.status,200);
  assert.ok(code.text.includes(path.slice(0,-1)));
  assert.equal(code.headers['set-cookie'],undefined);
  assert.ok(code.headers['content-security-policy'].includes(portal));
  assert.deepEqual(seen.map(s=>s.url),['/bridge/start','/bridge/status','/']);
  for (const {headers} of seen) {
    assert.equal(headers['x-dsh-bridge-key'],'private-bridge');
    assert.equal(headers.cookie,undefined);assert.equal(headers.authorization,undefined);
  }
  assert.equal(tunnel,0);
});
