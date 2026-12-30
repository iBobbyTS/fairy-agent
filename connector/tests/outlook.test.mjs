import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createConnector } from '../src/connector.mjs';
import { createGraphClient } from '../src/graph.mjs';
import { createConnectorServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

const start = Date.parse('2026-12-02T12:00:00Z');
const inbox = (id, offset) => ({ id, subject: id, receivedDateTime: new Date(start + offset).toISOString() });
const event = (id, revision, offset, isCancelled = false) => ({
  id, changeKey: revision, isCancelled, subject: `${id} ${revision}`,
  lastModifiedDateTime: new Date(start + offset).toISOString(),
  start: { dateTime: '2026-12-02T13:00:00', timeZone: 'UTC' },
  end: { dateTime: '2026-12-02T14:00:00', timeZone: 'UTC' },
});
const turn = (value, link) => ({ value, '@odata.deltaLink': `https://graph.microsoft.com/v1.0/${link}` });

function fixture(t, path = ':memory:', { mailFetch, parseAttachment, ownerMailScopes = false, appointment } = {}) {
  let instant = start;
  const key = randomBytes(32).toString('base64');
  const store = openStore(path, key);
  t.after(() => store.db.close());
  const requests = [];
  let sendUncertain = false;
  let calendarStateExpired = false;
  let revoked = false;
  let mailQuery = turn([inbox('old', -1000), inbox('new-first', 1000)], 'mail-next');
  let calQuery = turn([event('old-event', 'v1', -1000)], 'cal-next');
  const graph = createGraphClient({ clientId: 'test-id', clientSecret: 'test-secret',
    redirectUri: 'https://fairy.example/api/connectors/outlook/callback',
    async fetcher(url, options) {
      requests.push({ url, options });
      if (url.host === 'login.microsoftonline.com') {
        const { body } = options;
        if (body.get('grant_type') === 'refresh_token') {
          if (revoked) return Response.json({ error: 'invalid_grant' }, { status: 400 });
          return Response.json({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
        }
        assert.equal(body.get('grant_type'), 'authorization_code');
        const calendar = body.get('code').endsWith('-write') ? 'Calendars.ReadWrite' : 'Calendars.Read';
        return Response.json({ access_token: `access-${body.get('code')}`, refresh_token: `refresh-${body.get('code')}`, expires_in: 3600,
          scope: calendar + (ownerMailScopes ? ' Mail.ReadWrite Mail.Send' : '') });
      }
      if (url.pathname === '/v1.0/me') {
        const id = options.headers.authorization.split('access-')[1].replace(/-write$/, '');
        return Response.json({ id, displayName: id, mail: `${id}@example.com` });
      }
      if (url.pathname === '/v1.0/me/calendar/events' || url.pathname === '/v1.0/me/events/appointment') {
        if (options.method === 'POST' || options.method === 'PATCH') return Response.json({id: 'appointment', ...JSON.parse(options.body)});
        return Response.json(appointment ?? {id: 'appointment', isOrganizer: true, attendees: []});
      }
      if (url.pathname.includes('messages/delta') || url.pathname === '/v1.0/mail-next') return Response.json(mailQuery);
      if (url.pathname === '/v1.0/cal-next' && calendarStateExpired) {
        calendarStateExpired = false;
        return Response.json({ error: { code: 'SyncStateNotFound' } }, { status: 404 });
      }
      if (url.pathname.endsWith('/calendarView/delta') || url.pathname === '/v1.0/cal-next') return Response.json(calQuery);
      if (url.pathname.endsWith('/reply')) {
        if (sendUncertain) throw new Error('upstream connection disconnected');
        return new Response(null, { status: 202 });
      }
      if (url.pathname.endsWith('/createReply')) return Response.json({ id: 'draft-1', subject: 'Draft' });
      return mailFetch ? mailFetch(url, options) : Response.json({ value: [] });
    },
  });
  const connector = createConnector({ store, graph, now: () => instant, parseAttachment });
  async function connect(code, accountId, calendarWrite = false, client) {
    const url = new URL(connector.startConnect(accountId, calendarWrite, client));
    if (calendarWrite) assert.match(url.searchParams.get('scope'), /Calendars.ReadWrite/);
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    const state = url.searchParams.get('state');
    const result = await connector.finishConnect({ state, code });
    const token = requests.findLast(({ url }) => url.pathname.endsWith('/token'));
    assert.equal(createHash('sha256').update(token.options.body.get('code_verifier')).digest('base64url'), url.searchParams.get('code_challenge'));
    await assert.rejects(connector.finishConnect({ state, code }), /authorization expired/);
    return result;
  }
  return {
    connector, connect, requests, store, key, graph,
    setTime(value) { instant = value; },
    setPoll(mailPage, calendarPage) { mailQuery = mailPage; calQuery = calendarPage; },
    loseSendResponse() { sendUncertain = true; },
    expireCalendarCursor() { calendarStateExpired = true; },
    revokeAccount() { revoked = true; },
  };
}

test('independent accounts, auth state, no baseline replay and durable events', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'fairy-connector-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const path = join(temp, 'connector.sqlite');
  const f = fixture(t, path);
  const work = await f.connect('work');
  const personal = await f.connect('personal');
  assert.equal(f.connector.sources().length, 4);
  assert.equal(work.provider, 'outlook');
  assert.equal(Object.hasOwn(work, 'allowAutoReply'), false);
  assert.equal(work.permissions.mailSend, false);
  assert.ok(f.connector.sources().every(source => source.provider === 'outlook' && !source.allowAutoReply));
  assert.throws(() => f.connector.patchAccount(work.id, { allowAutoReply: true }), { status: 400 });
  assert.throws(() => f.connector.patchAccount(work.id, { permissions: { mailSend: true } }), { status: 400 });
  assert.throws(() => f.connector.startConnect(work.id, true), { status: 400 });
  assert.ok(f.connector.sources().every(source => !source.allowAutoReply));
  assert.notEqual(work.id, personal.id);
  assert.doesNotMatch(JSON.stringify(f.connector.listAccounts()), /access-|refresh-|credential/);
  await assert.rejects(f.connect('personal', work.id), /same Outlook account/);
  assert.equal((await f.connect('work', work.id)).id, work.id);

  f.setTime(start + 2000);
  await f.connector.poll();
  const initial = f.connector.eventsAfter(0);
  assert.deepEqual(initial.events.map(({ resourceId }) => resourceId), ['new-first', 'new-first']);
  assert.equal(initial.cursor, f.connector.head());
  const reopenedStore = openStore(path, f.key);
  t.after(() => reopenedStore.db.close());
  const reopened = createConnector({ store: reopenedStore, graph: f.graph, now: () => start + 360_000 });
  assert.deepEqual(reopened.eventsAfter(0), initial);
  f.setPoll(turn([inbox('new-first', 1000), inbox('new-later', 350_000)], 'mail-next'),
    turn([event('old-event', 'v2', 350_000), event('new-event', 'v1', 350_000)], 'cal-next'));
  await reopened.poll();
  const subsequent = reopened.eventsAfter(initial.cursor);
  assert.equal(subsequent.events.filter(({ eventType }) => eventType === 'mail.received').length, 2);
  assert.equal(subsequent.events.filter(({ eventType }) => eventType === 'calendar.updated').length, 2);
  assert.equal(subsequent.events.filter(({ eventType }) => eventType === 'calendar.created').length, 2);
  assert(!subsequent.events.some(({ resourceId }) => resourceId === 'new-first'));

  f.setTime(start + 720_000);
  f.setPoll(turn([], 'mail-next'), turn([{ id: 'new-event', '@removed': { reason: 'deleted' } }], 'cal-next'));
  await f.connector.poll();
  const deleted = f.connector.eventsAfter(subsequent.cursor);
  assert.equal(deleted.events.length, 2);
  assert(deleted.events.every(({ eventType }) => eventType === 'calendar.deleted'));
  assert.equal(f.connector.patchAccount(work.id, { pollIntervalMinutes: 1 }).pollIntervalMinutes, 1);
  f.connector.disconnect(work.id);
  assert.equal(f.connector.head(), deleted.cursor);
  assert.equal(f.connector.sources().length, 2);
});

test('Outlook reply is permissioned, scoped and not replayed', async (t) => {
  const f = fixture(t);
  const { id } = await f.connect('work');
  f.setTime(start + 2000);
  await f.connector.poll();
  const [received] = f.connector.eventsAfter(0).events;
  const input = { sourceId: `${id}:mail`, action: 'send_mail', eventId: received.id,
    resourceId: received.resourceId, input: { mode: 'reply', text: 'Test reply' }, requestId: 'run-1:reply' };
  await assert.rejects(f.connector.runAction(input), { status: 403 });
  await assert.rejects(f.connector.runAction({ ...input, sourceId: `${id}:calendar` }), /Unsupported Outlook calendar action/);
  const draft = await f.connector.runAction({ ...input, action: 'create_mail_draft', requestId: 'run-1:draft' });
  assert.equal(draft.draftId, 'draft-1');
  assert.equal(Object.hasOwn(draft, 'id'), false);
  f.connector.patchAccount(id, { consumer: 'ambient', permissions: { mailSend: true } });
  assert.equal(f.connector.sources().find(source => source.id === input.sourceId).allowAutoReply, true);
  const calls = f.requests.length;
  for (const action of ['read_mail', 'draft_reply', 'reply_mail']) {
    await assert.rejects(f.connector.runAction({ ...input, action, input: { text: 'Reply' } }), { status: 400 });
  }
  assert.equal(f.requests.length, calls);
  await assert.rejects(f.connector.runAction({ ...input, resourceId: 'wrong' }), /triggering Outlook message/);
  assert.deepEqual(await f.connector.runAction(input), { status: 'accepted' });
  assert.deepEqual(await f.connector.runAction(input), { status: 'accepted' });
  await assert.rejects(f.connector.runAction({ ...input, input: { mode: 'reply', text: 'different content' } }), /already used/);

  f.loseSendResponse();
  const unknown = { ...input, requestId: 'run-2:reply' };
  await assert.rejects(f.connector.runAction(unknown), /did not confirm/);
  await assert.rejects(f.connector.runAction(unknown), /has not been confirmed/);
  assert.equal(f.requests.filter(({ url }) => url.pathname.endsWith('/reply')).length, 2);
});

test('an event-run Outlook send replies only to the message its event reported', async (t) => {
  const f = fixture(t);
  const { id } = await f.connect('work');
  f.setPoll(turn([inbox('trigger', 1000), inbox('other', 1500)], 'mail-next'), turn([], 'cal-next'));
  f.setTime(start + 2000);
  await f.connector.poll();
  const events = f.connector.eventsAfter(0).events.filter(event => event.eventType === 'mail.received');
  const trigger = events.find(event => event.resourceId === 'trigger');
  const other = events.find(event => event.resourceId === 'other');
  assert.ok(trigger && other);
  f.connector.patchAccount(id, { consumer: 'ambient', permissions: { mailSend: true } });
  const sourceId = id + ':mail';
  const send = (resourceId, eventId, requestId, input) => f.connector.runAction({
    sourceId, action: 'send_mail', resourceId, eventId, requestId, input,
  });
  await assert.rejects(send('other', trigger.id, 'event-wrong', { mode: 'reply', text: 'Wrong target' }),
    /triggering Outlook message/);
  assert.equal(f.requests.filter(({ url }) => url.pathname.endsWith('/other/reply')).length, 0);
  assert.deepEqual(await send('trigger', trigger.id, 'event-right', { mode: 'reply', text: 'Reply' }), { status: 'accepted' });
  assert.equal(f.requests.filter(({ url }) => url.pathname.endsWith('/trigger/reply')).length, 1);
  // A forward is held to the same message, sent at once or saved as a draft, and so is a draft reply.
  const draft = (resourceId, eventId, requestId, input) => f.connector.runAction({
    sourceId, action: 'create_mail_draft', resourceId, eventId, requestId, input,
  });
  await assert.rejects(send('other', trigger.id, 'event-forward-wrong', { mode: 'forward', to: ['team@example.test'] }),
    /triggering Outlook message/);
  await assert.rejects(draft('other', trigger.id, 'event-forward-draft-wrong', { mode: 'forward', to: ['team@example.test'] }),
    /triggering Outlook message/);
  await assert.rejects(draft('other', trigger.id, 'event-reply-draft-wrong', { mode: 'reply', text: 'Wrong target' }),
    /triggering Outlook message/);
  assert.equal(f.requests.filter(({ url }) => /\/other\/(forward|createForward|createReply|reply)$/.test(url.pathname)).length, 0);
  assert.deepEqual(await send('trigger', trigger.id, 'event-forward', { mode: 'forward', to: ['team@example.test'] }), { status: 'accepted' });
  assert.equal(f.requests.filter(({ url }) => url.pathname.endsWith('/trigger/forward')).length, 1);
  assert.equal((await draft('trigger', trigger.id, 'event-forward-draft', { mode: 'forward', to: ['team@example.test'] })).status, 'drafted');
  assert.equal(f.requests.filter(({ url }) => url.pathname.endsWith('/trigger/createForward')).length, 1);
  // A new message that the task asks for is not a reply to the event and stays allowed.
  assert.deepEqual(await send(undefined, trigger.id, 'event-new',
    { mode: 'new', to: ['team@example.test'], subject: 'Update', text: 'New message' }), { status: 'accepted' });
  const sent = f.requests.filter(({ url }) => url.pathname === '/v1.0/me/sendMail');
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].options.body).message.toRecipients,
    [{ emailAddress: { address: 'team@example.test' } }]);
  // A run that no event started, and an explicit Chat reply, keep their own target.
  assert.deepEqual(await send('other', undefined, 'manual-reply', { mode: 'reply', text: 'Manual' }), { status: 'accepted' });
  assert.equal(f.requests.filter(({ url }) => url.pathname.endsWith('/other/reply')).length, 1);
  assert.deepEqual(await send('other', undefined, 'manual-forward', { mode: 'forward', to: ['team@example.test'] }), { status: 'accepted' });
  assert.equal(f.requests.filter(({ url }) => url.pathname.endsWith('/other/forward')).length, 1);
});

