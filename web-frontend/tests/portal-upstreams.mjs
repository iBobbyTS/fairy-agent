import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {test} from 'node:test';
import worker from '../services/gateway/src/index.ts';

const portal = 'http://127.0.0.1:8780';
const access = {access: {aud: 'test'}};
const chatPrefix = '/api/chat';
const memoryPrefix = '/api/shared/memory';

test('Ambient and Outlook use private bindings and restrict callback navigation and redirects', async () => {
  const origin = 'https://agent.example.test';
  const forwarded = [];
  let callbackRedirect = '/#connectors/microsoft';
  const upstream = {
    fetch: async (target, options) => {
      assert.equal(options.headers.get('authorization'), 'Bearer private-interop');
      assert.equal(options.headers.get('cookie'), null);
      assert.equal(options.headers.get('cf-access-jwt-assertion'), null);
      forwarded.push([target.port, target.pathname, options.method]);
      return target.pathname.endsWith('/callback')
        ? new Response(null, {status: 303, headers: {location: callbackRedirect}})
        : Response.json({ok: true});
    },
  };
  const env = {
    APP_HOST: new URL(origin).hostname,
    NAS_AMBIENT: upstream,
    NAS_CONNECTOR: upstream,
    FAIRY_INTEROP_TOKEN: 'private-interop',
  };
  const call = (path, method = 'GET', headers = {}, ctx = access) => worker.fetch(new Request(origin + path, {method,
    headers: {cookie: 'session', authorization: 'spoofed', 'cf-access-jwt-assertion': 'browser-assertion', ...headers}}), env, ctx);
  const callback = '/api/connectors/outlook/callback?code=fixture&state=example';
  const navigation = {'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document'};
  assert.equal((await call('/api/ambient/assistants', 'GET', {}, {})).status, 403);
  const models = '/api/ambient/models';
  assert.equal((await call(models, 'GET', {}, {})).status, 403);
  assert.equal((await call(models, 'GET', {'sec-fetch-site': 'cross-site'})).status, 403);
  assert.equal((await call(models, 'POST', {origin})).status, 405);
  assert.equal((await call(models + '/providers')).status, 404);
  assert.equal((await call('/api/connectors/internal/v1/events?after=0&wait=25')).status, 404);
  assert.equal((await call(models)).status, 200);
  const conversations = '/api/ambient/sources/conversations?source=google%3Achat';
  assert.equal((await call(conversations, 'GET', {}, {})).status, 403);
  assert.equal((await call(conversations, 'GET')).status, 200);
  assert.equal((await call(conversations, 'POST', {origin})).status, 405);
  assert.equal((await call('/api/ambient/internal/v1/delegations')).status, 404);
  assert.equal((await call('/api/connectors/internal/v1/actions')).status, 404);
  assert.equal((await call('/api/ambient/assistants', 'POST', {origin: 'https://code.example.test'})).status, 403);
  assert.equal((await call(callback, 'GET', navigation, {})).status, 403);
  assert.equal((await call(callback, 'GET', {...navigation, 'sec-fetch-dest': 'iframe'})).status, 403);
  assert.equal((await call(callback, 'GET', {...navigation, origin: 'https://untrusted.example.test'})).status, 403);
  assert.equal((await call('/api/ambient/assistants', 'POST', {origin})).status, 200);
  assert.equal((await call('/api/connectors/accounts')).status, 200);
  const returned = await call(callback, 'GET', navigation);
  assert.equal(returned.status, 303);
  assert.equal(returned.headers.get('location'), callbackRedirect);
  assert.equal(returned.headers.get('referrer-policy'), 'no-referrer');
  callbackRedirect = '/?connector=error#settings/connectors';
  assert.equal((await call(callback, 'GET', navigation)).status, 502);
  callbackRedirect = '/#connectors/outlook/9a2d76d9-b98c-466f-9989-32b905d2431e';
  assert.equal((await call(callback, 'GET', navigation)).headers.get('location'), callbackRedirect);
  callbackRedirect = 'https://untrusted.example.test/#settings/connectors';
  assert.equal((await call(callback, 'GET', navigation)).status, 502);
  for (const provider of ['gmail', 'google-chat']) {
    const path = '/api/connectors/' + provider;
    assert.equal((await call(path + '/connect', 'POST', {origin})).status, 200);
    callbackRedirect = '/#connectors/google';
    const result = await call(path + '/callback', 'GET', navigation);
    assert.equal(result.status, 303);
    assert.equal(result.headers.get('location'), callbackRedirect);
    callbackRedirect = '/#connectors/outlook';
    assert.equal((await call(path + '/callback', 'GET', navigation)).status, 502);
  }
  for (const group of ['google', 'microsoft']) {
    assert.equal((await call('/api/connectors/' + group + '/connect', 'POST', {origin})).status, 200);
    assert.equal((await call('/api/connectors/' + group + '/callback', 'GET', navigation)).status, 403);
  }
  assert.deepEqual(forwarded, [
    ['8784', '/api/ambient/models', 'GET'],
    ['8784', '/api/ambient/sources/conversations', 'GET'],
    ['8784', '/api/ambient/assistants', 'POST'], ['8789', '/api/connectors/accounts', 'GET'],
    ...Array.from({length: 4}, () => ['8789', '/api/connectors/outlook/callback', 'GET']),
    ...['gmail', 'google-chat'].flatMap(provider => [
      ['8789', '/api/connectors/' + provider + '/connect', 'POST'],
      ['8789', '/api/connectors/' + provider + '/callback', 'GET'],
      ['8789', '/api/connectors/' + provider + '/callback', 'GET'],
    ]),
    ['8789', '/api/connectors/google/connect', 'POST'],
    ['8789', '/api/connectors/microsoft/connect', 'POST'],
  ]);
});

