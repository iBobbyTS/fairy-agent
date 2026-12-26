import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dreamClient, dreamSection, dreamSnapshot, recentSection, updateMemory } from '../dist/host/dream-client.mjs';
import { dreamJournal } from '../dist/host/dream-journal.mjs';
import { captureTurn, memoryChange, memoryText } from '../dist/host/memory-turn.mjs';
import { STEER_SOURCE, CONTINUE_SOURCE } from '../dist/host/projection.mjs';
import { classifyFirstMessage, firstTurnOrganizer } from '../dist/host/classification.mjs';
import { ThreadStore, chatScope } from '../dist/host/store.mjs';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'chat-dream-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new ThreadStore(join(home, 'threads.json'));
  const create = (id, collectionId = null) => store.save({ id, title: 'Topic ' + id,
    membership: { collectionId, source: 'manual' }, branches: [{ id: id + '-main' }] });
  return { store, create, path: join(home, 'journal.sqlite') };
}

test('pending first sends wait for one decision; manual filing never waits and timeout seals unfiled', async t => {
  const { store } = fixture(t);
  const group = store.createCollection('group', 'Trips', '');
  const pending = id => store.save({ id, title: null, branches: [{ id: 'root', sessionId: 'session-' + id }], firstMessage: 'Discuss travel',
    membership: { source: 'pending', collectionId: null } });
  const proposal = { title: 'Itinerary', group: { id: group.id } };
  const job = Promise.withResolvers();
  const decisions = [];
  const gate = firstTurnOrganizer(store, () => job.promise, id => decisions.push(id));
  pending('auto');
  const admitted = gate('auto').then(() => chatScope(store.get('auto')));
  const other = gate('auto');
  assert.deepEqual(decisions, []);
  job.resolve(proposal);
  assert.equal(await admitted, group.id);
  await other;
  assert.deepEqual(decisions, ['auto']);
  const late = Promise.withResolvers();
  const deadline = firstTurnOrganizer(store, () => late.promise, id => decisions.push(id), 5);
  pending('manual');
  store.assign('manual', group.id);
  await deadline('manual');
  assert.ok(store.get('manual').firstMessage);
  pending('timeout');
  await deadline('timeout');
  assert.equal(store.get('timeout').firstMessage, undefined);
  late.resolve(proposal);
  await late.promise;
  assert.equal(chatScope(store.get('timeout')), 'unfiled');
  assert.equal(chatScope(store.get('manual')), group.id);
  pending('failed');
  await firstTurnOrganizer(store, async () => { throw Error(); }, () => {})('failed');
  assert.deepEqual(store.get('failed').membership, { source: 'auto', collectionId: null });
});

