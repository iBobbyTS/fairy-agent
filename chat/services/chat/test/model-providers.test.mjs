import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntime } from '../../../packages/runtime/index.mjs';
import { createModelProviders } from '../dist/host/model-providers.mjs';

test('standalone provider credentials are validated and trimmed before writing to Fairy', async t => {
  const ctx = createRuntime();
  t.after(() => ctx.dispose());
  const writes = t.mock.method(ctx.credentials, 'set');
  const provider = 'opencode-go';
  const catalog = createModelProviders(ctx);
  for (const apiKey of ['  ', 'invalid key', 'invalid\nkey']) {
    await assert.rejects(catalog.setKey({ provider, apiKey }), { status: 400 });
  }
  await catalog.setKey({ provider, apiKey: '  fixture-key  ' });
  assert.deepEqual(writes.mock.calls.map(call => call.arguments), [['OPENCODE_GO_API_KEY', 'fixture-key']]);
  assert.equal((await ctx.credentials.resolve('OPENCODE_GO_API_KEY')).value, 'fixture-key');
});
