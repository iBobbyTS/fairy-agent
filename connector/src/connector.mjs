import { eventTargetsMessage, mailWriteActions, readMailWrite, restatesEventMessage } from './mail-write.mjs';
import { getOutlookDraft, outlookSendPreparation, updateOutlookDraft, writeOutlook } from './outlook-write.mjs';
import { createDraftLedger } from './draft-ledger.mjs';
import { agentDraft, checkDraftVersion, draftChanges, publicDraft } from './draft-fields.mjs';
import { createMailReader, mailReadActions } from './mail-read.mjs';
import { outlookMailReader } from './outlook-mail.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ConnectorError, ProviderError } from './graph.mjs';
import { createGoogleConnector } from './google-connector.mjs';
import { createGoogleClient } from './google.mjs';
import { createPoller } from './poller.mjs';
import { createEventLog } from './event-log.mjs';
import { consumer, permissionsFor, permissionsPatch, setChatPermissions } from './permissions.mjs';

const minute = 60_000;
const day = 1440 * minute;
const kinds = ['mail', 'calendar'];
const intervalFor = (value, kind) => kind === 'mail' ? value.poll_minutes : value.calendar_poll_minutes;
const readAllowed = (value, kind) => Boolean(kind === 'mail' ? value.allow_mail_read : value.allow_calendar_read);
const grantsCalendarWrite = (auth) => auth.scopes.some(scope =>
  scope.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//, '') === 'calendars.readwrite');
const grantsMail = (auth, permission) => auth.scopes.some(scope =>
  scope.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//, '') === permission);
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const compact = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
const iso = (value) => new Date(value).toISOString();
const sourceId = (id, kind) => `${id}:${kind}`;
const hasOffset = value => /(?:Z|[+-]\d\d:\d\d)$/i.test(value);
const utcDate = (value) => Date.parse(hasOffset(value) ? value : `${value}Z`);

// Graph returns UTC by default. Never interpret an offset-free wall time in the host time zone.
function appointmentTime(value) {
  if (value?.timeZone === 'UTC') return utcDate(value.dateTime);
  return hasOffset(value?.dateTime) ? Date.parse(value.dateTime) : NaN;
}

function mail(value, includeBody = false) {
  return {
    id: compact(value.id, 1024), subject: compact(value.subject, 512),
    receivedDateTime: compact(value.receivedDateTime, 40),
    from: compact(value.from?.emailAddress?.address, 320),
    fromName: compact(value.from?.emailAddress?.name, 256),
    preview: compact(value.bodyPreview, 512), webLink: compact(value.webLink, 4096),
    ...(includeBody ? { body: compact(value.body?.content, 32_000),
      replyTo: (value.replyTo ?? []).slice(0, 10).map(item => compact(item.emailAddress?.address, 320)).filter(Boolean).join(', ') } : {}),
  };
}

function calendar(value) {
  return {
    id: compact(value.id, 1024), subject: compact(value.subject, 512),
    start: compact(value.start?.dateTime, 40), startTimeZone: compact(value.start?.timeZone, 64),
    end: compact(value.end?.dateTime, 40), endTimeZone: compact(value.end?.timeZone, 64),
    lastModifiedDateTime: compact(value.lastModifiedDateTime, 40),
    location: compact(value.location?.displayName, 512), cancelled: value.isCancelled === true,
    allDay: value.isAllDay === true, webLink: compact(value.webLink, 4096),
  };
}

function required(value, key, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new ConnectorError(400, `${key} must be a non-empty string up to ${max} characters`);
  }
  return value;
}

function authState(result, prior, now) {
  if (!result.access_token || !(result.refresh_token || prior?.refreshToken)) {
    throw new Error('Microsoft did not provide the required credentials');
  }
  return {
    accessToken: result.access_token,
    refreshToken: result.refresh_token || prior.refreshToken,
    expiresAt: now + Number(result.expires_in || 3600) * 1000,
    scopes: typeof result.scope === 'string' ? result.scope.split(/\s+/) : prior?.scopes ?? [],
  };
}

function mailPath(resourceId) {
  if (resourceId === '.' || resourceId === '..') throw new ConnectorError(400, 'Invalid message identifier');
  return `me/messages/${encodeURIComponent(resourceId)}`;
}

export function createConnector({ store, graph, google = createGoogleClient(), now = Date.now, parseAttachment }) {
  const { db } = store;
  const readAccount = db.prepare('SELECT * FROM accounts WHERE id = ?');
  const allAccounts = db.prepare("SELECT * FROM accounts WHERE provider = 'outlook' ORDER BY connected_at, id");
  const drafts = createDraftLedger(db);
  const eventLog = createEventLog(store, eventsAfter);
  const googleAccounts = createGoogleConnector({ store, google, now, recordAction, parseAttachment, drafts, eventLog });
  const pollRows = db.prepare('SELECT * FROM source_sync WHERE account_id = ?');
  const loadSync = db.prepare('SELECT * FROM source_sync WHERE account_id = ? AND kind = ?');
  const pendingRefresh = new Map();
  const earliest = db.prepare(`SELECT MIN(s.next_poll) AS due FROM source_sync s JOIN accounts a ON a.id = s.account_id
    WHERE a.provider = 'outlook' AND a.status = 'connected' AND
    ((s.kind = 'mail' AND a.allow_mail_read) OR (s.kind = 'calendar' AND a.allow_calendar_read))`);
  const outlookPoller = createPoller({ name: 'Outlook', now, nextDue: () => earliest.get().due, run: pollDue });

  function account(id) {
    const value = readAccount.get(id);
    if (!value || value.provider !== 'outlook') throw new ConnectorError(404, 'Outlook account not found');
    return value;
  }

  function publicAccount(value) {
    return {
      id: value.id, label: value.label, email: value.email, allowAutoReply: Boolean(value.allow_reply),
      permissions: permissionsFor(value, 'ambient'),
      chatPermissions: permissionsFor(value, 'chat'),
      calendarWriteGranted: grantsCalendarWrite(store.decrypt(value.credential, value.id)),
      pollIntervalMinutes: value.poll_minutes, calendarPollIntervalMinutes: value.calendar_poll_minutes, status: value.status,
      sources: pollRows.all(value.id).map((row) => ({
        id: sourceId(value.id, row.kind), kind: row.kind,
        status: row.error ? 'error' : row.initializing ? 'syncing' : 'ready',
        lastSyncAt: row.last_sync === null ? null : iso(row.last_sync), error: row.error,
      })),
    };
  }

  function startConnect(accountId, enableCalendarWrite = false, client) {
    client = consumer(client);
    if (typeof enableCalendarWrite !== 'boolean' || (enableCalendarWrite && !accountId)) {
      throw new ConnectorError(400, 'Select an Outlook account for calendar authorization');
    }
    const existing = accountId === undefined ? undefined : account(required(accountId, 'accountId', 64));
    const calendarWrite = enableCalendarWrite || Boolean(existing && (existing.allow_calendar_write || permissionsFor(existing, 'chat').calendarWrite));
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const url = graph.authorize({ state, challenge: createHash('sha256').update(verifier).digest('base64url'), calendarWrite });
    db.prepare('DELETE FROM oauth_attempts WHERE expires_at <= ?').run(now());
    db.prepare('INSERT INTO oauth_attempts (state, verifier, account_id, expires_at, calendar_write, consumer) VALUES (?, ?, ?, ?, ?, ?)').run(
      hash(state), store.encrypt(verifier, state), accountId ?? null, now() + 10 * minute, Number(enableCalendarWrite), client,
    );
    return url;
  }

  async function finishConnect({ state, code, error }) {
    required(state, 'state', 256);
    const attempt = db.prepare('DELETE FROM oauth_attempts WHERE state = ? AND expires_at > ? RETURNING *').get(hash(state), now());
    if (!attempt || error) throw new ConnectorError(400, 'Outlook authorization expired or was declined');
    const tokens = authState(await graph.exchange(required(code, 'code', 8192), store.decrypt(attempt.verifier, state)), null, now());
    if (attempt.calendar_write && !grantsCalendarWrite(tokens)) {
      throw new ConnectorError(403, 'Microsoft did not grant calendar editing permission');
    }
    const profile = await graph.request(tokens.accessToken, 'me?$select=id,displayName,mail,userPrincipalName');
    const graphId = required(profile.id, 'Microsoft account ID', 1024);
    const email = required(profile.mail || profile.userPrincipalName, 'Microsoft account email', 320);
    const existing = db.prepare("SELECT * FROM accounts WHERE graph_id = ? AND provider = 'outlook'").get(graphId);
    if (attempt.account_id && attempt.account_id !== existing?.id) {
      throw new ConnectorError(409, 'Reconnect using the same Outlook account');
    }
    if (!attempt.account_id && existing?.status === 'connected' && (existing.allow_calendar_write || permissionsFor(existing, 'chat').calendarWrite) && !grantsCalendarWrite(tokens)) {
      return publicAccount(existing);
    }
    const id = existing?.id ?? randomUUID();
    const encrypted = store.encrypt(tokens, id);
    store.atomic(() => {
      if (existing) {
        db.prepare(`UPDATE accounts SET email = ?, credential = ?, generation = generation + 1, status = 'connected', allow_calendar_write = ? WHERE id = ?`)
          .run(email, encrypted, Number(grantsCalendarWrite(tokens) && (existing.allow_calendar_write ||
            (attempt.consumer === 'ambient' && attempt.calendar_write))), id);
        if (attempt.consumer === 'chat' && attempt.calendar_write) {
          setChatPermissions(db, id, { ...permissionsFor(existing, 'chat'), calendarWrite: true });
        }
        db.prepare('UPDATE source_sync SET next_poll = ?, error = NULL WHERE account_id = ?').run(now(), id);
      } else {
        db.prepare(`INSERT INTO accounts (id, graph_id, email, label, credential, connected_at, poll_minutes) VALUES (?, ?, ?, ?, ?, ?, 1)`)
          .run(id, graphId, email, compact(profile.displayName, 128) || email, encrypted, now());
        const insert = db.prepare('INSERT INTO source_sync (account_id, kind, initializing, next_poll) VALUES (?, ?, 1, ?)');
        for (const kind of kinds) insert.run(id, kind, now());
      }
    });
    outlookPoller.wake();
    return { ...publicAccount(account(id)), reauthorized: Boolean(attempt.account_id) };
  }

  function refresh(id, generation) {
    const key = `${id}:${generation}`;
    if (pendingRefresh.has(key)) return pendingRefresh.get(key);
    const running = (async () => {
      const value = account(id);
      if (value.generation !== generation || value.status !== 'connected') throw new ConnectorError(409, 'Outlook authorization changed');
      const prior = store.decrypt(value.credential, id);
      try {
        const fresh = authState(await graph.refresh(prior.refreshToken), prior, now());
        const result = db.prepare('UPDATE accounts SET credential = ? WHERE id = ? AND generation = ?')
          .run(store.encrypt(fresh, id), id, generation);
        if (result.changes !== 1) throw new ConnectorError(409, 'Outlook authorization changed');
        return fresh;
      } catch (error) {
        if (error instanceof ProviderError && error.code === 'invalid_grant') {
          db.prepare(`UPDATE accounts SET status = 'reauthorize' WHERE id = ? AND generation = ?`).run(id, generation);
          outlookPoller.wake();
        }
        throw error;
      }
    })().finally(() => pendingRefresh.delete(key));
    pendingRefresh.set(key, running);
    return running;
  }

  async function authorized(value, path, { body, method, html, etag, permission, client = 'ambient' } = {}) {
    const credential = store.decrypt(value.credential, value.id);
    const auth = credential.expiresAt - now() > minute ? credential : await refresh(value.id, value.generation);
    function check(auth) {
      const current = account(value.id);
      if (current.generation !== value.generation || current.status !== 'connected') throw new ConnectorError(409, 'Outlook authorization changed');
      const flags = permissionsFor(current, client);
      if ((permission === 'mail' && !flags.mailRead) || (permission === 'calendar' && !flags.calendarRead)) {
        throw new ConnectorError(403, 'Outlook reading is disabled for this source');
      }
      if (permission === 'mailDraft' && !flags.mailDraft) throw new ConnectorError(403, 'Outlook drafts are disabled for this source');
      if (permission === 'mailSend' && !flags.mailSend) throw new ConnectorError(403, 'Outlook sending is disabled for this account');
      if (permission === 'draftRead' && !flags.mailRead && !flags.mailDraft) throw new ConnectorError(403, 'Outlook drafts are disabled for this source');
      if (permission === 'ownerRead' && !grantsMail(auth, 'mail.read') && !grantsMail(auth, 'mail.readwrite')) {
        throw new ConnectorError(403, 'Reconnect this account to authorize Outlook draft reading');
      }
      if (permission === 'ownerWrite' && !grantsMail(auth, 'mail.readwrite')) {
        throw new ConnectorError(403, 'Reconnect this account to authorize Outlook draft editing');
      }
      if (permission === 'ownerSend' && !grantsMail(auth, 'mail.send')) {
        throw new ConnectorError(403, 'Reconnect this account to authorize Outlook sending');
      }
      if (permission === 'calendarWrite' && !(flags.calendarWrite && grantsCalendarWrite(auth))) {
        throw new ConnectorError(403, 'Outlook calendar editing is disabled or needs Microsoft authorization');
      }
    }
    check(auth);
    try {
      return await graph.request(auth.accessToken, path, { body, method, html, etag });
    } catch (error) {
      if (body !== undefined || (method && method !== 'GET') || !(error instanceof ProviderError) || error.status !== 401) throw error;
      const fresh = await refresh(value.id, value.generation);
      check(fresh);
      return graph.request(fresh.accessToken, path, { html, etag });
    }
  }

  async function ownerDraft(accountId, draftId, action, input) {
    const entry = readAccount.get(accountId);
    if (!entry || !['gmail', 'outlook'].includes(entry.provider)) throw new ConnectorError(404, 'Mail account not found');
    if (entry.provider === 'gmail') return googleAccounts.ownerDraft(accountId, draftId, action, input);
    const path = mailPath(draftId);
    const call = (route, options) => authorized(entry, route, { ...options, permission: action === 'patch' ? 'ownerWrite' : 'ownerRead' });
    const load = (inline = false) => getOutlookDraft(call, path, draftId, entry.email, inline);
    const show = existing => {
      const connected = store.decrypt(account(accountId).credential, accountId);
      return { draft: publicDraft(existing, accountId, {
        canSend: grantsMail(connected, 'mail.send'), canEdit: grantsMail(connected, 'mail.readwrite'),
      }) };
    };
    if (action === 'get') {
      const prior = await drafts.status(accountId, draftId, async () => {
        const result = await call(path + '?$select=id,isDraft,sentDateTime,conversationId');
        return result.isDraft === false && result.sentDateTime ? { id: result.id, threadId: result.conversationId } : undefined;
      });
      return prior ? { draft: null, ...prior } : show(await load(true));
    }
    if (action === 'send') return drafts.send(accountId, draftId, input.requestId, input.version, async () => {
      const existing = await load();
      checkDraftVersion(input.version, existing);
      if (!existing.to.length && !existing.cc.length && !existing.bcc.length) throw new ConnectorError(422, 'Add a recipient before sending');
      return outlookSendPreparation((route, options) => authorized(entry, route, { ...options, permission: 'ownerSend' }), path, existing);
    });
    return drafts.locked(accountId, draftId, async () => {
      drafts.editable(accountId, draftId);
      const existing = await load();
      checkDraftVersion(input.version, existing);
      const { fields, add, remove } = draftChanges(input);
      if (remove.some(id => !existing.attachments.some(item => item.id === id))) throw new ConnectorError(409, 'The draft attachments changed');
      try {
        await updateOutlookDraft(call, (url, content) => graph.uploadMailAttachment(url, content), path, existing, fields, add, remove);
      } catch (error) {
        if (error instanceof ProviderError && error.status === 412) throw new ConnectorError(409, 'The draft changed in Outlook. Review its latest version first.');
        throw error;
      }
      return show(await load(true));
    });
  }

  function patchAccount(id, input) {
    const value = account(id);
    const label = input.label === undefined ? value.label : required(input.label, 'label', 128).trim();
    const { pollIntervalMinutes: pollMinutes = value.poll_minutes,
      calendarPollIntervalMinutes: calendarMinutes = value.calendar_poll_minutes } = input;
    const { client, flags, patch } = permissionsPatch(value, input);
    if (input.allowAutoReply !== undefined && (client !== 'ambient' || typeof input.allowAutoReply !== 'boolean')) {
      throw new ConnectorError(400, 'Invalid Outlook account settings');
    }
    const { mailRead, mailDraft, calendarRead, calendarWrite } = flags;
    const mailSend = patch.mailSend ?? input.allowAutoReply ?? flags.mailSend;
    if (![pollMinutes, calendarMinutes].every(minutes => Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440)) {
      throw new ConnectorError(400, 'Invalid Outlook account settings');
    }
    if (patch.calendarWrite === true && !grantsCalendarWrite(store.decrypt(value.credential, id))) {
      throw new ConnectorError(409, 'Authorize Outlook calendar editing with Microsoft');
    }
    store.atomic(() => {
      db.prepare('UPDATE accounts SET label = ?, poll_minutes = ?, calendar_poll_minutes = ? WHERE id = ?')
        .run(label, pollMinutes, calendarMinutes, id);
      if (client === 'chat') setChatPermissions(db, id, flags);
      else {
        db.prepare(`UPDATE accounts SET allow_reply = ?, allow_mail_read = ?, allow_outlook_draft = ?,
          allow_calendar_read = ?, allow_calendar_write = ? WHERE id = ?`)
          .run(Number(mailSend), Number(mailRead), Number(mailDraft), Number(calendarRead), Number(calendarWrite), id);
        for (const [kind, enabled] of [['mail', mailRead], ['calendar', calendarRead]]) {
          if (enabled && !readAllowed(value, kind)) {
            // A failed source already has a retry deadline. Only healthy sources resume immediately.
            db.prepare(`UPDATE source_sync SET next_poll = ? WHERE account_id = ? AND kind = ?
              AND error IS NULL`).run(now(), id, kind);
          }
        }
      }
      for (const [kind, minutes] of [['mail', pollMinutes], ['calendar', calendarMinutes]]) {
        if (minutes === intervalFor(value, kind)) continue;
        // Do not postpone a pending page or shorten a provider-requested retry.
        db.prepare(`UPDATE source_sync SET next_poll = last_sync + ? WHERE account_id = ? AND kind = ?
          AND last_sync IS NOT NULL AND error IS NULL AND next_poll > ?`).run(minutes * minute, id, kind, now());
      }
    });
    outlookPoller.wake();
    return publicAccount(account(id));
  }

  function storeEvent(value, kind, type, occurredAt, data, revision) {
    const id = hash([value.id, kind, data.id, type, revision]);
    eventLog.append(id, value.id, kind, occurredAt, type, data);
  }

  function acceptMail(value, entry) {
    if (entry['@removed']) return;
    const data = mail(entry);
    const occurredAt = Date.parse(data.receivedDateTime);
    if (!data.id || !Number.isFinite(occurredAt) || occurredAt < value.connected_at) return;
    storeEvent(value, 'mail', 'mail.received', occurredAt, data, 'received');
  }

  function removeCalendar(value, previous) {
    db.prepare('DELETE FROM calendar_items WHERE account_id = ? AND id = ?').run(value.id, previous.id);
    const removed = JSON.parse(previous.data);
    if (!removed.cancelled) storeEvent(value, 'calendar', 'calendar.deleted', now(), removed, previous.revision);
  }

  function acceptCalendar(value, sync, entry) {
    const data = calendar(entry);
    if (!data.id) return;
    const previous = db.prepare('SELECT * FROM calendar_items WHERE account_id = ? AND id = ?').get(value.id, data.id);
    if (entry['@removed']) {
      if (previous) removeCalendar(value, previous);
      return;
    }
    const revision = compact(entry.changeKey, 1024) || hash(data);
    db.prepare(`INSERT INTO calendar_items VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(account_id, id) DO UPDATE SET revision = excluded.revision, data = excluded.data, snapshot = excluded.snapshot`)
      .run(value.id, data.id, revision, JSON.stringify(data), sync.snapshot);
    if (previous?.revision === revision) return;
    const modified = Date.parse(data.lastModifiedDateTime);
    if (sync.initializing && (!Number.isFinite(modified) || modified < (sync.last_sync ?? value.connected_at))) return;
    const type = data.cancelled ? 'deleted' : previous ? 'updated' : 'created';
    storeEvent(value, 'calendar', `calendar.${type}`, Number.isFinite(modified) ? modified : now(), data, revision);
  }

  async function pollSource(value, sync) {
    if (sync.kind === 'calendar' && (!sync.range_end || sync.range_end < now() + 30 * day)) {
      sync = { ...sync, link: null, initializing: 1, range_start: now() - 30 * day,
        range_end: now() + 400 * day, snapshot: sync.snapshot + 1 };
    }
    const initialPath = sync.kind === 'mail'
      ? 'me/mailFolders/inbox/messages/delta?changeType=created&$select=id,subject,receivedDateTime,from,bodyPreview,webLink'
      : `me/calendarView/delta?${new URLSearchParams({ startDateTime: iso(sync.range_start), endDateTime: iso(sync.range_end) })}`;
    try {
      const page = await authorized(value, sync.link ?? initialPath, { permission: sync.kind });
      if (!Array.isArray(page.value) || page.value.length > 1000) throw new Error('Invalid Microsoft Graph delta page');
      const next = page['@odata.nextLink'];
      const link = graph.continuation(next ?? page['@odata.deltaLink']);
      if (next && link === sync.link) throw new Error('Repeated Microsoft Graph continuation');
      eventLog.commit(() => {
        const current = readAccount.get(value.id);
        if (!current || current.generation !== value.generation || current.status !== 'connected' || !readAllowed(current, sync.kind)) return;
        for (const entry of page.value) {
          if (sync.kind === 'mail') acceptMail(value, entry);
          else acceptCalendar(value, sync, entry);
        }
        if (sync.kind === 'calendar' && sync.initializing && !next) {
          const unseen = db.prepare('SELECT * FROM calendar_items WHERE account_id = ? AND snapshot < ?').all(value.id, sync.snapshot);
          for (const previous of unseen) {
            const data = JSON.parse(previous.data);
            const start = utcDate(data.start);
            const end = utcDate(data.end);
            // Graph returns UTC clock values for calendarView. A range renewal also removes old snapshots outside the new view.
            if (start < sync.range_end && end >= sync.range_start) removeCalendar(value, previous);
            else db.prepare('DELETE FROM calendar_items WHERE account_id = ? AND id = ?').run(value.id, previous.id);
          }
        }
        db.prepare(`UPDATE source_sync SET link = ?, initializing = ?, range_start = ?, range_end = ?, snapshot = ?, next_poll = ?, last_sync = ?, error = NULL
                    WHERE account_id = ? AND kind = ?`).run(
          link, next ? sync.initializing : 0, sync.range_start, sync.range_end, sync.snapshot, next ? now() : now() + intervalFor(current, sync.kind) * minute,
          next ? sync.last_sync : now(), value.id, sync.kind,
        );
      });
    } catch (error) {
      const current = readAccount.get(value.id);
      if (!current || current.generation !== value.generation) return;
      const reset = error instanceof ProviderError && (error.status === 410 || error.code?.toLowerCase() === 'syncstatenotfound') && Boolean(sync.link);
      const status = error instanceof ProviderError ? `Microsoft API returned ${error.status}` : 'Outlook synchronization failed';
      db.prepare(`UPDATE source_sync SET link = ?, initializing = ?, snapshot = ?, next_poll = ?, error = ? WHERE account_id = ? AND kind = ?`)
        .run(reset ? null : sync.link, reset ? 1 : sync.initializing, reset ? sync.snapshot + 1 : sync.snapshot,
          now() + Math.max(reset ? 0 : intervalFor(current, sync.kind) * minute, error.retryMs ?? 0), status, value.id, sync.kind);
    }
  }

  async function pollDue() {
    for (const value of allAccounts.all()) {
      for (const kind of kinds) {
        if (outlookPoller.stopped) return;
        const sync = loadSync.get(value.id, kind);
        const current = readAccount.get(value.id);
        if (sync && current?.status === 'connected' && readAllowed(current, kind) && sync.next_poll <= now()) {
          await pollSource(current, sync);
        }
      }
    }
  }

  function eventsAfter(after) {
    if (!Number.isSafeInteger(after) || after < 0) throw new ConnectorError(400, 'Invalid event cursor');
    const rows = db.prepare('SELECT * FROM events WHERE cursor > ? ORDER BY cursor LIMIT 50').all(after);
    return {
      events: rows.filter(row => {
        const value = readAccount.get(row.account_id);
        return value?.status === 'connected' && (value.provider === 'outlook' ? readAllowed(value, row.kind) : Boolean(value.allow_mail_read));
      }).map((row) => ({ cursor: row.cursor, id: row.id, sourceId: sourceId(row.account_id, row.kind),
        occurredAt: iso(row.occurred_at), eventType: row.event_type, resourceId: row.resource_id, data: JSON.parse(row.data) })),
      cursor: rows.at(-1)?.cursor ?? after,
    };
  }

  async function mutateMail(value, input, resourceId, reply, client) {
    const flags = permissionsFor(value, client);
    if (!reply && !(flags.mailRead && flags.mailDraft)) throw new ConnectorError(403, 'Outlook drafts are disabled for this source');
    if (reply && !(flags.mailSend && (client === 'ambient' || flags.mailRead))) throw new ConnectorError(403, 'Outlook sending is disabled for this account');
    const text = required(input.input?.text ?? input.input?.body, 'reply text', 16_000);
    const requestId = required(input.requestId, 'requestId', 256);
    // A reply that Ambient sends names its event. A draft reply that names one is held to the same message.
    const eventId = reply && client === 'ambient' || input.eventId != null || input.input?.eventId != null
      ? required(input.eventId ?? input.input?.eventId, 'eventId', 256) : undefined;
    if (eventId && !eventTargetsMessage(db, value.id, eventId, resourceId)) {
      throw new ConnectorError(403, 'Automatic replies and forwards may only address the triggering Outlook message');
    }
    const fingerprint = hash([value.id, input.action, resourceId, text, eventId, ...(client === 'chat' ? [client] : [])]);
    return recordAction(value, requestId, fingerprint, async () => {
      const path = `${mailPath(resourceId)}/${reply ? 'reply' : 'createReply'}`;
      const response = await authorized(value, path, { permission: reply ? 'mailSend' : 'mailDraft', client, body: { comment: text } });
      return reply ? { status: 'accepted' } : { status: 'drafted', ...mail(response) };
    });
  }

  async function composeMail(value, input, client) {
    const { action } = input;
    const sending = action === 'send_mail' || action === 'send_mail_draft';
    const flags = permissionsFor(value, client);
    // Sending means the same for every consumer: new mail, replies, forwards, and an existing draft.
    if (sending ? !flags.mailSend : !flags.mailDraft) {
      throw new ConnectorError(403, 'This Outlook mail operation is disabled');
    }
    const fields = readMailWrite(action, input.input);
    const resourceId = fields.mode === 'new' ? undefined : required(input.resourceId, 'message or draft ID', 1024);
    const path = resourceId && mailPath(resourceId);
    // An event-triggered run replies to or forwards only the message its event reported, sent or saved as a draft.
    // A new message of its own, and a run that no event started, keep their target.
    const eventId = input.eventId == null ? undefined : required(input.eventId, 'eventId', 256);
    if (eventId && restatesEventMessage(action, fields.mode) &&
        !eventTargetsMessage(db, value.id, eventId, resourceId)) {
      throw new ConnectorError(403, 'Automatic replies and forwards may only address the triggering Outlook message');
    }
    const requestId = required(input.requestId, 'request ID', 256);
    return recordAction(value, requestId, hash([value.id, action, client, resourceId, fields,
      ...(input.input?.version === undefined ? [] : [input.input.version])]), () => {
      const call = (path, options) => authorized(value, path, { ...options, client, permission: sending ? 'mailSend' : 'mailDraft' });
      const write = () => writeOutlook({ action, path, fields, call });
      if (action === 'send_mail_draft') return drafts.send(value.id, resourceId, requestId, undefined,
        async () => ({ marker: resourceId, invoke: write }));
      if (action === 'update_mail_draft') return drafts.locked(value.id, resourceId, async () => {
        drafts.editable(value.id, resourceId);
        if (input.input.version === undefined) return write();
        const existing = await getOutlookDraft(call, path, resourceId, value.email, false);
        checkDraftVersion(input.input.version, existing);
        await updateOutlookDraft(call, null, path, existing, fields, [], []);
        return { status: 'drafted', id: resourceId, draftId: resourceId, threadId: existing.threadId, webLink: existing.webLink };
      });
      return write();
    });
  }

  async function recordAction(value, requestId, fingerprint, perform) {
    const inserted = db.prepare(`INSERT INTO actions VALUES (?, ?, ?, 'pending', NULL) ON CONFLICT(id) DO NOTHING`)
      .run(requestId, value.id, fingerprint);
    if (!inserted.changes) {
      const prior = db.prepare('SELECT * FROM actions WHERE id = ?').get(requestId);
      if (prior.fingerprint !== fingerprint) throw new ConnectorError(409, 'Connector request ID was already used');
      if (prior.state === 'done') return JSON.parse(prior.result);
      if (prior.state === 'failed') throw new ConnectorError(409, 'The provider rejected the recorded request');
      throw new ConnectorError(409, 'The request outcome has not been confirmed. Check the account before repeating it');
    }
    try {
      const result = await perform();
      db.prepare(`UPDATE actions SET state = 'done', result = ? WHERE id = ?`).run(JSON.stringify(result), requestId);
      return result;
    } catch (error) {
      const clearlyRejected = error instanceof ConnectorError || (error instanceof ProviderError && error.status < 500 && error.status !== 408);
      if (clearlyRejected) db.prepare(`UPDATE actions SET state = 'failed' WHERE id = ?`).run(requestId);
      if (!clearlyRejected) throw new ConnectorError(502, 'The provider did not confirm the request. Check the account before repeating it');
      throw error;
    }
  }

  async function mutateCalendar(value, input, client) {
    if (!permissionsFor(value, client).calendarWrite) throw new ConnectorError(403, 'Outlook calendar editing is disabled for this account');
    const update = input.action === 'update_calendar_event';
    const resourceId = update ? required(input.resourceId, 'eventId', 1024) : undefined;
    if (resourceId === '.' || resourceId === '..') throw new ConnectorError(400, 'Invalid calendar event identifier');
    const fields = input.input ?? {};
    const body = {};
    if (!update || fields.subject !== undefined) body.subject = required(fields.subject, 'subject', 512);
    const date = key => {
      if (update && fields[key] === undefined) return;
      const value = required(fields[key], key, 40);
      const time = Date.parse(value);
      if (!hasOffset(value) || !Number.isFinite(time)) {
        throw new ConnectorError(400, 'Use ISO 8601 calendar times with explicit offsets');
      }
      body[key] = { dateTime: iso(time).slice(0, -1), timeZone: 'UTC' };
      return time;
    };
    const start = date('start');
    const end = date('end');
    if (!Object.keys(body).length) throw new ConnectorError(400, 'Provide a subject, start or end to update');
    if (end <= start) throw new ConnectorError(400, 'The calendar event must end after it starts');
    const requestId = required(input.requestId, 'requestId', 256);
    const fingerprint = hash([value.id, input.action, resourceId, body]);
    if (!update) body.transactionId = hash([requestId, fingerprint]);
    return recordAction(value, requestId, fingerprint, async () => {
      const path = update ? `me/events/${encodeURIComponent(resourceId)}` : 'me/calendar/events';
      if (update) {
        const current = await authorized(value, path, { permission: 'calendarWrite', client });
        if (current.isOrganizer !== true || !Array.isArray(current.attendees) || current.attendees.length ||
            current.isAllDay || current.recurrence || current.seriesMasterId || current.isOnlineMeeting) {
          throw new ConnectorError(403, 'Only personal, non-recurring Outlook appointments can be edited');
        }
        if (body.subject === current.subject) delete body.subject;
        if (body.start || body.end) {
          const oldStart = appointmentTime(current.start);
          const oldEnd = appointmentTime(current.end);
          if (!Number.isFinite(start ?? oldStart) || !Number.isFinite(end ?? oldEnd)) {
            throw new ConnectorError(502, 'Outlook did not return the unchanged time with a usable UTC offset');
          }
          if ((end ?? oldEnd) <= (start ?? oldStart)) throw new ConnectorError(400, 'The calendar event must end after it starts');
          if (start === oldStart) delete body.start;
          if (end === oldEnd) delete body.end;
        }
        if (!Object.keys(body).length) return { status: 'updated', ...calendar(current) };
      }
      const response = await authorized(value, path, { body, permission: 'calendarWrite', client, method: update ? 'PATCH' : 'POST' });
      return { status: update ? 'updated' : 'created', ...calendar(response) };
    });
  }

  async function runAction(input, client = 'ambient') {
    const parts = required(input.sourceId, 'sourceId', 80).split(':');
    const [id, kind] = parts;
    if (parts.length !== 2) throw new ConnectorError(400, 'Invalid connector source');
    const entry = readAccount.get(id);
    if (entry && entry.provider !== 'outlook') return googleAccounts.runAction(entry, kind, input, client);
    if (!kinds.includes(kind)) throw new ConnectorError(400, 'Invalid Outlook source');
    const value = account(id);
    if (value.status !== 'connected') throw new ConnectorError(409, 'Reconnect this Outlook account');
    if (kind === 'calendar') {
      if (input.action === 'create_calendar_event' || input.action === 'update_calendar_event') {
        return mutateCalendar(value, input, client);
      }
      if (input.action !== 'list_calendar') throw new ConnectorError(403, 'Unsupported Outlook calendar action');
      const start = input.input?.start === undefined ? now() : Date.parse(input.input.start);
      const end = input.input?.end === undefined ? start + 7 * day : Date.parse(input.input.end);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 365 * day) {
        throw new ConnectorError(400, 'Choose a valid calendar range of at most 365 days');
      }
      const query = new URLSearchParams({ startDateTime: iso(start), endDateTime: iso(end), $top: '25' });
      const result = await authorized(value, `me/calendarView?${query}`, { permission: 'calendar', client });
      return { events: (result.value ?? []).slice(0, 25).map(calendar), more: Boolean(result['@odata.nextLink']) };
    }
    if (mailReadActions.has(input.action)) {
      const call = path => authorized(value, path, { permission: 'mail', client });
      return createMailReader({ provider: 'outlook', ...outlookMailReader(call, mail), parseAttachment })(input, client, value);
    }
    if (input.action === 'read_mail_draft') {
      const id = required(input.resourceId, 'draft ID', 1024);
      const call = (path, options) => authorized(value, path, { ...options, client, permission: 'draftRead' });
      const draft = await getOutlookDraft(call, mailPath(id), id, value.email, false);
      const flags = permissionsFor(value, client);
      return agentDraft(draft, value.id, { canEdit: flags.mailDraft, canSend: flags.mailSend }, input.input?.body_offset);
    }
    if (mailWriteActions.has(input.action)) return composeMail(value, input, client);
    const resourceId = required(input.resourceId, 'resourceId', 1024);
    if (input.action === 'read_mail') return mail(await authorized(value, mailPath(resourceId), { permission: 'mail', client }), true);
    if (input.action === 'draft_reply' || input.action === 'reply_mail') return mutateMail(value, input, resourceId, input.action === 'reply_mail', client);
    throw new ConnectorError(400, 'Unsupported Outlook action');
  }

  return {
    listAccounts: () => [...allAccounts.all().map(publicAccount), ...googleAccounts.listAccounts()],
    patchAccount: (id, input) => readAccount.get(id)?.provider === 'outlook'
      ? patchAccount(id, input) : googleAccounts.patchAccount(id, input),
    googleAccounts,
    disconnect(id) {
      if (!db.prepare('DELETE FROM accounts WHERE id = ?').run(id).changes) throw new ConnectorError(404, 'Connector account not found');
      outlookPoller.wake();
      googleAccounts.poller.wake();
    },
    startPolling() {
      outlookPoller.start();
      googleAccounts.poller.start();
    },
    stop() {
      eventLog.stop();
      return Promise.allSettled([outlookPoller.stop(), googleAccounts.poller.stop()]);
    },
    startConnect, finishConnect, poll: outlookPoller.poll,
    sources: (client = 'ambient') => [...googleAccounts.sources(client), ...allAccounts.all().flatMap((value) => {
      const flags = permissionsFor(value, client);
      const connected = value.status === 'connected';
      return kinds.map(kind => ({
        id: sourceId(value.id, kind), accountId: value.id, label: `${value.label} · ${kind === 'mail' ? '邮件' : '日历'}`,
        kind, readEnabled: connected && (kind === 'mail' ? flags.mailRead : flags.calendarRead),
        draftEnabled: kind === 'mail' && connected && flags.mailDraft,
        calendarWrite: kind === 'calendar' && connected && flags.calendarWrite && grantsCalendarWrite(store.decrypt(value.credential, value.id)),
        allowAutoReply: kind === 'mail' && connected && flags.mailSend,
        accountLabel: value.label, email: value.email, status: value.status,
      }));
    })],
    eventsAfter, waitForEvents: eventLog.waitAfter,
    head: () => db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'events'`).get()?.seq ?? 0,
    runAction, ownerDraft,
  };
}