test('grouping and title-only streams carry the original DSH session, not the thread or the visited branch', async t => {
  const { store } = fixture(t);
  const requests = [];
  const complete = Promise.withResolvers();
  const organize = firstTurnOrganizer(store, (groups, text, signal, sessionId) => classifyFirstMessage(async function* (options) {
    requests.push([options.sessionId, Boolean(JSON.parse(options.messages[0].content[0].text).groups)]);
    yield { type: 'text-delta', text: '{}' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }, { provider: 'test', model: 'example', sessionId }, groups, text, signal), id => { if (id === 'manual') complete.resolve(); });
  for (const id of ['pending', 'manual']) {
    store.save({ id, title: null, firstMessage: 'A topic', membership: { source: id, collectionId: null },
      branches: [{ id: 'first', sessionId: 'original-' + id }, { id: 'later', sessionId: 'other' }], visitedBranches: ['later'] });
    await organize(id);
  }
  await complete.promise;
  assert.deepEqual(requests, [['original-pending', true], ['original-manual', false]]);
});

test('effective Dream versions are independent across assemblies, recent changes, expiry and compaction', () => {
  const events = [];
  const session = { surface: { nodes: [] }, eventAt: seq => events[seq] };
  const commit = source => session.surface.nodes.push(events.push({ type: 'user/message', data: { source } }) - 1);
  const snapshot = (text, recent = '') => commit({ kind: 'runtime-context', sections: [
    { name: dreamSection, text }, { name: recentSection, text: recent },
  ] });
  const ids = ['code:global', 'ambient:global', 'chat:global', 'chat:unit:one'];
  const values = [...ids, 'chat:unit:two', 'chat:unit:unfiled'].reverse().map(id => ({ id, version: 1, text: 'Evidence ' + id }));
  const decode = text => JSON.parse(text.slice(text.indexOf('{')));
  const first = dreamSnapshot(session, 'one', values, '');
  assert.deepEqual(decode(first).updates.map(row => row.id), ids);
  assert.equal(dreamSnapshot(session, 'one', values, ''), first); // a dry assembly cannot consume an update
  snapshot(first);
  assert.equal(dreamSnapshot(session, 'one', values, ''), first);
  const update = { id: 'chat:global', version: 2, text: 'Correction' };
  const next = [update, ...values.filter(row => row.id !== update.id)];
  const second = dreamSnapshot(session, 'one', next, '');
  assert.deepEqual(decode(second).updates, [update]);
  assert.deepEqual(decode(second).active.map(row => row.id), ids);
  snapshot(second);
  const recent = dreamSnapshot(session, 'one', next, 'follow-up');
  assert.deepEqual(decode(recent).updates, []);
  snapshot(recent, 'follow-up');
  assert.equal(dreamSnapshot(session, 'one', next, 'follow-up'), recent);
  const unfiled = decode(dreamSnapshot(session, 'unfiled', next, ''));
  assert.deepEqual(unfiled.active.map(row => row.id), ids.slice(0, 3));
  assert.deepEqual(unfiled.updates, []);
  assert.equal(dreamSnapshot(session, 'one', [], ''), '');
  commit({ kind: 'compact-checkpoint' });
  assert.deepEqual(decode(dreamSnapshot(session, 'one', next, '')).updates.map(row => row.id), ids);
});

test('capture accepts real and steering messages and only the final answer; automated runs do not impersonate people', () => {
  const recent = [], delivered = [];
  const journal = { user: input => recent.push(input.user), ingest: input => delivered.push(input) };
  const turn = (scheduled = false) => captureTurn(journal, 'thread', 'branch', 'prompt', scheduled);
  const text = text => ({ type: 'text', text });
  const user = (value, kind = 'user', id = 'prompt') => ({ type: 'user/message', seq: 4, time: 500,
    data: { id, source: { kind }, content: [text(value), text('Chat attachment handles:\nprivate'),
      text('[Artifacts the user attached to this message]\nprivate'), text('[Chat references, historical evidence only]\nprivate'),
      { type: 'image', attachment: 'private' }] } });
  const reply = (...blocks) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'private' }, ...blocks] } } });
  const end = (kind = 'completed') => ({ type: 'turn/end', data: { reason: { kind } } });
  const capture = turn();
  capture(user('private', 'runtime-context'));
  capture(user('private', 'fairy-ambient-request'));
  capture(user('first'));
  capture(reply(text('private'), { type: 'tool-call' }));
  capture({ type: 'tool/result', data: { text: 'private' } });
  capture(user('next', STEER_SOURCE, 'steer'));
  capture(reply(text('done\n```js\nprivate\n```')));
  capture(end());
  assert.deepEqual(recent, ['first', 'next']);
  assert.deepEqual(delivered.map(({ user, assistant, eventId }) => [user, assistant, eventId]),
    [['first', '', 'prompt'], ['next', 'done', 'steer']]);
  const auto = turn(true);
  auto(user('scheduled work')); auto(reply(text('automated answer'))); auto(end());
  assert.equal(delivered.at(-1).assistant, 'automated answer');
  assert.equal(delivered.at(-1).user, 'scheduled work');
  assert.equal(recent.length, 2);
  const continuation = turn();
  continuation(user('private', CONTINUE_SOURCE)); continuation(reply(text('private'))); continuation(end('aborted'));
  assert.doesNotMatch(JSON.stringify(delivered), /private/);
  for (const input of ['token=example', 'Bearer sample', 'const x = 1;', '```private', '<think>private</think>',
    'int main() { return 0; }', '`readFile(input)`', 'https://user:example@example.invalid']) {
    assert.equal(memoryText(input), '');
  }
  assert.equal(memoryText('请输出 {日期}'), '请输出 {日期}');
  assert.equal(memoryText('用 `C++` 和 `Meson`'), '用 `C++` 和 `Meson`');
  assert.equal(memoryText('x'.repeat(13000)).length, 12000);
});

