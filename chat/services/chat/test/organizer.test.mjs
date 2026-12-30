import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classifyFirstMessage } from '../dist/host/classification.mjs';
import { loadModelSettings } from '../dist/host/model-settings.mjs';
import { ThreadStore, threadTitle } from '../dist/host/store.mjs';

function index(t) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-chat-collections-'));
  t.after(() => rmSync(directory, { recursive: true }));
  return join(directory, 'chat-threads.json');
}

function pending(id) {
  return { id, title: null, firstMessage: 'First user message', branches: [], membership: { source: 'pending', collectionId: null } };
}

test('refuses unrecognized thread indexes without replacing the saved data', t => {
  const path = index(t);
  const current = { threads: [pending('one')], collections: [], searchRevision: 1 };
  for (const invalid of [null, current.threads, { threads: [], collections: [] },
    ...[-1, null, '1', 1.5].map(searchRevision => ({ ...current, searchRevision })),
    ...[undefined, {}, { source: 'manual' }, { source: 'unknown', collectionId: null }, { source: 'fork', collectionId: 1 }]
      .map(membership => ({ ...current, threads: [{ ...pending('one'), membership }] })),
    { ...current, threads: [{ ...pending('one'), memorySpaceId: 'old' }] },
    { ...current, collections: [{ id: 'p', kind: 'project', name: 'P', description: '', memorySpace: 'dedicated' }] },
  ]) {
    writeFileSync(path, JSON.stringify(invalid));
    assert.throws(() => new ThreadStore(path), /Invalid Chat thread index/);
    assert.equal(readFileSync(path, 'utf8'), JSON.stringify(invalid));
  }
});

test('persists split, merge, deletion and operation receipts without removing threads', t => {
  const path = index(t);
  const store = new ThreadStore(path);
  const receipt = { key: 'create', fingerprint: 'original' };
  store.save({ ...pending('existing'), forkReceipt: receipt, branches: [{ id: 'branch', title: 'Edited', sessionId: 's', turnReceipt: receipt }] });
  const source = store.createCollection('group', 'Planning', '');
  const project = store.createCollection('project', 'Build', 'Release work');
  const destination = store.createCollection('group', 'Work', '');
  assert.throws(() => store.createCollection('group', 'build', ''), { status: 409 });
  store.save(pending('new'));
  store.assign('existing', source.id);
  store.assign('new', source.id);
  const split = store.splitGroup(source.id, ['new'], 'Scheduling', '');
  assert.equal(store.get('existing').membership.collectionId, source.id);
  assert.equal(store.get('new').membership.collectionId, split.id);
  assert.throws(() => store.mergeGroup(split.id, project.id), { status: 400 });
  store.mergeGroup(split.id, destination.id);
  store.renameCollection(destination.id, 'Team', 'Shared planning');
  store.removeCollection(source.id);

  const reloaded = new ThreadStore(path);
  assert.equal(reloaded.collection(destination.id).name, 'Team');
  assert.deepEqual(reloaded.get('existing').membership, { collectionId: null, source: 'manual' });
  assert.deepEqual(reloaded.get('new').membership, { collectionId: destination.id, source: 'manual' });
  assert.equal(reloaded.collection(project.id).description, 'Release work');
  assert.equal(reloaded.collections.length, 2);
  assert.deepEqual(reloaded.get('existing').forkReceipt, receipt);
  assert.deepEqual(reloaded.get('existing').branches[0].turnReceipt, receipt);
});

for (const kind of ['group', 'project']) {
  test(`${kind} deletion requires the current name and removes every member atomically after validation`, t => {
    const path = index(t);
    const store = new ThreadStore(path);
    const collection = store.createCollection(kind, 'Cooking', '');
    const outside = store.createCollection(kind, 'Work', '');
    for (const [id, archived] of [['active', false], ['archived', true], ['outside', false]]) {
      store.save({ ...pending(id), archived });
      store.assign(id, id === 'outside' ? outside.id : collection.id);
    }
    const checkThread = thread => {
      if (thread.archived) throw new Error('Chat is busy');
    };
    assert.throws(() => store.deleteCollection(collection.id, 'cooking', checkThread), { status: 409 });
    assert.throws(() => store.deleteCollection(collection.id, collection.name, checkThread), /Chat is busy/);
    assert.equal(new ThreadStore(path).threads.length, 3);
    assert.equal(new ThreadStore(path).collection(collection.id).name, collection.name);
    const deleted = store.deleteCollection(collection.id, collection.name, () => {});
    assert.deepEqual(new Set(deleted.map(thread => thread.id)), new Set(['active', 'archived']));
    const reloaded = new ThreadStore(path);
    assert.deepEqual(reloaded.threads.map(thread => thread.id), ['outside']);
    assert.deepEqual(reloaded.collections.map(item => item.id), [outside.id]);
  });
}