test('account permissions gate reads, polling and calendar writes', async (t) => {
  const f = fixture(t);
  const {id, permissions} = await f.connect('work');
  assert.deepEqual(permissions, {mailRead: true, mailDraft: true, mailSend: false, calendarRead: true, calendarWrite: false});
  const other = await f.connect('personal');
  const calendarSource = `${id}:calendar`;
  const mailSource = `${id}:mail`;
  assert.throws(() => f.connector.patchAccount(id, { consumer: 'ambient', permissions: {calendarWrite: true}}), /Microsoft/);
  f.connector.patchAccount(id, { consumer: 'ambient', permissions: {mailRead: false, calendarRead: false}});
  f.setTime(start + 2000);
  await f.connector.poll();
  assert(f.connector.eventsAfter(0).events.every(event => event.sourceId.startsWith(other.id)));
  assert.equal(f.connector.sources().find(source => source.id === mailSource).readEnabled, false);
  assert(!f.requests.some(({url, options}) => url.pathname.endsWith('/delta') && options.headers?.authorization === 'Bearer access-work'));
  await assert.rejects(f.connector.runAction({sourceId: mailSource, action: 'search_mail', input: {query: 'work'}}), /reading is disabled/);
  await assert.rejects(f.connector.runAction({sourceId: calendarSource, action: 'list_calendar'}), /reading is disabled/);

  const input = {subject: 'Focus', start: '2026-12-04T10:00:00-07:00', end: '2026-12-04T11:00:00-07:00'};
  const write = {sourceId: calendarSource, action: 'create_calendar_event', requestId: 'create-event', input};
  await assert.rejects(f.connector.runAction(write), /editing is disabled/);
  await assert.rejects(f.connect('work', id, true, 'ambient'), /did not grant calendar editing/);
  const upgraded = await f.connect('work-write', id, true, 'ambient');
  assert.equal(upgraded.permissions.calendarWrite, true);
  assert.equal(upgraded.permissions.calendarRead, false);
  assert.equal(upgraded.calendarWriteGranted, true);
  assert.equal((await f.connector.runAction(write)).status, 'created');
  assert.equal((await f.connector.runAction(write)).status, 'created');
  assert.equal(f.requests.filter(({url}) => url.pathname === '/v1.0/me/calendar/events').length, 1);
  assert.equal((await f.connector.runAction({...write, action: 'update_calendar_event',
    requestId: 'update-event', resourceId: 'appointment'})).status, 'updated');
  const update = f.requests.at(-1);
  assert.equal(update.options.method, 'PATCH');
  assert.deepEqual(JSON.parse(update.options.body).start, {dateTime: '2026-12-04T17:00:00.000', timeZone: 'UTC'});
  f.connector.patchAccount(id, { consumer: 'ambient', permissions: {calendarWrite: false}});
  await assert.rejects(f.connector.runAction(write), /editing is disabled/);
  assert.equal(f.connector.listAccounts().find(account => account.id === other.id).permissions.calendarRead, true);
});

