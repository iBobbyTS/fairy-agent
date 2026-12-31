import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Readable } from 'node:stream';
import { HttpError } from '../src/interop.mjs';
import { createHttpHandler } from '../src/http.mjs';
import { fixture, testModel, artifactDriver } from './service-fixture.mjs';

test('search_ambient_message reaches the Assistant messages for the model and for a peer', async t => {
  const f = fixture({ async run(turn) {
    turn.notify('Working on the budget.', false);
    turn.notify('The budget is ready.', true);
    return 'Done';
  } });
  t.after(() => f.close());
  const work = f.service.createAssistant({ name: 'Budget planner' });
  const home = f.service.createAssistant({ name: 'Home' });
  f.service.enqueueUser(work.id, { text: 'Plan the budget for Q1' });
  await setImmediate();
  f.service.enqueueUser(work.id, { text: 'Thanks' });
  await setImmediate();
  f.service.enqueueUser(home.id, { text: 'Plan the garden' });
  await setImmediate();
  // Five messages of Work match and its name returns its latest message; Home only has the two replies.
  const { hits } = f.service.searchMessages({ query: 'budget' });
  assert.deepEqual(hits.map(hit => [hit.role, hit.text, hit.title_match ?? false, hit.context.length]), [
    ['user', 'Plan the budget for Q1', false, 5],
    ['assistant', 'Working on the budget.', false, 6],
    ['assistant', 'The budget is ready.', false, 6],
    ['assistant', 'Working on the budget.', false, 6],
    ['assistant', 'The budget is ready.', false, 5],
    ['assistant', 'The budget is ready.', true, 5],
    ['assistant', 'Working on the budget.', false, 3],
    ['assistant', 'The budget is ready.', false, 3],
  ]);
  assert.deepEqual(hits.map(hit => hit.assistant_id), [work.id, work.id, work.id, work.id, work.id, work.id, home.id, home.id]);
  assert.equal(hits[0].assistant_name, 'Budget planner');
  assert.equal(hits[6].assistant_name, 'Home');
  assert.equal(hits[0].omitted_after, 1);
  assert.deepEqual(hits[4].context.map(item => item.role), ['assistant', 'assistant', 'user', 'assistant', 'assistant']);
  assert.equal(hits[4].omitted_before, 1);
  // A peer such as Chat reads the same search through the internal route.
  const token = 'peer-token-0123456789abcdef';
  const handler = createHttpHandler(f.service, { token });
  const call = async (method, url, body, auth = token) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url, headers: { authorization: 'Bearer ' + auth } });
    const res = { statusCode: 200, setHeader() {}, end(value) { this.body = value; } };
    await handler(req, res);
    return [res.statusCode, JSON.parse(res.body)];
  };
  const [status, body] = await call('POST', '/internal/v1/messages/search', { query: 'garden', assistant_id: home.id });
  assert.equal(status, 200);
  assert.deepEqual(body.hits.map(hit => [hit.assistant_id, hit.text, hit.context.map(item => item.role)]),
    [[home.id, 'Plan the garden', ['user', 'assistant', 'assistant']]]);
  const path = '/internal/v1/messages/excerpt';
  const args = { ref: body.hits[0].ref, before: 0, after: 0 };
  assert.deepEqual(await call('POST', path, args), [200, f.service.readAmbientExcerpt(args)]);
  assert.match(f.service.readAmbientExcerpt(args).hits[0].excerpt, /Plan the garden/);
  assert.equal((await call('GET', path))[0], 405);
  assert.equal((await call('POST', path, args, 'wrong'))[0], 401);
  assert.equal((await call('POST', path, { ...args, assistant_id: work.id }))[0], 404);
  assert.equal((await call('POST', path, { ref: 'H-1a2b3c4d' }))[0], 404);
  assert.deepEqual(await call('GET', '/internal/v1/messages/search'), [405, { error: 'Method not allowed.' }]);
  assert.deepEqual(await call('POST', '/internal/v1/messages/search', {}, 'wrong'), [401, { error: 'Authentication required.' }]);
  assert.deepEqual(await call('POST', '/internal/v1/messages/search', { query: '' }), [400, { error: 'Enter a message search of up to 180 characters.' }]);
});

