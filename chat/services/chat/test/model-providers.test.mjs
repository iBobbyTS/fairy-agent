import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelProviders } from '../dist/host/model-providers.mjs';

test('standalone provider credentials are validated and trimmed before writing to DSH', async () => {
  const writes = [];
  const credentials = { describe: () => ({ writable: true }), set: (ref, value) => writes.push([ref, value]) };
  const provider = 'opencode-go';
  const catalog = createModelProviders({
    on() {},
    get: name => name === 'credentials' ? credentials : undefined,
    llm: {
      listProviders: () => [{ id: provider }],
      listConfigurableProviders: () => [{ provider, settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider] }],
    },
  });
  for (const apiKey of ['  ', 'invalid key', 'invalid\nkey']) {
    await assert.rejects(catalog.setKey({ provider, apiKey }), { status: 400 });
  }
  await catalog.setKey({ provider, apiKey: '  fixture-key  ' });
  assert.deepEqual(writes, [['OPENCODE_GO_API_KEY', 'fixture-key']]);
});
