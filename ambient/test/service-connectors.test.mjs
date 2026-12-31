import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fixture, httpCall, testModel, artifactDriver } from './service-fixture.mjs';

test('old mail is skipped; ask goes to the main Assistant, which may ask or stay silent', async t => {
  const seen = [];
  const fixtureRun = fixture({
    async classify({ assistant }) {
      return { decision: assistant.name === 'School' ? 'must' : 'ask', summary: 'Unclear' };
    },
    async run(turn) {
      if (turn.classification?.decision === 'ask') {
        if (turn.assistant.name === 'Work') turn.ask({ question: 'Work rule or ignore?' }, 'choice');
        return 'Reviewed';
      }
      seen.push([turn.assistant.name, turn.run.event?.id, turn.instruction]);
      return 'background only';
    },
  }, [
    {cursor: 1, id: 'old', sourceId: 'outlook-main:mail', occurredAt: '2026-12-02T08:59Z'},
    {cursor: 2, id: 'new', sourceId: 'outlook-main:mail', occurredAt: '2026-12-02T09:01Z'},
  ]);
  t.after(() => fixtureRun.close());
  const { service } = fixtureRun;
  const work = service.createAssistant({name: 'Work'});
  const school = service.createAssistant({name: 'School'});
  const rule = {type: 'connector', sourceId: 'outlook-main:mail', mustWhen: 'Needs a response', mustTask: 'Summarize'};
  const workRule = await service.createRule(work.id, rule);
  await assert.rejects(service.createRule(work.id, rule), error => error.status === 409);
  await service.createRule(school.id, rule);
  const silent = service.createAssistant({ name: 'Silent' });
  await service.createRule(silent.id, rule);
  fixtureRun.advance(120_000);
  await service.syncEvents();
  await setImmediate();
  assert.deepEqual(seen, [['School', 'new', 'Summarize']]);
  assert.equal(service.messages(school.id).length, 0);
  const question = service.messages(work.id)[0];
  assert.equal(service.assistants().find(item => item.id === school.id).lastMessageAt, null);
  assert.equal(service.assistants().find(item => item.id === work.id).lastMessageAt, question.createdAt);
  assert.equal(question.kind, 'question');
  assert.equal(question.needsReply, true);
  service.enqueueUser(work.id, {text: 'Continue with Work', replyTo: question.id});
  await setImmediate();
  assert.deepEqual(seen[1], ['Work', undefined, 'Continue with Work']);
  assert.deepEqual(service.messages(silent.id), []);
  assert.equal(service.runs(work.id, workRule.id)[0].status, 'completed');
  assert.equal(service.messages(work.id)[0].needsReply, false);
  fixtureRun.advance(30_000);
  await service.syncEvents();
  assert.equal(seen.length, 2);
});

test('Google messages trigger the matching Assistant with provider-bound actions', async t => {
  const providers = [
    { id: 'google-mail:mail', provider: 'gmail', readEnabled: true, kind: 'mail', draftEnabled: false, allowAutoReply: false },
    { id: 'google-chat:chat', provider: 'google-chat', readEnabled: true, kind: 'chat' },
  ];
  const events = providers.map((source, index) => ({
    id: 'event-' + index, cursor: index + 1, sourceId: source.id,
    ...(source.kind === 'chat' ? { eventType: 'chat.message.created', resourceId: 'spaces/x/messages/1',
      data: { conversationId: 'spaces/x', messageId: 'spaces/x/messages/1' } } : { resourceId: 'message-0' }),
    occurredAt: '2026-12-02T09:01Z',
  }));
  const seen = [];
  const run = fixture({
    async classify() { return { decision: 'must' }; },
    async run(turn) {
      const provider = turn.source.provider;
      const action = provider === 'gmail' ? 'read_mails' : 'read_chat_messages';
      assert.throws(() => turn.sourceAction(action, {}, undefined), { status: 403 });
      const route = provider === 'gmail' ? 'mail' : 'google-chat';
      if (provider === 'gmail') {
        assert.throws(() => turn.sourceAction('create_mail_draft', { mode: 'reply' }, null, null, null, null, route), { status: 403 });
      }
      await turn.sourceAction(action, {}, undefined, undefined, undefined, undefined, route);
      seen.push([provider, turn.run.event.resourceId]);
      return 'Handled';
    },
  }, events, undefined, providers);
  t.after(() => run.close());
  for (const source of providers) {
    const assistant = run.service.createAssistant({ name: source.provider });
    await run.service.createRule(assistant.id, { type: 'connector', sourceId: source.id, ...(source.kind === 'chat' && { chatScope: { mode: 'all' } }), mustWhen: 'Any new message', mustTask: 'Read it' });
  }
  run.advance(120_000);
  await run.service.syncEvents();
  await setImmediate();
  assert.deepEqual(seen.sort(), [['gmail', 'message-0'], ['google-chat', 'spaces/x/messages/1']]);
  assert.deepEqual(run.calls.filter(item => item.body?.requestId).map(item => item.body.action).sort(),
    ['read_chat_messages', 'read_mails']);
});