test('draft edits and sends use the authenticated owner gateway with a restricted route', async () => {
  const origin = 'https://agent.example.test';
  const path = '/api/connectors/accounts/9a2d76d9-b98c-466f-9989-32b905d2431e/drafts/ZHJhZnQ';
  const forwarded = [];
  const env = {
    APP_HOST: new URL(origin).hostname,
    FAIRY_INTEROP_TOKEN: 'private-interop',
    NAS_CONNECTOR: {fetch: async (url, options) => {
      assert.equal(options.headers.get('authorization'), 'Bearer private-interop');
      forwarded.push([url.pathname, options.method]);
      return Response.json({ok: true});
    }},
  };
  const call = (suffix, method, headers = {origin}, ctx = access) =>
    worker.fetch(new Request(origin + path + suffix, {method, headers}), env, ctx);
  assert.equal((await call('', 'GET', {}, {})).status, 403);
  assert.equal((await call('/send', 'POST', {origin: 'https://code.example.test'})).status, 403);
  assert.equal((await call('/send', 'GET')).status, 405);
  assert.equal((await call('', 'DELETE')).status, 405);
  assert.equal((await call('', 'GET')).status, 200);
  assert.equal((await call('', 'PATCH')).status, 200);
  assert.equal((await call('/send', 'POST')).status, 200);
  assert.deepEqual(forwarded, [[path, 'GET'], [path, 'PATCH'], [path + '/send', 'POST']]);
});

test('model settings go directly to their private service with a Worker-owned credential', async () => {
  const origin = 'https://agent.example.test';
  const prefix = '/api/platform/models';
  const forwarded = [];
  const settingsChanges = [];
  const env = {
    APP_HOST: new URL(origin).hostname,
    MODEL_ADMIN_TOKEN: 'management-fixture',
    NAS_MODELS: {fetch: async (url, options) => {
      const headers = new Headers(options.headers);
      assert.equal(headers.get('cookie'), null);
      assert.equal(headers.get('cf-access-jwt-assertion'), null);
      assert.equal(headers.get('authorization'), 'Bearer management-fixture');
      forwarded.push([url.pathname, options.method]);
      if (options.method === 'PATCH') settingsChanges.push(await new Response(options.body).json());
      return url.pathname === '/panel.js'
        ? new Response('export {};', {headers: {'content-type': 'text/javascript'}})
        : Response.json({catalog: []}, {headers: {'content-type': 'APPLICATION/JSON ; charset=utf-8'}});
    }},
  };
  const call = (path, method = 'GET', requestOrigin = origin, ctx = access, body, type = 'application/json') => worker.fetch(new Request(origin + path, {
    method, body, headers: {origin: requestOrigin, cookie: 'session', authorization: 'untrusted',
      'cf-access-jwt-assertion': 'browser-assertion', 'content-type': type},
  }), env, ctx);
  assert.equal((await call(prefix, 'GET', origin, {})).status, 403);
  assert.equal((await call(prefix + '/internal/v1/runtime')).status, 404);
  assert.equal((await call(prefix)).status, 200);
  const change = {
    assignmentRevision: 'initial',
    assignments: {
      chat: {models: ['flash'], defaultModel: 'flash'},
      ambient: {models: ['flash'], defaultModel: 'flash'},
      memory: {models: ['pro'], defaultModel: 'pro'},
    },
    searchProviders: {order: ['codex', 'deepseek']},
  };
  assert.equal((await call(prefix, 'PATCH', origin, access, '{}', 'application/jsonp')).status, 415);
  assert.equal((await call(prefix, 'PATCH', origin, access, JSON.stringify(change), 'Application/JSON ; charset=utf-8')).status, 200);
  assert.equal((await call(prefix + '/providers', 'POST')).status, 404);
  assert.equal(await (await call('/__portal/model-settings.js')).text(), 'export {};');
  assert.deepEqual(settingsChanges, [change]);
  assert.deepEqual(forwarded, [['/v1/settings', 'GET'], ['/v1/settings', 'PATCH'], ['/panel.js', 'GET']]);
});

