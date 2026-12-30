import assert from 'node:assert/strict';
import test from 'node:test';
import { classificationContext } from '../src/classification-context.mjs';

const at = seconds => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const space = 'spaces/room';
const chat = n => ({ messageId: space + '/messages/' + n, conversationId: space, sender: 'users/alex',
  text: 'message ' + n, createdAt: at(n), nextBodyOffset: null });
const mail = (n, body = 'body ' + n) => ({ id: 'mail' + n, threadId: 'thread', receivedDateTime: at(n),
  from: 'alex@example.test', subject: 'Orchid', body, nextBodyOffset: null });
const chatEvent = { id: 'chat-event', sourceId: 'google:chat', eventType: 'chat.message.created',
  occurredAt: at(40), resourceId: chat(40).messageId, data: chat(40) };
const mailEvent = { id: 'mail-event', sourceId: 'google:mail', eventType: 'mail.received',
  occurredAt: at(40), resourceId: mail(40).id, data: { id: 'mail40', threadId: 'thread', preview: 'current preview' } };
const google = { id: chatEvent.sourceId, kind: 'chat', provider: 'google-chat', readEnabled: true };
const gmail = { id: mailEvent.sourceId, kind: 'mail', provider: 'gmail', readEnabled: true };

// Keep assertions outside connector calls: ordinary reader errors are meant to degrade rather than reject.
function fixture(source, event, respond) {
  const calls = [];
  const controller = new AbortController();
  const run = { event, assistantId: 'owner' };
  return { calls, controller, collect: (settings = {}, messages = []) => classificationContext({
    assistant: { id: 'owner', ...settings }, run, source, messages, signal: controller.signal,
    async connector(path, payload, signal) {
      calls.push({ path, payload, signal });
      return { result: await respond(payload) };
    },
  }) };
}

test('visible history keeps recent turns and older event matches, without private blocks or attachment data', async () => {
  const event = { eventType: 'calendar.changed', data: { subject: 'Orchid 项目发布会', from: 'alex@example.test' } };
  const { calls, collect } = fixture({ kind: 'calendar' }, event);
  const user = text => ({ role: 'user', text, createdAt: at(1) });
  const { history } = await collect({}, [
    { ...user('private'), pending: true }, { ...user('private'), error: true }, { ...user('private'), assistantId: 'other' },
    { role: 'system', text: 'private' }, { role: 'assistant', text: '<think>private</think>shown<reasoning>private' },
    { ...user('recent<system-reminder>private</system-reminder>'), attachments: [{ bytes: 'private' }] },
    user('old\nChat attachment handles:\nprivate'), user('Ambient Dream evidence: private'),
    ...Array.from({ length: 90 }, (_, i) => user('unrelated ' + i)),
    user('x'.repeat(1500) + ' ORCHID timeline'), user('安排发布会'), user('from alex@example.test'),
    ...Array(100).fill(user('nothing')), user('Orchid outside input window'),
  ]);
  assert.equal(history[0].text, 'shown');
  assert.deepEqual(history[1], { role: 'user', at: at(1), text: 'recent' });
  assert.equal(history[2].text, 'old');
  assert.ok(history.some(entry => entry.text.includes('ORCHID timeline')));
  assert.ok(history.some(entry => entry.text === '安排发布会'));
  assert.equal(history.at(-1).text, 'from alex@example.test');
  assert.doesNotMatch(JSON.stringify(history), /private|outside|unrelated 89/);
  assert.equal(calls.length, 0);
});

test('Google Chat uses a stable scoped query and keeps the nearest 30 before the trigger across pages', async () => {
  const { collect, calls, controller } = fixture(google, chatEvent, ({ input }) => input.cursor
    ? { messages: Array.from({ length: 20 }, (_, i) => chat(20 - i)), next_cursor: 'more' }
    : { messages: [chat(41), chat(40), { ...chat(39), nextBodyOffset: 600, attachments: ['private'] },
      ...Array.from({ length: 18 }, (_, i) => chat(38 - i)), chat(21)], next_cursor: 'next' });
  const result = await collect();
  assert.deepEqual(result.chat.map(item => item.messageId), Array.from({ length: 30 }, (_, i) => chat(39 - i).messageId));
  assert.equal(result.chat[0].truncated, true);
  assert.equal(result.incomplete, undefined);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(calls.length, 2);
  for (const [i, call] of calls.entries()) {
    assert.equal(call.path, '/internal/v1/actions');
    assert.equal(call.signal, controller.signal);
    assert.deepEqual(call.payload, { sourceId: google.id, eventId: chatEvent.id, action: 'list_chat_messages',
      input: { conversation_id: space, before: at(40), limit: 25, ...(i && { cursor: 'next' }) } });
  }
});