test('shared mail tools use the trigger mailbox and respect the Ambient read permission', async t => {
  const actions = [
    ['list_recent_mail', { limit: 5 }, undefined],
    ['search_mail', { query: 'invoice' }, undefined],
    ['read_mails', {}, 'message'],
    ['read_mail_thread', { thread_id: 'thread' }, undefined],
    ['read_mail_attachment', { attachment_id: 'file' }, 'message'],
    ['read_mails', { message_ids: ['one', 'two'] }, undefined],
  ];
  const gmail = { id: 'gmail:mail', kind: 'mail', provider: 'gmail', readEnabled: true };
  const outlook = { id: 'outlook:mail', kind: 'mail', provider: 'outlook', readEnabled: true };
  const f = fixture({
    async classify() { return { decision: 'must' }; },
    async run(turn) {
      for (const [action, input] of actions) {
        const read = sourceId => turn.sourceAction(action, structuredClone(input), null, undefined, sourceId, undefined, 'mail');
        await assert.rejects(async () => read(outlook.id), { status: 403 });
        await read();
      }
    },
  }, [{ cursor: 1, id: 'event', eventType: 'mail.received', resourceId: 'message', data: { id: 'message' },
    sourceId: gmail.id, occurredAt: '2026-12-02T09:01Z' }], undefined, [gmail, outlook]);
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Mail assistant' });
  const rule = await f.service.createRule(assistant.id, { type: 'connector', sourceId: gmail.id, mustWhen: 'An email arrived', mustTask: 'Read mail' });
  f.advance(120_000);
  await f.service.syncEvents();
  await setImmediate();
  // Exclude the classifier's context lookup; tool calls carry their own request IDs.
  const calls = f.calls.filter(call => call.path === '/internal/v1/actions' && call.body.requestId);
  assert.deepEqual(calls.map(({ body: { requestId, ...body } }) => body),
    actions.map(([action, input, resourceId]) => ({ action, input, resourceId, sourceId: gmail.id, eventId: 'event' })));
  assert.equal(f.service.runs(assistant.id, rule.id)[0].status, 'completed');
});

