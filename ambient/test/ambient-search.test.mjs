import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAmbientSearch } from '../src/ambient-search.mjs';

// A conversation as the store keeps it, oldest first.
function conversation(messages) {
  let at = Date.parse('2026-12-10T09:00:00Z');
  return messages.map(([role, text, extra = {}], index) =>
    ({ id: 'm' + index, role, text, createdAt: new Date(at += 60_000).toISOString(), ...extra }));
}

function search(conversations, names = {}) {
  return createAmbientSearch({
    assistants: () => Object.keys(conversations).map(id => ({ id, name: names[id] ?? id })),
    messages: owner => conversations[owner],
  });
}

const brief = hit => hit.context.map(item => [item.role, item.text ?? item.card.kind, item.omitted_before ?? 0, item.hit ? '*' : '']);

test('a hit returns four messages on each side, and a side reaches further until it holds a message of the user', () => {
  const messages = conversation([
    ['user', 'Plan the week'],
    ['assistant', 'Sure.'],
    ['assistant', 'Step one done.'],
    ['assistant', 'Step two done.'],
    ['assistant', 'Step three done.'],
    ['assistant', 'Step four done.'],
    ['assistant', 'The weekly report is ready.', { pending: true }],
    ['assistant', 'The weekly report is ready.'],
    ['assistant', 'Sending it now.'],
    ['assistant', 'Sent.'],
    ['assistant', 'Filed.'],
    ['assistant', 'Closed.'],
    ['user', 'Thanks'],
    ['assistant', 'You are welcome.'],
  ]);
  const { hits } = search({ a: messages }).search({ query: 'REPORT' });
  assert.equal(hits.length, 1);
  const [hit] = hits;
  assert.equal(hit.role, 'assistant');
  assert.equal(hit.message_id, messages[7].id);
  assert.match(hit.at, /^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}$/);
  assert.match(hit.context[0].at, /^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}$/);
  assert.match(hit.context[1].at, /^[0-9]{2}:[0-9]{2}$/);
  assert.equal(hit.text, 'The weekly report is ready.');
  // Before: four messages back hold no user message, so the side reaches back to "Plan the week".
  // After: four messages ahead hold no user message, so the side reaches "Thanks". The pending reply is left out and counted.
  assert.deepEqual(brief(hit), [
    ['user', 'Plan the week', 0, ''],
    ['assistant', 'Sure.', 0, ''],
    ['assistant', 'Step one done.', 0, ''],
    ['assistant', 'Step two done.', 0, ''],
    ['assistant', 'Step three done.', 0, ''],
    ['assistant', 'Step four done.', 0, ''],
    ['assistant', 'The weekly report is ready.', 1, '*'],
    ['assistant', 'Sending it now.', 0, ''],
    ['assistant', 'Sent.', 0, ''],
    ['assistant', 'Filed.', 0, ''],
    ['assistant', 'Closed.', 0, ''],
    ['user', 'Thanks', 0, ''],
  ]);
  assert.equal(hit.starts_conversation, true);
  assert.equal(hit.omitted_after, 1);
  assert.match(hit.ref, /^A-[a-f0-9]{8}$/);
  assert.equal(hit.assistant_name, 'a');
});

test('a conversation that ends or starts inside the context is marked, and a hit keeps its matched passage', () => {
  const messages = conversation([
    ['user', 'Book the trip'],
    ['assistant', 'Working on the trip.'],
    ['assistant', 'Done with the trip.'],
  ]);
  const s = search({ a: messages }, { a: 'Travel' });
  const page = s.search({ query: 'trip', limit: 1 });
  assert.equal(page.hits.length, 1);
  assert.equal(page.truncated, true);
  assert.equal(page.total, 3);
  const all = s.search({ query: 'trip' });
  assert.equal(all.hits.length, 3);
  assert.equal(all.truncated, undefined);
  for (const item of all.hits) {
    assert.equal(item.starts_conversation, true);
    assert.equal(item.ends_conversation, true);
    assert.equal(item.context.length, 3);
  }
  // The name of the Assistant returns its latest message.
  const [named] = s.search({ query: 'travel' }).hits;
  assert.equal(named.title_match, true);
  assert.equal(named.message_id, messages[2].id);
  assert.equal(named.text, 'Done with the trip.');
  const long = conversation([['user', 'x'.repeat(1000) + ' needle ' + 'y'.repeat(1000)]]);
  const [hit] = search({ a: long }).search({ query: 'needle' }).hits;
  assert.ok(hit.text.startsWith('…'));
  assert.ok(hit.text.endsWith('…'));
  assert.ok(hit.text.includes('needle'));
  assert.ok(hit.text.length < 900);
  assert.ok(hit.text.length > 700);
});

