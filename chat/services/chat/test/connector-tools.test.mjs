import assert from 'node:assert/strict';
import test from 'node:test';
import {createConnectorTools} from '../dist/host/connector-tools.mjs';

const gmail = {id: 'test:mail', kind: 'mail', provider: 'gmail', label: 'Work', email: 'work@example.test',
  readEnabled: true, draftEnabled: true, allowAutoReply: true};
const calendar = {id: 'test:calendar', kind: 'calendar', provider: 'outlook', label: 'Calendar', email: gmail.email,
  calendarWrite: true};
const signal = new AbortController().signal;
const exec = {agent: {id: 'branch'}, callId: 'unique-call', signal};

test('only mail and chat attachment reads include time for document VM startup', async t => {
  const chat = { ...gmail, id: 'test:chat', kind: 'chat', provider: 'google-chat' };
  const run = { writable: false, sources: [gmail, chat] };
  const plugin = createConnectorTools('http://connector.example.test', 'x'.repeat(32), () => run,
    async () => Response.json({ result: {}, sources: run.sources }));
  const deadline = t.mock.method(AbortSignal, 'timeout');
  const tool = name => plugin.tools.find(item => item.definition.name === name).definition;
  await plugin.sources(signal);
  await tool('connector_search_mail').execute({ source_id: gmail.id }, exec);
  for (const source of run.sources) {
    await tool(`connector_read_${source.kind}_attachment`).execute({
      source_id: source.id, message_id: 'message', attachment_id: 'file',
    }, exec);
  }
  assert.deepEqual(deadline.mock.calls.map(call => call.arguments[0]), [25_000, 45_000, 360_000, 360_000]);
});

test('Chat connector tools use a scoped endpoint and expose only enabled source operations', async () => {
  const run = {writable: true, sources: [], confirm: async () => false};
  const calls = [];
  const plugin = createConnectorTools('http://connector.example.test', 'x'.repeat(32), id => id === 'branch' ? run : undefined,
    async (url, options) => {
      assert.equal(options.headers.authorization, 'Bearer ' + 'x'.repeat(32));
      assert.equal(options.redirect, 'error');
      if (url.pathname === '/internal/chat/v1/sources') return Response.json({sources: [gmail, calendar, {...gmail, id: 'missing-provider', provider: undefined},
        {...gmail, id: 'disabled:mail', readEnabled: false, draftEnabled: false, allowAutoReply: false}]});
      assert.equal(url.pathname, '/internal/chat/v1/actions');
      calls.push(JSON.parse(options.body));
      return Response.json({result: {messages: [], next_cursor: 'next'}});
    });
  const tool = name => plugin.tools.find(item => item.definition.name === name);
  run.sources = await plugin.sources(signal);
  const sourceTool = tool('connector_sources');
  const search = tool('connector_search_mail');
  assert.deepEqual(JSON.parse(await sourceTool.definition.execute({}, exec)).map(source => source.id), [gmail.id, calendar.id]);
  assert.equal(tool('connector_list_conversations').when(run), false);
  assert.equal(tool('connector_list_calendar').when(run), false);
  assert.equal(tool('connector_create_calendar_event').when(run), true);
  assert.equal(search.when(run), true);
  await assert.rejects(search.definition.execute({source_id: 'disabled:mail', query: 'hi'}, exec), /enabled source/);
  await assert.rejects(search.definition.execute({source_id: gmail.id, query: 'hi'}, {...exec, parent: {}}), /enabled source/);
  await assert.rejects(search.definition.execute({source_id: gmail.id, query: 'hi'}, {...exec, agent: {id: 'unbound'}}), /enabled source/);
  const result = await search.definition.execute({source_id: gmail.id, unread: true, cursor: 'cursor'}, exec);
  assert.equal(JSON.parse(result).next_cursor, 'next');
  assert.equal(calls[0].input.cursor, 'cursor');
  assert.equal(calls[0].action, 'search_mail');
  run.writable = false;
  assert.equal(tool('connector_send_email').when(run), false);
  await assert.rejects(tool('connector_create_email_draft').definition.execute({source_id: gmail.id, mode: 'reply', message_id: 'mail-id', text: 'hi'}, exec), /enabled source/);
  assert.equal(calls.length, 1);
});