test('search_ambient_message, list_code_computers and artifact_edit pass their arguments to the run', async t => {
  testModel(t);
  const calls = [];
  const clean = fields => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  const saved = { id: 'doc-1', kind: 'document', title: 'Plan', revisionId: 'revision-2', versionId: 'group-1', changed: true, uncommitted: false, replaced: 1 };
  const harness = artifactDriver(async () => {
    const { registered, available, agent } = harness;
    const byName = name => registered.find(item => item.name === name);
    const search = byName('search_ambient_message');
    assert.deepEqual(Object.keys(search.parameters.properties), ['query', 'regex', 'case_sensitive', 'assistant_id', 'after', 'before', 'limit', 'cursor']);
    assert.equal(available(search.name), true);
    const excerpt = byName('read_ambient_excerpt');
    assert.ok(available(excerpt.name));
    assert.deepEqual(JSON.parse(await excerpt.execute({ ref: 'A-1', cursor: 8 }, { agent })), { hits: [{ excerpt: 'report' }] });
    await assert.rejects(excerpt.execute({ ref: 'A-1' }, { agent: { id: agent.id } }), /unavailable/);
    const calculator = byName('calculate');
    assert.deepEqual(await calculator.execute({ expression: 'ceil(0.07*100)' }, { agent }), { text: '7' });
    await assert.rejects(calculator.execute({ expression: '1' }, { agent, parent: {} }), /unavailable/);
    const time = await byName('convert_time').execute({ instant: '2025-12-31T18:15Z', time_zone: 'Asia/Kathmandu' }, { agent });
    assert.match(time.text, /2026-01-01 00:00:00 GMT[+]05:45/);
    assert.equal(available(search.name, { id: 'someone-else' }), false);
    assert.equal(await search.execute({ query: 'budget', assistant_id: 'a1' }, { agent }), '{"hits":[],"truncated":false}');
    assert.deepEqual(await byName('list_code_computers').execute({ device_id: 'mac1' }, { agent }), '{"devices":["mac1"]}');
    const edit = byName('artifact_edit');
    assert.deepEqual(Object.keys(edit.parameters.properties), ['id', 'old_string', 'new_string', 'replace_all', 'text', 'title', 'base_revision_id']);
    assert.equal(registered.some(item => ['artifact_create_document', 'artifact_edit_document', 'ambient', 'code_targets', 'notify_user'].includes(item.name)), false);
    await assert.rejects(() => edit.execute({ id: 'doc-1', base_revision_id: 'revision-1', text: 'x', operationId: 'fake' }, { agent }), /unexpected property/);
    assert.deepEqual(await edit.execute({ id: 'doc-1', old_string: 'draft', new_string: 'final', base_revision_id: 'revision-1' }, { agent, callId: 'replace' }), saved);
    const large = await edit.execute({ id: 'doc-1', text: '# Plan', title: 'Plan v2', base_revision_id: 'revision-2' }, { agent, callId: 'rewrite' });
    assert.deepEqual(large, saved);
    assert.deepEqual(JSON.parse(edit.output.render({}, large)[0].text), saved);
  });
  t.after(() => harness.driver.close());
  await harness.driver.run({ assistant: { id: 'assistant-1', name: 'Work' }, run: { id: 'run-1', kind: 'message' }, instruction: 'Edit the plan',
    availableSources: [], signal: new AbortController().signal,
    readAmbientExcerpt(args) { calls.push(['excerpt', args]); return { hits: [{ excerpt: 'report' }] }; },
    searchAmbientMessages(args) { calls.push(['search', args]); return { hits: [], truncated: false }; },
    codeTargets(key) { calls.push(['code', key]); return { devices: ['mac1'] }; },
    async artifactAction(action, fields, signal, callId) {
      calls.push([action, clean(fields), callId]);
      return fields.text ? { ...saved, markdown: 'x'.repeat(120_000) } : saved;
    },
  });
  assert.deepEqual(calls, [
    ['excerpt', { ref: 'A-1', cursor: 8 }],
    ['search', { query: 'budget', assistant_id: 'a1' }],
    ['code', 'mac1'],
    ['edit', { id: 'doc-1', old_string: 'draft', new_string: 'final', baseRevisionId: 'revision-1' }, 'replace'],
    ['edit', { id: 'doc-1', text: '# Plan', title: 'Plan v2', baseRevisionId: 'revision-2' }, 'rewrite'],
  ]);
  // A turn without the search keeps the tool out of the model's reach.
  const bare = artifactDriver(async () => {
    assert.equal(bare.available('search_ambient_message'), false);
    assert.equal(bare.available('read_ambient_excerpt'), false);
  });
  t.after(() => bare.driver.close());
  await bare.driver.run({ assistant: { id: 'assistant-2', name: 'Work' }, run: { id: 'run-2', kind: 'message' },
    instruction: 'Nothing', availableSources: [], signal: new AbortController().signal });
});