test('calendar edits validate against the live appointment and PATCH only effective changes', async t => {
  const appointment = {...event('appointment', 'current', 0), isOrganizer: true, attendees: []};
  const f = fixture(t, ':memory:', {appointment});
  const {id} = await f.connect('work');
  await f.connect('work-write', id, true, 'ambient');
  f.connector.patchAccount(id, { consumer: 'ambient', permissions: {calendarRead: false}});
  const base = {sourceId: `${id}:calendar`, action: 'update_calendar_event', resourceId: appointment.id};
  const update = (requestId, input, client) => f.connector.runAction({...base, requestId, input}, client);
  const patches = () => f.requests.filter(({options}) => options.method === 'PATCH').map(({options}) => JSON.parse(options.body));
  await assert.rejects(update('chat', {subject: 'Reading'}, 'chat'), {status: 403});
  await assert.rejects(update('empty', {}), {status: 400});
  await assert.rejects(update('blank', {subject: ' '}), {status: 400});
  await assert.rejects(update('local', {end: '2026-12-02T14:30:00'}), /explicit offsets/);
  await assert.rejects(f.connector.runAction({...base, action: 'create_calendar_event', requestId: 'partial-create',
    input: {subject: 'Reading'}}), /start/);
  await update('rename', {subject: 'Reading'});
  await update('rename', {subject: 'Reading'});
  assert.deepEqual(patches(), [{subject: 'Reading'}]);
  await assert.rejects(update('rename', {subject: 'Changed'}), {status: 409});
  // The live UTC interval is 13:00–14:00, independent of the server time zone.
  await assert.rejects(update('late-start', {start: '2026-12-02T07:00:00-07:00'}), /end after/);
  await assert.rejects(update('early-end', {end: '2026-12-02T14:00:00+01:00'}), /end after/);
  await update('shorten', {start: '2026-12-02T06:15:00-07:00'});
  await update('extend', {end: '2026-12-02T15:30:00+01:00'});
  await update('unchanged', {subject: appointment.subject, end: '2026-12-02T07:00:00-07:00'});
  await update('mixed', {subject: 'Focus', start: '2026-12-02T13:00:00Z'});
  assert.deepEqual(patches().slice(1), [
    {start: {dateTime: '2026-12-02T13:15:00.000', timeZone: 'UTC'}},
    {end: {dateTime: '2026-12-02T14:30:00.000', timeZone: 'UTC'}},
    {subject: 'Focus'},
  ]);
  appointment.end = { dateTime: '2026-12-02T14:00:00', timeZone: 'Pacific Standard Time' };
  await assert.rejects(update('ambiguous', {start: '2026-12-02T13:30:00Z'}), {status: 502});
  appointment.recurrence = { pattern: { type: 'weekly' } };
  await assert.rejects(update('series', {subject: 'Focus'}), {status: 403});
  assert.equal(patches().length, 4);
});

