import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ambientMessageExcerpt, ambientMessageSearch, delegationTools, listedAssistants } from '../dist/host/delegation-tools.mjs';

test('delegation tools carry no product name and find a target before delegating', async () => {
  const calls = [];
  const delegations = {
  async remote(module, path) {
    calls.push([module, path]);
      return module === 'ambient'
        ? { assistants: [{ id: 'work', name: 'Work', instruction: '  Track the release  ' }, { id: 7 }, null, { id: 'news', name: 'News' }] }
        : { devices: ['mac1'] };
    },
    enqueue(origin, target, instruction) {
      calls.push(['enqueue', origin, target, instruction]);
      return { requestId: 'r1', state: 'queued' };
    },
    get(id) { return id === 'r1' ? { requestId: id, state: 'running' } : undefined; },
  };
  const tools = delegationTools(delegations, id => ({ threadId: 't', branchId: id }), id => id === 'yes');
  assert.deepEqual(tools.map(tool => tool.name), ['list_ambient_assistants', 'list_code_computers', 'delegate_task', 'delegation_status', 'list_delegations']);
  for (const tool of tools) assert.doesNotMatch(tool.name + tool.description, /fairy/i);
  const [ambient, code, delegate, status] = tools;

  assert.match(ambient.description, /always-on personal agent/);
  const listed = JSON.parse(await ambient.execute({}, {}));
  assert.deepEqual(listed, { assistants: [
    { id: 'work', name: 'Work', description: 'Track the release' },
    { id: 'news', name: 'News', description: '' }] });
  assert.equal(listedAssistants({ assistants: [] }).note, 'No Ambient assistant exists yet.');
  assert.equal(listedAssistants(null).assistants.length, 0);
  assert.equal(listedAssistants({ assistants: [{ id: 'long', name: 'L', instruction: 'x'.repeat(500) }] }).assistants[0].description.length, 400);

  assert.deepEqual(JSON.parse(await code.execute({ device_id: 'mac1' }, {})), { devices: ['mac1'] });
  assert.deepEqual(calls, [['ambient', '/api/ambient/assistants'], ['code', '/internal/v1/code-targets/mac1']]);

  const agent = { agent: { id: 'yes' } };
  assert.deepEqual(JSON.parse(await delegate.execute({ module: 'ambient', assistant_id: 'work', instruction: 'Summarize' }, agent)),
    { requestId: 'r1', state: 'queued' });
  assert.deepEqual(calls.at(-1), ['enqueue', { threadId: 't', branchId: 'yes' }, { module: 'ambient', assistantId: 'work' }, 'Summarize']);
  await assert.rejects(delegate.execute({ module: 'code', device_id: 'bad id', workspace_id: 'repo', instruction: 'x' }, agent), { status: 400 });
  await assert.rejects(delegate.execute({ module: 'code', device_id: 'mac1', workspace_id: 'repo', instruction: 'x' },
    { agent: { id: 'no' } }), /cannot delegate another task/);

  // The receipt distinguishes an unfinished delegation and stays scoped to the originating branch.
  assert.deepEqual(JSON.parse(await status.execute({ request_id: 'r1' }, agent)), { requestId: 'r1', state: 'running' });
  await assert.rejects(status.execute({ request_id: 'r0' }, agent), /not found in this branch/);
});

test('search_ambient_message asks Ambient for the context of every hit', async () => {
  const calls = [];
  const hits = [{ ref: 'A-1a2b3c4d', assistant_id: 'work', role: 'assistant', text: 'The budget is ready.', context: [{ role: 'user', text: 'Plan the budget' }, { role: 'assistant', text: 'The budget is ready.', hit: true }] }];
  const search = ambientMessageSearch({ async remote(module, path, payload) { calls.push([module, path, payload]); return { hits }; } });
  assert.equal(search.name, 'search_ambient_message');
  assert.doesNotMatch(search.name + search.description, /fairy/i);
  assert.match(search.description, /up to 4 visible messages before and after/);
  assert.deepEqual(Object.keys(search.parameters.properties), ['query', 'regex', 'case_sensitive', 'assistant_id', 'after', 'before', 'limit', 'cursor']);
  assert.deepEqual(JSON.parse(await search.execute({ query: 'budget', assistant_id: 'work' }, {})), { hits });
  assert.deepEqual(calls, [['ambient', '/internal/v1/messages/search', { query: 'budget', assistant_id: 'work' }]]);
});

test('read_ambient_excerpt forwards the exact anchor, bounds, cursor and cancellation signal', async () => {
  const calls = [];
  const args = { ref: 'A-1a2b3c4d', before: 2, after: 1, cursor: 2400 };
  const { signal } = new AbortController();
  const page = { hits: [{ message_id: 'm', excerpt: 'original' }], next_cursor: 4800 };
  const tool = ambientMessageExcerpt({ async remote(...params) { calls.push(params); return page; } });
  assert.equal(tool.name, 'read_ambient_excerpt');
  assert.deepEqual(JSON.parse(await tool.execute(args, { signal })), page);
  await assert.rejects(tool.execute({ ...args, after: 11 }, { signal }), /Invalid arguments/);
  await assert.rejects(tool.execute({ chat_id: 'private' }, { signal }), /unexpected property/);
  assert.deepEqual(calls, [['ambient', '/internal/v1/messages/excerpt', args, signal]]);
});