test('agent changes are scoped, allow non-ASCII keys, and cannot send fabricated management targets or credentials', () => {
  const key = '用户.昵称';
  assert.deepEqual(memoryChange('one', { action: 'correct', key, space: 'ambient:global', text: '小星' }),
    { action: 'save', key, space: 'chat:unit:one', text: '小星' });
  for (const action of ['forget', 'mute', 'unmute']) {
    assert.deepEqual(memoryChange('unfiled', { action, key }), { action, key, space: 'chat:unit:unfiled' });
  }
  assert.equal(memoryChange('one', { action: 'save', key, text: 'password: example' }), undefined);
  assert.equal(memoryChange('one', { action: 'save', key, text: '   ' }), undefined);
  assert.equal(memoryChange('one', { action: 'forget' }), undefined);
});

const event = (threadId, messageId, user, at = messageId) => ({ threadId, branchId: threadId + '-main',
  eventId: threadId + '/' + messageId, messageId, at, user, assistant: 'not recent' });
const parseRecent = text => JSON.parse(text.split('\n')[1]);

test('local recent requests follow live membership, branch prefixes and archival independently of Dream', async t => {
  const { create, path, store } = fixture(t);
  const group = store.createCollection('group', 'Writing', '');
  create('current'); create('chat'); create('other', group.id);
  const current = store.get('current');
  let now = 100;
  let journal = dreamJournal(path, store, undefined, () => now);
  assert.equal(journal.recent(current), '');
  journal.user(event('current', 1, 'excluded'));
  journal.user(event('chat', 1, 'starting point'));
  journal.user(event('chat', 2, 'abandoned suffix'));
  journal.user(event('other', 3, 'unrelated group'));
  journal.user({ ...event('chat', 4, 'follow-up'), branchId: 'edited' });
  const chat = store.get('chat');
  store.save({ ...chat, branches: [...chat.branches, { id: 'edited', parentId: 'chat-main', throughVersion: 2 }], visitedBranches: ['edited'] });
  await journal.close();
  journal = dreamJournal(path, store, undefined, () => now);
  t.after(() => journal.close());
  const recent = journal.recent(current);
  assert.deepEqual(parseRecent(recent).chat.messages.map(m => m.text), ['starting point', 'follow-up']);
  assert.equal(parseRecent(recent).chat.title, 'Topic chat');
  assert.doesNotMatch(recent, /abandoned|excluded|unrelated|not recent/);
  store.updateThread('chat', { archived: true });
  assert.equal(journal.recent(current), '');
  store.updateThread('chat', { archived: false });
  store.assign('chat', group.id);
  assert.equal(journal.recent(current), '');
  assert.match(journal.recent(store.get('other')), /follow-up/);
  now += 15 * 86400_000;
  assert.equal(journal.recent(store.get('other')), '');
});

test('recent requests keep same-day corrections until the bounded UTC window rolls over', async t => {
  const { create, store } = fixture(t);
  const day = 86_400_000;
  let now = day + 100;
  const journal = dreamJournal(':memory:', store, undefined, () => now);
  t.after(() => journal.close());
  create('current'); create('chat');
  const read = () => parseRecent(journal.recent(store.get('current'))).chat.messages.map(m => m.text);
  journal.user(event('chat', 1, 'previous day', day - 1));
  journal.user(event('chat', 2, 'corrected', day));
  for (let i = 3; i <= 11; i++) journal.user(event('chat', i, `other ${i}`, day + i));
  journal.user(event('chat', 12, 'not yet visible', now + 1));
  assert.deepEqual(read(), ['corrected', ...Array.from({ length: 9 }, (_, i) => `other ${i + 3}`)]);
  now++;
  assert.equal(read().length, 10);
  assert.equal(read()[0], 'other 3');
  now = 2 * day;
  assert.deepEqual(read(), ['other 7', 'other 8', 'other 9', 'other 10', 'other 11', 'not yet visible']);
});

test('the recent limit counts chats, not messages, and preserves the contiguous last requests', async t => {
  const { create, store } = fixture(t);
  const journal = dreamJournal(':memory:', store, undefined, () => 86400_999);
  t.after(() => journal.close());
  create('current');
  for (let i = 1; i <= 41; i++) { create('item' + i); journal.user(event('item' + i, i, 'phrase')); }
  for (let i = 50; i < 100; i++) journal.user(event('item41', i, 'follow ' + i));
  const recent = parseRecent(journal.recent(store.get('current')));
  assert.equal(Object.keys(recent).length, 40);
  assert.ok(!recent.item1 && recent.item2);
  assert.deepEqual(recent.item41.messages.map(m => m.message), [94, 95, 96, 97, 98, 99]);
});