test('Outlook Chat permission changes do not alter Ambient polling or allow Ambient writes', async t => {
  const f = fixture(t);
  const {id, chatPermissions} = await f.connect('work');
  assert(Object.values(chatPermissions).every(flag => !flag));
  const sourceId = id + ':mail';
  const read = {sourceId, action: 'search_mail', input: {query: 'work'}};
  await assert.rejects(f.connector.runAction(read, 'chat'), {status: 403});
  f.connector.patchAccount(id, { consumer: 'ambient', permissions: {mailRead: false, mailDraft: false}});
  f.connector.patchAccount(id, {consumer: 'chat', permissions: {mailRead: true, mailDraft: true, mailSend: true}});
  assert.equal((await f.connector.runAction(read, 'chat')).messages.length, 0);
  await assert.rejects(f.connector.runAction(read), {status: 403});
  const write = { sourceId, resourceId: 'new-first', requestId: 'explicit-reply', action: 'send_mail', input: { mode: 'reply', text: 'Reply' } };
  await assert.rejects(f.connector.runAction(write), {status: 403});
  assert.equal((await f.connector.runAction(write, 'chat')).status, 'accepted');
  await f.connector.runAction(write, 'chat');
  assert.equal(f.requests.filter(({url}) => url.pathname.endsWith('/reply')).length, 1);
  const calendar = await f.connect('work-write', id, true, 'chat');
  assert.equal(calendar.chatPermissions.calendarWrite, true);
  assert.equal(calendar.permissions.calendarWrite, false);
});

