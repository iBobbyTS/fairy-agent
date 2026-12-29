import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentToolRegistry, createTools, defineTool, ToolContextUnavailableError } from '../tools.mjs';

const call = (name, args = {}) => ({ id: 'call', name, arguments: JSON.stringify(args) });
const simple = (name, execute) => defineTool({ name, description: name, parameters: {}, execute });

test('the schema sent to providers also validates direct calls and wrapped arguments before side effects', async () => {
  let writes = 0;
  const tool = defineTool({
    name: 'publish', description: 'Publish selected items',
    parameters: { items: { type: 'array', required: true, minItems: 1, items: {
      type: 'object', properties: { id: { type: 'integer', required: true }, mode: { type: 'string', enum: ['draft'] } },
      additionalProperties: false,
    } } },
    output: { schema: { type: 'string' } },
    execute() { writes++; return 'ok'; },
  });
  assert.deepEqual(tool.parameters.required, ['items']);
  assert.deepEqual(tool.parameters.properties.items.items.required, ['id']);
  assert.equal(tool.parameters.properties.items.required, undefined);
  await assert.rejects(tool.execute({ items: [{}] }), /missing required property "id"/);
  for (const items of [[], [{ id: 1.2 }], [{ id: 1, mode: 'send' }], [{ id: 1, hidden: true }]]) {
    await assert.rejects(tool.execute({ items }), { code: 'INVALID_ARGS' });
  }
  const scope = createTools(createTools(), {});
  scope.register({ ...tool, parameters: { ...tool.parameters, required: ['items', 'description'],
    properties: { ...tool.parameters.properties, description: { type: 'string' } } },
    execute: ({ items }, exec) => tool.execute({ items }, exec) });
  const args = { items: [{ id: 7 }] };
  const [schema] = scope.schemas();
  schema.parameters.required.pop();
  assert.equal((await scope.execute(call('publish', args))).isError, true);
  assert.equal((await scope.execute({ ...call('publish'), arguments: '{' })).isError, true);
  assert.equal(writes, 0);
  assert.deepEqual((await scope.execute(call('publish', { ...args, description: 'Save' }))).content, [{ type: 'text', text: 'ok' }]);
  assert.equal(writes, 1);
});

test('agent permissions isolate inherited definitions, local overrides and same-name revocations', async () => {
  const root = createTools();
  const owner = { id: 'shared' }, other = { id: 'shared' };
  const scope = createTools(root, owner);
  const foreign = createTools(root, other);
  const executions = [];
  root.register(simple('search', () => executions.push('raw')));
  root.register(simple('private', () => executions.push('private')));
  const shared = new AgentToolRegistry();
  shared.register(simple('edit', () => executions.push('edit')));
  root.include(shared);
  shared.set(owner, ['edit']);
  scope.restrict({ allow: ['search', 'edit'] });
  foreign.restrict({ allow: [] });
  const providers = new AgentToolRegistry();
  providers.register(simple('search', () => executions.push('wrapped')));
  scope.include(providers);
  providers.set(owner, ['search']);
  assert.deepEqual(root.schemas(owner).map(t => t.name).sort(), ['edit', 'search']);
  assert.deepEqual(root.schemas(other), []);
  assert.deepEqual(root.schemas({ id: 'shared' }), []);
  assert.equal((await root.execute(call('private'), { agent: { id: 'shared' } })).isError, true);
  assert.equal((await foreign.execute(call('edit'), { agent: owner })).isError, true);
  assert.equal((await root.execute(call('private'), { agent: owner })).isError, true);
  await root.execute(call('search'), { agent: owner });
  await scope.execute(call('edit'));
  const release = scope.register(simple('local', () => executions.push('local')));
  await scope.execute(call('local'));
  release();
  shared.set(owner, []);
  providers.set(owner, []);
  assert.deepEqual(root.getAll(owner), []);
  for (const name of ['local', 'search', 'edit']) assert.equal((await scope.execute(call(name))).isError, true);
  assert.deepEqual(executions, ['wrapped', 'edit', 'local']);
});

test('guard denial and revocation while awaiting a guard both prevent dispatch', async () => {
  const root = createTools(), agent = {}, scope = createTools(root, agent);
  const tools = new AgentToolRegistry();
  let writes = 0;
  tools.register(simple('save', () => ++writes));
  scope.include(tools);
  tools.set(agent, ['save']);
  root.guard(({ parent }) => parent ? 'No nested calls.' : undefined);
  const nested = await scope.execute(call('save'), { parent: {} });
  assert.equal(nested.content[0].text, 'No nested calls.');
  const gate = Promise.withResolvers();
  scope.guard(() => gate.promise);
  const pending = root.execute(call('save'), { agent });
  tools.set(agent, []);
  gate.resolve();
  assert.equal((await pending).isError, true);
  assert.equal(writes, 0);
});

test('content, value, and presentation metadata remain separate, including failures', async () => {
  const scope = createTools(createTools(), {});
  scope.register(defineTool({ name: 'reply', description: 'reply', parameters: {},
    output: { schema: { type: 'object', properties: { text: { type: 'string', required: true } } },
      render: (_, value) => [{ type: 'text', text: value.text }], presentationMeta: (_, value) => ({ id: value.id }) },
    execute: (_, exec) => ({ text: 'done', id: exec.callId }),
  }));
  assert.deepEqual(await scope.execute(call('reply')), { isError: false, content: [{ type: 'text', text: 'done' }],
    value: { text: 'done', id: 'call' }, meta: { id: 'call' } });
  const failure = new ToolContextUnavailableError('No session.');
  assert.equal(failure.code, 'TOOL_CONTEXT_UNAVAILABLE');
  scope.register(simple('broken', () => { throw failure; }));
  assert.deepEqual(await scope.execute(call('broken')), { isError: true, content: [{ type: 'text', text: 'No session.' }] });
});

test('tool deadline returns an error while turn cancellation aborts the caller', async () => {
  const scope = createTools(createTools(), {});
  let active;
  scope.register({ ...simple('wait', (_, { signal }) => { active = signal; return new Promise(() => {}); }), timeoutMs: 15 });
  const result = await scope.execute(call('wait'));
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /timed out/);
  assert.ok(active.aborted);
  const controller = new AbortController();
  const pending = scope.execute(call('wait'), { signal: controller.signal });
  controller.abort(new Error('user cancellation'));
  await assert.rejects(pending, /user cancellation/);
  assert.ok(active.aborted);
});
