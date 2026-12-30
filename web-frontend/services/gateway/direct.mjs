import {randomBytes, generateKeyPairSync} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {isIPv4} from 'node:net';
import {once} from 'node:events';
import {pathToFileURL} from 'node:url';
import {directServer, cookie, listener} from './direct-server.mjs';
import {issueTicket} from './src/direct.ts';
import {DEVICE_BY_ID, HEADERS, json} from './src/code-proxy.ts';

function keys() {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve:'prime256v1'});
  return {key:privateKey.export({format:'jwk'}), publicKey:publicKey.export({format:'jwk'})};
}

async function bridgeOptions() {
  const file = process.env.FAIRY_BRIDGE_KEY_FILE || join(homedir(),'.dsh-cloudflare','bridge.key');
  return {bridgeKey:(await readFile(file,'utf8')).trim(), port:Number(process.env.FAIRY_BRIDGE_PORT || 39391)};
}

async function listen(server, origin, bind) {
  server.listen(Number(new URL(origin).port || 443),bind);
  await once(server,'listening');
}

// Local acceptance deliberately has no VPC bindings, Access preview identity or persistent signer.
// The one-time launch secret is supplied by the terminal, not by an unauthenticated HTTP endpoint.
export async function localFairy(id, options, portalPort=8780, devicePort=8791) {
  const {portalResponse} = await import('./src/portal.ts');
  const {createPortalUpstreams} = await import('./src/portal-upstreams.ts');
  const portal = 'http://127.0.0.1:'+portalPort;
  const origin = 'http://127.0.0.1:'+devicePort;
  const directory = new Map([['code:'+id+':lan',origin]]);
  const {key,publicKey} = keys();
  const device = DEVICE_BY_ID.get(id);
  const direct = await directServer({...options,id,route:'lan',origin,portal,publicKey});
  let launch = randomBytes(32).toString('base64url');
  const login = randomBytes(32).toString('base64url');
  const deadline = Date.now()+120_000;
  let until = 0;
  const shell = listener(portal,null,async (request,url,req) => {
    if (url.pathname === '/open' && req.method === 'GET') {
      return new Response(`<!doctype html><meta charset=utf-8><title>Fairy</title><script>
        const secret=location.hash.slice(1); history.replaceState(null,'','/open');
        fetch('/api/direct/login',{method:'POST',body:secret}).then(r=>{
          if(r.ok)location.replace('/#code');else document.body.textContent='Launch link expired. Restart the local Fairy command.';
        });</script><body>Opening Fairy…`,{headers:{'content-type':'text/html; charset=utf-8',
          'content-security-policy':"default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"}});
    }
    if (url.pathname === '/api/direct/login') {
      if (!launch || Date.now() > deadline || req.method !== 'POST' || req.headers.origin !== portal ||
          Number(req.headers['content-length']) !== launch.length || await request.text() !== launch) return json({},403);
      launch = '';
      until = Date.now()+8*3600_000;
      return new Response(null,{status:204, headers:{'set-cookie':`fairy-local=${login}; Path=/api/direct; HttpOnly; SameSite=Strict; Max-Age=28800`}});
    }
    if (url.pathname === '/api/direct/ticket') {
      if (cookie(req,'fairy-local') !== login || Date.now() >= until) return json({},403);
      return issueTicket(request,directory,async()=>({subject:'local-operator',key}));
    }
    const initial = async () => [{id,label:device.label,ui:null,state:'connecting',lanOrigin:origin}];
    return await portalResponse(request,url,{},createPortalUpstreams({},url,false),HEADERS,initial) ?? json({},404);
  });
  await listen(shell,portal,'127.0.0.1');
  try { await listen(direct,origin,'127.0.0.1'); } catch (error) { shell.close(); throw error; }
  return {shell,direct,portal,origin,link:portal+'/open#'+launch};
}

async function main() {
  const [mode,id] = process.argv.slice(2);
  if (mode === 'nas-keys' && id) {
    const pair = generateKeyPairSync('rsa',{modulusLength:3072});
    for (const [name,key] of [['decrypt',pair.privateKey],['encrypt',pair.publicKey]]) {
      await writeFile(join(id,name+'.jwk'),JSON.stringify(key.export({format:'jwk'})),{mode:0o600,flag:'wx'});
    }
    return;
  }
  if (mode === 'keys' && id) {
    const {key,publicKey} = keys();
    await writeFile(join(id,'signing.jwk'),JSON.stringify(key),{mode:0o600,flag:'wx'});
    await writeFile(join(id,'verify.jwk'),JSON.stringify(publicKey),{mode:0o600,flag:'wx'});
    return;
  }
  if (mode === 'local') {
    const app = await localFairy(id || (process.platform === 'darwin' ? 'mac1' : 'pc1'),await bridgeOptions());
    console.log('Fairy · private one-time link (2 min, do not share):',app.link);
    return;
  }
  if (mode !== 'serve' || !(id === 'nas' || DEVICE_BY_ID.has(id))) throw Error('Expected local, keys, nas-keys or serve <pc1|mac1|nas>');
  const {FAIRY_DIRECT_ORIGIN:origin, FAIRY_PORTAL_ORIGIN:portal, FAIRY_DIRECT_BIND:bind,
    FAIRY_DIRECT_VERIFY_FILE:verify, FAIRY_DIRECT_CERT_FILE:cert, FAIRY_DIRECT_KEY_FILE:key} = process.env;
  if (!isIPv4(bind) || !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(bind)) {
    throw Error('Bind to one private IPv4 interface, not a wildcard');
  }
  const options = {route:process.env.FAIRY_DIRECT_ROUTE,origin,portal,
    publicKey:JSON.parse(await readFile(verify,'utf8')), tls:{key:await readFile(key),cert:await readFile(cert)},
  };
  const direct = id === 'nas' ? await (await import('./nas-server.mjs')).nasServer({...options,
    decryptionKey:JSON.parse(await readFile(process.env.FAIRY_NAS_DECRYPT_FILE,'utf8')),
    interopToken:process.env.FAIRY_INTEROP_TOKEN, modelToken:process.env.MODEL_ADMIN_TOKEN,
  }) : await directServer({...options,id,...await bridgeOptions()});
  await listen(direct,origin,bind);
  console.log('Fairy Direct',id,origin);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