test('an expired calendar cursor rebuilds the snapshot and recovers a deleted event', async (t) => {
  const f = fixture(t);
  await f.connect('work');
  await f.connector.poll();
  const cursor = f.connector.head();
  f.expireCalendarCursor();
  f.setTime(start + 360_000);
  f.setPoll(turn([], 'mail-next'), turn([], 'cal-next'));
  await f.connector.poll();
  assert.equal(f.connector.head(), cursor);
  await f.connector.poll();
  const { events } = f.connector.eventsAfter(cursor);
  assert.deepEqual(events.map(({ eventType, resourceId }) => [eventType, resourceId]), [['calendar.deleted', 'old-event']]);
});

test('concurrent Outlook reads share refresh and revoked accounts request reauthorization', async (t) => {
  const f = fixture(t);
  const { id } = await f.connect('work');
  f.setTime(start + 3_600_001);
  const request = { sourceId: `${id}:mail`, action: 'search_mail', input: { query: 'fairy' } };
  await Promise.all([f.connector.runAction(request), f.connector.runAction(request)]);
  const refreshes = f.requests.filter(({ url, options }) => url.pathname.endsWith('/token') && options.body.get('grant_type') === 'refresh_token');
  assert.equal(refreshes.length, 1);
  assert.equal(refreshes[0].options.body.get('refresh_token'), 'refresh-work');
  assert(f.requests.some(({ options }) => options.headers?.authorization === 'Bearer rotated-access'));
  f.revokeAccount();
  f.setTime(start + 7_200_002);
  await assert.rejects(f.connector.runAction(request), /Microsoft API request failed/);
  assert.equal(f.connector.listAccounts()[0].status, 'reauthorize');
  const lastToken = f.requests.findLast(({ url }) => url.pathname.endsWith('/token'));
  assert.equal(lastToken.options.body.get('refresh_token'), 'rotated-refresh');
  await assert.rejects(f.connector.runAction(request), /Reconnect this Outlook account/);
});