test('search tools expose search_type and forward scopes, incomplete results and service errors', async t => {
  testModel(t);
  const calls = [];
  const chatId = '11111111-1111-4111-8111-111111111111';
  const branchId = '22222222-2222-4222-8222-222222222222';
  const hit = { id: 'H-a1b2c3d4', chat_id: chatId, branch_id: branchId, message_id: 7, title: 'Release',
    project_id: null, role: 'user', date: '2026-12-01', excerpt: 'release' };
  const artifactResult = { search_type: 'exact_text', items: [], nextOffset: null, incomplete: true };
  let scriptError;
  let done = false;
  const harness = artifactDriver(async () => {
    try {
      const { registered, agent } = harness;
      const tool = name => registered.find(item => item.name === name);
      const chats = tool('search_chats');
      const artifacts = tool('artifact_search');
      const excerpt = tool('read_chat_excerpt');
      for (const field of [chats, artifacts].map(item => item.parameters.properties.search_type)) {
        assert.equal(field.type, 'string');
        assert.deepEqual(field.enum, ['exact_text', 'semantic']);
        assert.match(field.description, /semantic/i);
      }
      assert.match(chats.description, /user-authorized scope/);
      assert.match(chats.description, /combine.*search_type=semantic.*synonyms.*search_type=exact_text.*keywords.*numbers.*original names/i);
      assert.match(chats.description, /titles.*original user messages.*only extractive summaries of assistant replies/i);
      assert.match(chats.description, /full visible text/i);
      assert.match(chats.description, /verify the original messages with read_chat_excerpt/i);
      assert.match(chats.description, /incomplete/i);
      assert.ok(chats.description.includes('v\\d+\\.\\d+'));
      assert.match(artifacts.description, /search_type/);
      assert.match(artifacts.description, /titles only/i);
      assert.match(artifacts.description, /browse/i);
      assert.match(artifacts.description, /incomplete/i);
      const exec = { agent, signal: new AbortController().signal };
      assert.deepEqual(JSON.parse(await chats.execute({ query: 'release', regex: true, case_sensitive: true,
        project_id: 'project-1', chat_id: chatId, after: '2026-11-01', before: '2026-12-01', limit: 5 }, exec)), { hits: [], search_type: 'exact_text' });
      assert.deepEqual(JSON.parse(await chats.execute({ query: 'launch', search_type: 'semantic',
        project_id: 'project-1', chat_id: chatId, after: '2026-11-01', before: '2026-12-01', limit: 3 }, exec)),
        { hits: [hit], incomplete: true, search_type: 'semantic' });
      assert.deepEqual(JSON.parse(await excerpt.execute({ ref: hit.id, before: 1, after: 2 }, exec)),
        { hits: [{ ...hit, excerpt: 'release context' }], next_cursor: null });
      await assert.rejects(() => chats.execute({ query: 'launch', search_type: 'semantic', regex: true }, exec),
        error => error.status === 400 && /only with exact_text/.test(error.message));
      await assert.rejects(() => chats.execute({ query: 'launch', search_type: 'semantic', case_sensitive: true }, exec),
        error => error.status === 400 && /only with exact_text/.test(error.message));
      await assert.rejects(() => chats.execute({ query: 'unavailable', search_type: 'semantic' }, exec),
        error => error.status === 503 && /not enabled/.test(error.message));
      assert.deepEqual(JSON.parse(await artifacts.execute({ content: false, search_type: 'semantic', offset: 2,
        kind: 'document', project_id: 'project-1', thread_id: 'thread-1', assistant_id: 'assistant-1' }, exec)),
        { ...artifactResult, search_type: 'semantic' });
      assert.deepEqual(JSON.parse(await artifacts.execute({ query: '', content: false, search_type: 'exact_text' }, exec)),
        { ...artifactResult, search_type: 'exact_text' });
      assert.deepEqual(JSON.parse(await artifacts.execute({ query: 'report', content: true }, exec)), artifactResult);
      await assert.rejects(() => artifacts.execute({ query: 'unavailable', search_type: 'semantic' }, exec),
        error => error.status === 503 && /temporarily unavailable/.test(error.message));
    } catch (error) {
      scriptError = error;
      throw error;
    } finally {
      done = true;
    }
  });
  const f = fixture(harness.driver, [], { async chat(path, request) {
    if (path === '/internal/v1/personalization') return;
    const body = JSON.parse(JSON.stringify(request));
    calls.push([path, body]);
    if (path === '/internal/v1/chats/search') {
      if (body.search_type === 'semantic' && (body.regex === true || body.case_sensitive === true)) {
        throw new HttpError(400, 'Use regex and case_sensitive only with exact_text.');
      }
      if (body.query === 'unavailable') throw new HttpError(503, 'Semantic search is not enabled. Use exact_text.');
      return body.search_type === 'semantic' ? { hits: [hit], incomplete: true, search_type: 'semantic' } : { hits: [], search_type: 'exact_text' };
    }
    if (path === '/internal/v1/artifacts') {
      if (body.query === 'unavailable') {
        throw new HttpError(503, 'Semantic search is temporarily unavailable. Retry or use exact_text.');
      }
      return body.search_type === undefined ? artifactResult : { ...artifactResult, search_type: body.search_type };
    }
    if (path === '/internal/v1/chats/excerpt') {
      return { hits: [{ ...hit, excerpt: 'release context' }], next_cursor: null };
    }
    throw new Error('Unexpected Chat request: ' + path);
  } });
  t.after(async () => { await f.close(); await harness.driver.close(); });
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Find the release notes.' });
  for (let i = 0; i < 50 && !done; i++) await setImmediate();
  assert.equal(done, true, 'the tool script finished');
  if (scriptError) throw scriptError;
  assert.deepEqual(calls.map(([path]) => path), [
    '/internal/v1/chats/search', '/internal/v1/chats/search', '/internal/v1/chats/excerpt',
    '/internal/v1/chats/search', '/internal/v1/chats/search', '/internal/v1/chats/search',
    '/internal/v1/artifacts', '/internal/v1/artifacts', '/internal/v1/artifacts', '/internal/v1/artifacts',
  ]);
  assert.deepEqual(calls[0][1], { query: 'release', regex: true, case_sensitive: true, project_id: 'project-1',
    chat_id: chatId, after: '2026-11-01', before: '2026-12-01', limit: 5 });
  assert.equal(Object.hasOwn(calls[0][1], 'search_type'), false);
  assert.deepEqual(calls[1][1], { query: 'launch', search_type: 'semantic', project_id: 'project-1',
    chat_id: chatId, after: '2026-11-01', before: '2026-12-01', limit: 3 });
  assert.deepEqual(calls[2][1], { before: 1, after: 2, chat_id: chatId, branch_id: branchId, message_id: 7 });
  assert.deepEqual(calls[3][1], { query: 'launch', search_type: 'semantic', regex: true });
  assert.deepEqual(calls[4][1], { query: 'launch', search_type: 'semantic', case_sensitive: true });
  assert.deepEqual(calls[5][1], { query: 'unavailable', search_type: 'semantic' });
  assert.deepEqual(calls[6][1], { content: false, search_type: 'semantic', offset: 2, kind: 'document',
    projectId: 'project-1', threadId: 'thread-1', assistantId: 'assistant-1', action: 'search' });
  assert.deepEqual(calls[7][1], { query: '', content: false, search_type: 'exact_text', action: 'search' });
  assert.equal(Object.hasOwn(calls[8][1], 'search_type'), false);
  assert.deepEqual(calls[8][1], { query: 'report', content: true, action: 'search' });
  assert.deepEqual(calls[9][1], { query: 'unavailable', search_type: 'semantic', action: 'search' });
});