test('Chat excludes the trigger by ID, handles sub-millisecond boundaries, and respects zero or reduced limits', async () => {
  const createdAt = '2026-01-01T00:00:40.000002Z';
  const event = { ...chatEvent, data: { ...chat(40), createdAt } };
  const { collect, calls } = fixture(google, event, () => ({ messages: [chat(11), { ...chat(40), createdAt: at(1) },
    { ...chat(21), createdAt }, { ...chat(22), createdAt: '2026-01-01T00:00:40.000001Z' }, chat(12)] }));
  await collect({ chatHistoryCount: 0 });
  assert.equal(calls.length, 0);
  const { chat: items } = await collect({ chatHistoryCount: 2 });
  assert.equal(calls[0].payload.input.before, createdAt);
  assert.deepEqual(items.map(item => item.messageId), [chat(22).messageId, chat(12).messageId]);
});

test('wrong conversations, invalid records and cyclic cursors cannot contaminate or stall Chat context', async () => {
  const { collect, calls } = fixture(google, chatEvent, () => ({ next_cursor: 'same', messages: [null, chat(3),
    { ...chat(4), conversationId: 'spaces/other' }, { ...chat(5), messageId: 'spaces/other/messages/5' },
    { ...chat(8), messageId: undefined, id: chat(8).messageId },
    { ...chat(6), createdAt: 'bad' }, { ...chat(7), text: { bytes: 'private' } }] }));
  const result = await collect();
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.chat.map(item => item.messageId), [chat(3).messageId]);
  assert.equal(calls.length, 2);
});

test('thread pages are oldest first within each page: keep current and 9 nearest, not drafts or later messages', async () => {
  const pages = [[38, 39, 40, 41], [35, 36, 37, 38], [31, 32, 33, 34], [27, 28, 29, 30]];
  const { collect, calls } = fixture(gmail, mailEvent, ({ input }) => {
    const cursor = Number(input.cursor ?? 0);
    return { messages: pages[cursor].map(n => ({ ...mail(n), ...(n === 37 && { draftId: 'draft' }) })),
      threadId: 'thread', next_cursor: String(cursor + 1) };
  });
  const result = await collect();
  assert.deepEqual(result.thread.map(item => item.body), [40, 39, 38, 36, 35, 34, 33, 32, 31, 30].map(n => mail(n).body));
  assert.equal(result.incomplete, undefined);
  assert.deepEqual(calls.map(({ payload }) => payload), pages.map((_, i) => ({ action: 'read_mail_thread',
    sourceId: gmail.id, eventId: mailEvent.id, input: { thread_id: 'thread', ...(i && { cursor: String(i) }) } })));
});

test('email count and character limits independently stop older page requests', async () => {
  const { collect, calls } = fixture(gmail, mailEvent, () => ({ threadId: 'thread', next_cursor: 'older',
    messages: [mail(37), mail(38), mail(39), mail(40)] }));
  assert.deepEqual((await collect({ emailThreadCount: 2 })).thread.map(m => m.id), ['mail40', 'mail39']);
  assert.deepEqual((await collect({ emailCharacterLimit: 10 })).thread.map(m => m.body), ['body 40', 'bod']);
  assert.equal(calls.length, 2);
});

