import { readGoogleChat, chatSpacePattern as spacePattern, chatMessagePattern as messagePattern } from './google-chat-read.mjs';
import { createMailReader, mailReadActions } from './mail-read.mjs';
import { gmailMailReader } from './gmail-mail.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ConnectorError, ProviderError } from './graph.mjs';
import { createPoller } from './poller.mjs';
import { googleKind, googleScopes, googleServices, hasGoogleWrite } from './google.mjs';
import { consumer, permissionsFor, permissionsPatch, setChatPermissions } from './permissions.mjs';
import { chatMessage, gmailMessage } from './google-content.mjs';
import { eventTargetsMessage, mailWriteActions, readMailWrite, restatesEventMessage } from './mail-write.mjs';
import { getGmailDraft, gmailMessageMarker, gmailSendPreparation, updateGmailDraft, writeGmail } from './gmail-write.mjs';
import { agentDraft, checkDraftVersion, draftChanges, publicDraft } from './draft-fields.mjs';

const minute = 60_000;
const iso = time => new Date(time).toISOString();
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const readEnabled = value => Boolean(value.allow_mail_read);

function required(value, label, maximum) {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    throw new ConnectorError(400, 'Invalid ' + label);
  }
  return value;
}

const hasRead = (provider, scopes) => googleScopes[provider].every(scope => scopes.includes(scope));

function credentials(response, previous, now) {
  const scopes = typeof response.scope === 'string' ? response.scope.split(/\s+/) : previous?.scopes ?? [];
  const refreshToken = response.refresh_token || previous?.refreshToken;
  if (!response.access_token || !refreshToken) {
    throw new ConnectorError(403, 'Google did not grant the required offline permissions');
  }
  return { scopes, refreshToken, accessToken: response.access_token, expiresAt: now + Number(response.expires_in || 3600) * 1000 };
}