test('the production Chat binding coexists with device bindings and requires Access', async () => {
  const origin = 'https://agent.example.test';
  const routed = [];
  const env = {
    APP_HOST: new URL(origin).hostname,
    MAC1: {}, PC1: {},
    NAS_CHAT: {fetch: async (url, options) => {
      routed.push([String(url), options.method]);
      assert.equal(new Headers(options.headers).get('cookie'), null);
      if (url.pathname === '/chat-portal.js') {
        return new Response('export {};', {headers: {'content-type': 'text/javascript'}});
      }
      return Response.json({models: []});
    }},
  };
  const call = (path, context = access) => worker.fetch(new Request(origin + path, {
    headers: {cookie: 'CF_Authorization=test'},
  }), env, context);

  assert.equal((await call('/api/chat/models', {})).status, 403);
  assert.equal((await call('/__portal/chat.js', {})).status, 403);
  for (const path of [memoryPrefix + '/memories', '/__portal/memory.js', '/api/chat/v1/dream/list', '/api/chat/admin/memories']) {
    assert.equal((await call(path)).status, 404, path);
  }
  assert.match(await (await call('/')).text(), /\/__portal\/chat\.js/);
  assert.equal(await (await call('/__portal/chat.js')).text(), 'export {};');
  assert.deepEqual(await (await call('/api/chat/models')).json(), {models: []});
  assert.deepEqual(routed, [
    ['http://127.0.0.1:8781/chat-portal.js', 'GET'],
    ['http://127.0.0.1:8781/api/chat/models', 'GET'],
  ]);
});

test('artifact search modes, pagination and completeness survive the production Chat gateway', async () => {
  const origin = 'https://agent.example.test';
  const forwarded = [];
  const replies = [
    {status: 200, body: {items: [{kind: 'document', id: 'd1', revisionId: 'r1', title: 'Tide notes'}],
      nextOffset: 2, search_type: 'exact_text', incomplete: false}},
    {status: 200, body: {items: [{kind: 'document', id: 'd2', revisionId: 'r2', title: 'Ocean meaning'}],
      nextOffset: null, search_type: 'semantic', incomplete: true}},
    {status: 200, body: {items: [], nextOffset: null, search_type: 'exact_text', incomplete: false}},
    {status: 503, body: {error: 'semantic_search_unavailable'}},
  ];
  const env = {
    APP_HOST: new URL(origin).hostname,
    NAS_CHAT: {fetch: async (url, options) => {
      const headers = new Headers(options.headers);
      assert.equal(options.method, 'GET');
      assert.equal(headers.get('cookie'), null);
      assert.equal(headers.get('authorization'), null);
      forwarded.push(String(url));
      const reply = replies[forwarded.length - 1];
      return Response.json(reply.body, {status: reply.status});
    }},
  };
  const paths = [
    '/api/chat/artifacts?q=blue%20ocean&offset=0&search_type=exact_text',
    '/api/chat/artifacts?q=blue%20ocean&offset=2&search_type=semantic',
    '/api/chat/artifacts?q=&offset=0&search_type=exact_text',
    '/api/chat/artifacts?q=blue%20ocean&offset=0&search_type=semantic',
  ];
  const call = (path, context = access) => worker.fetch(new Request(origin + path, {
    headers: {cookie: 'CF_Authorization=test'},
  }), env, context);
  assert.equal((await call(paths[0], {})).status, 403);
  for (let index = 0; index < paths.length; index++) {
    const response = await call(paths[index]);
    assert.equal(response.status, replies[index].status);
    assert.deepEqual(await response.json(), replies[index].body);
  }
  assert.deepEqual(forwarded, paths.map(path => 'http://127.0.0.1:8781' + path));
});