test('cards, questions and errors stay in the context, and the user message of a question is kept', () => {
  const messages = conversation([
    ['user', 'Open the plan'],
    ['assistant', '', { artifacts: [{ kind: 'document', id: 'doc-1', title: 'Plan' }] }],
    ['assistant', 'Which plan do you mean?', { kind: 'question' }],
    ['user', 'The marketing one', { replyTo: 'm2' }],
    ['assistant', 'Could not open it.', { error: true }],
    ['assistant', '', { schedule: { action: 'created', name: 'Weekly review' } }],
    ['user', 'Plan the review', { source: { module: 'ambient', taskName: 'Weekly review', internal: 'not visible' } }],
  ]);
  const [hit] = search({ a: messages }).search({ query: 'marketing' }).hits;
  assert.deepEqual(hit.context.map(item => [item.role, item.text, item.card, item.kind, item.error, item.reply_to, item.source]),
    hit.context.map(item => [item.role, item.text, item.card, item.kind, item.error, item.reply_to, item.source]));
  assert.deepEqual(hit.context.map(item => item.card).filter(Boolean), [
    { kind: 'artifact', count: 1, title: 'Plan' },
    { kind: 'scheduled_task', action: 'created', title: 'Weekly review' },
  ]);
  assert.equal(hit.context[2].kind, 'question');
  assert.equal(hit.context[3].reply_to, 'm2');
  assert.equal(hit.context[3].hit, true);
  assert.equal(hit.context[4].error, true);
  assert.deepEqual(JSON.parse(JSON.stringify(hit.context[6].source)), { module: 'ambient', taskName: 'Weekly review' });
});

test('regex, case, assistants, dates and limits narrow the search; the limit reports what it cut', () => {
  const a = conversation([['user', 'Budget 2025'], ['assistant', 'ok'], ['user', 'budget 2026'], ['assistant', 'ok']]);
  const b = conversation([['user', 'The Budget'], ['assistant', 'ok']]);
  const s = search({ a, b }, { a: 'Finance', b: 'Home' });
  assert.equal(s.search({ query: 'budget' }).hits.length, 3);
  assert.equal(s.search({ query: 'budget', case_sensitive: true }).hits.length, 1);
  assert.equal(s.search({ query: 'budget 20\\d\\d', regex: true }).hits.length, 2);
  assert.equal(s.search({ query: 'budget', assistant_id: 'b' }).hits.length, 1);
  assert.throws(() => s.search({ query: 'budget', assistant_id: 'nope' }), { status: 404 });
  // a and b start at the same minute: "after" keeps the later message of a, "before" the first ones.
  const later = a[1].createdAt;
  assert.equal(s.search({ query: 'budget', after: later }).hits.length, 1);
  assert.equal(s.search({ query: 'budget', before: later }).hits.length, 2);
  const page = s.search({ query: 'budget', limit: 2 });
  assert.equal(page.hits.length, 2);
  assert.equal(page.truncated, true);
  assert.equal(page.total, 3);
  assert.throws(() => s.search({ query: 'budget', limit: 0 }), { status: 400 });
  assert.throws(() => s.search({ query: '' }), { status: 400 });
  assert.throws(() => s.search({ query: 'x'.repeat(181) }), { status: 400 });
  assert.throws(() => s.search({ query: '(', regex: true }), { status: 400 });
  assert.throws(() => s.search({ query: 'budget', after: 'soon' }), { status: 400 });
});