test('Ambient saves and edits drafts without mail read access, and sends mail only when the account setting allows it', async t => {
  const source = { id: 'gmail:mail', kind: 'mail', provider: 'gmail', readEnabled: false, draftEnabled: true, allowAutoReply: true };
  let completed = false;
  const f = fixture({ async run(turn) {
    const act = (action, fields, target, callId) => turn.sourceAction(action, fields, null, target, undefined, callId, 'mail');
    await act('create_mail_draft', { mode: 'new' }, undefined, 'first');
    await act('create_mail_draft', { mode: 'new' }, undefined, 'second');
    await act('update_mail_draft', { text: 'Updated' }, 'draft-id', 'edit');
    // Sending is one permission with the range of Chat: a saved draft, a new message, a reply, or a forward.
    await act('send_mail_draft', {}, 'draft-id', 'send');
    await act('send_mail', { mode: 'forward', to: ['team@example.test'] }, 'mail-id', 'forward');
    await act('send_mail', { mode: 'new', to: ['a@example.test'], text: 'Hello' }, undefined, 'new');
    // Reading the mailbox stays a permission of its own.
    await assert.rejects(async () => act('read_mails', {}, 'mail-id', 'read'), { status: 403 });
    completed = true;
  } }, [], undefined, [source]);
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Draft assistant' });
  f.service.enqueueUser(assistant.id, { text: 'Prepare and send the mail I described' });
  await setImmediate();
  assert.equal(completed, true);
  const writes = f.calls.filter(call => call.path === '/internal/v1/actions').map(call => call.body);
  assert.deepEqual(writes.map(call => [call.action, call.resourceId]), [
    ['create_mail_draft', undefined], ['create_mail_draft', undefined], ['update_mail_draft', 'draft-id'],
    ['send_mail_draft', 'draft-id'], ['send_mail', 'mail-id'], ['send_mail', undefined],
  ]);
  assert.notEqual(writes[0].requestId, writes[1].requestId);
  assert.equal(writes[4].input.mode, 'forward');
  // Drafts stay independent: with sending switched off, the same drafts can still be saved but nothing is sent.
  let refused = false;
  const g = fixture({ async run(turn) {
    const act = (action, fields, target, callId) => turn.sourceAction(action, fields, null, target, undefined, callId, 'mail');
    await act('create_mail_draft', { mode: 'new' }, undefined, 'first');
    await assert.rejects(async () => act('send_mail_draft', {}, 'draft-id', 'send'), { status: 403 });
    await assert.rejects(async () => act('send_mail', { mode: 'new', to: ['a@example.test'], text: 'Hello' }, undefined, 'new'), { status: 403 });
    refused = true;
  } }, [], undefined, [{ ...source, allowAutoReply: false }]);
  t.after(() => g.close());
  g.service.enqueueUser(g.service.createAssistant({ name: 'Drafts only' }).id, { text: 'Prepare and send' });
  await setImmediate();
  assert.equal(refused, true);
  assert.deepEqual(g.calls.filter(call => call.path === '/internal/v1/actions').map(call => call.body.action), ['create_mail_draft']);
});