test('manual removal wins over late classification, and simultaneous suggestions reuse one group', t => {
  const store = new ThreadStore(index(t));
  for (const id of ['one', 'two', 'three', 'four']) store.save(pending(id));
  const project = store.createCollection('project', 'Kitchen renovation', '');
  store.finishNaming('one', 'Cabinet layout');
  store.file('one', { id: project.id });
  store.assign('two', null);
  store.updateThread('two', { title: 'Manual title' });
  store.finishNaming('two', 'Generated title');
  store.file('two', { name: 'Ignore', description: 'Not applied' });
  store.finishNaming('three', 'Weekly lunches');
  store.file('three', { name: 'Meal planning', description: 'Food preparation' });
  store.finishNaming('four', 'Dinner menu');
  store.file('four', { name: 'Meal Planning', description: 'Meal ideas' });
  assert.equal(store.get('one').membership.collectionId, project.id);
  assert.deepEqual(store.get('two').membership, { collectionId: null, source: 'manual' });
  assert.equal(store.get('three').membership.collectionId, store.get('four').membership.collectionId);
  assert.equal(store.collections.length, 2);
  assert.equal(store.get('two').title, 'Manual title');
  assert.equal(store.get('one').title, 'Cabinet layout');
  assert.equal(store.get('one').firstMessage, undefined);
  assert.equal(store.collection(store.get('three').membership.collectionId).kind, 'group');
});

test('projects and groups share a persistent order without changing chat membership', t => {
  const path = index(t);
  const store = new ThreadStore(path);
  const work = store.createCollection('project', 'Work', '');
  const cooking = store.createCollection('group', 'Cooking', '');
  const travel = store.createCollection('project', 'Travel', '');
  store.save(pending('chat'));
  store.assign('chat', cooking.id);
  assert.throws(() => store.moveCollection(work.id, 'missing', 'after'), { status: 404 });
  assert.throws(() => store.moveCollection(work.id, cooking.id, 'unknown'), { status: 400 });
  store.moveCollection(work.id, travel.id, 'after');
  store.moveCollection(travel.id, cooking.id, 'before');
  store.moveCollection(work.id, work.id, 'after');
  const reloaded = new ThreadStore(path);
  assert.deepEqual(reloaded.collections.map(item => item.id), [travel.id, cooking.id, work.id]);
  assert.equal(reloaded.get('chat').membership.collectionId, cooking.id);
});

test('classifier keeps the fixed prefix and complete uniform group catalog ahead of the first message', async () => {
  const route = { provider: 'test', model: 'selected-model', sessionId: 'session-auto' };
  const collections = [
    { id: 'project-id', kind: 'project', name: 'Build', description: 'Release work' },
    { id: 'group-id', kind: 'group', name: 'Cooking', description: '' },
  ];
  const prefixes = new Set();
  async function classify(response, firstMessage = 'Chat prompt', reason = 'stop') {
    return classifyFirstMessage(async function* (options) {
      assert.equal(options.model, route.model);
      assert.equal(options.sessionId, 'session-auto');
      assert.equal(options.reasoningEffort, 'low');
      assert.equal(options.maxTokens, undefined);
      assert.equal(options.tools, undefined);
      const input = options.messages[0].content[0].text;
      assert.deepEqual(JSON.parse(input), {
        groups: collections.map(({ name, description }) => ({ name, description })),
        firstMessage,
      });
      prefixes.add(options.system + input.slice(0, input.lastIndexOf('"firstMessage":')));
      yield { type: 'text-delta', text: response };
      yield { type: 'finish', reason: { kind: reason } };
    }, route, collections, firstMessage);
  }
  const existing = { title: 'Release notes', group: { name: 'Build' } };
  const created = { title: 'Trip itinerary', group: { name: 'Travel', description: 'Trip planning' } };
  assert.deepEqual(await classify(JSON.stringify(existing)), { title: existing.title, group: { id: 'project-id' } });
  assert.deepEqual(await classify('{"title":"Lunch","group":{"name":"Cooking"}}'), { title: 'Lunch', group: { id: 'group-id' } });
  assert.deepEqual(await classify('{"title":"Lunch","group":{"name":"Cooking","description":""}}'), { title: 'Lunch', group: { id: 'group-id' } });
  assert.equal(await classify('{"title":"Trip","group":{"name":"Travel","description":""}}'), undefined);
  for (const name of [null, 1, '', 'Cooking tips', 'group-id']) {
    assert.equal(await classify(JSON.stringify({ title: 'Lunch', group: { name } })), undefined);
  }
  assert.equal(await classify(JSON.stringify(created), 'Plan a trip'), undefined, 'memory selection cannot propose a new group');
  assert.equal(await classify('{}', 'Hi'), null);
  assert.equal(await classify('{"title":"Notes","group":null}'), undefined);
  assert.equal(await classify('{"title":"Notes","other":true}'), undefined);
  assert.equal(await classify('{"title":"Notes","group":{"id":"missing"}}'), undefined);
  assert.equal(await classify('{"title":"Notes","group":{"name":"Build","kind":"project"}}'), undefined);
  assert.equal(await classify(JSON.stringify(existing), 'Chat prompt', 'max-tokens'), undefined);
  assert.equal(prefixes.size, 1);
});

