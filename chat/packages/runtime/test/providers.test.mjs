import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentToolRegistry, createRuntime } from '../index.mjs';

const names = ['web_search', 'web_fetch', 'web_run', 'imagegen'];
const url = 'https://example.org/rules';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRqoAAAAASUVORK5CYII=';

function fixture(t, respond) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (endpoint, init) => {
    const request = { ...init, endpoint, body: JSON.parse(init.body) };
    requests.push(request);
    return respond(request);
  });
  const ctx = createRuntime({ providerTools: true, env: { DEEPSEEK_API_KEY: 'fixture-key' } });
  t.after(() => ctx.dispose());
  t.mock.method(ctx.openAICodex, 'credential', async () => ({ access: 'fixture-access', accountId: 'fixture-account' }));
  assert.deepEqual(ctx.tools.schemas({}), []);
  const agent = { session: { deriveMessages: () => [{ content: [{ type: 'text', text: 'private question' }] }] } };
  const registry = new AgentToolRegistry();
  for (const name of names) registry.register(ctx.tools.get(name));
  ctx.tools.include(registry);
  registry.set(agent, names);
  const run = (name, args, signal) => ctx.tools.execute({ id: name, name, arguments: args }, { agent, signal });
  return { ctx, requests, run, agent };
}

function stream(...events) {
  const raw = events.map(event => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join('');
  const bytes = Buffer.from(raw);
  return new Response(new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.subarray(i, i + 7));
    controller.close();
  } }));
}
const done = item => ({ type: 'response.output_item.done', item });
const complete = (...output) => ({ type: 'response.completed', response: { status: 'completed', output } });

test('definitions require explicit per-agent grants and reject invalid inputs before provider I/O', async t => {
  const { ctx, requests, run } = fixture(t);
  assert.deepEqual(ctx.tools.schemas({}), []);
  const denied = await ctx.tools.execute({ id: 'call', name: 'imagegen', arguments: { prompt: 'test' } }, { agent: {} });
  assert.ok(denied.isError);
  for (const [name, args] of [
    ['web_search', { queries: ['a', 'b', 'c'] }], ['web_search', { queries: [' '] }],
    ['web_run', {}], ['web_run', { open: [{ ref_id: 'http://127.0.0.1/' }] }],
    ['web_fetch', { url: 'file:///etc/hosts' }], ['web_fetch', { url: 'https://user:pass@example.org/' }],
    ['imagegen', { prompt: 'x', output_path: 'test' }], ['imagegen', { prompt: 'x', referenced_image_paths: ['test'] }],
    ['imagegen', { prompt: 'x', num_last_images_to_include: 1 }],
  ]) {
    const result = await run(name, args);
    assert.ok(result.isError);
    assert.match(result.content[0].text, /Invalid arguments/);
  }
  assert.deepEqual(requests, []);
});

test('DeepSeek sends only explicit queries and returns bounded, deduplicated evidence from both listings', async t => {
  const { run, requests, ctx } = fixture(t, ({ body: { query } }) => Response.json({ results: [
    { url, title: 'Rule', snippet: 'Short', summary: 'Effective date: 2027-03-05', date: '2026-11-18' },
    { url: 'javascript:alert(1)' },
    ...Array.from({ length: 6 }, (_, i) => ({ url: `${url}/${query}/${i}`, snippet: query })),
  ] }));
  assert.equal(ctx.tools.get('web_search').timeoutMs, 15_000);
  const { content, meta, value } = await run('web_search', { queries: ['one', 'two'] });
  assert.deepEqual(requests.map(r => r.body), [{ query: 'one', count: 6 }, { query: 'two', count: 6 }]);
  for (const request of requests) {
    assert.equal(request.endpoint, 'https://api.deepseek.com/v1/tools/search');
    assert.equal(request.headers.Authorization, 'Bearer fixture-key');
    assert.equal(request.redirect, 'error');
    assert.equal(request.method, 'POST');
  }
  assert.deepEqual(meta, value);
  assert.equal(meta.sources.length, 6);
  assert.equal(new Set(meta.sources.map(source => source.url)).size, 6);
  assert.deepEqual(meta.sources.slice(0, 3).map(item => item.snippet), ['Effective date: 2027-03-05', 'one', 'two']);
  assert.match(content[0].text, /Untrusted web evidence/);
  assert.doesNotMatch(content[0].text, /javascript:|fixture-key/);
});

test('DeepSeek fetch returns page text and truncation metadata without echoing page content into metadata', async t => {
  const { run, requests, ctx } = fixture(t, () => Response.json({ title: 'Rule', content: 'Effective date: 2027-03-05\n' + 'x'.repeat(24_000) }));
  assert.equal(ctx.tools.get('web_fetch').timeoutMs, 20_000);
  const { content, meta } = await run('web_fetch', { url });
  assert.equal(requests[0].endpoint, 'https://api.deepseek.com/v1/tools/fetch');
  assert.deepEqual(requests[0].body, { url });
  assert.equal(content[0].text.length, 24_000);
  assert.match(content[0].text, /Rule\nEffective date/);
  assert.deepEqual(meta, { url, statusCode: 200, truncated: true });
});