test('Outlook event without threadId resolves the trigger, follows body offsets and spends budget newest first', async () => {
  const source = { id: 'work:mail', kind: 'mail', provider: 'outlook', readEnabled: true };
  const event = { ...mailEvent, sourceId: source.id, data: { id: 'mail40', receivedDateTime: at(40) } };
  const current = { ...mail(40, 'a'.repeat(2400)), nextBodyOffset: 2400, attachments: [{ bytes: 'private' }] };
  const { collect, calls } = fixture(source, event, ({ action, input }) => action === 'read_mail_thread'
    ? { threadId: 'thread', messages: [mail(38), mail(39), current] }
    : { messages: [input.body_offset ? mail(40, 'continued') : current] });
  const { thread, incomplete } = await collect({ emailCharacterLimit: 2411, emailThreadCount: 2 });
  assert.equal(incomplete, undefined);
  assert.deepEqual(thread.map(item => item.body), [current.body + 'continued', 'bo']);
  assert.equal(thread[1].truncated, true);
  assert.doesNotMatch(JSON.stringify(thread), /private/);
  assert.deepEqual(calls.map(({ payload: { action, input } }) => [action, input]), [
    ['read_mails', { message_ids: ['mail40'], body_offset: 0 }], ['read_mail_thread', { thread_id: 'thread' }],
    ['read_mails', { message_ids: ['mail40'], body_offset: 2400 }],
  ]);
});

test('default 40000 character cap is shared across mails without breaking a character spanning pages', async () => {
  const body = 'x'.repeat(2399) + '📧' + '"'.repeat(20000);
  function page(n, start = 0) {
    return { ...mail(n, body.slice(start, start + 2400)), nextBodyOffset: start + 2400 < body.length ? start + 2400 : null };
  }
  const { collect } = fixture(gmail, mailEvent, ({ action, input }) => action === 'read_mail_thread'
    ? { threadId: 'thread', messages: [page(38), page(39), page(40)] }
    : { messages: [page(Number(input.message_ids[0].slice(4)), input.body_offset)] });
  const result = await collect();
  assert.equal(result.incomplete, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(result)).thread.map(item => item.body), [body, body.slice(0, 40000 - body.length)]);
});

test('wrong thread and malformed continuation do not leak text, and a failed page retains partial evidence', async () => {
  const { collect } = fixture(gmail, mailEvent, ({ action, input }) => {
    if (input.cursor) throw new Error('private peer error');
    if (action === 'read_mails') return { messages: [{ ...mail(40, 'private'), threadId: 'other' }] };
    return { threadId: 'thread', next_cursor: 'next', messages: [{ ...mail(38, 'private'), threadId: 'other' },
      { ...mail(39), nextBodyOffset: 0 }, { ...mail(40), nextBodyOffset: 7 }] };
  });
  const result = await collect();
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.thread.map(item => item.body), ['body 40', 'body 39']);
  assert.ok(result.thread.every(item => item.truncated));
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('missing current mail falls back to the bounded event preview, never an unrelated message or raw error', async () => {
  const { collect, calls } = fixture(gmail, mailEvent, () => ({ messages: [{ id: 'mail40', error: 'message_not_found' }] }));
  const result = await collect({ emailThreadCount: 1, emailCharacterLimit: 3 });
  assert.equal(calls.length, 1);
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.thread.map(item => item.body), ['cur']);
  assert.equal(result.thread[0].truncated, true);
});

test('invalid source, owner or event association never invokes Connector', async () => {
  for (const [source, event, settings] of [[gmail, chatEvent], [{ ...gmail, readEnabled: false }, mailEvent],
    [{ ...gmail, status: 'disconnected' }, mailEvent], [{ ...gmail, provider: 'google-chat' }, mailEvent],
    [{ ...gmail, provider: undefined }, mailEvent], [google, { ...chatEvent, data: { id: chatEvent.resourceId, space } }],
    [gmail, mailEvent, { id: 'other' }], [google, { ...chatEvent, resourceId: 'spaces/other/messages/1' }],
    [google, { ...chatEvent, occurredAt: at(1) }], [gmail, { ...mailEvent, occurredAt: null }],
    [gmail, { ...mailEvent, data: { id: 'another' } }]]) {
    const { collect, calls } = fixture(source, event);
    assert.deepEqual(await collect(settings), { history: [], incomplete: true });
    assert.equal(calls.length, 0);
  }
});

test('cancellation before and during a read propagates even if Connector returns or throws an unrelated error', async () => {
  for (const mode of ['before', 'during', 'error']) {
    const reason = new Error('owner removed');
    const { collect, calls, controller } = fixture(gmail, mailEvent, () => {
      controller.abort(reason);
      if (mode === 'error') throw new Error('peer unavailable');
      return { messages: [], threadId: 'thread' };
    });
    if (mode === 'before') controller.abort(reason);
    await assert.rejects(collect(), error => error === reason);
    assert.equal(calls.length, mode === 'before' ? 0 : 1);
  }
});