test('Google Chat trigger filters by conversation before classification and forwards the exact message ID', async t => {
  const chat = { id: 'google:chat', kind: 'chat', provider: 'google-chat', readEnabled: true };
  const mail = { id: 'outlook:mail', kind: 'mail', provider: 'outlook', readEnabled: true };
  const events = [
    ['spaces/channel', 'SPACE'], ['spaces/group', 'GROUP_CHAT'],
    ['spaces/dm1', 'DIRECT_MESSAGE'], ['spaces/dm2', 'DIRECT_MESSAGE'],
  ].map(([conversationId, spaceType], index) => ({ id: 'chat-' + index, cursor: index + 1, sourceId: chat.id,
    eventType: 'chat.message.created', occurredAt: '2026-12-02T09:01Z', resourceId: conversationId + '/messages/msg',
    data: { messageId: conversationId + '/messages/msg', conversationId, spaceType } }));
  events.push({ ...events[2], cursor: 5, id: 'missing-current-fields', data: { space: 'spaces/dm1', id: events[2].resourceId } });
  const classified = [];
  const f = fixture({
    async classify({ assistant, run }) { classified.push([assistant.name, run.event.id]); return { decision: 'must' }; },
    async run(turn) {
      await turn.sourceAction('read_chat_messages', {}, null, undefined, undefined, undefined, 'google-chat');
      await turn.sourceAction('search_chat_messages', { query: 'ship ' + turn.assistant.name }, null, undefined, undefined, undefined, 'google-chat');
      return 'ok';
    },
  }, events, undefined, [chat, mail]);
  t.after(() => f.close());
  const add = async (name, scope) => {
    const owner = f.service.createAssistant({ name });
    return [owner, await f.service.createRule(owner.id, { type: 'connector', sourceId: chat.id,
      chatScope: scope, mustWhen: 'Any match', mustTask: 'Read' })];
  };
  const [selected, selection] = await add('selected', { mode: 'selected', conversationIds: ['spaces/dm1', 'spaces/dm1'] });
  assert.deepEqual(selection.chatScope.conversationIds, ['spaces/dm1']);
  await add('direct', { mode: 'direct' });
  await add('all', { mode: 'all' });
  await assert.rejects(add('missing scope'), { status: 400 });
  const [invalid, persisted] = await add('invalid', { mode: 'all' });
  delete persisted.chatScope;
  f.store.put('rule', persisted, invalid.id);
  const same = await f.service.editRule(selected.id, selection.id, { name: 'Updated' });
  assert.deepEqual(same.chatScope, selection.chatScope);
  await assert.rejects(f.service.editRule(selected.id, selection.id, { chatScope: null }), { status: 400 });
  const mailbox = await f.service.createRule(selected.id, { type: 'connector', sourceId: mail.id });
  await assert.rejects(f.service.editRule(selected.id, mailbox.id, { sourceId: chat.id }), { status: 400 });
  await assert.rejects(f.service.createRule(selected.id, { type: 'connector', sourceId: mail.id, chatScope: { mode: 'direct' } }), { status: 400 });
  await assert.rejects(f.service.editRule(selected.id, selection.id, { chatScope: { mode: 'selected', conversationIds: [] } }), { status: 400 });
  await f.service.conversations(chat.id, 'next');
  await assert.rejects(f.service.conversations(mail.id), { status: 404 });
  f.advance(120_000);
  for (let i = 0; i < events.length; i++) {
    await f.service.syncEvents();
    await setImmediate();
  }
  const expected = [['all', 'chat-0'], ['all', 'chat-1'], ['all', 'chat-2'], ['all', 'chat-3'],
    ['direct', 'chat-2'], ['direct', 'chat-3'], ['selected', 'chat-2']];
  // Different assistants can run concurrently; each still processes its events in order.
  assert.deepEqual(classified.sort(([a], [b]) => a.localeCompare(b)), expected);
  const actions = f.calls.filter(call => call.path === '/internal/v1/actions').map(call => call.body);
  const reads = actions.filter(body => body.action === 'read_chat_messages');
  const searches = actions.filter(body => body.action === 'search_chat_messages');
  assert.equal(reads.length, expected.length);
  assert.equal(searches.length, expected.length);
  for (const event of events) {
    const owners = expected.filter(([, id]) => id === event.id).map(([name]) => name);
    const messages = reads.filter(body => body.eventId === event.id);
    assert.deepEqual(messages.map(body => [body.sourceId, body.resourceId]), owners.map(() => [chat.id, event.resourceId]));
    const queries = searches.filter(body => body.eventId === event.id).sort((a, b) => a.input.query.localeCompare(b.input.query));
    assert.deepEqual(queries.map(body => [body.sourceId, body.resourceId, body.input]),
      owners.sort().map(name => [chat.id, undefined, { query: 'ship ' + name }]));
  }
  assert.deepEqual(f.store.all('run').map(run => run.status), expected.map(() => 'completed'));
});