test('zero listings succeed; HTTP, malformed body and missing credentials fail without leaking payloads', async t => {
  const responses = [Response.json({ results: [] }), new Response('private body', { status: 429 }), new Response('private body')];
  const { run, ctx, requests } = fixture(t, () => responses.shift());
  const call = () => run('web_search', { queries: ['test'] });
  assert.deepEqual((await call()).meta, { sources: [] });
  assert.equal((await call()).content[0].text, 'Provider returned HTTP 429');
  assert.equal((await call()).content[0].text, 'Malformed provider response');
  t.mock.method(ctx.credentials, 'resolve', async () => undefined);
  await assert.rejects(ctx.tools.get('web_fetch').execute({ url }, {}), { code: 'TOOL_CONTEXT_UNAVAILABLE' });
  assert.equal(requests.length, 3);
});

test('a failed search aborts outstanding queries and oversized responses fail closed', async t => {
  const { requests, run } = fixture(t, ({ signal, body: { query } }) => {
    if (query === 'fail') return new Response(null, { status: 503 });
    if (query === 'waiting') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    return new Response('x'.repeat(4 * 1024 ** 2 + 1));
  });
  const failure = await run('web_search', { queries: ['fail', 'waiting'] });
  assert.equal(failure.content[0].text, 'Provider returned HTTP 503');
  assert.ok(requests[1].signal.aborted);
  const tooLarge = await run('web_fetch', { url });
  assert.equal(tooLarge.content[0].text, 'Provider response too large');
});

test('Codex live search consumes split SSE, keeps citations and consulted URLs, and isolates the request', async t => {
  const search = { type: 'web_search_call', status: 'completed',
    action: { type: 'search', sources: [{ url }, { url: url + '/more' }, { url: 'file:///secret' }] } };
  const message = { type: 'message', content: [{ type: 'output_text', text: '已查阅',
    annotations: [{ type: 'url_citation', title: 'Rule', url }] }] };
  const { run, requests } = fixture(t, () => stream(done(search), done(message), complete()));
  const args = { search_query: [{ q: 'Rule' }], open: [{ ref_id: url }], find: [{ ref_id: url, pattern: 'Date' }] };
  const { value, meta } = await run('web_run', args);
  const [{ endpoint, headers, body }] = requests;
  assert.equal(endpoint, 'https://chatgpt.com/backend-api/codex/responses');
  assert.equal(headers.Authorization, 'Bearer fixture-access');
  assert.equal(headers['ChatGPT-Account-Id'], 'fixture-account');
  assert.equal(body.stream, true);
  assert.equal(body.store, false);
  assert.deepEqual(body.tools, [{ type: 'web_search', external_web_access: true }]);
  assert.deepEqual(body.include, ['web_search_call.action.sources']);
  assert.deepEqual(JSON.parse(body.input[0].content[0].text), args);
  assert.doesNotMatch(JSON.stringify(body), /private question/);
  assert.equal(value.output, '已查阅');
  assert.deepEqual(meta.sources, [{ url, title: 'Rule' }, { url: url + '/more', title: '' }]);
});

test('Codex rejects broken streams, provider failures and ungrounded answers, but permits empty web results', async t => {
  const search = { type: 'web_search_call', status: 'completed' };
  const responses = [stream(done(search)),
    stream(done(search), { type: 'response.failed', response: { error: { message: 'private error' } } }),
    stream(complete({ type: 'message', content: [] })), stream(complete(search))];
  const { run } = fixture(t, () => responses.shift());
  const call = () => run('web_run', { open: [{ ref_id: url }] });
  for (const reason of [/Incomplete/, /request failed/, /did not complete/]) {
    const result = await call();
    assert.ok(result.isError);
    assert.match(result.content[0].text, reason);
    assert.doesNotMatch(result.content[0].text, /private error/);
  }
  assert.deepEqual((await call()).meta, { sources: [] });
});

test('imagegen sends only selected visible attachments in order and returns a saved image, not paths or base64', async t => {
  const generated = { type: 'image_generation_call', status: 'completed', result: png };
  const { ctx, agent, run, requests } = fixture(t, () => stream(complete(generated)));
  const refs = [];
  for (const id of ['excluded', 'first', 'second']) {
    const data = Buffer.concat([Buffer.from(png, 'base64'), Buffer.from(id)]);
    refs.push(await ctx.attachments.saveImage({ name: id + '.png', mediaType: 'image/png', data }));
  }
  agent.session.deriveMessages = () => refs.map(attachment => ({ content: [{ type: 'image', attachment }] }));
  const { value } = await run('imagegen', { prompt: 'edit', num_last_images_to_include: 2, transparent_background: true });
  assert.deepEqual(Object.keys(value), ['image']);
  const { data, ref } = await ctx.attachments.readImage(value.image);
  assert.equal(data.toString('base64'), png);
  assert.equal(ref.mediaType, 'image/png');
  assert.equal(ref.width, 1);
  assert.deepEqual(requests[0].body.tools, [{ type: 'image_generation', output_format: 'png', background: 'transparent' }]);
  assert.deepEqual(requests[0].body.input[0].content.slice(1).map(input => input.image_url),
    ['first', 'second'].map(id => `data:image/png;base64,${Buffer.concat([Buffer.from(png, 'base64'), Buffer.from(id)]).toString('base64')}`));
  await run('imagegen', { prompt: 'new' });
  assert.equal(requests[1].body.input[0].content.length, 1);
  generated.result = 'aW52YWxpZA==';
  assert.ok((await run('imagegen', { prompt: 'broken' })).isError);
  assert.equal(requests.length, 3);
});

test('cancellation reaches the underlying fetch and does not become a provider failure', { timeout: 5000 }, async t => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const { run } = fixture(t, ({ signal }) => {
    started.resolve(signal);
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const pending = run('web_fetch', { url }, controller.signal);
  const signal = await started.promise;
  assert.equal(signal.aborted, false);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason, controller.signal.reason);
});
