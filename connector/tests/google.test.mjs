import assert from 'node:assert/strict';
import test from 'node:test';
import { createConnector } from '../src/connector.mjs';
import { createGoogleClient, googleScopes } from '../src/google.mjs';
import { createConnectorServer } from '../src/server.mjs';
import { ProviderError } from '../src/graph.mjs';
import { openStore } from '../src/store.mjs';
import { agentDraft } from '../src/draft-fields.mjs';

test('agent draft reads paginate large formatted bodies and exclude inline preview bytes', () => {
  const content = 'x'.repeat(15_999) + '🎨' + '<p>Reply</p>'.repeat(10_000);
  const value = { provider: 'gmail', draftId: 'native-draft', body: { format: 'html', content }, version: 'version-1',
    attachments: [{ id: 'inline', inline: true, previewDataUrl: 'data:image/png;base64,fixture' }] };
  let offset = 0;
  const chunks = [];
  while (offset !== null) {
    const draft = agentDraft(value, 'mailbox', {}, offset);
    assert.equal(draft.version, 'version-1');
    assert.equal(draft.attachments[0].previewDataUrl, undefined);
    assert.ok(!/[\uD800-\uDBFF]$/.test(draft.body.content));
    chunks.push(draft.body.content);
    offset = draft.nextBodyOffset;
  }
  assert.equal(chunks.join(''), content);
  assert.throws(() => agentDraft(value, 'mailbox', {}, -1), { status: 400 });
});

const start = Date.parse('2026-01-01T12:00:00Z');
const signIn = provider => ({ access_token: provider, refresh_token: 'refresh-' + provider,
  scope: (provider === 'google' ? Object.values(googleScopes).flat() : googleScopes[provider]).join(' ') });
const space = { name: 'spaces/abc', spaceType: 'DIRECT_MESSAGE' };
const message = (name, delta) => ({ name: space.name + '/messages/' + name, createTime: new Date(start + delta).toISOString(), text: 'fixture' });
const mail = (id, delta) => ({
  id, threadId: 'thread', internalDate: String(start + delta), labelIds: ['INBOX'],
  payload: { headers: [{ name: 'From', value: 'Sender <sender@example.test>' },
    { name: 'Message-ID', value: '<abc@example.test>' }, { name: 'Subject', value: 'Fixture' }] },
});
const token = 'x'.repeat(32);

function fixture(api) {
  let time = start;
  const store = openStore(':memory:', Buffer.alloc(32).toString('base64'));
  const google = createGoogleClient({ clientId: 'client', clientSecret: 'secret',
    redirectUris: Object.fromEntries(Object.keys(googleScopes).map(provider =>
      [provider, 'http://localhost:8780/api/connectors/' + provider + '/callback'])) });
  Object.assign(google, { api,
    profile: async (access) => ({ sub: access === 'different-user' ? 'different-user' : 'same-user', email: 'person@example.test', email_verified: true }),
    exchange: async (provider, code) => code === 'compose'
      ? { ...signIn(provider), scope: googleScopes.gmail[0] + ' https://www.googleapis.com/auth/gmail.compose' }
      : code === 'drive' ? { ...signIn(provider), scope: signIn(provider).scope + ' https://www.googleapis.com/auth/drive.readonly' }
      : code === 'partial' ? signIn('gmail') : code === 'wrong-user' ? {...signIn(provider), access_token: 'different-user'} : signIn(provider),
  });
  const connector = createConnector({ store, google, now: () => time });
  async function connect(provider, accountId, write, code = 'read') {
    const state = new URL(connector.googleAccounts.startConnect(provider, accountId, write, undefined, write && 'ambient')).searchParams.get('state');
    return connector.googleAccounts.finishConnect(provider === 'google' ? 'gmail' : provider, { state, code });
  }
  return { connector, store, connect, at: delta => { time = start + delta; } };
}

test('Google OAuth callback state is provider-bound; Chat only accepts read operations', async t => {
  const { connector, store } = fixture(async (_provider, _token, path) => {
    assert.equal(path, 'spaces');
    return { spaces: [space] };
  });
  const server = createConnectorServer({ connector, token });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); store.db.close(); });
  const call = (path, options) => fetch('http://127.0.0.1:' + server.address().port + '/api/connectors/' + path, { redirect: 'manual', ...options });
  const response = await call('google-chat/connect', { method: 'POST', headers: { authorization: 'Bearer ' + token } });
  const url = new URL((await response.json()).url);
  assert.match(url.searchParams.get('scope'), /chat.messages.readonly/);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const query = '?code=read&state=' + url.searchParams.get('state');
  assert.equal((await call('gmail/callback' + query)).headers.get('location'), '/?connector=error#connectors/google');
  assert.equal((await call('google-chat/callback' + query)).headers.get('location'), '/#connectors/google/' + connector.listAccounts()[0].id);
  assert.equal((await call('google-chat/callback' + query)).headers.get('location'), '/?connector=error#connectors/google');
  const [source] = connector.sources();
  assert.equal(source.provider, 'google-chat');
  assert.equal((await connector.runAction({ sourceId: source.id, action: 'list_conversations' })).conversations.length, 1);
  for (const action of ['list_chat_spaces', 'read_chat_message', 'send_mail']) {
    await assert.rejects(connector.runAction({ sourceId: source.id, action, resourceId: space.name + '/messages/test' }), { status: 403 });
  }
  connector.patchAccount(source.accountId, { consumer: 'ambient', permissions: { chatRead: false } });
  await assert.rejects(connector.runAction({ sourceId: source.id, action: 'list_conversations' }), { status: 403 });
});

