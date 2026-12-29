import http from 'node:http';
import https from 'node:https';
import {randomBytes} from 'node:crypto';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {codeResponse, DEVICE_BY_ID, HEADERS, json, probe} from './src/code-proxy.ts';
import {deviceActivity} from './src/device-activity.ts';
import {ticketVerifier} from './src/direct.ts';
import {isJsonContentType} from './src/content-type.ts';

const token = () => randomBytes(32).toString('base64url');
export function cookie(request, name) {
  return request.headers.cookie?.split(/; */).find(item => item.startsWith(name+'='))?.slice(name.length+1);
}

// Never use the incoming Host, absolute URI or a redirect as a network destination.
function requestURL(req, origin) {
  if (req.headers.host !== new URL(origin).host || !req.url.startsWith('/') || /[\\#]/.test(req.url)) return;
  const url = new URL(origin + req.url);
  if (url.origin === origin && !url.pathname.includes('//')) return url;
}

export function listener(origin, tls, handle) {
  const server = tls ? https.createServer(tls) : http.createServer();
  server.on('request', async (req, res) => {
    try {
      const url = requestURL(req, origin);
      if (!url) return res.writeHead(403).end();
      const controller = new AbortController();
      res.on('close', () => { if (!res.writableFinished) controller.abort(); });
      const request = new Request(url, {method:req.method, headers:req.headers, signal:controller.signal,
        ...(!['GET','HEAD'].includes(req.method) && {body:Readable.toWeb(req), duplex:'half'}),
      });
      const response = await handle(request, url, req);
      const headers = {...HEADERS, ...Object.fromEntries(response.headers)};
      if (response.headers.has('set-cookie')) headers['set-cookie'] = response.headers.getSetCookie();
      res.writeHead(response.status, headers);
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    }
  });
  return server;
}

// Match the Fetch interface used by the Worker while pinning all sockets to the local bridge.
function loopbackBridge(port, host) {
  return {fetch(input, init) {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    for (const name of ['connection','upgrade','transfer-encoding','expect','trailer','proxy-authorization','keep-alive']) headers.delete(name);
    headers.set('accept-encoding','identity');
    headers.set('host',host);
    if (headers.has('origin')) headers.set('origin','https://'+host);
    return new Promise((resolve, reject) => {
      const upstream = http.request({hostname:'127.0.0.1', port, path:url.pathname+url.search, method:init.method,
        headers:Object.fromEntries(headers), signal:init.signal}, result => {
        const out = new Headers(result.headers);
        for (const name of ['connection','keep-alive','transfer-encoding','upgrade','trailer']) out.delete(name);
        const empty = init.method === 'HEAD' || [204,205,304].includes(result.statusCode);
        if (empty) result.resume();
        resolve(new Response(empty ? null : Readable.toWeb(result), {status:result.statusCode, headers:out}));
      });
      upstream.on('error', reject);
      if (init.body instanceof ReadableStream) pipeline(Readable.fromWeb(init.body), upstream).catch(reject);
      else upstream.end(init.body);
    });
  }};
}

function relaySocket(req, socket, head, path, host, port, key, session) {
  const headers = {host, origin:'https://'+host, 'x-dsh-bridge-key':key, connection:'Upgrade', upgrade:'websocket'};
  for (const name of ['sec-websocket-key','sec-websocket-version','sec-websocket-protocol','sec-websocket-extensions']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  const upstream = http.request({hostname:'127.0.0.1', port, path, headers, timeout:15000});
  let peer;
  session.sockets.add(socket);
  socket.on('close', () => { session.sockets.delete(socket); upstream.destroy(); peer?.destroy(); });
  socket.on('error', () => socket.destroy());
  upstream.on('error', () => socket.destroy());
  upstream.on('timeout', () => upstream.destroy());
  upstream.on('response', result => { result.resume(); socket.destroy(); });
  upstream.on('upgrade', (result, backend, extra) => {
    if (socket.destroyed) return backend.destroy();
    peer = backend;
    peer.setTimeout(0);
    peer.on('error', () => socket.destroy());
    peer.on('close', () => socket.destroy());
    const lines = ['HTTP/1.1 101 Switching Protocols','Connection: Upgrade','Upgrade: websocket'];
    for (const name of ['sec-websocket-accept','sec-websocket-protocol','sec-websocket-extensions']) {
      if (result.headers[name]) lines.push(name+': '+result.headers[name]);
    }
    socket.write(lines.join('\r\n')+'\r\n\r\n');
    if (head.length) peer.write(head);
    if (extra.length) socket.write(extra);
    socket.pipe(peer).pipe(socket);
  });
  upstream.end();
}

export async function privateControls({origin, portal, publicKey, target, tls, lifetime=900_000, open,
    name, paths, methods='GET, POST', headers='content-type'}) {
  const valid = value => new URL(value).origin === value && (tls ? value.startsWith('https://') : /^http:\/\/127\.0\.0\.1:\d+$/.test(value));
  if (!valid(origin) || !valid(portal) || origin === portal || (tls && new URL(origin).hostname === new URL(portal).hostname)) {
    throw Error('Invalid private origin');
  }
  const verifier = await ticketVerifier(publicKey, portal, origin, target, open);
  const sessions = new Map();
  function expire(value) {
    const session = sessions.get(value);
    sessions.delete(value);
    clearTimeout(session.timer);
    for (const socket of session.sockets) socket.destroy();
  }
  function current(req) {
    const value = cookie(req, name);
    const session = sessions.get(value);
    if (session && session.expiresAt > Date.now()) return session;
  }
  async function exchange(request, req) {
    if (request.method !== 'POST' || !isJsonContentType(req.headers['content-type']) ||
        !(Number(req.headers['content-length']) <= (open ? 32768 : 4096))) return json({},400);
    const body = await request.json().catch(() => null);
    const identity = await verifier.redeem(body?.ticket);
    const subject = typeof identity === 'string' ? identity : identity?.subject;
    if (!subject) return json({},403);
    const previous = current(req);
    if (!previous && sessions.size >= 128) return json({},429);
    const session = previous?.subject === subject ? previous : {subject, sockets:new Set()};
    if (previous && previous !== session) expire(previous.value);
    if (open) session.assertion = identity.assertion;
    if (!session.value) session.value = token();
    clearTimeout(session.timer);
    session.expiresAt = Date.now()+lifetime;
    session.timer = setTimeout(() => expire(session.value), lifetime).unref();
    sessions.set(session.value, session);
    const response = json({expiresAt:session.expiresAt});
    for (const path of tls ? ['/'] : paths) {
      response.headers.append('set-cookie', `${name}=${session.value}; Path=${path}; HttpOnly; SameSite=Strict; Max-Age=${Math.ceil(lifetime/1000)}${tls ? '; Secure' : ''}`);
    }
    return response;
  }
  async function control(request, url, req) {
    const path = url.pathname;
    if (request.method === 'OPTIONS') return new Response(null, {status:204, headers:{
      'access-control-allow-methods':methods, 'access-control-allow-headers':headers,
      'access-control-allow-private-network':'true', 'access-control-max-age':'300',
    }});
    if (path === '/direct/challenge' && request.method === 'GET') {
      const nonce = verifier.challenge();
      return nonce ? json({nonce}) : json({},429);
    }
    if (path === '/direct/session') return exchange(request, req);
  }
  async function handle(request,url,req,next) {
    if (req.headers.origin !== portal) return json({},403);
    let response = await control(request,url,req);
    if (!response) {
      const session = current(req);
      response = session ? await next(request,url,req,session) : json({},401);
    }
    response.headers.set('access-control-allow-origin',portal);
    response.headers.set('access-control-allow-credentials','true');
    response.headers.set('vary','Origin');
    return response;
  }
  return {handle,current};
}

export async function directServer({id, route, origin, portal, publicKey, bridgeKey, port=39391, tls, lifetime}) {
  const device = DEVICE_BY_ID.get(id);
  const host = new URL(origin).host;
  if (!device || !bridgeKey) throw Error('Invalid direct server configuration');
  if (route !== undefined && route !== 'lan' && route !== 'vpn') throw Error('Invalid private route');
  const env = {[device.binding]:loopbackBridge(port,host), [device.key]:bridgeKey};
  const api = '/api/devices/'+id;
  const {handle,current} = await privateControls({origin,portal,publicKey,tls,lifetime,
    name:(tls ? '__Host-' : '') + 'fairy-direct-'+id, paths:[device.ui,api,'/direct/session'],
    target:'code:'+id+(route ? ':'+route : ''),
  });
  async function control(request,url,req) {
    const path = url.pathname;
    if (path === api+'/status' && request.method === 'GET') return json(await probe(device, env, origin));
    if (path === api+'/start' && request.method === 'POST' && isJsonContentType(req.headers['content-type'])) {
      const response = await env[device.binding].fetch('http://localhost/bridge/start', {method:'POST',
        headers:{'x-dsh-bridge-key':bridgeKey,'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(8000)});
      return json(await response.json(),response.status);
    }
    return await deviceActivity(request,url,env,origin,new Map([[id,device]])) ?? json({},404);
  }
  const server = listener(origin, tls, async (request,url,req) => {
    if (url.pathname.startsWith('/direct/') || url.pathname.startsWith(api+'/')) {
      return handle(request,url,req,control);
    }
    if (!url.pathname.startsWith(device.ui)) return json({},404);
    if (!current(req)) return json({},401);
    if (req.headers.origin && req.headers.origin !== origin) return json({},403);
    if (req.headers['service-worker'] || req.headers['sec-fetch-dest'] === 'serviceworker') return json({},403);
    return codeResponse(request,url,env,portal);
  });
  server.on('upgrade', (req,socket,head) => {
    const url = requestURL(req,origin);
    const session = current(req);
    if (!session || req.headers.origin !== origin || req.headers.upgrade?.toLowerCase() !== 'websocket' ||
        req.method !== 'GET' || !url?.pathname.startsWith(device.ui) || url.pathname.startsWith(device.ui+'bridge/')) {
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
    relaySocket(req,socket,head,url.pathname.slice(device.ui.length-1)+url.search,host,port,bridgeKey,session);
  });
  return server;
}