test('both searches require matching search_type even when the request uses the default', async t => {
  let failure;
  let done = false;
  const paths = [];
  const f = fixture({ async run(turn) {
    try {
      const rejected = (call, pattern) => assert.rejects(call,
        error => error.status === 502 && pattern.test(error.message));
      await assert.rejects(turn.searchChats({ exact: true }), { status: 400 });
      await assert.rejects(turn.artifactAction('search', { search_type: true }), { status: 400 });
      await rejected(() => turn.searchChats({ query: 'legacy', search_type: 'semantic' }, turn.signal), /does not support semantic search/);
      await rejected(() => turn.searchChats({ query: 'mismatch', search_type: 'semantic' }, turn.signal), /does not support semantic search/);
      await rejected(() => turn.searchChats({ query: 'legacy' }, turn.signal), /different search type/);
      await rejected(() => turn.searchChats({ query: 'legacy', search_type: 'exact_text' }, turn.signal), /different search type/);
      assert.deepEqual(await turn.searchChats({ query: 'confirmed', search_type: 'semantic' }, turn.signal),
        { hits: [], incomplete: true, search_type: 'semantic' });
      await rejected(() => turn.searchChats({ query: 'other', search_type: 'exact_text' }, turn.signal), /different search type/);
      await rejected(() => turn.artifactAction('search', { query: 'legacy', search_type: 'semantic' }, turn.signal), /does not support semantic search/);
      await rejected(() => turn.artifactAction('search', { query: 'mismatch', search_type: 'semantic' }, turn.signal), /does not support semantic search/);
      await rejected(() => turn.artifactAction('search', { query: 'legacy' }, turn.signal), /different search type/);
      await rejected(() => turn.artifactAction('search', { query: 'legacy', search_type: 'exact_text' }, turn.signal), /different search type/);
      assert.deepEqual(await turn.artifactAction('search', { query: 'confirmed', search_type: 'semantic' }, turn.signal),
        { items: [], incomplete: true, search_type: 'semantic' });
      await rejected(() => turn.artifactAction('search', { query: 'other', search_type: 'exact_text' }, turn.signal), /different search type/);
    } catch (error) { failure = error; throw error; } finally { done = true; }
  } }, [], { async chat(path, request) {
    if (path === '/internal/v1/personalization') return;
    paths.push(path);
    const body = JSON.parse(JSON.stringify(request));
    if (path === '/internal/v1/chats/search') {
      if (body.query === 'legacy') return { hits: [] };
      if (body.query === 'mismatch') return { hits: [], search_type: 'exact_text' };
      if (body.query === 'confirmed') return { hits: [], incomplete: true, search_type: 'semantic' };
      if (body.query === 'other') return { hits: [], search_type: 'semantic' };
    }
    if (path === '/internal/v1/artifacts') {
      if (body.query === 'legacy') return { items: [] };
      if (body.query === 'mismatch') return { items: [], search_type: 'exact_text' };
      if (body.query === 'confirmed') return { items: [], incomplete: true, search_type: 'semantic' };
      if (body.query === 'other') return { items: [], search_type: 'semantic' };
    }
    throw new Error('Unexpected Chat request: ' + path);
  } });
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Check the search response contract.' });
  for (let i = 0; i < 50 && !done; i++) await setImmediate();
  assert.equal(done, true, 'the service test script finished');
  if (failure) throw failure;
  assert.equal(paths.filter(path => path === '/internal/v1/chats/search').length, 6);
  assert.equal(paths.filter(path => path === '/internal/v1/artifacts').length, 6);
});