test('Google bulk authorization requests all read scopes and supports linking a declined service later', async () => {
  const { connector, store, connect } = fixture();
  try {
    const url = new URL(connector.googleAccounts.startConnect('google'));
    const scopes = url.searchParams.get('scope').split(' ');
    assert.deepEqual(scopes, ['openid', 'email', ...Object.values(googleScopes).flat()]);
    assert.match(url.searchParams.get('redirect_uri'), /gmail\/callback$/);
    const state = url.searchParams.get('state');
    await assert.rejects(async () => connector.googleAccounts.finishConnect('google-chat', { state, code: 'read' }), { status: 400 });
    const gmail = await connector.googleAccounts.finishConnect('gmail', { state, code: 'partial' });
    assert.deepEqual(connector.listAccounts().map(account => account.provider), ['gmail']);
    const startChat = () => new URL(connector.googleAccounts.startConnect('google-chat', undefined, undefined, gmail.id));
    const single = startChat();
    assert.equal(single.searchParams.get('login_hint'), gmail.email);
    assert.deepEqual(single.searchParams.get('scope').split(' '), ['openid', 'email', ...googleScopes['google-chat']]);
    await assert.rejects(connector.googleAccounts.finishConnect('google-chat', {
      state: single.searchParams.get('state'), code: 'wrong-user',
    }), { status: 409 });
    assert.equal(connector.listAccounts().length, 1);
    const chat = await connector.googleAccounts.finishConnect('google-chat', { state: startChat().searchParams.get('state'), code: 'read' });
    assert.equal(chat.identityKey, gmail.identityKey);
    await connect('google');
    assert.deepEqual(new Set(connector.listAccounts().map(account => account.id)), new Set([gmail.id, chat.id]));
    connector.disconnect(chat.id);
    await connect('google');
    const accounts = connector.listAccounts();
    assert.deepEqual(new Set(accounts.map(account => account.provider)), new Set(['gmail', 'google-chat']));
    assert.equal(accounts[0].identityKey, accounts[1].identityKey);
    assert.equal(accounts.find(account => account.provider === 'gmail').id, gmail.id);
  } finally {
    store.db.close();
  }
});

test('Chat pages use a stable time window; Gmail recovers an expired history cursor without duplicates', async () => {
  let history = '10';
  const { connector, store, connect, at } = fixture(async (_provider, _token, path, params) => {
    if (path === 'spaces') return { spaces: [space] };
    if (path === space.name + '/messages') {
      assert.match(params.filter, /createTime > ".+" AND createTime < ".+"/);
      return params.pageToken ? { messages: [{ ...message('new-two', 1_500), thread: { name: space.name + '/threads/root' } }] }
        : { messages: [message('old', -1), message('new-one', 1_000)], nextPageToken: 'second' };
    }
    if (path === 'profile') return { historyId: history };
    if (path === 'history') {
      if (params.startHistoryId !== history) throw new ProviderError(404, 'not_found');
      return { historyId: history, history: [{ messagesAdded: [{ message: { id: 'new' } }] }] };
    }
    if (path === 'messages') return { messages: [{ id: 'old' }, { id: 'new' }] };
    if (path === 'messages/old') return mail('old', -1);
    if (path === 'messages/new') return mail('new', 1_000);
    assert.fail(path);
  });
  try {
    const gmail = await connect('gmail');
    const chat = await connect('google-chat');
    assert.notEqual(gmail.id, chat.id);
    at(3_000);
    await connector.googleAccounts.poll();
    assert.deepEqual(connector.eventsAfter(0).events.map(item => item.resourceId).sort(),
      ['new', space.name + '/messages/new-one', space.name + '/messages/new-two'].sort());
    const { data, resourceId } = connector.eventsAfter(0).events.find(event => event.resourceId.endsWith('/messages/new-two'));
    assert.equal(data.messageId, resourceId);
    assert.equal(data.conversationId, space.name);
    assert.equal(data.threadId, space.name + '/threads/root');
    for (const key of ['id', 'thread', 'space']) assert.equal(Object.hasOwn(data, key), false);
    history = '20';
    at(6 * 60_000);
    await connector.googleAccounts.poll();
    assert.equal(connector.eventsAfter(0).events.length, 3);
    assert.ok(connector.listAccounts().every(account => account.sources[0].status === 'ready'));
  } finally {
    store.db.close();
  }
});

test('Gmail compose authorization and automatic sending remain independent', async () => {
  const writes = [];
  const { connector, store, connect } = fixture(async (_provider, _token, path, _params, body) => {
    if (body) { writes.push(path); return { id: 'written' }; }
    return mail('new', 1000);
  });
  try {
    const gmail = await connect('gmail');
    const sourceId = gmail.sources[0].id;
    const input = { sourceId, resourceId: 'new', requestId: 'abc', input: { mode: 'reply', text: 'Reply' } };
    assert.throws(() => connector.googleAccounts.startConnect('gmail', gmail.id, 'draft'), { status: 400 });
    assert.throws(() => connector.patchAccount(gmail.id, { consumer: 'ambient', permissions: { mailSend: true } }), { status: 409 });
    await connect('gmail', gmail.id, 'draft', 'compose');
    for (const action of ['read_mail', 'draft_reply', 'reply_mail']) {
      await assert.rejects(connector.runAction({ ...input, action, input: { text: 'Reply' } }), { status: 403 });
    }
    const drafted = await connector.runAction({ ...input, action: 'create_mail_draft' });
    assert.equal(drafted.status, 'drafted');
    await connector.runAction({ ...input, action: 'create_mail_draft' });
    const send = { ...input, action: 'send_mail', requestId: 'send-reply' };
    await assert.rejects(connector.runAction(send), { status: 403 });
    assert.deepEqual(writes, ['drafts']);
    assert.equal(connector.sources()[0].allowAutoReply, false);

    connector.patchAccount(gmail.id, { consumer: 'ambient', permissions: { mailSend: true } });
    await assert.rejects(connector.runAction({ ...send, requestId: 'wrong-event', eventId: 'unknown' }), { status: 403 });
    assert.deepEqual(writes, ['drafts']);
    // A permission refusal must not consume the request ID. The same reply now succeeds.
    assert.equal((await connector.runAction(send)).status, 'accepted');
    assert.deepEqual(writes, ['drafts', 'messages/send']);
  } finally {
    store.db.close();
  }
});

