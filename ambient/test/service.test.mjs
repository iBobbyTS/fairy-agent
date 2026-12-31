import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { buildRunInstruction } from '../src/driver.mjs';
import { fixture, httpCall, testModel, artifactDriver } from './service-fixture.mjs';

test('standing instructions are scoped to one Assistant and can be edited or cleared', async t => {
  const seen = [];
  const testRun = fixture({async run({assistant, instruction}) {
    seen.push([assistant.id, assistant.instruction, instruction]);
    return 'Done';
  }});
  t.after(() => testRun.close());
  const {service} = testRun;
  const work = service.createAssistant({name: 'Work', instruction: '  Use project names.\nReply in Chinese.  '});
  const school = service.createAssistant({name: 'School'});
  assert.equal(service.editAssistant(work.id, {name: 'Projects'}).instruction, 'Use project names.\nReply in Chinese.');
  assert.equal(service.editAssistant(school.id, {instruction: 'Cite the syllabus.'}).name, 'School');
  service.enqueueUser(work.id, {text: 'Summarize'});
  service.enqueueUser(school.id, {text: 'Summarize'});
  await setImmediate();
  assert.deepEqual(new Map(seen.map(([id, standing, task]) => [id, [standing, task]])), new Map([
    [work.id, ['Use project names.\nReply in Chinese.', 'Summarize']],
    [school.id, ['Cite the syllabus.', 'Summarize']],
  ]));
  assert.equal(service.editAssistant(work.id, {instruction: ''}).instruction, '');
  assert.throws(() => service.editAssistant(work.id, {instruction: null}), {status: 400});
});

test('assistant presets persist separately from human instructions and never enable child writes', async t => {
  const f = fixture({}); t.after(() => f.close());
  const owner = f.service.createAssistant({name: 'Build', instruction: 'Use my laptop.'});
  assert.equal(owner.preset, 'personal');
  const manager = f.service.editAssistant(owner.id, {preset: 'code_manager'});
  assert.equal(f.service.editAssistant(owner.id, {name: 'Projects'}).preset, 'code_manager');
  assert.throws(() => f.service.editAssistant(owner.id, {preset: 'admin'}), {status: 400});
  const prompt = (assistant, kind = 'message') => buildRunInstruction({ assistant, run: {kind}, instruction: 'Review' });
  assert.match(prompt(owner), /Personal assistant:/);
  assert.match(prompt(manager), /independent projects/);
  assert.match(prompt(manager), /Within one project.*disjoint write scopes/);
  assert.match(prompt(manager), /Use my laptop/);
  assert.doesNotMatch(prompt(manager, 'subagent'), /Code manager:/);
});

test('list_ambient_assistants lists every assistant for the model and marks the current one', async t => {
  testModel(t);
  let listed;
  const harness = artifactDriver(async () => {
    const list = harness.registered.find(item => item.name === 'list_ambient_assistants');
    assert.ok(list, 'list_ambient_assistants is registered');
    assert.match(list.description, /always-on personal agent/);
    assert.match(harness.registered.find(item => item.name === 'delegate_task').description, /list_code_computers/);
    assert.ok(harness.registered.some(item => item.name === 'list_code_computers'), 'list_code_computers is registered');
    assert.equal(harness.registered.some(item => ['ambient', 'code_targets'].includes(item.name)), false, 'the earlier names are gone');
    // Web search, page reading and image generation are shared with Chat through the provider
    // registry; every inherited global tool stays masked.
    assert.deepEqual(harness.restricted, {allow: []});
    for (const name of ['list_scheduled_tasks', 'create_scheduled_task', 'edit_scheduled_task', 'delete_scheduled_task']) {
      assert.ok(harness.registered.some(item => item.name === name), name + ' is registered');
    }
    for (const item of harness.registered) assert.doesNotMatch(item.name, /fairy/i);
    listed = JSON.parse(await list.execute({}, { agent: harness.agent }));
  });
  const f = fixture(harness.driver, [], undefined, []);
  t.after(async () => { await f.close(); await harness.driver.close(); });
  const work = f.service.createAssistant({name: 'Work', instruction: 'Track the release.'});
  const school = f.service.createAssistant({name: 'School', instruction: 'x'.repeat(450)});
  f.service.enqueueUser(work.id, {text: 'Which assistants exist?'});
  for (let i = 0; i < 20 && !listed; i++) await setImmediate();
  assert.deepEqual(listed, {assistants: [
    {id: work.id, name: 'Work', current: true, description: 'Track the release.'},
    {id: school.id, name: 'School', current: false, description: 'x'.repeat(400)},
  ]});
});

test('per-assistant models and history limits round-trip through HTTP without publishing credentials', async t => {
  const models = [{ id: 'reasoner', name: 'Reasoner' }, { id: 'fast', name: 'Fast' }];
  const f = fixture({ models: () => ({ models, defaultModel: 'fast' }) });
  t.after(() => f.close());
  const api = httpCall(f.service);
  const path = '/api/ambient/assistants';
  assert.deepEqual(await api('GET', '/api/ambient/models'), [200, { models, defaultModel: 'fast' }]);
  const [status, { assistant }] = await api('POST', path, { name: 'Work', mainModelId: 'reasoner', classifierModelId: 'fast' });
  assert.equal(status, 201);
  const url = path + '/' + assistant.id;
  assert.deepEqual([assistant.emailThreadCount, assistant.emailCharacterLimit, assistant.chatHistoryCount], [10, 40000, 30]);
  const changes = { emailThreadCount: 2, emailCharacterLimit: 600, chatHistoryCount: 0, classifierModelId: null };
  assert.deepEqual(await api('PATCH', url, changes), [200, { assistant: { ...assistant, ...changes } }]);
  for (const invalid of [{ mainModelId: 'unassigned' }, { classifierModelId: {} }, { emailThreadCount: 11 },
    { emailCharacterLimit: 40001 }, { emailThreadCount: 0 }, { chatHistoryCount: 0.2 }, { chatHistoryCount: 31 }]) {
    assert.equal((await api('PATCH', url, invalid))[0], 400);
  }
  assert.deepEqual(await api('GET', url), [200, { assistant: { ...assistant, ...changes } }]);
});