test('HTTP auth protects credentials, event log and actions; callback stays on the portal', async (t) => {
  const f = fixture(t);
  const token = randomBytes(32).toString('base64url');
  const server = createConnectorServer({ connector: f.connector, token });
  const [handle] = server.listeners('request');
  async function call(url, { method = 'GET', headers = {}, body } = {}) {
    const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { url, method, headers });
    const result = { headers: {} };
    await handle(req, {
      setHeader(key, value) { result.headers[key] = value; },
      writeHead(status, values) { result.status = status; Object.assign(result.headers, values); return this; },
      end(value) { if (value) result.body = JSON.parse(value); },
    });
    return result;
  }
  const authorization = `Bearer ${token}`;
  assert.equal((await call('/internal/v1/events')).status, 401);
  const attempt = await call('/api/connectors/microsoft/connect', { method: 'POST', headers: { authorization }, body: '{}' });
  const state = new URL(attempt.body.url).searchParams.get('state');
  const callback = await call(`/api/connectors/outlook/callback?state=${state}&code=work`);
  assert.equal(callback.headers.location, '/#connectors/microsoft');
  const replay = await call(`/api/connectors/outlook/callback?state=${state}&code=work`);
  assert.equal(replay.headers.location, '/?connector=error#connectors/microsoft');
  const accounts = await call('/api/connectors/accounts', { headers: { authorization } });
  assert.equal(accounts.body.accounts[0].email, 'work@example.com');
  assert.throws(() => f.graph.request('private', 'https://malicious.example/v1.0/token'), /Invalid Microsoft Graph/);
});