test('one mail tool keeps inbox browsing and filtered searches on their own cursor scopes', async () => {
  const run = { writable: false, sources: [gmail] };
  const calls = [];
  const plugin = createConnectorTools('http://connector.example.test', 'x'.repeat(32), () => run, async (_url, options) => {
    const { action, sourceId, input } = JSON.parse(options.body);
    calls.push({ action, sourceId, input });
    return Response.json({ result: { messages: [], next_cursor: input.cursor ? null : 'next' } });
  });
  const tool = name => plugin.tools.find(entry => entry.definition.name === name)?.definition;
  assert.equal(tool('connector_list_recent_mail'), undefined);
  const search = tool('connector_search_mail');
  await assert.rejects(search.execute({}, exec), /missing required property "source_id"/);
  await assert.rejects(tool('connector_read_mail_attachment').execute({ source_id: gmail.id, attachment_id: 'file' }, exec),
    /missing required property "message_id"/);
  for (const [action, filters] of [
    ['list_recent_mail', {}], ['list_recent_mail', { limit: 2 }],
    ['search_mail', { unread: false }], ['search_mail', { has_attachment: false }],
    ['search_mail', { after: '2026-12-01T00:00:00Z' }], ['search_mail', { folder: 'drafts' }],
    ['search_mail', { query: 'report', from: gmail.email, subject: 'work', folder: 'inbox', limit: 3 }],
  ]) {
    const args = { source_id: gmail.id, ...filters };
    const { next_cursor } = JSON.parse(await search.execute(args, exec));
    assert.equal(next_cursor, 'next');
    await search.execute({ ...args, cursor: next_cursor }, exec);
    assert.deepEqual(calls.splice(0), [
      { action, sourceId: gmail.id, input: filters },
      { action, sourceId: gmail.id, input: { ...filters, cursor: next_cursor } },
    ]);
  }
});

test('Chat sends email directly while calendar writes still ask for confirmation', async () => {
  let approved = false;
  const prompts = [];
  const requests = [];
  const run = {writable: true, sources: [gmail, calendar], async confirm(prompt) { prompts.push(prompt); return approved; }};
  const plugin = createConnectorTools('http://connector.example.test', 'x'.repeat(32), () => run, async (_url, options) => {
    const request = JSON.parse(options.body);
    requests.push(request);
    return Response.json({result: {status: 'accepted'}});
  });
  const send = plugin.tools.find(item => item.definition.name === 'connector_send_email').definition;
  const event = plugin.tools.find(item => item.definition.name === 'connector_create_calendar_event').definition;
  const reply = {source_id: gmail.id, mode: 'reply', message_id: 'mail-id', text: 'Visible\nreply'};
  const appointment = {source_id: calendar.id, subject: 'Work', start: '2026-12-06T12:00:00Z', end: '2026-12-06T13:00:00Z'};
  assert.equal(JSON.parse(await send.execute(reply, exec)).status, 'accepted');
  assert.equal(JSON.parse(await event.execute(appointment, exec)).status, 'cancelled');
  assert.deepEqual(requests.map(item => item.action), ['send_mail']);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Work[\s\S]+2026-12-06T13:00:00Z/);
  approved = true;
  await event.execute(appointment, exec);
  assert.deepEqual(requests.map(item => item.action), ['send_mail', 'create_calendar_event']);
  assert.equal(requests[0].input.text, reply.text);
  assert.notEqual(requests[0].requestId, requests[1].requestId);

  run.sources = [{...gmail, readEnabled: false, allowAutoReply: false}];
  assert.equal(plugin.tools.find(item => item.definition.name === 'connector_create_email_draft').when(run), true);
  assert.equal(plugin.tools.find(item => item.definition.name === 'connector_send_email_draft').when(run), false);
  await assert.rejects(send.execute(reply, exec), /enabled source/);
});

test('Chat confirms only the requested appointment changes and keeps the event ID separate', async () => {
  const requests = [], prompts = [];
  const run = { writable: true, sources: [calendar], async confirm(prompt) { prompts.push(prompt); return prompts.length > 1; } };
  const plugin = createConnectorTools('http://connector.example.test', 'x'.repeat(32), () => run, async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return Response.json({result: {status: 'updated'}});
  });
  const event = action => plugin.tools.find(item => item.definition.name === 'connector_' + action + '_calendar_event').definition;
  const update = event('update');
  const target = {source_id: calendar.id, event_id: 'appointment'};
  assert.deepEqual(update.parameters.required, ['source_id', 'event_id']);
  assert.deepEqual(event('create').parameters.required, ['source_id', 'subject', 'start', 'end']);
  await assert.rejects(event('create').execute({source_id: calendar.id, subject: 'Focus'}, exec), /missing required property "start"/);
  await assert.rejects(update.execute(target, exec), /subject, start or end/);
  await assert.rejects(update.execute({...target, start: '2026-12-06T12:00:00'}, exec), /UTC offsets/);
  const rename = {...target, subject: 'Reading'};
  assert.equal(JSON.parse(await update.execute(rename, exec)).status, 'cancelled');
  assert.equal(requests.length, 0);
  await update.execute(rename, exec);
  assert.match(prompts[1], /appointment for work@example.test[\s\S]*Title: Reading/);
  assert.doesNotMatch(prompts[1], /undefined|Start:|End:/);
  assert.equal(requests[0].resourceId, target.event_id);
  assert.deepEqual(requests[0].input, {subject: 'Reading'});
  const end = '2026-12-06T13:00:00-07:00';
  await update.execute({...target, end}, {...exec, callId: 'extend'});
  assert.ok(prompts[2].endsWith('End: ' + end));
  assert.deepEqual(requests[1].input, {end});
  run.writable = false;
  await assert.rejects(update.execute(rename, exec), /enabled source/);
  assert.equal(prompts.length, 3);
});