test('a mail event is answered or forwarded only for the message it reported, sent or saved as a draft', async t => {
  const source = {id: 'outlook:mail', kind: 'mail', provider: 'outlook', readEnabled: true, draftEnabled: true, allowAutoReply: true};
  let refused = false;
  const f = fixture({async classify() { return {decision: 'must'}; }, async run(turn) {
    // A refused target throws before any request is made.
    const act = async (action, fields, message) => turn.sourceAction(action, fields, null, message, undefined, action + fields.mode, 'mail');
    for (const action of ['read_mail', 'reply_mail', 'draft_reply', 'read_chat_message']) {
      await assert.rejects(act(action, {}, 'trigger'), { status: 403 });
    }
    for (const [action, mode] of [['send_mail', 'reply'], ['send_mail', 'reply_all'], ['send_mail', 'forward'],
      ['create_mail_draft', 'reply'], ['create_mail_draft', 'reply_all'], ['create_mail_draft', 'forward']]) {
      await assert.rejects(act(action, {mode, to: ['team@example.test'], text: 'Note'}, 'another-message'), {status: 403});
    }
    refused = true;
    // The message the event reported is accepted for each of them.
    await act('send_mail', {mode: 'reply', text: 'Thanks'});
    await act('send_mail', {mode: 'forward', to: ['team@example.test']});
    await act('create_mail_draft', {mode: 'forward', to: ['team@example.test']});
    // A new message and an existing draft are not tied to the triggering message.
    await act('send_mail', {mode: 'new', to: ['team@example.test'], text: 'Hello'}, 'another-message');
    await act('send_mail_draft', {}, 'draft-id');
  }}, [{cursor: 1, id: 'event', resourceId: 'trigger', sourceId: source.id, occurredAt: '2026-12-02T09:01Z'}], undefined, [source]);
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Mail assistant' });
  const rule = await f.service.createRule(assistant.id, { type: 'connector', sourceId: source.id, mustWhen: 'An email arrived', mustTask: 'Answer it' });
  f.advance(120_000);
  await f.service.syncEvents();
  for (let i = 0; i < 20 && !refused; i++) await setImmediate();
  assert.equal(refused, true);
  const sent = f.calls.filter(call => call.path === '/internal/v1/actions').map(call => [call.body.action, call.body.resourceId, call.body.input.mode]);
  assert.deepEqual(sent, [['send_mail', 'trigger', 'reply'], ['send_mail', 'trigger', 'forward'], ['create_mail_draft', 'trigger', 'forward'],
    ['send_mail', 'another-message', 'new'], ['send_mail_draft', 'draft-id', undefined]]);
  assert.equal(f.service.runs(assistant.id, rule.id)[0].status, 'completed');
});

test('connector_sources exposes the actual provider; single IDs stay outside action input', async t => {
  testModel(t);
  const source = { id: 'work:mail', kind: 'mail', provider: 'outlook', readEnabled: true, draftEnabled: true };
  const calls = [];
  const harness = artifactDriver(async () => {
    const call = (name, args) => harness.registered.find(tool => tool.name === name).execute(args, { agent: harness.agent });
    const [item] = JSON.parse(await call('connector_sources', {}));
    assert.equal(item.provider, 'outlook');
    assert.equal(item.read, true);
    assert.equal(item.draft, true);
    await call('connector_read_mail', { source_id: source.id, message_id: 'message' });
    await call('connector_update_email_draft', { source_id: source.id, draft_id: 'draft', text: 'Updated' });
  });
  t.after(() => harness.driver.close());
  await harness.driver.run({ assistant: { id: 'work', name: 'Work' }, run: { id: 'turn', kind: 'message' },
    instruction: 'Read and update', availableSources: [source], signal: new AbortController().signal,
    sourceAction(action, input, signal, resourceId, sourceId) {
      calls.push([action, JSON.parse(JSON.stringify(input)), resourceId, sourceId]);
      return { result: {} };
    },
  });
  assert.deepEqual(calls, [['read_mails', {}, 'message', source.id], ['update_mail_draft', { text: 'Updated' }, 'draft', source.id]]);
});

test('removing a connector trigger keeps working while its connector run is pending', async t => {
  let release;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const f = fixture({
    async classify() { return { decision: 'must' }; },
    async run() { markStarted(); await new Promise(resolve => { release = resolve; }); return 'Done'; },
  }, [{ cursor: 1, id: 'mail-1', sourceId: 'outlook-main:mail', occurredAt: '2026-12-02T09:01Z' }]);
  t.after(async () => { release?.(); await f.close(); });
  const owner = f.service.createAssistant({ name: 'Work' });
  const rule = await f.service.createRule(owner.id, { type: 'connector', sourceId: 'outlook-main:mail',
    mustWhen: 'Any mail', mustTask: 'Read it' });
  f.advance(120_000);
  await f.service.syncEvents();
  await started;
  const running = f.service.runs(owner.id, rule.id)[0];
  assert.equal(running.status, 'running');
  const call = httpCall(f.service);
  assert.deepEqual(await call('DELETE', '/api/ambient/assistants/' + owner.id + '/rules/' + rule.id), [200, { ok: true }]);
  assert.equal(f.service.rules(owner.id).some(item => item.id === rule.id), false);
  release();
  for (let i = 0; i < 20 && f.store.get('run', running.id).status !== 'completed'; i++) await setImmediate();
  assert.equal(f.store.get('run', running.id).status, 'completed');
});