test('search and excerpt cursors recover long original text without exposing hidden records or attachment bodies', () => {
  const text = 'needle ' + '📖'.repeat(3400) + ' last';
  const messages = conversation([
    ['user', 'needle first'], ['assistant', 'needle draft', { pending: true }],
    ['system', 'needle secret'], ['assistant', 'needle private', { hidden: true }],
    ['assistant', text, { reasoning: 'secret', artifacts: [{ title: 'Plan', body: 'private' }] }],
    ['user', 'needle last'],
  ]);
  const s = search({ a: messages });
  const query = { query: 'needle', limit: 1 };
  const first = s.search(query);
  assert.equal(first.total, 3);
  const second = s.search({ ...query, cursor: first.next_cursor });
  assert.equal(second.hits[0].message_id, 'm4');
  const last = s.search({ ...query, cursor: second.next_cursor });
  assert.equal(last.hits[0].message_id, 'm5');
  assert.equal(last.next_cursor, undefined);
  assert.doesNotMatch(JSON.stringify(second), /draft|private|secret/);
  const args = { ref: second.hits[0].ref, before: 0, after: 0 };
  let cursor, original = '';
  do {
    const page = s.readExcerpt({ ...args, cursor });
    assert.ok(page.hits[0].excerpt.length <= 2400 && page.hits[0].excerpt.isWellFormed());
    original += page.hits[0].excerpt;
    cursor = page.next_cursor;
  } while (cursor !== undefined);
  assert.equal(original, `assistant [m4] (anchor): ${text} {"kind":"artifact","count":1,"title":"Plan"}`);
  const known = s.readExcerpt({ assistant_id: 'a', message_id: 'm4', before: 1 });
  assert.ok(known.hits[0].excerpt.startsWith('user [m0]: needle first\n\nassistant [m4] (anchor): needle'));
  assert.equal(s.readExcerpt({ assistant_id: 'a', before: 0 }).hits[0].message_id, 'm5');
});

test('references and explicit IDs recheck the current assistant and visible messages on each page', () => {
  const conversations = { a: conversation([['user', 'hello'], ['assistant', 'hidden', { pending: true }]]),
    b: conversation([['user', 'different user message']]) };
  const s = search(conversations);
  const { ref } = s.search({ query: 'hello' }).hits[0];
  for (const args of [{ ref: 'unknown' }, { ref, assistant_id: 'b' }, { ref, message_id: 'm1' },
    { assistant_id: 'a', message_id: 'm1' }, { assistant_id: 'gone' }]) {
    assert.throws(() => s.readExcerpt(args), { status: 404 });
  }
  for (const args of [{}, { message_id: 'm0' }, { ref, before: 11 }, { ref, after: -1 }, { ref, cursor: 0.5 }, { ref, cursor: 999 }]) {
    assert.throws(() => s.readExcerpt(args), { status: 400 });
  }
  assert.throws(() => s.search({ query: 'hello', cursor: -1 }), { status: 400 });
  conversations.a[0].pending = true;
  assert.throws(() => s.readExcerpt({ ref }), { status: 404 });
  delete conversations.a;
  assert.throws(() => s.readExcerpt({ ref }), { status: 404 });
});

test('search caps serialized context while allowing every hit to be paged', () => {
  const s = search({ a: conversation(Array.from({ length: 30 }, () => ['assistant', 'match ' + 'x'.repeat(800)])) });
  const ids = [];
  let cursor;
  do {
    const page = s.search({ query: 'match', limit: 20, cursor });
    assert.ok(JSON.stringify(page).length <= 120_000);
    ids.push(...page.hits.map(item => item.message_id));
    cursor = page.next_cursor;
  } while (cursor !== undefined);
  assert.deepEqual(ids, Array.from({ length: 30 }, (_, index) => 'm' + index));
});