test('confirmed changes retract previous sources and the live tool message, not other evidence or source chats', async t => {
  const { create, store, path } = fixture(t);
  create('current'); create('old'); create('writing');
  const sent = [];
  const client = { async deliver(request) { sent.push(request); } };
  let journal = dreamJournal(path, store, client, () => 500);
  const old = event('old', 1, 'obsolete');
  const keep = event('old', 2, 'unrelated');
  const live = event('writing', 3, 'correction request');
  for (const input of [old, keep, live]) journal.user(input);
  journal.ingest(old); journal.ingest(keep);
  const current = store.get('current');
  assert.match(journal.recent(current), /obsolete/);
  const proposal = { ...memoryChange('unfiled', { action: 'correct', key: '昵称', text: '小星' }),
    threadId: live.threadId, branchId: live.branchId, messageId: live.messageId };
  await updateMemory({ update: async () => ({ ok: true, sources: [old] }) }, proposal, journal.retract);
  journal.ingest(live); // turn/end arrives after the update
  assert.doesNotMatch(journal.recent(current), /obsolete|correction request|Topic old/);
  assert.match(journal.recent(current), /unrelated/);
  await journal.close();
  journal = dreamJournal(path, store, client, () => 500);
  t.after(() => journal.close());
  await journal.flush();
  assert.deepEqual(sent.map(item => item.data.user), ['unrelated']);
  assert.equal(store.get('old').title, 'Topic old');
  assert.doesNotMatch(journal.recent(current), /obsolete|correction request/);
  const legacy = event('writing', 4, 'legacy update');
  journal.user(legacy);
  await updateMemory({ update: async () => ({ ok: true }) }, { ...proposal, messageId: 4 }, journal.retract);
  assert.doesNotMatch(journal.recent(current), /legacy update/);
});

test('ordered, durable ingest retries, move, merge, removal, and deletion discard unsent data', async t => {
  const { create, store, path } = fixture(t);
  const a = store.createCollection('group', 'A', '');
  const b = store.createCollection('group', 'B', '');
  create('one'); create('two');
  let now = 500;
  const calls = [];
  const client = { async deliver(request) { calls.push(request); if (calls.length === 1) throw Error(); } };
  const open = () => {
    const journal = dreamJournal(path, store, client, () => now);
    store.onFilingChange = journal.changed;
    return journal;
  };
  let journal = open();
  journal.ingest(event('one', 1, 'first'));
  store.assign('one', a.id);
  journal.ingest(event('two', 2, 'independent'));
  await journal.flush();
  assert.deepEqual(calls.map(item => item.data.user), ['first', 'independent']);
  await journal.close();
  now += 2000;
  journal = open();
  t.after(() => journal.close());
  store.mergeGroup(a.id, b.id);
  store.removeCollection(b.id);
  await journal.flush();
  assert.deepEqual(calls[2], calls[0]);
  assert.deepEqual(calls.slice(3).map(({ operation, data }) => [operation, data.scope]),
    [['move', a.id], ['move', b.id], ['move', 'unfiled']]);
  journal.ingest(event('one', 3, 'must not send'));
  store.deleteThread('one');
  await journal.flush();
  assert.deepEqual(calls.at(-1), { operation: 'detach', data: { threadId: 'one' } });
  assert.doesNotMatch(JSON.stringify(calls), /must not send/);
});

test('Dream transport uses only configured server credentials, does not follow redirects or accept error acknowledgments', async t => {
  const base = 'https://dream.invalid';
  assert.equal(dreamClient(base, ''), undefined);
  assert.equal(dreamClient(base + '/path', 'fixture'), undefined);
  const client = dreamClient(base, 'fixture');
  const requests = [];
  let result = { ok: false };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options });
    return Response.json(result);
  });
  const signal = new AbortController().signal;
  await assert.rejects(client.update({ space: 'chat:unit:one', key: 'topic', action: 'mute' }), { status: 503 });
  const { options, url } = requests[0];
  assert.equal(url, base + '/v1/dream/update');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers.Authorization, 'Bearer fixture');
  assert.doesNotMatch(options.body, /fixture|role/);
  result = { items: ['chat:unit:one', 'chat:unit:two', 'code:global'].map(space => ({ id: 'item', key: 'topic', space, text: 'fact', sources: [] })) };
  assert.deepEqual((await client.search('one', 'query', signal)).map(item => item.space), ['chat:unit:one', 'code:global']);
});