test('Google Chat exposes the six read tools only for a permitted source and forwards message IDs', async () => {
  const source = { id: 'google:chat', kind: 'chat', provider: 'google-chat', label: 'Google Chat',
    email: gmail.email, readEnabled: true };
  const run = { writable: false, sources: [source], async confirm() { assert.fail('Read tools do not request confirmation'); } };
  const calls = [];
  const plugin = createConnectorTools('http://connector.example.test', 'x'.repeat(32), () => run, async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return Response.json({ result: { messages: [] } });
  });
  const names = ['list_conversations', 'list_chat_messages', 'search_chat_messages', 'read_chat_messages', 'read_chat_thread', 'read_chat_attachment'];
  const available = plugin.tools.filter(tool => tool.when(run)).map(tool => tool.definition.name);
  assert.deepEqual(available, ['connector_sources', ...names.map(name => 'connector_' + name)]);
  const targets = plugin.tools.find(tool => tool.definition.name === 'connector_read_chat_messages').definition;
  await targets.execute({ source_id: source.id, message_id: 'spaces/example/messages/msg', context: 2 }, exec);
  assert.equal(calls[0].resourceId, 'spaces/example/messages/msg');
  assert.deepEqual(calls[0].input, { context: 2 });
  source.readEnabled = false;
  await assert.rejects(targets.execute({ source_id: source.id, message_id: 'spaces/example/messages/msg' }, exec), /enabled source/);
  assert.equal(calls.length, 1);
});

test('a draft-only agent can open and register a mailbox draft without a send tool', async () => {
  const accountId = '4b6d7890-36c0-4fd8-bd2b-9651db056c79';
  const source = { ...gmail, id: accountId + ':mail', readEnabled: false, allowAutoReply: false };
  const run = { writable: true, sources: [source], async confirm() { assert.fail('Opening a draft is read-only'); } };
  const calls = [];
  const refs = [];
  const plugin = createConnectorTools('http://connector.example.test', 'x'.repeat(32), () => run, async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return Response.json({ result: { draftId: 'native-id', subject: 'Editable draft', version: 'version-1' } });
  }, ref => refs.push(ref));
  const tool = name => plugin.tools.find(item => item.definition.name === name);
  assert.equal(tool('connector_send_email_draft').when(run), false);
  assert.equal(tool('connector_read_email_draft').when(run), true);
  const result = await tool('connector_read_email_draft').definition.execute({ source_id: source.id, draft_id: 'native-id' }, exec);
  assert.equal(JSON.parse(result).version, 'version-1');
  assert.equal(calls[0].action, 'read_mail_draft');
  assert.equal(calls[0].resourceId, 'native-id');
  assert.deepEqual(refs, [{ accountId, draftId: 'native-id', title: 'Editable draft' }]);
});

test('a setting that changes during a turn reaches the tools before the next model step', async () => {
  // Sending is switched off while the turn runs. The action in flight is refused by the current setting.
  const run = {writable: true, sources: [{...gmail, allowAutoReply: true}], confirm: async () => false, loadedAt: Date.now()};
  let sending = true;
  const plugin = createConnectorTools('http://connector.example.test', 'x'.repeat(32), id => id === 'branch' ? run : undefined,
    async url => url.pathname === '/internal/chat/v1/sources'
      ? Response.json({sources: [{...gmail, allowAutoReply: sending}]})
      : sending ? Response.json({result: {status: 'accepted'}}) : Response.json({error: 'Gmail sending is disabled'}, {status: 403}));
  run.reload = signal => plugin.sources(signal);
  const tool = name => plugin.tools.find(item => item.definition.name === name);
  const send = tool('connector_send_email');
  assert.equal(send.when(run), true);
  sending = false;
  await assert.rejects(send.definition.execute({source_id: gmail.id, mode: 'new', to: ['a@example.test'], text: 'Hello'}, exec), /disabled/);
  // The next model step no longer offers the send tools, while drafts stay available under their own setting.
  assert.equal(run.sources[0].allowAutoReply, false);
  assert.equal(send.when(run), false);
  assert.equal(tool('connector_send_email_draft').when(run), false);
  assert.equal(tool('connector_create_email_draft').when(run), true);
  assert.equal(tool('connector_search_mail').when(run), true);
  // A run without a reload keeps the snapshot it began with, and that alone triggers no extra request.
  const reads = [];
  const plain = {writable: true, sources: [{...gmail}], confirm: async () => false};
  const stale = createConnectorTools('http://connector.example.test', 'x'.repeat(32), () => plain, async url => { reads.push(url.pathname); return Response.json({error: 'no'}, {status: 403}); });
  await assert.rejects(stale.tools.find(item => item.definition.name === 'connector_send_email').definition.execute({source_id: gmail.id, mode: 'new', text: 'x'}, exec));
  assert.deepEqual(reads, ['/internal/chat/v1/actions']);
});