test('Outlook mail reads use Graph continuation links and isolate attachment parsing', async t => {
  const graphNext = 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=fixture';
  const document = Buffer.from('%PDF-1.7 synthetic fixture');
  const file = { '@odata.type': '#microsoft.graph.fileAttachment', id: 'pdf', name: 'agenda.pdf', contentType: 'application/pdf', size: document.length };
  const f = fixture(t, ':memory:', {
    mailFetch(url, options) {
      assert.equal(options.headers.authorization, 'Bearer access-work');
      const message = (id, offset) => ({ ...inbox(id, offset), isRead: false, hasAttachments: true, conversationId: 'thread', body: { content: 'Mail details' } });
      if (url.searchParams.has('$skiptoken')) return Response.json({ value: [message('older', -1)] });
      if (url.pathname === '/v1.0/me/mailFolders/inbox/messages') {
        assert.equal(url.searchParams.get('$orderby'), 'receivedDateTime desc');
        assert.match(url.searchParams.get('$filter'), /isRead eq false/);
        return Response.json({ value: [message('recent', 1)] });
      }
      if (url.pathname === '/v1.0/me/messages') {
        if (url.searchParams.has('$search')) {
          const search = url.searchParams.get('$search');
          if (search.includes('pizza')) {
            assert.equal(search, '"pizza"');
          } else {
            assert.match(search, /^"from:person@example\.test AND received/);
          }
        } else {
          assert.match(url.searchParams.get('$filter'), /conversationId eq 'thread'/);
        }
        return Response.json({ value: [message('recent', 1), message('next', 0)], '@odata.nextLink': graphNext });
      }
      if (url.pathname === '/v1.0/me/messages/recent/attachments') return Response.json({ value: [file] });
      if (url.pathname === '/v1.0/me/messages/recent/attachments/pdf') {
        return Response.json(url.searchParams.has('$select') ? file : { ...file, contentBytes: document.toString('base64') });
      }
      if (url.pathname === '/v1.0/me/messages/recent') return Response.json(message('recent', 1));
      return Response.json({ error: { code: 'ErrorItemNotFound' } }, { status: 404 });
    },
    async parseAttachment(bytes, options) {
      assert.deepEqual(bytes, document);
      assert.equal(options.page, 2);
      assert.equal(options.ocr, true);
      return { text: 'Page two' };
    },
  });
  const account = await f.connect('work');
  const sourceId = account.sources.find(source => source.kind === 'mail').id;
  const run = (action, input = {}, client = 'ambient', resourceId) => f.connector.runAction({ sourceId, action, input, resourceId }, client);
  await assert.rejects(run('search_mail', { query: 'pizza', provider_query: 'raw' }), { status: 400 });
  await assert.rejects(run('list_recent_mail', { pageToken: graphNext }), { status: 400 });
  assert.equal((await run('list_recent_mail', { unread: true })).messages[0].id, 'recent');
  assert.equal((await run('search_mail', { query: 'pizza' })).messages[0].id, 'recent');
  const search = await run('search_mail', { from: 'person@example.test', after: new Date(start).toISOString() });
  assert.ok(search.next_cursor);
  const empty = await run('search_mail', { after: new Date(start).toISOString(), from: 'person@example.test', cursor: search.next_cursor });
  assert.deepEqual(empty, { messages: [], next_cursor: null });
  await assert.rejects(run('search_mail', { from: 'person@example.test', cursor: graphNext }), { status: 400 });
  const thread = await run('read_mail_thread', { thread_id: 'thread' });
  assert.deepEqual(thread.messages.map(item => item.id), ['next', 'recent']);
  assert.equal((await run('read_mail_thread', { thread_id: 'thread', cursor: thread.next_cursor })).messages[0].id, 'older');
  const { messages } = await run('read_mails', { message_ids: ['recent', 'missing'] });
  assert.equal(messages[0].body, 'Mail details');
  assert.equal(messages[0].attachments[0].id, 'pdf');
  assert.equal(messages[1].error, 'message_not_found');
  await assert.rejects(run('read_mail_attachment', { attachment_id: 'pdf' }, 'chat', 'recent'), { status: 403 });
  f.connector.patchAccount(account.id, { consumer: 'chat', permissions: { mailRead: true } });
  assert.equal((await run('read_mail_attachment', { attachment_id: 'pdf', page: 2, ocr: true }, 'chat', 'recent')).text, 'Page two');
});

test('Outlook uses native reply-all, forward, patch and draft send under separate permissions', async t => {
  const writes = [];
  const f = fixture(t, ':memory:', { mailFetch(url, options) {
    const path = url.pathname.replace('/v1.0/', '');
    if (options.method === 'GET') return Response.json({ isDraft: true });
    writes.push({ path, method: options.method, body: options.body && JSON.parse(options.body) });
    return path.endsWith('/send') || path === 'me/sendMail' || path.endsWith('/forward')
      ? new Response(null, { status: 202 })
      : Response.json({ id: 'draft-1', conversationId: 'thread' });
  } });
  const { id } = await f.connect('work');
  const configure = permissions => f.connector.patchAccount(id, { consumer: 'chat', permissions });
  const run = (action, resourceId, input, requestId = action, client = 'chat') =>
    f.connector.runAction({ sourceId: id + ':mail', action, resourceId, requestId, input }, client);
  configure({ mailDraft: true });
  assert.equal((await run('create_mail_draft', 'original', { mode: 'reply_all', text: 'Draft' })).threadId, 'thread');
  await run('update_mail_draft', 'draft-1', { text: 'Edited' });
  await assert.rejects(run('send_mail_draft', 'draft-1'), { status: 403 });
  configure({ mailDraft: false, mailSend: true });
  assert.equal((await run('send_mail_draft', 'draft-1')).status, 'accepted');
  await run('send_mail', undefined, { mode: 'new', to: ['a@example.test'], text: 'New' });
  await run('send_mail', 'original', { mode: 'forward', to: ['b@example.test'] }, 'forward');
  assert.deepEqual(writes.map(({ path, method }) => [path, method]), [
    ['me/messages/original/createReplyAll', 'POST'], ['me/messages/draft-1', 'PATCH'],
    ['me/messages/draft-1/send', 'POST'], ['me/sendMail', 'POST'], ['me/messages/original/forward', 'POST'],
  ]);
  assert.deepEqual(writes[4].body.toRecipients, [{ emailAddress: { address: 'b@example.test' } }]);
  // Ambient sends with the same permission as Chat: an existing draft, a new message, a reply, or a forward.
  f.connector.patchAccount(id, { consumer: 'ambient', permissions: { mailSend: true } });
  assert.equal((await run('send_mail_draft', 'draft-1', undefined, 'ambient-send', 'ambient')).status, 'accepted');
  await run('send_mail', undefined, { mode: 'new', to: ['c@example.test'], text: 'From Ambient' }, 'ambient-new', 'ambient');
  await run('send_mail', 'original', { mode: 'forward', to: ['d@example.test'] }, 'ambient-forward', 'ambient');
  assert.deepEqual(writes.slice(-2).map(({ path }) => path), ['me/sendMail', 'me/messages/original/forward']);
  f.connector.patchAccount(id, { consumer: 'ambient', permissions: { mailSend: false } });
  await assert.rejects(run('send_mail_draft', 'draft-1', undefined, 'ambient-off', 'ambient'), { status: 403 });
  await assert.rejects(run('send_mail', undefined, { mode: 'new', to: ['a@example.test'], text: 'New' }, 'ambient-off-new', 'ambient'), { status: 403 });
});

test('Outlook owner edits an existing HTML draft, attaches a large file, and follows the immutable sent item', async t => {
  let draft = { id: 'external=id', changeKey: '1', '@odata.etag': 'W/"read"', isDraft: true, subject: 'Re: Draft',
    conversationId: 'thread', internetMessageHeaders: [{ name: 'In-Reply-To', value: '<original@example.test>' }],
    toRecipients: [{ emailAddress: { address: 'to@example.test' } }], body: { contentType: 'html', content: '<p>Original <b>draft</b></p>' } };
  const attachments = [{ id: 'old', name: 'old.txt', contentType: 'text/plain', size: 12 }];
  let draftSendCount = 0;
  let uploadBytes = 0;
  let uploadChunks = 0;
  const bytes = Buffer.alloc(5_000_000, 0x45);
  const f = fixture(t, ':memory:', { ownerMailScopes: true, mailFetch(url, options) {
    const { method, headers } = options;
    if (url.host === 'outlook.office.com') {
      assert.equal(method, 'PUT');
      assert.equal(headers.authorization, undefined);
      assert.equal(headers['content-range'], `bytes ${uploadBytes}-${uploadBytes + options.body.length - 1}/${bytes.length}`);
      assert.deepEqual(options.body, bytes.subarray(uploadBytes, uploadBytes + options.body.length));
      uploadBytes += options.body.length;
      uploadChunks++;
      if (uploadBytes === bytes.length) {
        attachments.push({ id: 'new', name: 'result.pdf', contentType: 'application/pdf', size: bytes.length });
        return new Response(null, { status: 201 });
      }
      return Response.json({ nextExpectedRanges: [uploadBytes + '-'] });
    }
    const path = decodeURIComponent(url.pathname).replace('/v1.0/', '');
    if (path === 'me/messages/external=id' && method === 'GET') {
      assert.match(headers.prefer, /IdType="ImmutableId"/);
      return Response.json(draft);
    }
    if (path === 'me/messages/external=id/attachments' && method === 'GET') return Response.json({ value: attachments });
    if (path === 'me/messages/external=id' && method === 'PATCH') {
      assert.equal(headers['if-match'], draft['@odata.etag']);
      const patch = JSON.parse(options.body);
      assert.equal(patch.body.contentType, 'html');
      draft = { ...draft, ...patch, changeKey: '2', '@odata.etag': 'W/"updated"' };
      return Response.json(draft);
    }
    if (path === 'me/messages/external=id/attachments/createUploadSession') {
      assert.deepEqual(JSON.parse(options.body), { AttachmentItem: { attachmentType: 'file', name: 'result.pdf', contentType: 'application/pdf', size: bytes.length } });
      return Response.json({ uploadUrl: "https://outlook.office.com/api/v2.0/AttachmentSessions('mock')?token=fixture" });
    }
    if (path === 'me/messages/external=id/attachments/old' && method === 'DELETE') {
      attachments.shift();
      return new Response(null, { status: 204 });
    }
    if (path === 'me/messages/external=id/send') {
      assert.equal(headers['if-match'], draft['@odata.etag']);
      draftSendCount++;
      return new Response(null, { status: 202 });
    }
    assert.fail(method + ' ' + path);
  } });
  const { id } = await f.connect('work');
  const owner = (action, input) => f.connector.ownerDraft(id, 'external=id', action, input);
  const first = (await owner('get')).draft;
  assert.equal(first.canSend, true);
  assert.equal(first.isReply, true);
  assert.match(first.body.content, /<b>draft<\/b>/);
  await assert.rejects(owner('patch', { version: 'expired', removeAttachmentIds: ['old'] }), { status: 409 });
  const saved = (await owner('patch', { version: first.version, body: { format: 'html', content: '<ul><li>Edited</li></ul>' },
    addAttachments: [{ name: 'result.pdf', mediaType: 'application/pdf', contentBase64: bytes.toString('base64') }],
    removeAttachmentIds: ['old'] })).draft;
  assert.equal(uploadChunks, 2);
  assert.deepEqual(saved.attachments.map(file => file.name), ['result.pdf']);
  assert.match(saved.body.content, /Edited/);
  await assert.rejects(f.connector.runAction({ sourceId: id + ':mail', action: 'send_mail_draft', resourceId: 'external=id', requestId: 'agent-send' }, 'chat'), { status: 403 });
  const send = requestId => owner('send', { requestId, version: saved.version });
  assert.deepEqual((await Promise.all([send('first'), send('second')])).map(result => result.status), ['accepted', 'accepted']);
  assert.equal(draftSendCount, 1);
  assert.equal((await owner('get')).status, 'accepted');
  draft = { ...draft, isDraft: false, sentDateTime: new Date(start).toISOString() };
  assert.deepEqual(await owner('get'), { draft: null, status: 'sent', id: 'external=id', threadId: 'thread' });
});