test('NAS file uploads stream parts and forward upload headers only on matching routes', async () => {
  const origin = 'https://agent.example.test';
  const forwarded = [];
  const env = {
    APP_HOST: new URL(origin).hostname,
    NAS_CHAT: {fetch: async (url, options) => {
      const headers = new Headers(options.headers);
      forwarded.push({
        path: url.pathname,
        digest: headers.get('x-chat-part-sha256'),
        key: headers.get('idempotency-key'),
        assertion: headers.get('cf-access-jwt-assertion'),
        principal: headers.get('x-chat-principal'),
        body: options.body && await new Response(options.body).text(),
      });
      return Response.json({ok: true});
    }},
  };
  const base = '/api/chat/resources/uploads';
  const part = base + '/0123-4567/parts/0';
  const headers = {origin, 'x-chat-part-sha256': 'part-digest', 'idempotency-key': 'upload-key',
    'cf-access-jwt-assertion': 'assertion', 'x-chat-principal': 'untrusted'};
  const call = (path, method, body, context = access) => worker.fetch(new Request(origin + path, {method, headers, body}), env, context);
  assert.equal((await call(part, 'PUT', 'bytes', {})).status, 403);
  assert.equal((await call(part, 'PUT', 'bytes')).status, 200);
  assert.equal((await call(base, 'POST', '{}')).status, 200);
  assert.equal((await call('/api/chat/models', 'GET')).status, 200);
  assert.deepEqual(forwarded, [
    {path: part, digest: 'part-digest', key: null, assertion: 'assertion', principal: null, body: 'bytes'},
    {path: base, digest: null, key: 'upload-key', assertion: 'assertion', principal: null, body: '{}'},
    {path: '/api/chat/models', digest: null, key: null, assertion: 'assertion', principal: null, body: undefined},
  ]);
});

test('only authenticated document preview paths have a cold-start allowance', async t => {
  const durations = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    durations.push(ms); return schedule(fn, ms, ...args);
  });
  const origin = 'https://agent.example.test';
  const env = { APP_HOST: new URL(origin).hostname, NAS_CHAT: { fetch: async () => new Response('ok') } };
  for (const [path, limit] of [['/files/a?preview', 310000], ['/resource-revisions/b/content?preview', 310000],
    ['/collections/c/sources/d?preview', 310000], ['/files/a', 10000], ['/models?preview', 10000]]) {
    durations.length = 0;
    await worker.fetch(new Request(origin + '/api/chat' + path), env, access);
    assert.equal(durations[0], limit, path);
  }
});