export function createGoogleConnector({ store, google, now, recordAction, parseAttachment, drafts, eventLog }) {
  const { db } = store;
  const get = db.prepare("SELECT * FROM accounts WHERE id = ? AND provider IN ('gmail', 'google-chat')");
  const rows = db.prepare("SELECT * FROM accounts WHERE provider IN ('gmail', 'google-chat') ORDER BY connected_at, id");
  const syncRow = db.prepare('SELECT * FROM google_sync WHERE account_id = ?');
  const refreshing = new Map();
  const earliest = db.prepare(`SELECT MIN(s.next_poll) AS due FROM google_sync s JOIN accounts a ON a.id = s.account_id
    WHERE a.provider IN ('gmail', 'google-chat') AND a.status = 'connected' AND a.allow_mail_read`);
  const poller = createPoller({ name: 'Google', now, nextDue: () => earliest.get().due, run: pollDue });

  function account(id, provider) {
    const value = get.get(id);
    if (!value || (provider && value.provider !== provider)) throw new ConnectorError(404, 'Google account not found');
    return value;
  }

  function publicAccount(value) {
    const sync = syncRow.get(value.id);
    return {
      id: value.id, provider: value.provider, identityKey: hash(['google', subject(value)]), label: value.label, email: value.email, status: value.status,
      pollIntervalMinutes: value.poll_minutes,
      mailWriteGranted: value.provider === 'gmail' && hasGoogleWrite(store.decrypt(value.credential, value.id)),
      permissions: permissionsFor(value, 'ambient'),
      chatPermissions: permissionsFor(value, 'chat'),
      sources: [{ id: value.id + ':' + googleKind(value.provider), kind: googleKind(value.provider),
        status: sync.error ? 'error' : sync.last_sync === null ? 'syncing' : 'ready',
        lastSyncAt: sync.last_sync === null ? null : iso(sync.last_sync), error: sync.error }],
    };
  }

  const subject = value => value.graph_id.slice(value.provider.length + 1);
  const lookup = db.prepare('SELECT * FROM accounts WHERE graph_id = ? AND provider = ?');
  const sibling = (provider, sub) => lookup.get(provider + ':' + sub, provider);

  function startConnect(provider, id, write, anchorId, client) {
    client = consumer(client);
    if (write !== undefined && (!['draft', 'send'].includes(write) || provider !== 'gmail' || !id)) {
      throw new ConnectorError(400, 'Select a Gmail account for mail authorization');
    }
    const existing = id === undefined ? undefined : account(required(id, 'account ID', 64), provider);
    if (anchorId !== undefined && (id !== undefined || !googleServices.includes(provider))) {
      throw new ConnectorError(400, 'Select one Google service to authorize');
    }
    const anchor = anchorId === undefined ? undefined : account(required(anchorId, 'Google account ID', 64));
    if (anchor && sibling(provider, subject(anchor))) throw new ConnectorError(409, 'Google service is already linked');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const chat = existing && permissionsFor(existing, 'chat');
    const url = google.authorize(provider, { state, challenge: createHash('sha256').update(verifier).digest('base64url'),
      write: provider === 'gmail' && Boolean(write || existing && (existing.allow_gmail_draft || existing.allow_reply || chat.mailDraft || chat.mailSend)), email: (existing ?? anchor)?.email });
    db.prepare('DELETE FROM google_oauth_attempts WHERE expires_at <= ?').run(now());
    db.prepare('INSERT INTO google_oauth_attempts (state, verifier, provider, account_id, generation, write_access, expires_at, anchor_id, consumer) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      hash(state), store.encrypt(verifier, state), provider, id ?? null, existing?.generation ?? null, write === 'send' ? 2 : Number(write === 'draft'), now() + 10 * minute, anchor?.id ?? null, client);
    return url;
  }

  async function saveAuthorization(provider, response, attempt = {}) {
    const auth = credentials(response, null, now());
    const requested = provider === 'google' ? googleServices : [provider];
    const granted = requested.filter(service => hasRead(service, auth.scopes));
    if (!granted.length) throw new ConnectorError(403, 'Google did not grant the required read permissions');
    if (attempt.write_access && !hasGoogleWrite(auth)) throw new ConnectorError(403, 'Google did not grant Gmail compose permissions');
    const profile = await google.profile(auth.accessToken);
    if (profile.email_verified !== true) throw new ConnectorError(403, 'Google email is not verified');
    const sub = required(profile.sub, 'Google account ID', 1024);
    const email = required(profile.email, 'Google email', 320);
    const result = store.atomic(() => {
      if (attempt.anchor_id) {
        const anchor = get.get(attempt.anchor_id);
        if (!anchor || subject(anchor) !== sub) throw new ConnectorError(409, 'Authorize using the same Google account');
      }
      const accounts = granted.map(service => {
        const existing = sibling(service, sub);
        if (attempt.account_id && (attempt.account_id !== existing?.id || attempt.generation !== existing.generation)) {
          throw new ConnectorError(409, 'Reconnect using the same Google account');
        }
        // Keep good credentials and existing write permissions when binding services in bulk.
        if (existing?.status === 'connected' && !attempt.account_id) return publicAccount(existing);
        const id = existing?.id ?? randomUUID();
        const encrypted = store.encrypt(auth, id);
        if (existing) {
          db.prepare("UPDATE accounts SET email = ?, credential = ?, generation = generation + 1, status = 'connected', allow_reply = ?, allow_gmail_draft = ? WHERE id = ?")
            .run(email, encrypted, Number(hasGoogleWrite(auth) && (existing.allow_reply || (attempt.consumer === 'ambient' && attempt.write_access === 2))),
              Number(hasGoogleWrite(auth) && (existing.allow_gmail_draft || (attempt.consumer === 'ambient' && attempt.write_access === 1))), id);
          if (attempt.consumer === 'chat' && attempt.write_access) {
            const key = attempt.write_access === 2 ? 'mailSend' : 'mailDraft';
            setChatPermissions(db, id, { ...permissionsFor(existing, 'chat'), [key]: true });
          }
          db.prepare('UPDATE google_sync SET error = NULL, next_poll = ? WHERE account_id = ?').run(now(), id);
        } else {
          db.prepare('INSERT INTO accounts (id, provider, graph_id, email, label, credential, connected_at, poll_minutes) VALUES (?, ?, ?, ?, ?, ?, ?, 1)')
            .run(id, service, service + ':' + sub, email, email, encrypted, now());
          db.prepare('INSERT INTO google_sync (account_id, next_poll) VALUES (?, ?)').run(id, now());
        }
        return publicAccount(account(id));
      });
      return { ...accounts[0], reauthorized: Boolean(attempt.account_id) };
    });
    poller.wake();
    return result;
  }

  function finishConnect(callback, { state, code, error }) {
    required(state, 'OAuth state', 256);
    const attempt = db.prepare("DELETE FROM google_oauth_attempts WHERE state = ? AND (provider = ? OR (? = 'gmail' AND provider = 'google')) AND expires_at > ? RETURNING *")
      .get(hash(state), callback, callback, now());
    if (!attempt || error) throw new ConnectorError(400, 'Google authorization expired or was declined');
    return google.exchange(attempt.provider, required(code, 'authorization code', 8192), store.decrypt(attempt.verifier, state))
      .then(response => saveAuthorization(attempt.provider, response, attempt));
  }

  function refresh(value) {
    const key = value.id + ':' + value.generation;
    if (!refreshing.has(key)) {
      refreshing.set(key, (async () => {
        const prior = store.decrypt(value.credential, value.id);
        try {
          const fresh = credentials(await google.refresh(prior.refreshToken), prior, now());
          if (!hasRead(value.provider, fresh.scopes)) throw new ConnectorError(403, 'Google read permissions were revoked');
          db.prepare('UPDATE accounts SET credential = ? WHERE id = ? AND generation = ?')
            .run(store.encrypt(fresh, value.id), value.id, value.generation);
          return fresh;
        } catch (error) {
          if (error.code === 'invalid_grant' || error instanceof ConnectorError && error.status === 403) {
            db.prepare("UPDATE accounts SET status = 'reauthorize' WHERE id = ? AND generation = ?").run(value.id, value.generation);
            poller.wake();
          }
          throw error;
        }
      })().finally(() => refreshing.delete(key)));
    }
    return refreshing.get(key);
  }

  async function api(value, path, query, body, permission = 'read', client = 'ambient', method) {
    let auth = store.decrypt(value.credential, value.id);
    if (auth.expiresAt <= now() + minute) auth = await refresh(value);
    function send(auth) {
      const current = account(value.id);
      if (current.generation !== value.generation || current.status !== 'connected') throw new ConnectorError(409, 'Google authorization changed');
      const flags = permissionsFor(current, client);
      if ((permission === 'read' && !(flags.mailRead ?? flags.chatRead)) ||
          (permission === 'draftRead' && !(flags.mailRead || (flags.mailDraft && hasGoogleWrite(auth)))) ||
          (permission === 'draft' && (!flags.mailDraft || !hasGoogleWrite(auth))) ||
          (permission === 'send' && (!flags.mailSend || !hasGoogleWrite(auth))) ||
          (permission === 'ownerWrite' && !hasGoogleWrite(auth))) {
        throw new ConnectorError(403, 'This operation is disabled for the Google account');
      }
      if (value.provider === 'google-chat' && path.startsWith('drive/files/')) {
        if (!['drive', 'drive.readonly', 'drive.file'].some(scope => auth.scopes.includes('https://www.googleapis.com/auth/' + scope))) {
          throw new ConnectorError(403, 'Google Drive read access is unavailable for this account');
        }
        return google.api('google-drive', auth.accessToken, path.slice(6), query, body, method);
      }
      return google.api(value.provider, auth.accessToken, path, query, body, method);
    }
    try {
      return await send(auth);
    } catch (error) {
      const readOnlySearch = value.provider === 'google-chat' && path === 'spaces/-/messages:search';
      if (error.status !== 401 || (!readOnlySearch && (body !== undefined || (method && method !== 'GET')))) throw error;
      return send(await refresh(value));
    }
  }

  async function ownerDraft(accountId, draftId, action, input) {
    const value = account(accountId, 'gmail');
    const id = gmailId(draftId);
    const call = (path, query, body, method) => api(value, path, query, body, action === 'get' ? 'ownerRead' : 'ownerWrite', 'chat', method);
    const load = (inline = false) => getGmailDraft(call, id, value.email, inline);
    const show = existing => {
      const granted = hasGoogleWrite(store.decrypt(account(accountId, 'gmail').credential, accountId));
      return { draft: publicDraft(existing, accountId, { canSend: granted, canEdit: granted && existing.bodyEditable }) };
    };
    if (action === 'get') {
      const prior = await drafts.status(accountId, id, async marker => {
        const result = await call('messages', { q: 'in:sent rfc822msgid:' + marker, maxResults: 2 });
        return result.messages?.length === 1 ? result.messages[0] : undefined;
      });
      if (prior) return { draft: null, ...prior };
      return show(await load(true));
    }
    if (action === 'send') return drafts.send(accountId, id, input.requestId, input.version, async () => {
      const existing = await load();
      checkDraftVersion(input.version, existing);
      if (!existing.to.length && !existing.cc.length && !existing.bcc.length) throw new ConnectorError(422, 'Add a recipient before sending');
      return gmailSendPreparation(call, existing);
    });
    return drafts.locked(accountId, id, async () => {
      drafts.editable(accountId, id);
      const existing = await load();
      checkDraftVersion(input.version, existing);
      const { fields, add, remove } = draftChanges(input);
      if (remove.some(id => !existing.attachments.some(item => item.id === id))) throw new ConnectorError(409, 'The draft attachments changed');
      if (Object.keys(fields).length || add.length || remove.length) await updateGmailDraft(call, existing, fields, add, remove);
      return show(await load(true));
    });
  }

  function patchAccount(id, input) {
    const value = account(id);
    const label = input.label === undefined ? value.label : required(input.label, 'label', 128).trim();
    const { pollIntervalMinutes: interval = value.poll_minutes } = input;
    const { client, flags, patch } = permissionsPatch(value, input);
    if (!Number.isInteger(interval) || interval < 1 || interval > 1440) {
      throw new ConnectorError(400, 'Invalid Google connector settings');
    }
    if ((patch.mailSend === true || patch.mailDraft === true) && !hasGoogleWrite(store.decrypt(value.credential, value.id))) {
      throw new ConnectorError(409, 'Authorize Gmail compose permissions with Google');
    }
    store.atomic(() => {
      db.prepare('UPDATE accounts SET label = ?, poll_minutes = ? WHERE id = ?').run(label, interval, id);
      if (client === 'chat') setChatPermissions(db, id, flags);
      else db.prepare('UPDATE accounts SET allow_mail_read = ?, allow_reply = ?, allow_gmail_draft = ? WHERE id = ?')
        .run(Number(flags.mailRead ?? flags.chatRead), Number(flags.mailSend ?? false), Number(flags.mailDraft ?? false), id);
      if (client === 'ambient' && !readEnabled(value) && (flags.mailRead ?? flags.chatRead)) {
        // Preserve a failed source’s retry deadline even when Ambient reading was switched off.
        db.prepare('UPDATE google_sync SET next_poll = ? WHERE account_id = ? AND error IS NULL').run(now(), id);
      } else if (interval !== value.poll_minutes) {
        db.prepare(`UPDATE google_sync SET next_poll = last_sync + ? WHERE account_id = ?
          AND last_sync IS NOT NULL AND error IS NULL AND next_poll > ?`).run(interval * minute, id, now());
      }
    });
    poller.wake();
    return publicAccount(account(id));
  }

  function emit(value, kind, eventType, items) {
    for (const [data, time] of items) {
      if (!data.id || !Number.isFinite(time) || time < value.connected_at) continue;
      eventLog.append(hash([value.id, eventType, data.id]), value.id, kind, time, eventType, data);
    }
  }

  function commit(value, checkpoint, { items = [], final = false, space } = {}) {
    return eventLog.commit(() => {
      const current = get.get(value.id);
      if (!current || current.status !== 'connected' || current.generation !== value.generation || !readEnabled(current)) return false;
      const kind = googleKind(value.provider);
      emit(value, kind, kind === 'mail' ? 'mail.received' : 'chat.message.created', items);
      if (space) db.prepare('UPDATE google_chat_spaces SET synced_at = ? WHERE account_id = ? AND name = ?')
        .run(checkpoint.until, value.id, space);
      db.prepare(`UPDATE google_sync SET checkpoint = ?, next_poll = ?, last_sync = CASE WHEN ? THEN ? ELSE last_sync END, error = NULL
        WHERE account_id = ?`).run(JSON.stringify(checkpoint), final ? now() + current.poll_minutes * minute : now(),
        Number(final), now(), value.id);
      return true;
    });
  }

  function gmailId(id) {
    if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) throw new ConnectorError(400, 'Invalid Gmail message ID');
    return id;
  }

  function getMail(value, id, full = false, client = 'ambient') {
    const query = full ? { format: 'full' } : { format: 'metadata' };
    return api(value, 'messages/' + gmailId(id), query, undefined, 'read', client);
  }

  async function pollGmail(value, sync) {
    const state = sync.checkpoint ? JSON.parse(sync.checkpoint) : {};
    if (!state.historyId) {
      const profile = await api(value, 'profile');
      if (!/^\d+$/.test(profile.historyId ?? '')) throw new Error('Missing Gmail history ID');
      return commit(value, { historyId: profile.historyId, since: state.since ?? value.connected_at, backfill: true });
    }
    const until = state.until ?? now();
    const params = { maxResults: 10, pageToken: state.page };
    let result, messages;
    if (state.backfill) {
      try {
        result = await api(value, 'messages', { ...params, q: 'in:inbox after:' + Math.floor(state.since / 1000) });
      } catch (error) {
        if (error.status === 400 && state.page) return commit(value, { ...state, page: undefined });
        throw error;
      }
      messages = result.messages ?? [];
    } else {
      try {
        result = await api(value, 'history', { ...params, startHistoryId: state.historyId, labelId: 'INBOX', historyTypes: 'messageAdded' });
      } catch (error) {
        if (error.status === 404) return commit(value, { since: state.since });
        if (error.status === 400 && state.page) return commit(value, { ...state, page: undefined });
        throw error;
      }
      messages = (result.history ?? []).flatMap(item => (item.messagesAdded ?? []).map(entry => entry.message));
    }
    const items = [];
    for (const id of new Set(messages.map(item => item.id))) {
      if (poller.stopped) return;
      const item = await getMail(value, id).catch(error => {
        if (error.status !== 404) throw error;
      });
      if (item?.labelIds?.includes('INBOX')) items.push([gmailMessage(item), Number(item.internalDate)]);
    }
    const page = result.nextPageToken;
    if (page && page === state.page) throw new Error('Repeated Gmail continuation');
    const next = page ? { ...state, page, until } :
      { historyId: state.backfill ? state.historyId : result.historyId || state.historyId, since: state.backfill ? state.since : until };
    commit(value, next, { items, final: !page && !state.backfill });
  }

  async function pollChat(value, sync) {
    const state = sync.checkpoint ? JSON.parse(sync.checkpoint) : {};
    if (!state.scan) {
      const until = state.until ?? now();
      let page;
      try {
        page = await api(value, 'spaces', { pageSize: 100, pageToken: state.page });
      } catch (error) {
        if (error.status === 400 && state.page) return commit(value, { until });
        throw error;
      }
      if (page.nextPageToken && page.nextPageToken === state.page) throw new Error('Repeated spaces continuation');
      store.atomic(() => {
        const current = get.get(value.id);
        if (!current || current.generation !== value.generation || current.status !== 'connected' || !readEnabled(current)) return;
        const upsert = db.prepare(`INSERT INTO google_chat_spaces VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(account_id, name) DO UPDATE SET label = excluded.label, type = excluded.type, seen_at = excluded.seen_at`);
        for (const space of page.spaces ?? []) if (spacePattern.test(space.name)) {
          upsert.run(value.id, space.name, space.displayName?.slice(0, 256) ?? '', space.spaceType ?? '', value.connected_at, until);
        }
        db.prepare('UPDATE google_sync SET checkpoint = ?, next_poll = ? WHERE account_id = ?')
          .run(JSON.stringify({ until, page: page.nextPageToken, scan: !page.nextPageToken }), now(), value.id);
      });
      return;
    }
    const space = db.prepare(`SELECT * FROM google_chat_spaces WHERE account_id = ? AND seen_at = ? AND synced_at < ?
      ORDER BY synced_at, name LIMIT 1`).get(value.id, state.until, state.until);
    if (!space) return commit(value, {}, { final: true });
    let page;
    try {
      page = await api(value, space.name + '/messages', { pageSize: 100, pageToken: state.messagePage,
        orderBy: 'createTime ASC',
        filter: 'createTime > "' + iso(space.synced_at - 1000) + '" AND createTime < "' + iso(state.until) + '"' });
    } catch (error) {
      if (error.status === 400 && state.messagePage) return commit(value, { ...state, messagePage: undefined });
      if (![403, 404].includes(error.status) || !(error instanceof ProviderError) ||
          ['not_found', 'permission_denied'].every(code => code !== error.code.toLowerCase())) throw error;
      // A space can disappear after listing. Continue the sweep without exposing its contents.
      return commit(value, { ...state, messagePage: undefined }, { space: space.name });
    }
    if (page.nextPageToken && page.nextPageToken === state.messagePage) throw new Error('Repeated messages continuation');
    const info = { name: space.name, displayName: space.label, spaceType: space.type };
    const items = (page.messages ?? []).filter(item => messagePattern.test(item.name))
      .map(item => [chatMessage(item, info), Date.parse(item.createTime)]);
    const next = { ...state, messagePage: page.nextPageToken };
    commit(value, next, { items, space: page.nextPageToken ? undefined : space.name });
  }

  async function pollDue({ automatic }) {
    // Round-robin pages so one large account does not starve the others.
    // Automatic polling yields after each round. A standalone poll can drain a short page chain.
    const deadline = Date.now() + 3500;
    for (let round = 0; round < 8; round++) {
      let advanced = false;
      for (const { id } of rows.all()) {
        if (poller.stopped) return;
        const value = get.get(id);
        const sync = syncRow.get(id);
        if (value?.status !== 'connected' || !readEnabled(value) || !sync || sync.next_poll > now()) continue;
        advanced = true;
        try {
          if (value.provider === 'gmail') await pollGmail(value, sync);
          else await pollChat(value, sync);
        } catch (error) {
          const current = get.get(id);
          if (current?.generation !== value.generation || !readEnabled(current)) continue;
          db.prepare('UPDATE google_sync SET next_poll = ?, error = ? WHERE account_id = ?')
            .run(now() + Math.max(current.poll_minutes * minute, error.retryMs ?? 0),
              error instanceof ProviderError ? 'Google API returned ' + error.status : 'Google synchronization failed',
              id);
        }
      }
      if (automatic || !advanced || Date.now() >= deadline) return;
    }
  }

  async function runAction(value, kind, input, client) {
    if (value.status !== 'connected') throw new ConnectorError(409, 'Reconnect this Google account');
    const call = (path, query, body, permission, method) => api(value, path, query, body, permission, client, method);
    if (googleKind(value.provider) !== kind) throw new ConnectorError(400, 'Invalid Google source');
    if (kind === 'chat') return readGoogleChat(call, value, client, input, parseAttachment);
    if (mailReadActions.has(input.action)) {
      return createMailReader({ provider: 'gmail', ...gmailMailReader(call, value.email), parseAttachment })(input, client, value);
    }
    if (input.action === 'read_mail_draft') {
      const read = (path, query) => call(path, query, undefined, 'draftRead');
      const draft = await getGmailDraft(read, gmailId(input.resourceId), value.email);
      const flags = permissionsFor(value, client);
      return agentDraft(draft, value.id, { canEdit: flags.mailDraft && draft.bodyEditable, canSend: flags.mailSend }, input.input?.body_offset);
    }
    if (input.action === 'read_mail') return gmailMessage(await getMail(value, input.resourceId, true, client), true);
    const { action } = input;
    const legacy = action === 'reply_mail' || action === 'draft_reply';
    if (!legacy && !mailWriteActions.has(action)) throw new ConnectorError(403, 'Unsupported Gmail action');
    const send = ['reply_mail', 'send_mail', 'send_mail_draft'].includes(action);
    const flags = permissionsFor(value, client);
    // Sending means the same for every consumer: new mail, replies, forwards, and an existing draft.
    if (send ? !flags.mailSend : !flags.mailDraft) {
      throw new ConnectorError(403, 'This operation is disabled for Gmail');
    }
    const mode = legacy ? (send ? 'send_mail' : 'create_mail_draft') : action;
    const fields = readMailWrite(mode, legacy ? { mode: 'reply', text: input.input?.text } : input.input);
    const resourceId = fields.mode === 'new' ? undefined : gmailId(input.resourceId);
    // The automatic reply or forward of a saved task can only address the mail that triggered it, sent or saved as a
    // draft. A new message, and a run that no event started, keep their own target.
    const restates = restatesEventMessage(action, fields.mode);
    if (restates && (action === 'reply_mail' || input.eventId != null) && !eventTargetsMessage(db, value.id,
      required(input.eventId, action === 'reply_mail' ? 'event ID' : 'eventId', 256), resourceId)) {
      throw new ConnectorError(403, 'Automatic replies and forwards must target the triggering email');
    }
    const requestId = required(input.requestId, 'request ID', 256);
    const fingerprint = legacy ? hash([value.id, action, resourceId, fields.text, ...(client === 'chat' ? [client] : [])])
      : hash([value.id, action, client, resourceId, fields, ...(input.input?.version === undefined ? [] : [input.input.version])]);
    return recordAction(value, requestId, fingerprint, () => {
      const authorizedCall = (path, query, body, method) => call(path, query, body, send ? 'send' : 'draft', method);
      const write = () => writeGmail({ action: mode, resourceId, fields, ownAddress: value.email, call: authorizedCall });
      if (mode === 'send_mail_draft') return drafts.send(value.id, resourceId, requestId, undefined, async () => {
        const current = await getGmailDraft(authorizedCall, resourceId, value.email);
        return { marker: gmailMessageMarker(current.parsed.messageId), threadId: current.threadId, invoke: write };
      });
      if (mode === 'update_mail_draft') return drafts.locked(value.id, resourceId, async () => {
        drafts.editable(value.id, resourceId);
        if (input.input.version === undefined) return write();
        const existing = await getGmailDraft(authorizedCall, resourceId, value.email);
        checkDraftVersion(input.input.version, existing);
        return updateGmailDraft(authorizedCall, existing, fields);
      });
      return write();
    });
  }

  function sources(client) {
    return rows.all().map(value => {
      const kind = googleKind(value.provider);
      const connected = value.status === 'connected';
      const flags = permissionsFor(value, client);
      const compose = kind === 'mail' && connected && hasGoogleWrite(store.decrypt(value.credential, value.id));
      return { id: value.id + ':' + kind, kind, provider: value.provider, accountId: value.id, accountLabel: value.label,
        label: value.label + (kind === 'mail' ? ' · Gmail' : ' · Google Chat'), email: value.email, status: value.status,
        readEnabled: connected && (flags.mailRead ?? flags.chatRead), draftEnabled: compose && flags.mailDraft, allowAutoReply: compose && flags.mailSend };
    });
  }

  return { account, publicAccount, listAccounts: () => rows.all().map(publicAccount), startConnect, finishConnect, saveAuthorization,
    patchAccount, poller, poll: poller.poll, runAction, sources, ownerDraft };
}
