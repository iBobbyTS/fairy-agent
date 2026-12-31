import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProviderScope } from '../provider-tools.mjs';
import { createSearchProviders } from '../search-providers.mjs';
import { createTools, defineTool } from '../tools.mjs';

test('a provider wrapper never dispatches through an expired grant or delivers into a replacement turn', async () => {
  const agent = { id: 'session' };
  const ctx = { tools: createTools(), openAICodex: { authStatus: async () => ({ authenticated: true }) },
    attachments: { readImage: async ref => ({ ref, data: new Uint8Array() }) } };
  const image = Promise.withResolvers();
  const calls = [];
  for (const name of ['web_search', 'imagegen']) {
    ctx.tools.register(defineTool({ name, description: name, parameters: {},
      async execute() { calls.push(name); return name === 'imagegen' ? image.promise : {}; },
    }));
  }
  const cooldowns = createSearchProviders(undefined, 'chat', { url: '' });
  const scope = createProviderScope(ctx, cooldowns, () => assert.fail('unexpected delivery'), undefined, { destination: 'library' });
  const local = { tools: createTools() };
  scope.include(local);
  await scope.begin(agent);
  const generated = local.tools.get('imagegen', agent);
  const search = local.tools.get('web_search', agent);
  const exec = { agent, signal: new AbortController().signal };
  await assert.rejects(generated.execute({ output_path: 'a' }, exec), /workspace paths/);
  await assert.rejects(generated.execute({ referenced_image_paths: ['a'] }, exec), /workspace paths/);
  const pending = generated.execute({}, exec);
  scope.clear(agent);
  await assert.rejects(search.execute({}, exec), /unavailable/);
  await scope.begin(agent, { readOnly: true });
  image.resolve({ image: { mediaType: 'image/png' } });
  await assert.rejects(pending, /unavailable/);
  await assert.rejects(generated.execute({}, exec), /unavailable/);
  assert.deepEqual(calls, ['imagegen']);
});

test('closing a cooldown reporter aborts the request; reopening retries the unacknowledged mark only once', async () => {
  const calls = [];
  const cooldowns = createSearchProviders(undefined, 'chat', { url: 'https://model.invalid', token: 'test', now: () => 100,
    async request(_url, { signal, body }) {
      calls.push(JSON.parse(body));
      if (calls.length === 1) {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return new Response(null, { status: 204 });
    },
  });
  const close = cooldowns.start();
  cooldowns.failed('codex', { order: [], cooldownMs: 3_600_000 });
  const pending = cooldowns.retry();
  close();
  await pending;
  const stop = cooldowns.start();
  await cooldowns.retry();
  await cooldowns.retry();
  stop();
  assert.deepEqual(calls, Array(2).fill({ provider: 'codex', until: 3_600_100 }));
});