test('revision PDF preview preserves the Portal iframe policy only for PDF responses', async () => {
  const origin = 'https://agent.example.test';
  const path = '/api/chat/resource-revisions/345de8d4-93d9-45e7-b634-1ce4f4643a83/content';
  const env = {
    APP_HOST: new URL(origin).hostname,
    NAS_CHAT: { fetch: async url => new Response('pdf', {
      headers: { 'Content-Type': url.searchParams.has('preview') ? 'application/pdf' : 'application/octet-stream' },
    }) },
  };
  const call = (query, context = access) => worker.fetch(new Request(origin + path + query), env, context);
  assert.equal((await call('?preview', {})).status, 403);
  assert.equal((await call('?preview')).headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'self'");
  assert.equal((await call('')).headers.get('content-security-policy'), "default-src 'none'; sandbox");
});

async function fixture(handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {server, origin: `http://127.0.0.1:${server.address().port}`};
}

test('local API route ownership, response streaming, and restricted upstreams', {timeout: 10000}, async () => {
  const seen = [];
  let stream;
  const chat = await fixture((request, response) => {
    seen.push(request.url);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers['cf-access-jwt-assertion'], undefined);
    if (request.url === '/service/stream?since=7') {
      assert.equal(request.headers['last-event-id'], '7');
      stream = response;
      response.writeHead(200, {'content-type': 'text/event-stream', 'set-cookie': 'local=secret'});
      response.write('data: first\n\n');
    } else if (request.url === '/service/redirect') {
      response.writeHead(307, {location: '/service/threads'}).end();
    } else if (request.url === '/private-redirect') {
      response.writeHead(307, {location: '/v1/dream/list'}).end();
    } else if (request.url === '/service/foreign') {
      response.writeHead(307, {location: 'http://localhost:9999'}).end();
    } else if (request.url === '/service/download') {
      response.writeHead(206, {'content-type': 'application/octet-stream', 'content-range': 'bytes 0-2/10', 'content-disposition': 'attachment; filename="a.bin"'});
      response.end(Buffer.from([0, 255, 1]));
    } else {
      response.writeHead(418, {'content-type': 'application/json'}).end('{"reason":"fixture"}');
    }
  });
  const env = {
    APP_HOST: '127.0.0.1', PORTAL_LOCAL_PREVIEW: 'true',
    PORTAL_CHAT_UPSTREAM_BASE: chat.origin + '/service',
  };
  const call = (path, init, config = env, context = access) => worker.fetch(new Request(new URL(path, portal), init), config, context);
  const mutation = method => ({method, headers: {origin: portal, 'content-type': 'application/json'}, ...(method === 'POST' ? {body: '{}'} : {})});
  try {
    assert.equal((await call(chatPrefix + '/threads', undefined, env, {})).status, 403);
    assert.equal((await call('http://localhost:8780' + chatPrefix + '/threads')).status, 404);
    for (const path of ['/admin/memories', '/v1/memories', '/v1/retrieve', '/v1/dream/list', '/api/unknown',
      memoryPrefix, memoryPrefix + '/v1/memories', memoryPrefix + '/v1/retrieve', memoryPrefix + '/%72etrieve',
      chatPrefix + '/%2Fthreads', chatPrefix + '/v1/dream/update', chatPrefix + '/admin/memories']) {
      const response = await call(path, {headers: {accept: 'text/html'}});
      assert.equal(response.status, 404, path);
      assert.match(response.headers.get('content-type'), /^application\/json/);
    }
    assert.equal((await call(chatPrefix + '/threads', undefined, {...env, PORTAL_LOCAL_PREVIEW: 'false'})).status, 503);
    assert.equal((await call(chatPrefix + '/threads', undefined, {...env, PORTAL_CHAT_UPSTREAM_BASE: 'https://upstream.example.test'})).status, 503);
    assert.equal((await call(chatPrefix + '/threads', undefined, {...env, MAC1: {}})).status, 503);
    assert.equal((await call(chatPrefix + '/threads', undefined, {...env, PORTAL_CHAT_API_PREFIX: '/api/devices'})).status, 503);
    for (const prefix of ['/api/shared', memoryPrefix, memoryPrefix + '/memories']) {
      assert.equal((await call(memoryPrefix + '/memories', undefined, {...env, PORTAL_CHAT_API_PREFIX: prefix})).status, 404);
    }
    const retired = memoryPrefix + '/memories';
    assert.equal((await call(retired + '?scope=chat')).status, 404);
    assert.equal((await call(retired, mutation('POST'))).status, 404);
    assert.equal((await call(retired + '/m1', mutation('PATCH'))).status, 404);
    assert.equal((await call(retired + '/m1/disable', mutation('POST'))).status, 404);
    assert.equal((await call(retired + '/m1', mutation('DELETE'))).status, 404);
    assert.equal((await call(retired + '/m1', {method: 'DELETE'})).status, 404);
    assert.equal((await call(memoryPrefix + '/memories/m1/disable', {method: 'POST', headers: {origin: 'http://localhost:9999'}})).status, 403);
    assert.equal((await call(memoryPrefix + '/memories', {headers: {'sec-fetch-site': 'same-site'}})).status, 403);
    assert.equal((await call(chatPrefix + '/memory', {method: 'PATCH'})).status, 403);
    assert.equal((await call(chatPrefix + '/memory', {method: 'PATCH', headers: {origin: 'http://localhost:9999'}})).status, 403);
    for (const path of ['/retrieve', '/retrieve_context', '/memories', '/dream/list']) {
      const v1 = {...env, PORTAL_CHAT_UPSTREAM_BASE: chat.origin + '/v1'};
      assert.equal((await call(chatPrefix + path, undefined, v1)).status, 404);
      assert.equal((await call(chatPrefix + path, mutation('POST'), v1)).status, 404);
    }
    for (const base of ['/admin', '/v1/dream']) {
      assert.equal((await call(chatPrefix + '/threads', undefined, {...env, PORTAL_CHAT_UPSTREAM_BASE: chat.origin + base})).status, 503);
    }
    assert.deepEqual(seen, []);

    const lan = 'http://192.168.0.50:8780';
    const lanConfig = {...env, PORTAL_LOCAL_LAN_ORIGIN: lan};
    const lanChat = lan + chatPrefix + '/threads';
    assert.equal((await call(lanChat)).status, 404);
    assert.equal((await call(lanChat, undefined, lanConfig, {})).status, 403);
    assert.equal((await call(lanChat, undefined, {...lanConfig, MAC1: {}})).status, 404);
    assert.equal((await call(lanChat, undefined, {...lanConfig, APP_HOST: 'agent.example.test'})).status, 404);
    assert.equal((await call(lanChat.replace(':8780', ':8781'), undefined, lanConfig)).status, 404);
    assert.equal((await call(lanChat, mutation('POST'), lanConfig)).status, 403);
    assert.equal((await call(lanChat, {...mutation('POST'), headers: {origin: lan, 'content-type': 'application/json'}}, lanConfig)).status, 418);
    seen.length = 0;

    const legacyEnv = {...env, MAC1: {}, BRIDGE_KEY_MAC1: 'local'};
    const headers = {referer: portal + '/port-forward/mac1/9000/'};
    assert.equal((await call(chatPrefix + '/stream', {headers}, legacyEnv)).status, 503);
    assert.equal((await call('/api/devices/unknown', {headers}, legacyEnv)).status, 404);
    assert.equal((await call('/api/port-forward/unknown', {headers}, legacyEnv)).status, 404);
    assert.equal((await call('/api/app-data', {headers}, legacyEnv)).status, 404);

    assert.equal((await call(chatPrefix + '/private-redirect', undefined, {...env, PORTAL_CHAT_UPSTREAM_BASE: chat.origin})).status, 502);
    const error = await call('/api/local-chat/threads', undefined, {...env, PORTAL_CHAT_API_PREFIX: '/api/local-chat'});
    assert.equal(error.status, 418);
    assert.deepEqual(await error.json(), {reason: 'fixture'});
    assert.equal((await call(chatPrefix + '/redirect')).headers.get('location'), chatPrefix + '/threads');
    assert.equal((await call(chatPrefix + '/foreign')).status, 502);
    const download = await call(chatPrefix + '/download', {headers: {range: 'bytes=0-2'}});
    assert.equal(download.status, 206);
    assert.equal(download.headers.get('content-range'), 'bytes 0-2/10');
    assert.equal(download.headers.get('content-disposition'), 'attachment; filename="a.bin"');
    assert.deepEqual([...new Uint8Array(await download.arrayBuffer())], [0, 255, 1]);

    const response = await call(chatPrefix + '/stream?since=7', {headers: {
      'last-event-id': '7', cookie: 'private=1', authorization: 'Bearer private', 'cf-access-jwt-assertion': 'private',
    }});
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    // The upstream cannot finish until the downstream receives the first event.
    let first = '';
    while (!first.endsWith('\n\n')) {
      const {done, value} = await reader.read();
      assert.equal(done, false);
      first += value;
    }
    assert.equal(first, 'data: first\n\n');
    stream.end('data: second\n\n');
    let rest = '';
    for (let chunk; !(chunk = await reader.read()).done;) rest += chunk.value;
    assert.equal(rest, 'data: second\n\n');
  } finally {
    chat.server.closeAllConnections();
    await new Promise(resolve => chat.server.close(resolve));
  }
  assert.equal((await call(chatPrefix + '/threads')).status, 502);
});