test('Gmail event replies stay on the triggering message and thread', async () => {
  const { simpleParser } = await import('mailparser');
  const sent = [];
  const inboxMail = (id, thread, messageId, subject) => ({
    id, threadId: thread, internalDate: String(start + 1_000), labelIds: ['INBOX'],
    payload: { headers: [{ name: 'From', value: 'Sender <sender@example.test>' },
      { name: 'Message-ID', value: messageId }, { name: 'Subject', value: subject }] },
  });
  // The poll reads each new message whole; a forward reads the message it restates the same way, later.
  let forwarded = false;
  const { connector, store, connect, at } = fixture(async (_provider, _token, path, params, body) => {
    if (path === 'profile') return { historyId: '10' };
    if (path === 'history') return { historyId: '10', history: [
      { messagesAdded: [{ message: { id: 'mail-a' } }] }, { messagesAdded: [{ message: { id: 'mail-b' } }] }] };
    if (path === 'drafts') return { id: 'draft-new' };
    if (forwarded && params?.format === 'raw') return { raw: Buffer.from('From: Sender <sender@example.test>\r\nSubject: A\r\n\r\nBody').toString('base64url') };
    if (path === 'messages') return { messages: [{ id: 'mail-a' }, { id: 'mail-b' }] };
    if (path === 'messages/mail-a') return inboxMail('mail-a', 'thread-a', '<a@example.test>', 'A');
    if (path === 'messages/mail-b') return inboxMail('mail-b', 'thread-b', '<b@example.test>', 'B');
    if (path === 'messages/send') { sent.push(body); return { id: 'sent-' + sent.length, threadId: body.threadId }; }
    assert.fail('Unexpected Gmail call ' + path);
  });
  try {
    const initial = await connect('gmail');
    const gmail = await connect('gmail', initial.id, 'draft', 'compose');
    connector.patchAccount(gmail.id, { consumer: 'ambient', permissions: { mailSend: true } });
    at(3_000);
    await connector.googleAccounts.poll();
    const events = connector.eventsAfter(0).events.filter(item => item.eventType === 'mail.received');
    assert.deepEqual(events.map(item => item.resourceId).sort(), ['mail-a', 'mail-b']);
    const eventA = events.find(item => item.resourceId === 'mail-a');
    const sourceId = gmail.sources[0].id;
    const run = (input, requestId) => connector.runAction({ sourceId, requestId, ...input });
    const reply = (resourceId, eventId, requestId) =>
      run({ action: 'send_mail', resourceId, eventId, input: { mode: 'reply', text: 'Thanks' } }, requestId);
    await assert.rejects(reply('mail-b', eventA.id, 'event-wrong'), { status: 403 });
    assert.equal(sent.length, 0);
    // The automatic reply goes to the message and the thread its event reported.
    assert.equal((await reply('mail-a', eventA.id, 'event-right')).status, 'accepted');
    assert.equal(sent[0].threadId, 'thread-a');
    assert.equal((await simpleParser(Buffer.from(sent[0].raw, 'base64url'))).inReplyTo, '<a@example.test>');
    // A run that no event started keeps its own reply target.
    assert.equal((await reply('mail-b', undefined, 'manual-reply')).status, 'accepted');
    assert.equal(sent[1].threadId, 'thread-b');
    assert.equal((await simpleParser(Buffer.from(sent[1].raw, 'base64url'))).inReplyTo, '<b@example.test>');
    // A new message the task asks for is not a reply to the event and stays allowed.
    assert.equal((await run({ action: 'send_mail', eventId: eventA.id,
      input: { mode: 'new', to: ['team@example.test'], subject: 'Update', text: 'New message' } }, 'event-new')).status, 'accepted');
    assert.equal((await simpleParser(Buffer.from(sent[2].raw, 'base64url'))).inReplyTo, undefined);
    // A forward is held to the same message, sent at once or saved as a draft, and so is a draft reply.
    forwarded = true;
    const forward = (resourceId, eventId, requestId) =>
      run({ action: 'send_mail', resourceId, eventId, input: { mode: 'forward', to: ['team@example.test'] } }, requestId);
    const draft = (resourceId, eventId, requestId, input) =>
      run({ action: 'create_mail_draft', resourceId, eventId, requestId, input });
    await assert.rejects(forward('mail-b', eventA.id, 'event-forward-wrong'), { status: 403 });
    await assert.rejects(draft('mail-b', eventA.id, 'event-forward-draft-wrong', { mode: 'forward', to: ['team@example.test'] }), { status: 403 });
    await assert.rejects(draft('mail-b', eventA.id, 'event-reply-draft-wrong', { mode: 'reply', text: 'Wrong target' }), { status: 403 });
    assert.equal(sent.length, 3);
    assert.equal((await forward('mail-a', eventA.id, 'event-forward')).status, 'accepted');
    assert.equal(sent.length, 4);
    assert.match((await simpleParser(Buffer.from(sent[3].raw, 'base64url'))).text, /Forwarded message/);
    assert.equal((await draft('mail-a', eventA.id, 'event-draft', { mode: 'reply', text: 'Draft' })).status, 'drafted');
    assert.equal(sent.length, 4);
    // A forward that no event started keeps its own target.
    assert.equal((await forward('mail-b', undefined, 'manual-forward')).status, 'accepted');
    assert.equal(sent.length, 5);
  } finally {
    store.db.close();
  }
});