test('a rename during classification does not redirect filing to the new owner of the old name', async t => {
  const store = new ThreadStore(index(t));
  const project = store.createCollection('project', 'Garden', 'Plants');
  store.save(pending('chat'));
  const result = await classifyFirstMessage(async function* () {
    store.renameCollection(project.id, 'Orchard', 'Fruit trees');
    store.createCollection('group', 'Garden', 'Landscaping');
    yield { type: 'text-delta', text: JSON.stringify({ title: 'Pear trees', group: { name: 'Garden', description: 'Plants' } }) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }, { provider: 'test', model: 'example', sessionId: 'session' }, store.collections, 'When do pears bloom?');
  store.finishNaming('chat', result.title);
  assert.equal(result.group.id, project.id);
  assert.equal(store.get('chat').membership.collectionId, null);
  assert.equal(store.collection(project.id).description, 'Fruit trees');
});

test('a one-off first message keeps its generated title without creating a collection or retrying filing', async t => {
  const path = index(t);
  const store = new ThreadStore(path);
  store.createCollection('group', 'Cycling', 'Bike maintenance');
  store.save(pending('once'));
  const result = await classifyFirstMessage(async function* () {
    yield { type: 'text-delta', text: '{"title":"  Sort these names  "}' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }, { provider: 'test', model: 'example', sessionId: 'session' }, store.collections, 'Put these names in alphabetical order');
  store.finishNaming('once', result.title);
  store.file('once');
  const reloaded = new ThreadStore(path);
  const thread = reloaded.get('once');
  assert.equal(thread.title, 'Sort these names');
  assert.equal(thread.firstMessage, undefined);
  assert.deepEqual(thread.membership, { source: 'auto', collectionId: null });
  assert.equal(reloaded.collections.length, 1);
});

test('a large personal catalog still permits a new subject and leaves one-off chats outside it', async t => {
  const path = index(t);
  const store = new ThreadStore(path);
  const names = ['Cooking', 'Travel', 'Hardware', 'Photography', 'Programming', 'Books', 'Health', 'Finance',
    'Gardening', 'Science', 'Sports', 'Music', 'Films', 'Languages', 'Games', 'Pets'];
  for (const name of names) store.createCollection('group', name, '');
  for (const id of ['once', 'ongoing']) store.save(pending(id));
  store.finishNaming('once', 'Time in Madrid');
  store.finishNaming('ongoing', 'Pottery practice');
  store.file('once');
  store.file('ongoing', { name: 'Ceramics', description: 'Clay, glazes and firing' });
  const saved = new ThreadStore(path);
  assert.equal(saved.get('once').membership.collectionId, null);
  assert.equal(saved.get('once').title, 'Time in Madrid');
  assert.equal(saved.collections.length, names.length + 1);
  assert.equal(saved.collection(saved.get('ongoing').membership.collectionId).name, 'Ceramics');
});

test('assigned chats request only a title and reject grouping fields', async () => {
  async function name(response, firstMessage = 'Plan a release') {
    return classifyFirstMessage(async function* (options) {
      assert.equal(options.reasoningEffort, 'low');
      assert.equal(options.sessionId, 'session-title');
      assert.doesNotMatch(options.system, /group|project/i);
      assert.equal(options.messages[0].content[0].text, JSON.stringify({ firstMessage }));
      yield { type: 'text-delta', text: response };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }, { provider: 'test', model: 'test', sessionId: 'session-title' }, undefined, firstMessage);
  }
  assert.deepEqual(await name('{"title":"Release plan"}'), { title: 'Release plan' });
  assert.equal(await name('{}', 'Hi'), null);
  assert.equal(await name('{"title":"Release plan","group":{"id":"any"}}'), undefined);
});

test('chats without a generated title keep the first 30 characters of the first message', t => {
  const path = index(t);
  const store = new ThreadStore(path);
  const project = store.createCollection('project', 'Notes', 'Writing');
  const prefix = '你'.repeat(29) + '👩‍💻';
  store.save({ ...pending('greeting'), firstMessage: prefix + '好' });
  store.save({ ...pending('short'), firstMessage: 'Hi' });
  store.save(pending('manual'));
  store.assign('manual', project.id);
  assert.equal(threadTitle(store.get('greeting')), prefix);
  assert.equal(threadTitle(store.get('short')), 'Hi');
  store.finishNaming('greeting');
  store.finishNaming('short');
  store.file('greeting');
  const reloaded = new ThreadStore(path);
  const proposal = { title: 'A new title', group: { name: 'Another topic', description: 'Writing requests' } };
  reloaded.finishNaming('greeting', proposal.title);
  reloaded.file('greeting', proposal.group);
  reloaded.finishNaming('manual', proposal.title);
  assert.equal(reloaded.get('greeting').title, prefix);
  assert.equal(reloaded.get('greeting').firstMessage, undefined);
  assert.equal(reloaded.get('greeting').membership.collectionId, null);
  assert.equal(reloaded.get('short').title, 'Hi');
  assert.equal(reloaded.get('manual').title, proposal.title);
  assert.equal(reloaded.get('manual').membership.collectionId, project.id);
  assert.equal(reloaded.collections.length, 1);
});

test('organizer model settings persist and accept only assigned Chat models with Low thinking', async t => {
  const path = index(t);
  const initial = { provider: 'provider', model: 'small' };
  const catalog = async () => [
    { id: 'other', efforts: [{ id: 'high' }] },
    { id: 'small', efforts: [{ id: 'low' }] },
    { id: 'flash', name: 'Flash', efforts: [{ id: 'low' }] },
  ].map(entry => ({ ...entry, provider: initial.provider, model: entry.id }));
  const settings = loadModelSettings(path, catalog, initial);
  assert.deepEqual(await settings.get(), {
    organizerModel: 'small',
    models: [
      { id: 'small', name: undefined, ...initial },
      { id: 'flash', name: 'Flash', provider: initial.provider, model: 'flash' },
    ],
  });
  await assert.rejects(settings.change({ organizerModel: 'other' }), { status: 400 });
  assert.equal((await settings.change({ organizerModel: 'flash' })).organizerModel, 'flash');
  const reloaded = loadModelSettings(path, catalog, initial);
  assert.equal((await reloaded.get()).organizerModel, 'flash');
  assert.equal((await reloaded.change({ organizerModel: null })).organizerModel, 'small');
  assert.equal((await loadModelSettings(path, catalog, initial).get()).organizerModel, 'small');
  assert.deepEqual(await loadModelSettings(path, async () => [], initial).get(), { organizerModel: null, models: [] });
});

test('a provider model name cannot select an organizer by alias', async t => {
  const path = index(t);
  const initial = { provider: 'provider', model: 'small' };
  const catalog = async () => ['small', 'large'].map(model => ({
    provider: initial.provider, model, id: 'provider:' + model, efforts: [{ id: 'low' }],
  }));
  writeFileSync(path, JSON.stringify({ organizerModel: 'large' }));
  const settings = loadModelSettings(path, catalog, initial);
  assert.equal((await settings.get()).organizerModel, 'provider:small');
  await assert.rejects(settings.change({ organizerModel: 'large' }), { status: 400 });
  assert.equal((await settings.change({ organizerModel: 'provider:large' })).organizerModel, 'provider:large');
});

test('Chat and Ambient persist independent assignments and fall back only within their own lists', async t => {
  const path = index(t);
  const initial = { provider: 'original', model: 'flash' };
  const flash = { id: 'flash', ...initial, efforts: [{ id: 'low' }] };
  const pro = { ...flash, id: 'pro', model: 'pro' };
  const ambient = { ...flash, id: 'other:small', provider: 'other', model: 'small' };
  let entries = [flash, pro, ambient];
  const catalog = async () => entries;
  const settings = loadModelSettings(path, catalog, initial);
  assert.deepEqual(await settings.forSurface('chat'), { defaultModel: 'flash', models: [flash, pro] });
  assert.deepEqual(await settings.forSurface('ambient'), { defaultModel: '', models: [] });
  const assignments = {
    chat: { models: ['flash', 'pro'], defaultModel: 'pro' },
    ambient: { models: ['other:small'], defaultModel: 'other:small' },
  };
  await assert.rejects(settings.change({ assignments: {
    ...assignments, chat: { models: ['pro'], defaultModel: 'flash' },
  } }), { status: 400 });
  await assert.rejects(settings.change({ assignments: {
    ...assignments, ambient: { models: ['missing'], defaultModel: 'missing' },
  } }), { status: 400 });
  await assert.rejects(settings.change({ assignments, organizerModel: 'other:small' }), { status: 400 });
  await settings.change({ assignments, organizerModel: 'pro' });
  const reloaded = loadModelSettings(path, catalog, initial);
  assert.deepEqual((await reloaded.manage()).assignments, assignments);
  entries = [flash, ambient];
  assert.deepEqual(await reloaded.forSurface('chat'), { defaultModel: 'flash', models: [flash] });
  assert.deepEqual(await reloaded.forSurface('ambient'), { defaultModel: 'other:small', models: [ambient] });
  assert.equal((await reloaded.get()).organizerModel, 'flash');
  const differentSeed = loadModelSettings(path, catalog, { provider: 'other', model: 'small' });
  assert.deepEqual(await differentSeed.forSurface('chat'), { defaultModel: 'flash', models: [flash] });
});

test('renaming and archiving keep chat membership, and deleted chats stay out of the saved index', t => {
  const path = index(t);
  const store = new ThreadStore(path);
  const project = store.createCollection('project', 'Research', '');
  const thread = { ...pending('chat'), branches: [{ id: 'branch', title: 'Original' }] };
  store.save(thread);
  store.assign(thread.id, project.id);
  assert.throws(() => store.updateThread(thread.id, { title: '   ', archived: true }), { status: 400 });
  store.updateThread(thread.id, { title: '  Reading notes  ', archived: true });
  const reloaded = new ThreadStore(path);
  assert.equal(reloaded.get(thread.id).title, 'Reading notes');
  assert.equal(reloaded.get(thread.id).archived, true);
  assert.equal(reloaded.get(thread.id).membership.collectionId, project.id);
  assert.deepEqual(reloaded.get(thread.id).branches, thread.branches);
  reloaded.updateThread(thread.id, { archived: false });
  assert.equal(reloaded.get(thread.id).archived, false);
  reloaded.deleteThread(thread.id);
  reloaded.finishNaming(thread.id, 'Unused');
  reloaded.file(thread.id, { name: 'Unused', description: 'Unused group' });
  assert.equal(new ThreadStore(path).get(thread.id), undefined);
  assert.equal(new ThreadStore(path).collections.length, 1);
});

test('AI search revision advances only for new conversations and survives a reload', t => {
  const path = index(t);
  const store = new ThreadStore(path);
  const thread = pending('first');
  store.save(thread);
  const initial = store.searchRevision;
  assert.equal(initial, 1);
  store.save({ ...thread, title: 'Reply received', branches: [{ id: 'edited', title: 'Edited' }] });
  store.updateThread(thread.id, { archived: true });
  assert.equal(store.searchRevision, initial);
  store.save(pending('another'));
  store.deleteThread('another');
  assert.equal(new ThreadStore(path).searchRevision, initial + 1);
});

test('filing notifications follow current membership across a chat’s life', t => {
  const path = index(t);
  const store = new ThreadStore(path);
  store.save({ ...pending('existing'), membership: { source: 'manual', collectionId: null } });
  const group = store.createCollection('group', 'Planning', '');
  const changes = [];
  store.onFilingChange = (id, thread) => changes.push([id, thread?.membership.collectionId]);
  store.assign('existing', group.id);
  store.removeCollection(group.id);
  assert.equal(new ThreadStore(path).get('existing').membership.collectionId, null);
  store.deleteThread('existing');
  assert.deepEqual(changes, [['existing', group.id], ['existing', null], ['existing', undefined]]);
});