test('Chat-scoped routes and Gmail OAuth step-up isolate the two permission columns', async t => {
  const reads = [];
  const { connector, store, connect } = fixture(async (_provider, _key, path) => {
    reads.push(path);
    return path === 'messages' ? {messages: []} : {id: 'draft'};
  });
  const account = await connect('gmail');
  const chatToken = 'y'.repeat(32);
  const server = createConnectorServer({ connector, token, chatToken });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); store.db.close(); });
  const call = (path, key, body) => fetch('http://127.0.0.1:' + server.address().port + path, {
    method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + key },
    ...(body && { body: JSON.stringify(body) }),
  });
  assert.equal((await call('/internal/chat/v1/sources', token)).status, 401);
  assert.equal((await call('/internal/v1/sources', chatToken)).status, 401);
  assert.equal((await call('/api/connectors/accounts', chatToken)).status, 401);
  const input = {sourceId: account.sources[0].id, action: 'search_mail', input: {query: 'test'}, consumer: 'ambient'};
  assert.equal((await call('/internal/chat/v1/actions', chatToken, input)).status, 403);
  assert.deepEqual(reads, []);
  const state = new URL(connector.googleAccounts.startConnect('gmail', account.id, 'draft', undefined, 'chat')).searchParams.get('state');
  const updated = await connector.googleAccounts.finishConnect('gmail', {state, code: 'compose'});
  assert.equal(updated.chatPermissions.mailDraft, true);
  assert.equal(updated.chatPermissions.mailSend, false);
  assert.equal(updated.permissions.mailDraft, false);
  connector.patchAccount(account.id, { consumer: 'ambient', permissions: {mailRead: false}});
  connector.patchAccount(account.id, {consumer: 'chat', permissions: {mailRead: true}});
  assert.equal((await call('/internal/chat/v1/actions', chatToken, input)).status, 200);
  assert.equal((await call('/internal/v1/actions', token, {...input, consumer: 'chat'})).status, 403);
  connector.patchAccount(account.id, {consumer: 'chat', permissions: {mailRead: false}});
  assert.equal((await call('/internal/chat/v1/actions', chatToken, input)).status, 403);
  assert.deepEqual(reads, ['messages']);
});

test('Gmail reads recent mail, paged search, batched bodies, threads and attachments under separate permissions', async t => {
  const fileData = Buffer.from('Gmail attachment fixture');
  const html = Buffer.from('<p>正文 &amp; test</p><script>hidden</script>' + 'L'.repeat(3000));
  const ids = ['one', 'two', 'three', 'four', 'five'];
  const calls = [];
  const { connector, connect, store } = fixture(async (_provider, _token, path, params) => {
    calls.push([path, params]);
    if (path === 'messages') return params.pageToken ? { messages: [{ id: 'one' }] }
      : { messages: [{ id: 'five' }], nextPageToken: 'provider-page' };
    if (path === 'threads/thread') return { messages: ids.map((id, i) => ({ id, internalDate: start + i })) };
    if (path === 'messages/five/attachments/gmail-file') return { data: fileData.toString('base64url') };
    if (path === 'messages/five/attachments/gmail-body') return { data: html.toString('base64url') };
    if (path.startsWith('messages/')) {
      const id = path.split('/')[1];
      if (id === 'missing') throw new ProviderError(404, 'notFound');
      const value = mail(id, ids.indexOf(id));
      if (params.format === 'full') {
        value.payload.mimeType = 'multipart/mixed';
        value.payload.parts = [
          { mimeType: 'text/html', body: id === 'five' ? { attachmentId: 'gmail-body', size: html.length }
            : { data: html.toString('base64url') } },
          { filename: 'report.txt', mimeType: 'text/plain', body: { attachmentId: 'gmail-file', size: fileData.length } },
        ];
      }
      return value;
    }
    throw new Error('Unexpected provider call');
  });
  t.after(() => store.db.close());
  const account = await connect('gmail');
  const sourceId = account.sources[0].id;
  const run = (action, input = {}, client = 'ambient', resourceId) => connector.runAction({ sourceId, action, input, resourceId }, client);
  await assert.rejects(run('search_mail', { provider_query: 'in:anywhere' }), { status: 400 });
  await assert.rejects(run('list_recent_mail', { pageToken: 'provider-page' }), { status: 400 });
  assert.deepEqual(calls, []);
  const recent = await run('list_recent_mail', { unread: true });
  assert.equal(Object.hasOwn(recent, 'nextPageToken'), false);
  assert.match(calls[0][1].q, /in:inbox is:unread/);
  assert.equal(recent.messages[0].threadId, 'thread');
  assert.equal(recent.messages[0].body, undefined);
  assert.match(recent.messages[0].webLink, /^https:\/\/mail.google.com\//);
  assert.equal((await run('list_recent_mail', { cursor: recent.next_cursor, unread: true })).messages[0].id, 'one');
  await assert.rejects(run('list_recent_mail', { unread: false, cursor: recent.next_cursor }), { status: 400 });
  await assert.rejects(run('search_mail', { from: 'sender@example.test' }, 'chat'), { status: 403 });
  connector.patchAccount(account.id, { consumer: 'chat', permissions: { mailRead: true } });
  const search = await run('search_mail', { from: 'sender@example.test', subject: 'Project plan', has_attachment: true }, 'chat');
  assert.match(calls.findLast(([path]) => path === 'messages')[1].q, /from:"sender@example.test" subject:"Project plan" has:attachment/);
  await assert.rejects(run('search_mail', { from: 'sender@example.test', subject: 'Project plan', has_attachment: true, cursor: search.next_cursor }), { status: 400 });
  const { messages } = await run('read_mails', { message_ids: ['five', 'missing'] }, 'chat');
  assert.match(messages[0].body, /正文 & test/);
  assert.doesNotMatch(messages[0].body, /script|hidden/);
  assert.equal(messages[0].nextBodyOffset, 2400);
  assert.deepEqual(messages[0].attachments.map(file => file.id), ['gmail-file']);
  assert.equal(messages[1].error, 'message_not_found');
  const continued = (await run('read_mails', { body_offset: 2400 }, 'chat', 'five')).messages[0];
  assert.match(continued.body, /^L+$/);
  assert.equal(continued.nextBodyOffset, null);
  const thread = await run('read_mail_thread', { thread_id: 'thread' }, 'chat');
  assert.deepEqual(thread.messages.map(item => item.id), ids.slice(1));
  assert.equal((await run('read_mail_thread', { thread_id: 'thread', cursor: thread.next_cursor }, 'chat')).messages[0].id, 'one');
  const attachment = await run('read_mail_attachment', { attachment_id: messages[0].attachments[0].id }, 'chat', 'five');
  assert.equal(attachment.body, fileData.toString());
  await assert.rejects(run('read_mail_attachment', { attachment_id: 'other-file' }, 'chat', 'five'), { status: 404 });
  connector.patchAccount(account.id, { consumer: 'ambient', permissions: { mailRead: false } });
  await assert.rejects(run('read_mail_thread', { thread_id: 'thread' }), { status: 403 });
  assert.equal((await run('list_recent_mail', {}, 'chat')).messages.length, 1);
});

test('Gmail replies and updated drafts preserve Reply-To, References and thread ID', async t => {
  const { simpleParser } = await import('mailparser');
  const { default: MailComposer } = await import('nodemailer/lib/mail-composer/index.js');
  const forwarded = await new MailComposer({ from: 'sender@example.test', to: 'person@example.test', subject: 'Original',
    text: 'Original body', attachments: [{ filename: 'source.txt', content: 'Original attachment' }] }).compile().build();
  const calls = [];
  let draft;
  const alias = { name: 'Billing Team', address: 'billing@example.test' };
  const original = mail('original', 1000);
  original.payload.headers.push(
    { name: 'Reply-To', value: 'Team <reply@example.test>' },
    { name: 'References', value: '<root@example.test> <parent@example.test>' },
    { name: 'To', value: 'person@example.test, extra@example.test' },
    { name: 'Cc', value: 'copy@example.test, extra@example.test' },
  );
  const { connector, store, connect } = fixture(async (_provider, _token, path, query, body, method) => {
    calls.push({ path, query, body, method });
    if (path === 'messages/original') return query.format === 'raw' ? { raw: forwarded.toString('base64url') } : original;
    if (path === 'drafts' && body) return (draft = { id: 'draft-1', message: body.message });
    if (path === 'drafts') {
      assert.equal(query.q, 'subject:"Fixture"');
      return query.pageToken ? { drafts: [] } : { drafts: [draft], nextPageToken: 'draft-page' };
    }
    if (path === 'drafts/draft-1' && body) return (draft = { id: 'draft-1', message: body.message });
    if (path === 'drafts/draft-1') {
      return query.format === 'metadata'
        ? { id: draft.id, message: mail('draft-message', 1001) }
        : draft;
    }
    if (path === 'drafts/send' || path === 'messages/send') return { id: 'sent', threadId: body?.threadId ?? 'thread' };
    throw new Error('Unexpected Gmail path ' + path);
  });
  t.after(() => store.db.close());
  const initial = await connect('gmail');
  const gmail = await connect('gmail', initial.id, 'draft', 'compose');
  const sourceId = gmail.sources[0].id;
  const configure = permissions => connector.patchAccount(gmail.id, { consumer: 'chat', permissions });
  configure({ mailDraft: true });
  const run = (action, resourceId, input, requestId = action, client = 'chat') =>
    connector.runAction({ sourceId, action, resourceId, requestId, input }, client);
  await assert.rejects(run('send_mail', 'original', { mode: 'reply', text: 'Denied' }), { status: 403 });
  const created = await run('create_mail_draft', 'original', { mode: 'reply_all', text: 'Draft' });
  assert.equal(created.draftId, 'draft-1');
  assert.equal(Object.hasOwn(created, 'id'), false);
  assert.equal(created.threadId, 'thread');
  const parse = message => simpleParser(Buffer.from(message.raw, 'base64url'));
  const reply = await parse(draft.message);
  assert.equal(reply.to.text, 'reply@example.test, extra@example.test');
  assert.equal(reply.cc.text, 'copy@example.test');
  assert.equal(reply.subject, 'Re: Fixture');
  assert.equal(reply.inReplyTo, '<abc@example.test>');
  assert.deepEqual(reply.references, ['<root@example.test>', '<parent@example.test>', '<abc@example.test>']);
  // Simulate an existing reply draft saved with a Gmail send-as identity.
  draft.message.raw = Buffer.from(Buffer.from(draft.message.raw, 'base64url').toString()
    .replace(/^From: .*$/m, 'From: Billing Team <billing@example.test>')).toString('base64url');
  configure({ mailRead: true });
  const filters = { folder: 'drafts', subject: 'Fixture' };
  const search = await run('search_mail', undefined, filters);
  assert.equal(search.messages[0].id, 'draft-message');
  assert.equal(search.messages[0].draftId, created.draftId);
  assert.ok(search.next_cursor);
  assert.deepEqual(await run('search_mail', undefined, { ...filters, cursor: search.next_cursor }), {
    messages: [], next_cursor: null,
  });
  await run('update_mail_draft', search.messages[0].draftId, { text: 'Revised' });
  assert.equal(draft.message.threadId, 'thread');
  assert.equal(calls.at(-1).method, 'PUT');
  const revised = await parse(draft.message);
  assert.deepEqual(revised.from.value[0], alias);
  assert.equal(revised.inReplyTo, reply.inReplyTo);
  assert.deepEqual(revised.references, reply.references);
  assert.match(revised.text, /Revised/);
  configure({ mailDraft: false, mailSend: true });
  assert.equal((await run('send_mail_draft', created.draftId)).status, 'accepted');
  assert.deepEqual(calls.at(-1).body, { id: created.draftId });
  await run('send_mail', 'original', { mode: 'reply', text: 'Direct' });
  assert.equal((await parse(calls.at(-1).body)).to.text, 'reply@example.test');
  assert.equal(calls.at(-1).body.threadId, 'thread');
  await run('send_mail', undefined, { mode: 'new', to: ['a@example.test'], bcc: ['b@example.test'], text: 'New' }, 'new');
  assert.equal((await parse(calls.at(-1).body)).bcc.text, 'b@example.test');
  await run('send_mail', 'original', { mode: 'forward', to: ['a@example.test'], text: 'For your review' }, 'forward');
  const forward = await parse(calls.at(-1).body);
  assert.match(forward.text, /For your review[\s\S]+Original body/);
  assert.equal(forward.attachments[0].content.toString(), 'Original attachment');
  // Ambient sends with the same permission as Chat: an existing draft, a new message, a reply, or a forward.
  connector.patchAccount(gmail.id, { consumer: 'ambient', permissions: { mailSend: true } });
  assert.equal((await run('send_mail_draft', created.draftId, undefined, 'ambient-send', 'ambient')).status, 'accepted');
  await run('send_mail', 'original', { mode: 'forward', to: ['ambient@example.test'], text: 'For the team' }, 'ambient-forward', 'ambient');
  assert.match((await parse(calls.at(-1).body)).text, /For the team[\s\S]+Original body/);
  connector.patchAccount(gmail.id, { consumer: 'ambient', permissions: { mailSend: false } });
  await assert.rejects(run('send_mail_draft', created.draftId, undefined, 'ambient-off', 'ambient'), { status: 403 });
});

test('Google Chat lists, searches, reads context and threads, and authorizes attachments per account', async t => {
  const anchor = { ...message('root', 2000), text: 'A'.repeat(3000), thread: { name: 'spaces/abc/threads/root' },
    sender: { name: 'users/123', displayName: 'Alex' } };
  const attachment = anchor.name + '/attachments/att';
  const driveAttachment = anchor.name + '/attachments/drive';
  anchor.attachment = [
    { name: attachment, contentName: 'notes.txt', contentType: 'text/plain', attachmentDataRef: { resourceName: 'files/data' } },
    { name: driveAttachment, contentName: 'drive.txt', source: 'DRIVE_FILE', driveDataRef: { driveFileId: 'drive_file' } },
  ];
  const { connector, store, connect } = fixture(async (provider, _token, path, params, body) => {
    if (path === 'spaces') {
      assert.equal(params.filter, 'spaceType = "DIRECT_MESSAGE"');
      return params.pageToken ? {} : { spaces: [{ ...space, displayName: 'Alex' }], nextPageToken: 'next' };
    }
    if (path === 'spaces:findDirectMessage') {
      assert.equal(params.name, 'users/alex@example.test');
      return space;
    }
    if (path === 'spaces/-/messages:search') {
      assert.match(body.filter, /"ship" AND createTime >= "2026-01-01T00:00:00Z" AND space.name = "spaces\/abc" AND sender.name = "users\/123"/);
      return { results: [{ message: anchor }] };
    }
    if (path === 'spaces/abc/messages') {
      if (params.filter?.includes('thread.name')) {
        assert.equal(params.filter, 'thread.name = spaces/abc/threads/root');
        return { messages: [anchor, message('reply', 4000)] };
      }
      if (params.filter?.includes('<')) return { messages: [message('prior', 1000)] };
      if (params.filter?.includes('>')) return { messages: [message('later', 3000)] };
      if (params.pageToken === 'more') return { messages: [message('older', 1000)] };
      return { messages: [anchor], nextPageToken: 'more' };
    }
    if (path === anchor.name) return anchor;
    if (path === space.name + '/messages/missing') throw new ProviderError(404, 'not_found');
    if (path === 'media/files/data') {
      assert.equal(provider, 'google-chat');
      assert.equal(params.alt, 'media');
      return Buffer.from('attachment text');
    }
    if (provider === 'google-drive' && path === 'files/drive_file') {
      return params.alt === 'media' ? Buffer.from('drive text') : { name: 'drive.txt', mimeType: 'text/plain' };
    }
    assert.fail(path);
  });
  t.after(() => store.db.close());
  const account = await connect('google-chat');
  const sourceId = account.id + ':chat';
  const run = (action, input, resourceId) => connector.runAction({ action, sourceId, input, resourceId });
  const list = await run('list_conversations', { type: 'direct' });
  assert.equal(list.conversations[0].name, 'Alex');
  assert.equal((await run('list_conversations', { type: 'direct', cursor: list.next_cursor })).conversations.length, 0);
  await assert.rejects(run('list_conversations', { type: 'group', cursor: list.next_cursor }), { status: 400 });
  assert.equal((await run('list_conversations', { participant: 'alex@example.test' })).conversations[0].participants[0].id, 'users/alex@example.test');
  const conversation = { conversation_id: space.name };
  await assert.rejects(run('list_chat_messages', { ...conversation, pageToken: 'more' }), { status: 400 });
  const first = await run('list_chat_messages', conversation);
  assert.equal(first.messages[0].text.length, 600);
  assert.equal(first.messages[0].messageId, anchor.name);
  assert.equal(first.messages[0].conversationId, space.name);
  assert.equal(first.messages[0].threadId, anchor.thread.name);
  for (const key of ['id', 'thread', 'space']) assert.equal(Object.hasOwn(first.messages[0], key), false);
  assert.equal(Object.hasOwn(first, 'nextPageToken'), false);
  assert.ok(first.next_cursor && first.next_cursor !== 'more');
  const second = await run('list_chat_messages', { ...conversation, cursor: first.next_cursor });
  assert.equal(second.messages[0].messageId, space.name + '/messages/older');
  assert.equal(second.next_cursor, null);
  const search = await run('search_chat_messages', { query: 'ship', after: '2026-01-01T00:00:00Z', conversation_id: space.name, sender: 'users/123' });
  assert.equal(search.messages[0].messageId, anchor.name);
  assert.match(search.coverage, /muted/);
  const batched = await run('read_chat_messages', { message_ids: [anchor.name, space.name + '/messages/missing'] });
  assert.equal(batched.messages[0].nextBodyOffset, 2400);
  assert.equal(batched.messages[1].error, 'message_not_found');
  assert.equal(batched.messages[1].messageId, space.name + '/messages/missing');
  await assert.rejects(run('read_chat_messages', { message_id: anchor.name }), { status: 400 });
  const context = await run('read_chat_messages', { body_offset: 2400, context: 1 }, anchor.name);
  assert.equal(context.messages[0].text.length, 600);
  assert.equal(context.context.before[0].messageId, 'spaces/abc/messages/prior');
  assert.equal(context.context.after[0].messageId, 'spaces/abc/messages/later');
  assert.equal((await run('read_chat_thread', { thread_id: anchor.thread.name })).messages.length, 2);
  assert.equal((await run('read_chat_attachment', { attachment_id: attachment }, anchor.name)).body, 'attachment text');
  assert.equal((await run('read_chat_attachment', { attachment_id: driveAttachment }, anchor.name)).status, 'drive_access_required');
  const withDrive = await connect('google-chat', account.id, undefined, 'drive');
  assert.equal(withDrive.id, account.id);
  assert.equal((await run('read_chat_attachment', { attachment_id: driveAttachment }, anchor.name)).body, 'drive text');
  await assert.rejects(run('read_chat_attachment', { attachment_id: 'spaces/abc/messages/another/attachments/att' }, anchor.name), { status: 400 });
  await assert.rejects(connector.runAction({ action: 'search_chat_messages', sourceId, input: { query: 'ship' } }, 'chat'), { status: 403 });
});

test('Google Chat media and Drive exports read bytes without decoding JSON', async () => {
  const google = createGoogleClient({ fetcher: async (url, options) => {
    assert.equal(options.headers.authorization, 'Bearer fixture-token');
    if (url.host === 'chat.googleapis.com') {
      assert.equal(url.href, 'https://chat.googleapis.com/v1/media/content/file?alt=media');
      return new Response(new Uint8Array([0, 255, 3]));
    }
    assert.equal(url.href, 'https://www.googleapis.com/drive/v3/files/abc/export?mimeType=text%2Fplain');
    return new Response('exported');
  } });
  assert.deepEqual(await google.api('google-chat', 'fixture-token', 'media/content/file', { alt: 'media' }), Buffer.from([0, 255, 3]));
  assert.equal((await google.api('google-drive', 'fixture-token', 'files/abc/export', { mimeType: 'text/plain' })).toString(), 'exported');
});

test('Gmail owner edits and sends an existing rich reply with attachments, then reconciles a lost send response', async t => {
  const { default: MailComposer } = await import('nodemailer/lib/mail-composer/index.js');
  const { simpleParser } = await import('mailparser');
  const initialRaw = await new MailComposer({ from: 'Billing <alias@example.test>', to: 'old@example.test',
    subject: 'Re: Schedule', html: '<p>Draft <b>signature</b> <img src="cid:signature"></p>',
    inReplyTo: '<parent@example.test>', references: ['<root@example.test>', '<parent@example.test>'],
    messageId: '<outgoing@example.test>', attachments: [
      { filename: 'original.txt', content: 'original-attachment' },
      { filename: 'signature.png', contentType: 'image/png', content: 'test fixture', cid: 'signature' },
    ] }).compile().build();
  let message = { id: 'v1', threadId: 'native-thread', raw: initialRaw.toString('base64url') };
  let submitted;
  let sentAvailable = false;
  let sends = 0;
  const { connector, store, connect } = fixture(async (_provider, _token, path, params, body, method) => {
    if (path === 'drafts/external' && !body) {
      if (!message) throw new ProviderError(404, 'not_found');
      return { id: 'external', message };
    }
    if (path === 'drafts/external' && method === 'PUT') {
      message = { ...body.message, id: 'v2' };
      return { id: 'external', message };
    }
    if (path === 'drafts/send') {
      sends++;
      submitted = body;
      message = undefined;
      throw new Error('Connection lost after acceptance');
    }
    if (path === 'messages' && params.q === 'in:sent rfc822msgid:outgoing@example.test') {
      return { messages: sentAvailable ? [{ id: 'sent-email', threadId: 'native-thread' }] : [] };
    }
    assert.fail('Unexpected Gmail call ' + path);
  });
  t.after(() => store.db.close());
  const readonly = await connect('gmail');
  const account = await connect('gmail', readonly.id, 'draft', 'compose');
  const owner = (action, input) => connector.ownerDraft(account.id, 'external', action, input);
  const run = (action, input = {}, requestId = action) => connector.runAction({ action, input, requestId,
    sourceId: account.id + ':mail', resourceId: 'external' }, 'chat');
  await assert.rejects(run('read_mail_draft'), { status: 403 });
  connector.patchAccount(account.id, { consumer: 'chat', permissions: { mailDraft: true } });
  const opened = (await owner('get')).draft;
  assert.equal(opened.from, 'alias@example.test');
  assert.equal(opened.isReply, true);
  assert.equal(opened.attachments.length, 2);
  assert.match(opened.attachments.find(file => file.inline).previewDataUrl, /^data:image\/png;base64,/);
  assert.equal((await run('read_mail_draft')).attachments.find(file => file.inline).previewDataUrl, undefined);
  await assert.rejects(owner('patch', { version: 'old', cc: ['c@example.test'] }), { status: 409 });
  await assert.rejects(owner('patch', { version: opened.version, subject: 'Changed thread' }), { status: 400 });
  const revised = (await owner('patch', { version: opened.version, to: ['b@example.test'],
    body: { format: 'html', content: '<p>Revised <b>signature</b><img src="cid:signature"></p>' },
    removeAttachmentIds: [opened.attachments.find(file => !file.inline).id],
    addAttachments: [{ name: 'result.pdf', mediaType: 'application/pdf', contentBase64: 'YWJj' }],
  })).draft;
  assert.notEqual(revised.version, opened.version);
  assert.deepEqual(revised.attachments.map(file => file.name).sort(), ['result.pdf', 'signature.png']);
  await assert.rejects(run('update_mail_draft', { version: opened.version, html: '<p>Stale edit</p>' }), { status: 409 });
  await assert.rejects(run('send_mail_draft'), { status: 403 });
  connector.patchAccount(account.id, { consumer: 'ambient', permissions: { mailDraft: false, mailSend: false } });
  assert.equal((await owner('send', { version: revised.version, requestId: 'manual-send' })).status, 'pending');
  assert.equal((await owner('send', { version: revised.version, requestId: 'same-click-retried' })).status, 'pending');
  connector.patchAccount(account.id, { consumer: 'chat', permissions: { mailSend: true } });
  assert.equal((await run('send_mail_draft', undefined, 'agent-retry')).status, 'pending');
  assert.equal(sends, 1);
  const mime = await simpleParser(Buffer.from(submitted.message.raw, 'base64url'), { skipImageLinks: true });
  assert.equal(submitted.message.threadId, 'native-thread');
  assert.equal(mime.inReplyTo, '<parent@example.test>');
  assert.deepEqual(mime.references, ['<root@example.test>', '<parent@example.test>']);
  assert.match(mime.html, /<b>signature<\/b>/);
  assert.match(mime.html, /cid:signature/);
  assert.equal((await owner('get')).status, 'pending');
  sentAvailable = true;
  assert.deepEqual(await owner('get'), { draft: null, status: 'sent', id: 'sent-email', threadId: 'native-thread' });
});

test('a rejected draft send is reported as unsent while an unconfirmed send stays pending', async t => {
  const drafts = new Map();
  let sends = 0;
  let failure;
  const { connector, store, connect } = fixture(async (_provider, _token, path, params, body, method) => {
    if (path === 'messages' && params.q?.startsWith('in:sent rfc822msgid:')) return { messages: [] };
    if (path === 'drafts' && body) {
      const id = 'draft-' + (drafts.size + 1);
      drafts.set(id, { id, message: body.message });
      return { id, message: body.message };
    }
    if (/^drafts\/draft-\d+$/.test(path)) {
      const id = path.split('/')[1];
      if (method === 'PUT') drafts.set(id, { id, message: body.message });
      return drafts.get(id);
    }
    if (path === 'drafts/send') {
      sends++;
      if (failure === 'rejected') throw new ProviderError(400, 'invalidArgument');
      if (failure === 'lost') throw new Error('Connection lost after acceptance');
      return { id: 'sent-' + sends, threadId: body?.threadId ?? 'thread' };
    }
    assert.fail('Unexpected Gmail call ' + path);
  });
  const serverToken = 's'.repeat(32);
  const server = createConnectorServer({ connector, token: serverToken });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  try {
    const initial = await connect('gmail');
    const gmail = await connect('gmail', initial.id, 'draft', 'compose');
    connector.patchAccount(gmail.id, { consumer: 'ambient', permissions: { mailDraft: true, mailSend: true } });
    const sourceId = gmail.sources[0].id;
    const created = await connector.runAction({ sourceId, action: 'create_mail_draft', requestId: 'compose-1',
      input: { mode: 'new', to: ['a@example.test'], subject: 'Status', text: 'Body' } });
    const path = 'http://127.0.0.1:' + server.address().port + '/api/connectors/accounts/' + gmail.id +
      '/drafts/' + Buffer.from(created.draftId).toString('base64url');
    const headers = { authorization: 'Bearer ' + serverToken, 'content-type': 'application/json' };
    const opened = await (await fetch(path, { headers })).json();
    failure = 'rejected';
    const rejected = await fetch(path + '/send', { method: 'POST', headers,
      body: JSON.stringify({ version: opened.draft.version, requestId: 'send-1' }) });
    assert.equal(rejected.status, 422);
    assert.equal((await rejected.json()).rejected, true);
    // The ledger confirmed nothing was sent, so the draft comes back editable.
    const recoverable = await (await fetch(path, { headers })).json();
    assert.equal(recoverable.draft.canEdit, true);
    assert.equal(recoverable.draft.subject, 'Status');
    const edited = await (await fetch(path, { method: 'PATCH', headers,
      body: JSON.stringify({ version: recoverable.draft.version, subject: 'Revised' }) })).json();
    assert.equal(edited.draft.subject, 'Revised');
    failure = undefined;
    assert.equal((await (await fetch(path + '/send', { method: 'POST', headers,
      body: JSON.stringify({ version: edited.draft.version, requestId: 'send-2' }) })).json()).status, 'sent');
    assert.equal((await (await fetch(path, { headers })).json()).status, 'sent');
    assert.equal((await fetch(path, { method: 'PATCH', headers,
      body: JSON.stringify({ version: edited.draft.version, subject: 'Again' }) })).status, 409);
    // A send whose response was lost is unconfirmed: it is not offered for editing or repeated.
    const second = await connector.runAction({ sourceId, action: 'create_mail_draft', requestId: 'compose-2',
      input: { mode: 'new', to: ['b@example.test'], subject: 'Second', text: 'Body' } });
    const secondPath = 'http://127.0.0.1:' + server.address().port + '/api/connectors/accounts/' + gmail.id +
      '/drafts/' + Buffer.from(second.draftId).toString('base64url');
    const secondOpened = await (await fetch(secondPath, { headers })).json();
    failure = 'lost';
    assert.equal((await (await fetch(secondPath + '/send', { method: 'POST', headers,
      body: JSON.stringify({ version: secondOpened.draft.version, requestId: 'send-3' }) })).json()).status, 'pending');
    const waiting = await (await fetch(secondPath, { headers })).json();
    assert.equal(waiting.draft, null);
    assert.equal(waiting.status, 'pending');
    const afterLost = sends;
    assert.equal((await (await fetch(secondPath + '/send', { method: 'POST', headers,
      body: JSON.stringify({ version: secondOpened.draft.version, requestId: 'send-4' }) })).json()).status, 'pending');
    assert.equal(sends, afterLost);
  } finally {
    store.db.close();
  }
});

test('Owner draft HTTP routes accept only Gateway authorization and preserve opaque provider IDs', async t => {
  const chatToken = 'c'.repeat(32);
  const accountId = 'b7caeeb2-437a-40cd-86de-a979801e63cb';
  const calls = [];
  const connector = { async ownerDraft(...args) { calls.push(args); return { draft: null, status: 'accepted' }; } };
  const server = createConnectorServer({ connector, token, chatToken });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const path = `http://127.0.0.1:${server.address().port}/api/connectors/accounts/${accountId}/drafts/YStiL2M9`;
  assert.equal((await fetch(path)).status, 401);
  assert.equal((await fetch(path, { headers: { authorization: 'Bearer ' + chatToken } })).status, 401);
  assert.equal(calls.length, 0);
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const state = await fetch(path, { headers });
  assert.deepEqual(await state.json(), { draft: null, status: 'accepted' });
  const submitted = await fetch(path + '/send', { method: 'POST', headers, body: JSON.stringify({ version: 'v1', requestId: 'send1' }) });
  assert.equal(submitted.status, 200);
  assert.deepEqual(calls, [[accountId, 'a+b/c=', 'get', {}], [accountId, 'a+b/c=', 'send', { version: 'v1', requestId: 'send1' }]]);
});
