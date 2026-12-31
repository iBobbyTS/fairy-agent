import { createHash, randomUUID } from 'node:crypto';
import { HttpError, id, text } from './interop.mjs';
import { handoffRequest, exchangeHandoff } from '../../chat/packages/runtime/handoff.mjs';
import { artifactTimeout, attachmentCards, resolveAttachments } from './attachments.mjs';
import { createAmbientSearch } from './ambient-search.mjs';
import { normalizeSchedule, occurrences } from './schedule.mjs';
import { ambientSchedules, scheduleCard } from './schedule-management.mjs';
import { scheduleResult } from '../../chat/packages/runtime/schedule-tools.mjs';
import { dreamQueue } from './store.mjs';
import { presets } from './presets.mjs';
import { topicRequest } from '../../chat/packages/runtime/memory.mjs';
import { createDreamOutbox, createMemoryPreferences, createMemoryUpdater, dreamContext } from './dream.mjs';
import { deadline, eventSubscription } from './deadlines.mjs';
import { classificationContext } from './classification-context.mjs';

const iso = value => new Date(value).toISOString();
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const conversationTurn = run => !run.phase && ['message', 'delegation_result'].includes(run.kind);
const notificationKey = run => hash('notification', run.id, run.phase ?? run.kind);
// A conversation turn ends with a private acknowledgment once its reply went out through the message tool.
const acknowledgment = /^(done|ok(?:ay)?|complete(?:d)?|finished?)[.!。]?$/i;
const completionOnly = result => !result?.trim() || acknowledgment.test(result.trim());
const missingReply = 'The Assistant finished without sending a reply. Ask again if you still need one.'
// One run can show this many opened artifacts; further opens still reach the model without a card message.
const cardLimit = 12;

const chatSpace = /^spaces\/[\w-]{1,240}$/;
const chatTypes = { direct: 'DIRECT_MESSAGE', group: 'GROUP_CHAT', channel: 'SPACE' };
const mailActions = new Set(['list_recent_mail', 'search_mail', 'read_mails', 'read_mail_thread', 'read_mail_attachment',
  'read_mail_draft', 'create_mail_draft', 'update_mail_draft', 'send_mail', 'send_mail_draft']);
const chatActions = new Set(['list_conversations', 'list_chat_messages', 'search_chat_messages', 'read_chat_messages',
  'read_chat_thread', 'read_chat_attachment']);

function matchesConnectorRule(rule, event) {
  if (rule.sourceId !== event.sourceId) return false;
  const scope = rule.chatScope;
  if (event.eventType !== 'chat.message.created') return scope === undefined;
  const { messageId, conversationId, spaceType } = event.data ?? {};
  if (!scope || typeof conversationId !== 'string' || !chatSpace.test(conversationId) ||
      typeof messageId !== 'string' || messageId !== event.resourceId || !messageId.startsWith(conversationId + '/messages/')) return false;
  if (scope.mode === 'all') return true;
  if (scope.mode === 'selected') return Array.isArray(scope.conversationIds) && scope.conversationIds.includes(conversationId);
  return Object.hasOwn(chatTypes, scope.mode) && spaceType === chatTypes[scope.mode];
}

function openCard(value) {
  if (!value || typeof value !== 'object') return undefined;
  if (value.kind === 'document' && typeof value.id === 'string' && value.id) {
    return { kind: 'document', id: value.id, revisionId: value.revisionId, title: value.title, open: true };
  }
  if (value.kind === 'file') {
    const fileId = value.revisionId;
    return typeof fileId === 'string' && fileId
      ? { kind: 'file', id: fileId, revisionId: value.revisionId, title: value.title, open: true } : undefined;
  }
  if (value.kind === 'email_draft' && typeof value.accountId === 'string' && value.accountId &&
      typeof value.draftId === 'string' && value.draftId) {
    return { kind: 'email_draft', accountId: value.accountId, draftId: value.draftId, title: value.title, open: true };
  }
  return undefined;
}

function searchType(fields) {
  const { search_type = 'exact_text' } = fields ?? {};
  if (Object.hasOwn(fields ?? {}, 'exact') || !['exact_text', 'semantic'].includes(search_type)) {
    throw new HttpError(400, 'Choose exact_text or semantic search.');
  }
  return search_type;
}

function confirmSearchType(expected, result) {
  if (result?.search_type === expected) return;
  throw new HttpError(502, expected === 'semantic'
    ? 'The Chat service does not support semantic search or returned another search type. Use exact_text or update Chat.'
    : 'The Chat service returned a different search type than requested.');
}

const onlyFields = (value, keys) => Object.keys(value).every(key => keys.includes(key));

// A default applies only to a new rule. Never infer a missing persisted target from the owner.
function storedTarget({ target }) {
  if (target?.module === 'ambient' && onlyFields(target, ['module', 'assistantId'])) {
    if (target.assistantId !== undefined) id(target.assistantId, 'Ambient assistant');
    return target;
  }
  if (target?.module === 'chat') {
    if (target.threadId && onlyFields(target, ['module', 'threadId'])) {
      id(target.threadId, 'Chat');
      return target;
    }
    const chat = target.newChat;
    if (onlyFields(target, ['module', 'newChat']) && chat && onlyFields(chat, ['title', 'organization', 'collectionId']) &&
        ['none', 'group', 'project'].includes(chat.organization)) {
      text(chat.title, 'chat title', 120);
      if (chat.organization !== 'none') id(chat.collectionId, chat.organization);
      return target;
    }
  }
  throw new HttpError(409, 'This scheduled task has an invalid target.');
}

export function scheduleTarget(input) {
  if (input === undefined) return { module: 'ambient' };
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'Choose where the task runs: an Ambient assistant or Chat.');
  }
  const allowed = input.module === 'ambient' ? ['module', 'assistant_id']
    : input.thread_id !== undefined ? ['module', 'thread_id'] : ['module', 'title', 'organization', 'collection_id'];
  if (!onlyFields(input, allowed)) {
    throw new HttpError(400, 'Invalid scheduled task target fields.');
  }
  if (input.module === 'ambient') {
    return { module: 'ambient', ...(input.assistant_id !== undefined && { assistantId: id(input.assistant_id, 'Ambient assistant') }) };
  }
  if (input.module !== 'chat') throw new HttpError(400, 'Choose an Ambient assistant or Chat as the target.');
  // An existing chat is named by its ID. Otherwise every run starts a new chat with a fixed title and filing.
  if (input.thread_id !== undefined) return { module: 'chat', threadId: id(input.thread_id, 'Chat') };
  const organization = input.organization;
  if (!['none', 'group', 'project'].includes(organization)) {
    throw new HttpError(400, 'File each new chat in a group, a project, or none.');
  }
  const newChat = { title: text(input.title, 'chat title', 120), organization };
  if (organization !== 'none') newChat.collectionId = id(input.collection_id, organization);
  return { module: 'chat', newChat };
}

// A scheduled task of Chat that names an Assistant. The source stays on the message and on the run.
export function scheduledSource(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || value.module !== 'chat' || value.kind !== 'schedule') {
    throw new HttpError(400, 'Choose the scheduled task that sent this message.');
  }
  return { module: 'chat', kind: 'schedule', taskId: id(value.taskId, 'scheduled task'),
    taskName: text(value.taskName, 'task name', 120) };
}

export function newRule(body, knownSources, previous, now) {
  const type = body.type ?? previous?.type;
  if (previous && previous.type !== type) throw new HttpError(400, 'Trigger type cannot be changed.');
  const input = { ...previous, ...body };
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new HttpError(400, 'Invalid enabled state.');
  const common = { id: previous?.id ?? randomUUID(), type, enabled: input.enabled ?? true,
    createdAt: previous?.createdAt ?? iso(now), updatedAt: iso(now) };
  if (input.name !== undefined && input.name !== '') common.name = text(input.name, 'trigger name', 120);
  if (type === 'connector') {
    const sourceId = id(input.sourceId, 'source');
    const source = knownSources.find(item => item.id === sourceId);
    if (!(previous?.sourceId === sourceId && !common.enabled) && !source) throw new HttpError(404, 'connector source not found.');
    const rawScope = body.chatScope === undefined && previous?.sourceId === sourceId ? previous.chatScope : body.chatScope;
    let chatScope;
    if (source?.kind === 'chat' && rawScope === undefined) throw new HttpError(400, 'Choose a chat trigger scope.');
    if (rawScope !== undefined) {
      if ((source?.kind !== 'chat' && !(previous?.sourceId === sourceId && previous.chatScope && body.chatScope === undefined)) ||
          !['all', 'direct', 'group', 'channel', 'selected'].includes(rawScope?.mode)) {
        throw new HttpError(400, 'Invalid chat trigger scope.');
      }
      chatScope = { mode: rawScope.mode };
      if (rawScope.mode === 'selected') {
        const ids = rawScope.conversationIds;
        if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(value => typeof value !== 'string' || !chatSpace.test(value))) {
          throw new HttpError(400, 'Select between 1 and 100 conversations.');
        }
        chatScope.conversationIds = [...new Set(ids)].sort();
        if (rawScope.conversationNames && typeof rawScope.conversationNames === 'object') {
          const entries = chatScope.conversationIds.flatMap(id => {
            const name = rawScope.conversationNames[id];
            return typeof name === 'string' && name.trim() ? [[id, name.trim().slice(0, 128)]] : [];
          });
          if (entries.length) chatScope.conversationNames = Object.fromEntries(entries);
        }
      }
    }
    const effectiveAt = !previous || previous.sourceId !== sourceId || (!previous.enabled && common.enabled) ||
        previous.chatScope?.mode !== chatScope?.mode ||
        JSON.stringify(previous.chatScope?.conversationIds) !== JSON.stringify(chatScope?.conversationIds) ? iso(now) : previous.effectiveAt;
    const result = { ...common, sourceId, effectiveAt, ...(chatScope && { chatScope }),
      mustWhen: text(input.mustWhen ?? '', 'must condition', 4000, true),
      mustTask: text(input.mustTask ?? '', 'must task', 8000, true),
      askWhen: text(input.askWhen ?? '', 'ask condition', 4000, true),
      askTask: text(input.askTask ?? '', 'ask task', 8000, true),
      ignoreWhen: text(input.ignoreWhen ?? '', 'ignore condition', 4000, true),
    };
    if (result.mustWhen && !result.mustTask) {
      throw new HttpError(400, 'A must condition needs its matching task.');
    }
    return result;
  }
  if (type !== 'schedule') throw new HttpError(400, 'Invalid trigger type.');
  let schedule;
  try { schedule = normalizeSchedule(input.schedule); }
  catch (error) { throw new HttpError(400, error.message); }
  const unchanged = previous?.enabled && JSON.stringify(schedule) === JSON.stringify(previous.schedule);
  const next = !common.enabled ? undefined : unchanged ? previous.nextRunAt && Date.parse(previous.nextRunAt) : occurrences(schedule, now)[0];
  if (common.enabled && !unchanged && !next) throw new HttpError(400, 'Choose a time in the future.');
  const target = previous && body.target === undefined ? storedTarget(previous) : scheduleTarget(body.target);
  return { ...common, schedule, target, task: text(input.task, 'task'), nextRunAt: next ? iso(next) : null };
}

export function createAmbient({ store, driver, connector, peers, dream, attachments, chatInput, now = Date.now, logger = console }) {
  const active = new Map();
  // Not persisted: a queued message recovered at startup cannot confer preference access.
  const interactiveMessages = new Set();
  const outgoing = new Set();
  const evidence = createDreamOutbox({ client: dream, store, now, logger });
  const children = new Map();
  // The classifier has no access to the main Assistant session. Its I/O must not block a user turn.
  const classifying = new Map();
  const decisions = new Map();
  const working = () => [...active.values(), ...children.values(), ...classifying.values()];
  const arm = deadline(now, processDue, logger);
  const subscribe = eventSubscription(syncEvents, logger);
  let started = false;
  let closed = false;

  function models() {
    return driver.models?.() ?? { models: [], defaultModel: null };
  }
  function preferences(value, previous = {}) {
    const preset = value.preset === undefined ? previous.preset ?? 'personal' : value.preset;
    if (typeof preset !== 'string' || !Object.hasOwn(presets, preset)) throw new HttpError(400, 'Unknown assistant preset.');
    const result = { preset };
    let catalog;
    for (const field of ['mainModelId', 'classifierModelId']) {
      const selected = value[field] === undefined ? previous[field] ?? null : value[field];
      if (selected === null || selected === previous[field]) {
        result[field] = selected;
        continue;
      }
      catalog ??= models();
      if (!catalog.models.some(m => m.id === selected)) {
        throw new HttpError(400, 'Choose a model available to Ambient.');
      }
      result[field] = selected;
    }
    for (const [field, min, max] of [['emailThreadCount', 1, 10], ['emailCharacterLimit', 1, 40_000], ['chatHistoryCount', 0, 30]]) {
      const count = value[field] === undefined ? previous[field] ?? max : value[field];
      if (!Number.isInteger(count) || count < min || count > max) throw new HttpError(400, 'Invalid ' + field + '.');
      result[field] = count;
    }
    return result;
  }

  function assistant(assistantId) {
    const record = store.get('assistant', assistantId);
    if (!record) throw new HttpError(404, 'Assistant not found.');
    return record;
  }
  const listAssistants = () => store.all('assistant').map(item => ({
    ...item, lastMessageAt: store.list('message', item.id, 1)[0]?.createdAt ?? null,
  }));
  // The conversations of the user with every Assistant, for the model that searches its own history.
  const messageSearch = createAmbientSearch({ assistants: () => store.all('assistant'),
    messages: owner => store.list('message', owner, 1_000_000).reverse() });
  function assertAvailable(owner) {
    if (working().some(({ run }) => run.assistantId === owner || run.ruleOwnerId === owner)) {
      throw new HttpError(409, 'Wait for the current Assistant run to finish.');
    }
  }
  function rule(owner, ruleId) {
    assistant(owner);
    const item = store.get('rule', ruleId);
    if (!item || item.assistantId !== owner) throw new HttpError(404, 'Trigger not found.');
    if (item.type === 'schedule') storedTarget(item);
    return item;
  }
  function putMessage(owner, role, value, extra = {}, messageId = randomUUID()) {
    return store.put('message', { id: messageId, role, text: value, createdAt: iso(now()), ...extra }, owner);
  }
  function putRun(value) {
    // A cross-Assistant run belongs in the creator’s rule history, but executes and posts as its target.
    return store.put('run', value, value.ruleOwnerId ?? value.assistantId);
  }
  function runRecord(assistantId, kind, extra = {}, runId = randomUUID()) {
    return { id: runId, assistantId, kind, status: 'queued', createdAt: iso(now()), ...extra };
  }
  function runState(run, status, extra = {}) {
    if (!store.get('run', run.id)) return;
    return putRun({ ...run, status, ...(status === 'running' ? { startedAt: iso(now()) }
      : ['completed', 'failed', 'skipped', 'cancelled'].includes(status) ? { finishedAt: iso(now()) } : {}), ...extra });
  }
  function hasPending(ruleId) {
    // A Chat handoff can still be queued or tracking after its run row was settled; wait for both.
    return ['queued', 'running'].some(state => store.byStatus('run', state).some(run => run.ruleId === ruleId)) ||
      ['queued', 'tracking'].some(state => store.byStatus('outbox', state).some(entry => entry.schedule === ruleId));
  }
  function listSources(signal) {
    return connector('/internal/v1/sources', undefined, signal).then(({ sources }) => {
      if (!Array.isArray(sources) || sources.some(item => typeof item?.readEnabled !== 'boolean' ||
          !(item.kind === 'chat' && item.provider === 'google-chat' || item.kind === 'calendar' && item.provider === 'outlook' ||
            item.kind === 'mail' && ['gmail', 'outlook'].includes(item.provider)))) {
        throw new HttpError(502, 'Invalid connector sources.');
      }
      return sources;
    });
  }
  async function saveRule(owner, value, previous) {
    const pausing = previous?.type === 'connector' && (value.enabled ?? previous.enabled) === false &&
      (value.sourceId ?? previous.sourceId) === previous.sourceId && value.chatScope === undefined;
    const sources = !pausing && (value.type ?? previous?.type) === 'connector' ? (await listSources()).filter(source => source.readEnabled === true) : [];
    // Re-read after fetching connector state so PATCH cannot recreate a removed rule.
    assistant(owner);
    if (previous) previous = rule(owner, previous.id);
    const next = { ...newRule(value, sources, previous, now()), assistantId: owner };
    if (next.type === 'schedule' && next.target.assistantId && (value.target !== undefined || next.enabled)) {
      assistant(next.target.assistantId);
    }
    if (next.type === 'connector' && store.list('rule', owner, 1000).some(item => item.id !== next.id && item.sourceId === next.sourceId)) {
      throw new HttpError(409, 'This connector source is already used by this Assistant.');
    }
    return persistRule(next, owner);
  }
  // An attached artifact is read when the message is sent. Reading it comes first, so a document that cannot be
  // read fails the request and nothing is stored.
  function enqueueUser(owner, data) {
    if (data.artifacts === undefined) return enqueueMessage(owner, data, []);
    return resolveAttachments(peers.chat, data.artifacts, undefined, { attachments, chatInput })
      .then(resolved => enqueueMessage(owner, data, resolved));
  }
  function enqueueMessage(owner, data, resolved) {
    assistant(owner);
    const value = text(data.text, 'message', 8000, resolved.length > 0);
    if (data.replyTo !== undefined) id(data.replyTo, 'question');
    const origin = scheduledSource(data.source);
    // Only the main Assistant asks questions. An answer is ordinary input, not a new classification.
    const history = store.list('message', owner);
    const asked = data.replyTo === undefined ? undefined : history.find(item => item.id === data.replyTo);
    if (data.replyTo !== undefined && asked?.kind !== 'question') throw new HttpError(409, 'This question is no longer available.');
    if (asked && history.some(item => item.role === 'user' && item.replyTo === asked.id)) {
      throw new HttpError(409, 'This question has already been answered.');
    }
    // The conversation shows the artifacts; their content travels with the run that answers the message.
    const cards = attachmentCards(resolved);
    const content = resolved.length ? { text: value, attachments: resolved } : value;
    const note = asked ? 'This is the answer of the user to your question '
      + JSON.stringify(asked.text) + '. Use it now and do not ask the same question again.' : undefined;
    const inserted = note ? { ...(resolved.length ? content : { text: value }), note } : content;
    // Keep scheduled and interactive messages in separate turns so neither inherits the other's permissions.
    const running = !origin && active.get(owner);
    let interactive;
    const message = store.atomic(() => {
      const sent = putMessage(owner, 'user', value, {
        ...(asked ? { replyTo: asked.id } : {}), ...(cards.length ? { artifacts: cards } : {}),
        ...(origin ? { source: origin } : {}),
      });
      if (running && running.run.source?.kind !== 'schedule' &&
          (conversationTurn(running.run) || asked?.runId === running.run.id) && running.steer?.(inserted) === true) {
        // A steered message has no run of its own. Correlate it with the same final result by threadId.
        evidence?.record(running.run, value, '', { eventId: sent.id });
      } else {
        if (dream && !origin && value) interactive = sent.id;
        putRun(runRecord(owner, 'message', { messageId: sent.id, instruction: value,
          ...(resolved.length ? { attachments: resolved } : {}), ...(origin ? { source: origin } : {}) }));
      }
      return sent;
    });
    if (interactive) interactiveMessages.add(interactive);
    kick();
    return message;
  }
  // A rule that runs in Chat hands each occurrence to Chat and keeps the receipt as its run.
  function sendToChat(saved, scheduledAt, extra = {}) {
    assistant(saved.assistantId);
    const target = { module: 'chat', mode: 'request', scheduled: true, name: saved.name,
      ...(saved.target.threadId ? { threadId: saved.target.threadId } : { newChat: saved.target.newChat }) };
    const runId = randomUUID();
    const requestId = hash('handoff', runId);
    const run = putRun({ ...runRecord(saved.assistantId, 'schedule', { ruleId: saved.id, instruction: saved.task,
      scheduledAt, delivery: 'chat', requestId }, runId), status: 'running', startedAt: iso(now()), ...extra });
    store.put('outbox', { id: requestId, status: 'queued', assistantId: saved.assistantId, schedule: saved.id,
      body: { requestId, target, source: { module: 'ambient', assistantId: saved.assistantId, runId }, instruction: saved.task, replyMode: 'status' },
      attempts: 0, next: 0, href: '/#ambient/' + encodeURIComponent(saved.assistantId) }, runId);
    return run;
  }
  function scheduledRun(saved, scheduledAt) {
    const executor = saved.target.assistantId ?? saved.assistantId;
    return runRecord(executor, 'schedule', { ruleOwnerId: saved.assistantId, ruleId: saved.id,
      instruction: saved.task, scheduledAt });
  }
  function manualRun(owner, ruleId) {
    const saved = rule(owner, ruleId);
    if (saved.type !== 'schedule') throw new HttpError(400, 'Only a scheduled trigger can run now.');
    if (hasPending(ruleId)) throw new HttpError(409, 'This trigger already has a pending run.');
    if (saved.target.module === 'chat') {
      const run = store.atomic(() => sendToChat(saved, iso(now()), { manual: true }));
      armNext();
      return run;
    }
    const record = scheduledRun(saved, iso(now()));
    assistant(record.assistantId);
    const run = putRun({ ...record, manual: true });
    kick();
    return run;
  }
  function schedule(ruleId) {
    const saved = store.get('rule', id(ruleId, 'scheduled task'));
    if (!saved || saved.type !== 'schedule') throw new HttpError(404, 'Scheduled task not found.');
    storedTarget(saved);
    return saved;
  }
  // Every scheduled task removal goes through this owning Assistant lookup and pending-run/delivery guard.
  // Connector triggers keep their existing semantics: removing one leaves any pending run to notice the absent rule.
  function removeTrigger(owner, ruleId) {
    const saved = rule(owner, ruleId);
    if (saved.type === 'schedule' && hasPending(saved.id)) {
      throw new HttpError(409, 'Wait for the current run of this task to finish.');
    }
    store.remove('rule', saved.id);
    armNext();
    return saved;
  }
  function scheduleView(saved) {
    const { id, name, task, schedule: cadence, nextRunAt, enabled } = saved;
    return { id, name: name ?? '', task, schedule: cadence, target: storedTarget(saved),
      nextRunAt, enabled, ...(saved.lastRunAt ? { lastRunAt: saved.lastRunAt } : {}) };
  }
  // A scheduled task saved from a conversation takes effect at once. A task made in Assistant settings has
  // no name, so an edit keeps an empty name: only a new task from a conversation has to be named.
  function saveSchedule(creator, value, previous, speaker = creator) {
    const target = value.target === undefined && !previous ? { module: 'ambient', assistant_id: creator } : value.target;
    // A change of execution target never moves the trigger or its history.
    const owner = previous?.assistantId ?? creator;
    assistant(owner);
    const rule = newRule({ ...value, type: 'schedule', target }, [], previous, now());
    if (!previous && !rule.name) throw new HttpError(400, 'Enter a name for the scheduled task.');
    // A target that names no Assistant is the one that is speaking, for a new task or a target that changed. A
    // target the edit left alone keeps meaning the Assistant that owns the task.
    if (rule.target.module === 'ambient' && !rule.target.assistantId && (value.target !== undefined || !previous)) {
      rule.target = { module: 'ambient', assistantId: previous ? assistant(speaker).id : owner };
    }
    if (rule.target.assistantId) assistant(rule.target.assistantId);
    return persistRule({ ...rule, assistantId: owner }, owner);
  }
  function persistRule(saved, owner) {
    if (saved.type === 'schedule' && !store.get('rule', saved.id)) {
      // Retried creates within the same owner reuse the unclaimed task, not another Assistant's task.
      const duplicate = store.all('rule').find(item => item.type === 'schedule' && item.assistantId === owner &&
        item.enabled === saved.enabled && item.name === saved.name && item.task === saved.task &&
        JSON.stringify(item.schedule) === JSON.stringify(saved.schedule) && JSON.stringify(item.target) === JSON.stringify(saved.target) &&
        !store.ruleRuns(owner, item.id, 1).length);
      if (duplicate) return duplicate;
    }
    store.put('rule', saved, owner);
    armNext();
    return saved;
  }
  const scheduleManagement = ambientSchedules({ store, peers, now, saveSchedule, schedule, storedTarget, removeTrigger });
  function enqueueDueSchedules(currentTime) {
    for (const saved of store.all('rule')) {
      if (saved.type !== 'schedule' || !saved.enabled || !saved.nextRunAt || Date.parse(saved.nextRunAt) > currentTime) continue;
      storedTarget(saved);
      const next = occurrences(saved.schedule, currentTime)[0];
      store.atomic(() => {
        if (!store.get('rule', saved.id)) return;
        // An occurrence that is still running or waiting in Chat makes the next one skip, as an overlap does here.
        const run = scheduledRun(saved, saved.nextRunAt);
        if (hasPending(saved.id)) putRun({ ...run, status: 'skipped', finishedAt: iso(currentTime), result: 'The previous run is still pending.' });
        else if (saved.target.module === 'chat') sendToChat(saved, saved.nextRunAt);
        else if (!store.get('assistant', run.assistantId)) putRun({ ...run, status: 'failed', finishedAt: iso(currentTime), error: 'Assistant not found.' });
        else putRun(run);
        store.put('rule', { ...saved, nextRunAt: next ? iso(next) : null }, saved.assistantId);
      });
    }
  }
  async function syncEvents(signal) {
    const cursor = store.get('config', 'connector-cursor')?.cursor ?? 0;
    const path = '/internal/v1/events?after=' + encodeURIComponent(cursor) + (signal ? '&wait=25' : '');
    const result = await connector(path, undefined, signal);
    if (closed || signal?.aborted) return false;
    if (!Array.isArray(result.events)) throw new Error('Invalid connector event response');
    const rules = store.all('rule').filter(item => item.type === 'connector' && item.enabled);
    const numericCursor = Number(cursor);
    store.atomic(() => {
      let watermark = numericCursor;
      for (const event of result.events) {
        const offset = Number(event.cursor);
        if (!Number.isSafeInteger(offset) || offset <= numericCursor || typeof event.id !== 'string') continue;
        const when = Date.parse(event.occurredAt);
        watermark = Math.max(watermark, offset);
        if (!Number.isFinite(when)) continue;
        for (const saved of rules) {
          if (!matchesConnectorRule(saved, event) || when <= Date.parse(saved.effectiveAt)) continue;
          const runId = hash('connector', saved.id, event.id);
          if (!store.get('run', runId)) putRun(runRecord(saved.assistantId, 'connector',
            { ruleId: saved.id, event, conditions: saved }, runId));
        }
      }
      const claimed = Number(result.cursor);
      if (Number.isSafeInteger(claimed) && claimed >= watermark) watermark = claimed;
      store.put('config', { id: 'connector-cursor', cursor: watermark });
    });
    kick();
    return store.get('config', 'connector-cursor').cursor > cursor;
  }

  function delegated(owner, value) {
    const requestId = id(value.requestId, 'request ID');
    if (value.source?.module !== 'chat' || value.target?.module !== 'ambient') throw new HttpError(400, 'Invalid delegation origin or target.');
    if (value.replyMode !== undefined && !['none', 'status'].includes(value.replyMode)) throw new HttpError(400, 'Invalid reply mode.');
    id(value.source.threadId, 'source thread');
    if (value.source.branchId !== undefined) id(value.source.branchId, 'source branch');
    const instruction = text(value.instruction, 'instruction');
    const receiptKey = hash(owner, value.source.threadId, value.source.branchId ?? '', instruction, value.replyMode ?? 'none');
    const prior = store.get('receipt', requestId);
    if (prior) {
      if (prior.key !== receiptKey) throw new HttpError(409, 'This request ID is already in use.');
      return receipt(requestId);
    }
    assistant(owner);
    const { threadId, branchId } = value.source;
    const run = runRecord(owner, 'delegation', { instruction, source: { module: 'chat', threadId, branchId }, requestId });
    store.atomic(() => {
      putRun(run);
      store.put('receipt', { id: requestId, key: receiptKey, runId: run.id,
        assistantId: owner, href: '/#ambient/' + encodeURIComponent(owner) });
    });
    kick();
    return receipt(requestId);
  }
  function receipt(requestId) {
    const metadata = store.get('receipt', requestId);
    if (!metadata) throw new HttpError(404, 'Delegation not found.');
    const run = store.get('run', metadata.runId);
    const state = (run?.status === 'skipped' ? 'completed' : run?.status) ?? 'cancelled';
    return { requestId, runId: metadata.runId, state, href: metadata.href, ...(run?.error ? { error: run.error } : {}) };
  }

  async function delegate(run, trustedTask, args, callId, signal) {
    signal?.throwIfAborted();
    const module = args.module;
    if (!['chat', 'code'].includes(module)) throw new HttpError(400, 'Choose Chat or Code.');
    if (run.source?.module === module) throw new HttpError(403, 'This request already originated in ' + module + '.');
    if (module === 'code' && !peers?.code) throw new HttpError(503, 'Code delegation is not configured.');
    const target = { module };
    const instruction = text(args.instruction, 'delegated task');
    if (module === 'chat') {
      target.mode = 'request';
      if (['schedule', 'connector'].includes(run.originKind ?? run.kind)) target.scheduled = true;
      if (args.thread_id) target.threadId = id(args.thread_id, 'Chat thread');
      if (args.branch_id && !args.thread_id) throw new HttpError(400, 'A branch requires a Chat thread.');
      if (args.branch_id) target.branchId = id(args.branch_id, 'Chat branch');
    } else {
      target.deviceId = id(args.device_id, 'Code device');
      target.workspaceId = id(args.workspace_id, 'Code workspace');
      if (args.session_id) target.sessionId = id(args.session_id, 'Code session');
    }
    const entryId = hash('handoff', run.id, callId ?? JSON.stringify({ target, instruction }));
    const source = { module: 'ambient', assistantId: run.assistantId, runId: run.id };
    const stored = store.atomic(() => {
      const prior = store.get('outbox', entryId);
      if (prior) {
        if (prior.body.instruction !== instruction || JSON.stringify(prior.body.target) !== JSON.stringify(target)) {
          throw new HttpError(409, 'This call already delegated another task.');
        }
        return prior;
      }
      const body = handoffRequest(source, target, entryId, instruction);
      const entry = store.put('outbox', { id: entryId, status: 'queued', assistantId: run.assistantId,
        body, trustedTask, attempts: 0, next: now() }, run.id);
      putMessage(run.assistantId, 'assistant', '', { runId: run.id, delegation: deliveryView(entry) }, hash('handoff-card', entryId));
      return entry;
    });
    // Enqueue independently: a slow device cannot block other work or force the model to retry.
    void deliver(stored);
    return deliveryView(stored);
  }

  async function deliver(entry) {
    if (closed || outgoing.has(entry.id) || !['queued', 'tracking'].includes(entry.status) || entry.next > now()) return;
    outgoing.add(entry.id);
    let next = entry;
    try {
      const target = entry.body.target;
      let receipt = await exchangeHandoff(entry.body, entry.status === 'tracking', peers[target.module]);
      const mode = entry.body.replyMode;
      const href = receipt.href ?? entry.receipt?.href;
      if (receipt.state === 'completed') {
        const missing = mode === 'resume' && !receipt.finalAnswer?.trim() ? 'Code did not return a final answer.'
          : mode === 'summary' && (!receipt.summary?.trim() || !href) ? 'Chat did not return an answer summary and link.' : undefined;
        if (missing) receipt = { requestId: entry.id, state: 'failed', error: missing };
      }
      const status = ['failed', 'cancelled'].includes(receipt.state) ? receipt.state
        : mode === 'none' ? 'delivered' : receipt.state === 'completed' ? 'completed' : 'tracking';
      next = { ...entry, status, receipt: { ...receipt, href }, next: now() + 10_000 };
    } catch (error) {
      const attempts = entry.attempts + 1;
      const fail = [400, 401, 403, 404, 409, 422].includes(error.status);
      next = { ...entry, attempts, status: fail ? 'failed' : entry.status, next: now() + Math.min(300_000, 1000 * 2 ** Math.min(attempts, 10)),
        ...(fail ? { receipt: { state: 'failed', error: error.message } } : {}) };
    } finally {
      outgoing.delete(entry.id);
    }
    if (closed) return;
    const resume = store.atomic(() => {
      if (!store.get('outbox', entry.id)) return;
      store.put('outbox', next, entry.body.source.runId);
      return settleDelivery(next);
    });
    if (resume) kick();
    armNext();
  }
  function settleDelivery(entry) {
    const { id, body, status, assistantId, receipt } = entry;
    if (entry.schedule) {
      if (!['completed', 'failed', 'cancelled'].includes(status)) return;
      const run = store.get('run', body.source.runId);
      if (run?.status === 'running' && run.requestId === id) {
        runState(run, status, { result: receipt?.error ?? receipt?.state ?? status });
        evidence?.record(run, run.instruction, status);
      }
      return;
    }
    if (!store.get('assistant', assistantId)) return;
    const card = store.get('message', hash('handoff-card', id));
    if (card) store.put('message', { ...card, delegation: deliveryView(entry) }, assistantId);
    // The terminal receipt and its one downstream effect commit together, even on an immediate POST answer.
    if (body.replyMode === 'summary' && status === 'completed') {
      store.put('chat-summary', { id, href: receipt.href, summary: receipt.summary }, assistantId);
    } else if (body.replyMode === 'resume' && ['completed', 'failed', 'cancelled'].includes(status)) {
      const runId = hash('handoff-result', id);
      const parent = store.get('run', body.source.runId);
      if (parent && !store.get('run', runId)) return putRun(runRecord(assistantId, 'delegation_result',
        { requestId: id, instruction: entry.trustedTask, originRunId: parent.originRunId ?? parent.id, source: parent.source }, runId));
    }
  }
  // Neither the full Code answer nor the original trusted task belongs on a public card or in a tool result.
  function deliveryView(entry) {
    const { target, instruction } = entry.body;
    return { requestId: entry.id, state: entry.status === 'delivered' ? 'delivered' : entry.receipt?.state ?? entry.status,
      href: entry.receipt?.href ?? entry.href, target, instruction, ...(entry.receipt?.error && { error: entry.receipt.error }) };
  }
  function deliveries(owner) {
    assistant(owner);
    return store.handoffs(owner).map(deliveryView);
  }
  function deliveryStatus(run, key) {
    const record = store.get('outbox', id(key, 'request ID'));
    if (!record || record.assistantId !== run.assistantId) throw new HttpError(404, 'Delegation not found.');
    return deliveryView(record);
  }

  async function runWork(run, control, prepared, interactive) {
    const artifacts = new Map();
    const unconfirmedEdits = new Set();
    const phase = run.phase ?? run.kind;
    const child = phase === 'subagent';
    const returning = phase === 'subagent_result';
    const notificationId = notificationKey(run);
    const conversation = conversationTurn(run);
    const resuming = phase === 'delegation_result';
    const replyRequired = returning && ['message', 'delegation_result'].includes(run.kind);
    let asked = false;
    let assignment;
    const { classification, context } = prepared ?? {};
    // A run message carries the notification text and the final answer. A conversation turn opens a new in-progress
    // message for each message-tool reply, so replies stay in order. Opened artifacts are messages of their own.
    let live = notificationId;
    let serial = 0;
    let sent = 0;
    let cards = 0;
    let answered = false;
    let instruction = child ? run.assignment : run.instruction;
    let reply;
    const excluded = [];
    const userMessage = phase === 'message' && !run.source;
    const manageMemory = interactive && userMessage && !!dream;
    const topic = userMessage && topicRequest(instruction);
    let omitEvidence = resuming || run.omitPreferenceEvidence || topic;
    const rules = new Set();
    const memoryPreferences = manageMemory && !topic
      ? createMemoryPreferences(dream, (decision, content) => {
        if (decision.mixed !== true) omitEvidence = true;
        for (const line of content?.split(/\r?\n/) ?? []) if (line.trim()) rules.add(line.trim());
      }) : undefined;
    function recordAnswer(answer) {
      if (omitEvidence) return;
      // For mixed requests retain the other work, not echoed rules (including short inline rules).
      let input = instruction;
      for (const line of [...rules].sort((a, b) => b.length - a.length)) {
        input = input.replaceAll(line, ' ');
        answer = answer?.replaceAll(line, ' ');
      }
      evidence?.record(run, input, answer, { excluded });
    }
    const post = (fields = {}) => !live || closed ? undefined : store.put('message', { ...(store.get('message', live) ?? {
      id: live, role: 'assistant', text: '', createdAt: iso(now()), runId: run.id, pending: true,
    }), ...fields }, run.assistantId);
    const settle = (fields = {}) => {
      const message = { ...(store.get('message', live) ?? { id: live, role: 'assistant',
        text: '', createdAt: iso(now()), runId: run.id }), ...fields };
      delete message.pending;
      // A conversation reply is sent when its text is written, so it follows messages that arrived meanwhile.
      if (conversation && store.get('message', live)) {
        store.remove('message', live);
        message.createdAt = iso(now());
      }
      return store.put('message', message, run.assistantId);
    };
    const add = card => {
      const key = card.kind === 'email_draft' ? card.accountId + ':' + card.draftId : card.id;
      if (closed) return;
      const known = artifacts.get(key);
      if (known) return store.put('message', { ...store.get('message', known), artifacts: [card] }, run.assistantId);
      // An opened artifact is a message of its own. Opening it again in this run updates that message.
      if (cards === cardLimit) logger.warn('Ambient run ' + run.id + ' opened more artifacts than it can show.');
      if (cards >= cardLimit) return;
      const id = hash('artifact', run.id, phase, key);
      artifacts.set(key, id);
      cards++;
      putMessage(run.assistantId, 'assistant', '', { runId: run.id, artifacts: [card] }, id);
      // In a conversation turn the working message stays last, so it keeps reading as the current status.
      const waiting = conversation && live && store.get('message', live);
      if (waiting) {
        store.remove('message', live);
        store.put('message', waiting, run.assistantId);
      }
    };
    const open = () => { live = hash('notification', run.id, ++serial); post(); };
    const close = fields => {
      if (fields) settle(fields);
      else if (live) store.remove('message', live);
      live = null;
    };
    // The card of a scheduled task is a message of its own, as an opened artifact is.
    const showSchedule = (view, action) => {
      if (!closed) {
        putMessage(run.assistantId, 'assistant', '', { runId: run.id, schedule: scheduleCard(view, action) },
          hash('schedule', run.id, view.id, action));
        const waiting = conversation && live && store.get('message', live);
        if (waiting) {
          store.remove('message', live);
          store.put('message', waiting, run.assistantId);
        }
      }
      return view;
    };
    try {
      if (phase === 'message') open();
      // Follow the original source through chained Code requests without copying event bodies into every run.
      const origin = run.originRunId ? store.get('run', run.originRunId) : run;
      if (!origin || origin.assistantId !== run.assistantId) throw new HttpError(409, 'The original task is no longer available.');
      const { event, ruleId, conditions } = origin;
      const owner = assistant(run.assistantId);
      let source;
      let sources;
      if (ruleId && !origin.manual && !store.get('rule', ruleId)?.enabled) {
        runState(run, 'skipped', { result: 'The trigger was paused or removed before this run started.' });
        return;
      }
      if (event) {
        const current = store.get('rule', ruleId);
        if (!current || !matchesConnectorRule(current, event) || Date.parse(event.occurredAt) <= Date.parse(current.effectiveAt)) {
          runState(run, 'skipped', { result: 'The connector event no longer matches this trigger.' });
          return;
        }
        sources = await listSources(control.signal);
        source = sources.find(item => item.id === event.sourceId);
        if (!source) throw new Error('This connector source is disconnected.');
        if (source.kind === 'chat' && event.eventType !== 'chat.message.created') {
          throw new Error('Invalid chat event.');
        }
        if (!source.readEnabled) {
          runState(run, 'skipped', { result: 'Reading is disabled for this connector source.' });
          return;
        }
        if (phase === 'connector' && !prepared) {
          const signal = control.signal;
          const context = await classificationContext({ assistant: owner, run, source, messages: store.list('message', owner.id, 200), connector, signal });
          signal.throwIfAborted();
          const classification = await driver.classify({ assistant: owner, run, source, context, signal });
          signal.throwIfAborted();
          if (classification.decision === 'ignore') {
            runState(run, 'skipped', { result: 'The connector event did not require action.' });
          } else {
            // Store only the pending run in SQLite. Reclassify after restart instead of persisting mail bodies.
            runState(run, 'queued', { classifying: undefined });
            decisions.set(owner.id, { id: run.id, classification, context });
          }
          return;
        }
        if (prepared) {
          if (classification.decision === 'must' && run.conditions.mustTask) instruction = run.conditions.mustTask;
          else if (classification.decision === 'ask') instruction = run.conditions.askTask || '';
          else throw new Error('Invalid classification for this rule.');
        }
      }
      const availableSources = source ? sources.filter(item => item.id === source.id ||
        (source.accountId && item.accountId === source.accountId && item.kind === 'calendar'))
        : await listSources(control.signal).catch(() => []);
      // Personalization remains in Chat. Only the executing Assistant scopes the independent Dream view.
      const [personalization, dreams] = await Promise.all([
        Promise.resolve().then(() => peers.chat('/internal/v1/personalization', undefined, control.signal))
          .then(value => typeof value?.prompt === 'string' ? value.prompt.slice(0, 8000) : undefined).catch(() => undefined),
        // Query only direct user prose, not scheduled messages, delegations, events or subagent work.
        dreamContext(dream, owner.id, control.signal, userMessage ? instruction : undefined, manageMemory),
      ]);
      // Avoid re-ingesting verbatim copies of injected evidence or attachment previews in an answer.
      const excludeAttachments = files => {
        for (const item of files ?? []) excluded.push(item.markdown, item.preview?.text);
      };
      excluded.push(personalization, owner.instruction, ...dreams.map(item => item.text));
      excludeAttachments(run.attachments);
      const searchRefs = new Map();
      const artifactSource = { assistantId: owner.id, assistantName: owner.name };
      const activity = child ? children.get(run.id) : active.get(run.assistantId);
      control.signal.throwIfAborted();
      // A rule can be paused, retargeted or removed while fetching context or asking the classifier.
      if (event && JSON.stringify(store.get('rule', ruleId)) !== JSON.stringify(conditions)) {
        runState(run, 'skipped', { result: 'The event rule changed while this event was being processed.' });
        return;
      }
      if (resuming) open();
      const turnRun = run.phase || resuming
        ? { ...run, originKind: origin.kind, kind: phase, event, instruction, attachments: undefined } : run;
      // Only the next ordinary main turn consumes a Chat summary. An asynchronous Code result is not that turn.
      const chatAnswers = !run.phase && !resuming ? store.list('chat-summary', owner.id, -1).reverse() : [];
      excluded.push(...chatAnswers.map(item => item.summary));
      const turn = {
        assistant: owner, run: turnRun, instruction, source, availableSources, personalization, dreams, signal: control.signal,
        classification, context, memoryPreferences, chatAnswers,
        updateMemory: manageMemory && createMemoryUpdater(dream, owner.id, dreams, instruction),
        spawnSubagent(task) {
          control.signal.throwIfAborted();
          if (run.phase || assignment) throw new HttpError(409, 'Only one subagent may be assigned per main turn.');
          assignment = text(task, 'subagent task', 8000);
          return { id: run.id, status: 'queued' };
        },
        // Only the driver knows the running agent, so it supplies the steering handle once its turn has started.
        // A run that asked a question takes the answer as an inserted message while it is still working.
        attachSteer(steer) {
          if (child) return;
          activity.steer = input => {
            if (steer(input) !== true) return false;
            excludeAttachments(input.attachments);
            return true;
          };
        },
        notify(value, final) {
          if (closed || child) return { delivered: false };
          const body = text(value, 'message', 8000);
          if (!conversation) {
            // A background run shows one message. The final answer goes to the run record instead.
            if (store.get('message', notificationId)?.text) return { delivered: false, note: 'This run already sent its message.' };
            if (!store.get('message', notificationId)?.text) post({ text: body });
            reply = body;
          } else store.atomic(() => {
            if (!live) open();
            sent++;
            settle({ text: body });
            if (final === true) reply = body;
            answered = answered || final === true;
            live = null;
            if (final !== true) open();
          });
          return { delivered: true };
        },
        async artifactAction(action, fields, signal, callId) {
          if (child && !['search', 'read'].includes(action)) throw new HttpError(403, 'Subagents are read-only.');
          if (action === 'create') {
            if (!callId) throw new HttpError(400, 'Missing creation identity.');
            const value = await peers.chat('/internal/v1/artifacts', { action, title: fields.title, markdown: fields.markdown,
              editSessionId: run.id, operationId: hash('artifact_create', run.id, callId), source: artifactSource }, signal, artifactTimeout);
            if (value?.kind !== 'document' || !value.id || !value.revisionId || !value.versionId) {
              throw new HttpError(502, 'Document creation not confirmed. Search the library before trying again.');
            }
            add(openCard(value));
            return value;
          }
          if (action === 'edit') {
            if (typeof callId !== 'string' || !callId.trim()) throw new HttpError(400, 'Missing edit call ID.');
            const unknown = () => new HttpError(502,
              'Edit outcome unknown. Read the latest document with artifact_read and compare it before editing again.');
            if (unconfirmedEdits.has(fields.id)) throw unknown();
            const request = { ...fields, action, editSessionId: run.id, operationId: hash('artifact_edit', run.id, callId) };
            let value;
            try {
              value = await peers.chat('/internal/v1/artifacts', request, signal, artifactTimeout);
            } catch (error) {
              if (error instanceof HttpError && error.status < 500 && error.status !== 408) throw error;
              unconfirmedEdits.add(fields.id);
              signal?.throwIfAborted();
              throw unknown();
            }
            if (value?.kind !== 'document' || value.id !== fields.id || !value.revisionId || !value.versionId || typeof value.changed !== 'boolean') {
              unconfirmedEdits.add(fields.id);
              throw unknown();
            }
            if (value.changed && !value.replayed) {
              const { id, kind, title, revisionId } = value;
              add({ id, kind, title, revisionId });
            }
            return value;
          }
          const mode = action === 'search' && searchType(fields);
          const value = await peers.chat('/internal/v1/artifacts', { ...fields, action }, signal, artifactTimeout);
          if (mode) confirmSearchType(mode, value);
          if (action === 'read' && !fields.list_revisions && fields.revisionId === undefined && value?.kind === 'document' && value.revisionId) {
            unconfirmedEdits.delete(value.id);
          } else if (action === 'open') {
            const card = openCard(value);
            if (card) add(card);
          }
          return value;
        },
        // A file the native workspace of this Assistant delivered. It is already in the shared library, so it is
        // shown as the card of that file, as a document a run created is shown.
        delivered(fileIds) {
          if (closed) return;
          if (child) return;
          for (const id of fileIds) {
            if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) continue;
            add({ kind: 'file', id, revisionId: id, open: true });
          }
        },
        sourceAction(action, payload, signal, resourceId, requestedSourceId, callId, provider) {
          // Sending means the same as in Chat: a new message, a reply, a forward, or an existing draft. The setting of
          // the account for Ambient decides it, and no run can widen that setting.
          const sending = action === 'send_mail' || action === 'send_mail_draft';
          const draft = action === 'create_mail_draft' || action === 'update_mail_draft';
          const readDraft = action === 'read_mail_draft';
          const mailReadAllowed = item => item.readEnabled === true || (readDraft && item.draftEnabled === true);
          const usableMail = item => item.kind === 'mail' && (sending ? item.allowAutoReply === true
            : draft ? item.draftEnabled === true : mailReadAllowed(item));
          const calendarWrite = action === 'create_calendar_event' || action === 'update_calendar_event';
          const kind = calendarWrite || action === 'list_calendar' ? 'calendar'
            : chatActions.has(action) ? 'chat' : mailActions.has(action) ? 'mail' : undefined;
          if (!kind || provider !== (kind === 'calendar' ? 'outlook' : kind === 'chat' ? 'google-chat' : 'mail')) {
            throw new HttpError(403, 'This action is not available for this connector.');
          }
          if (child && (sending || draft || readDraft || calendarWrite)) throw new HttpError(403, 'Subagents are read-only.');
          const selected = calendarWrite && source
            ? availableSources.find(item => item.kind === 'calendar' && item.calendarWrite)
            : source ?? (requestedSourceId ? availableSources.find(item => item.id === requestedSourceId)
              : provider === 'mail' && availableSources.filter(usableMail).length === 1
                ? availableSources.find(usableMail) : undefined);
          if (!selected || (provider !== 'mail' && selected.provider !== provider) || (requestedSourceId && selected.id !== requestedSourceId)) {
            throw new HttpError(403, 'Choose a source available to this task using its exact source_id.');
          }
          const allowed = calendarWrite ? selected.calendarWrite === true
            : sending ? selected.allowAutoReply === true
            : draft ? selected.draftEnabled === true : mailReadAllowed(selected);
          if (selected.kind !== kind || !allowed) {
            throw new HttpError(403, 'This action is not allowed on the connector source.');
          }
          // A reply, a reply to all, or a forward of a mail event restates the message the event reported, whether
          // it is sent at once or saved as a draft. A new message and an existing draft keep the target they name,
          // and a run that no event started replies to or forwards what its task says. Connector checks the event
          // against its own record again.
          const restates = ['send_mail', 'create_mail_draft'].includes(action) &&
            ['reply', 'reply_all', 'forward'].includes(payload.mode);
          const readTrigger = ['read_mails', 'read_chat_messages', 'read_mail_attachment'].includes(action) && payload.message_ids === undefined;
          const target = resourceId ?? (restates || readTrigger ? event?.resourceId : undefined);
          if (event && restates && target !== event.resourceId) {
            throw new HttpError(403, 'Automatic replies and forwards are limited to the triggering message.');
          }
          return connector('/internal/v1/actions', { action, sourceId: selected.id, eventId: event?.id,
            resourceId: target, input: payload, requestId: calendarWrite || ((draft || sending) && callId) ? hash(action, run.id, selected.id, callId) : hash(action, run.id, selected.id, target) }, signal)
            .then(async response => {
              const value = response.result;
              const accountId = selected.accountId;
              if ((draft || readDraft && !payload.body_offset) && /^[a-f0-9-]{36}$/i.test(accountId) && typeof value?.draftId === 'string') {
                const title = value.subject ?? payload.subject;
                const card = { kind: 'email_draft', accountId, draftId: value.draftId,
                  ...(typeof title === 'string' ? { title } : {}) };
                add(card);
                try {
                  await peers.chat('/internal/v1/artifacts', { action: 'record_email_draft', accountId, draftId: value.draftId,
                    title, source: artifactSource }, signal);
                } catch {
                  logger.warn('Could not register Ambient email draft in the shared library');
                }
              }
              return response;
            });
        },
        // Scheduled tasks take effect when the model saves them. The conversation then shows their card.
        async manageSchedule(request, signal) {
          if (closed || child) {
            throw new HttpError(403, 'This run cannot manage scheduled tasks.');
          }
          const value = await scheduleManagement.manage(request, signal, run.assistantId);
          const action = { create: 'created', edit: 'edited', delete: 'deleted' }[request.action];
          return action ? showSchedule(value, action) : scheduleResult(value);
        },
        // The model asks and keeps working. The answer arrives later as a new user message, in this run or in a new one.
        ask({ question, choices }, callId) {
          if (closed || child) return { accepted: false };
          asked = true;
          const id = hash('question', run.id, callId ?? question);
          store.atomic(() => {
            if (store.get('message', id)) return;
            const options = Array.isArray(choices) ? choices.slice(0, 6).map(choice => text(choice, 'choice', 200)) : [];
            putMessage(run.assistantId, 'assistant', text(question, 'question', 4000), { runId: run.id, kind: 'question',
              asked: true, ...(options.length ? { choices: options } : {}) }, id);
            // In a conversation turn the working message stays last, so it keeps reading as the current status.
            const waiting = conversation && live && store.get('message', live);
            if (waiting) {
              store.remove('message', live);
              store.put('message', waiting, run.assistantId);
            }
          });
          return { accepted: true, questionId: id, note: 'The answer arrives later as a new user message. Continue the work that does not depend on it.' };
        },
        // Every assistant is a possible target of a task or schedule; the description is its standing instruction.
        assistants: () => ({ assistants: listAssistants().map(({ id, name, instruction, preset }) => ({ id, name, ...(preset === 'code_manager' && { preset }), current: id === run.assistantId,
          description: instruction?.trim().slice(0, 400) ?? '' })) }),
        chatListProject: (args, signal) => peers.chat('/internal/v1/chats/list-project', args ?? {}, signal),
        async searchChats(args, signal) {
          const mode = searchType(args);
          const result = await peers.chat('/internal/v1/chats/search', args ?? {}, signal);
          confirmSearchType(mode, result);
          for (const hit of result?.hits ?? []) {
            if (typeof hit?.id === 'string' && typeof hit?.chat_id === 'string') {
              searchRefs.set(hit.id, { chat_id: hit.chat_id, branch_id: hit.branch_id, message_id: hit.message_id });
            }
          }
          return result;
        },
        readChatExcerpt(args, signal) {
          const resolved = args?.ref && searchRefs.has(args.ref)
            ? { ...args, ...searchRefs.get(args.ref), ref: undefined }
            : args ?? {};
          return peers.chat('/internal/v1/chats/excerpt', resolved, signal);
        },
        searchAmbientMessages: args => messageSearch.search(args),
        readAmbientExcerpt: args => messageSearch.readExcerpt(args),
        delegate: child ? undefined : (args, callId, signal) => delegate(turnRun, instruction, args, callId, signal),
        delivery: key => deliveryStatus(run, key),
        deliveries: () => {
          const all = deliveries(run.assistantId);
          const pending = item => !['completed', 'failed', 'cancelled', 'delivered'].includes(item.state);
          const recent = all.reverse().sort((x, y) => Number(pending(y)) - Number(pending(x))).slice(0, 50);
          return { delegations: recent.map(item => ({ ...item, instruction: item.instruction.slice(0, 240) })),
            ...(all.length > recent.length && { truncated: true, total: all.length }) };
        },
        codeTargets: peers?.code && ((key, signal) => peers.code('/internal/v1/code-targets'
          + (key ? '/' + encodeURIComponent(id(key, 'Code device')) : ''), undefined, signal)),
      };
      if (resuming) {
        const entry = store.get('outbox', run.requestId);
        turn.delegationResult = { ...deliveryView(entry), finalAnswer: entry.receipt?.finalAnswer };
      }
      const result = await driver.run(turn).finally(() => { activity.steer = undefined; });
      if (closed) return;
      store.atomic(() => {
        for (const answer of chatAnswers) store.remove('chat-summary', answer.id);
        if (child) {
          returnChild(run, { result });
          return;
        }
        if (conversation) {
          // Only a direct conversation may use fallback text. Never publish private report evidence by accident.
          if (!answered) {
            const privateResult = resuming || completionOnly(result);
            if (privateResult && !sent && !cards && !assignment && !asked) {
              settle({ text: missingReply, error: true });
              logger.warn('Ambient conversation run ended without a message tool reply for ' + run.id);
            } else if (privateResult) close();
            else {
              close({ text: result });
              reply = result; // The fallback was actually published.
            }
          }
          live = null;
        } else if (replyRequired && !reply && !asked && !cards) {
          // Private evidence is never a fallback when the main model omits its reply.
          settle({ text: missingReply, error: true });
        } else if (phase === 'delegation' && !assignment) {
          if (result) settle({ text: result });
        } else if (store.get('message', notificationId)) {
          settle();
        }
        if (assignment) {
          runState(run, 'queued', { phase: 'subagent', assignment, instruction,
            ...(omitEvidence || rules.size ? { omitPreferenceEvidence: true } : {}) });
          return;
        }
        runState(run, 'completed', { result, phase: undefined, assignment: undefined, childResult: undefined });
        // Conversational final text is normally private. For automation the settled run result is the answer.
        const answer = conversation || replyRequired || (reply && completionOnly(result)) ? reply : result;
        recordAnswer(answer);
      });
    } catch (error) {
      if (!closed) {
        const reason = error instanceof HttpError || error?.expected === true ? error.message : 'The Ambient task failed. Review the rule or model configuration before retrying.';
        if (child) return returnChild(run, { error: reason });
        store.atomic(() => {
          runState(run, 'failed', { error: reason });
          recordAnswer(reply);
          if (conversation || (replyRequired && !reply)) {
            if (live) settle({ text: reason, error: true });
            else putMessage(run.assistantId, 'assistant', reason, { runId: run.id, error: true });
            live = null;
          } else if (store.get('message', notificationId)) {
            // Background failures get no error text, but must not leave the in-progress message open.
            settle();
          }
        });
        logger.warn('Ambient task failed for ' + run.id + ' (' + error?.name + ')');
      }
    }
  }

  // A run keeps its original rule, owner and receipt across handoffs. Commit the next phase
  // before releasing the worker: an interrupted child can report failure without replaying writes.
  function returnChild(run, outcome) {
    runState(run, 'queued', { phase: 'subagent_result', childResult: { task: run.assignment, ...outcome } });
  }

  function kick() {
    if (closed) return;
    const queued = store.byStatus('run', 'queued');
    const priority = run => !run.phase && run.kind === 'message' ? 0 : 1;
    for (const run of queued.sort((a, b) => priority(a) - priority(b))) {
      const child = run.phase === 'subagent';
      const pending = decisions.get(run.assistantId);
      const prepared = pending?.id === run.id ? pending : undefined;
      const classify = run.kind === 'connector' && !run.phase && !prepared;
      // Limit held context to one event per Assistant and keep event order intact.
      if (classify && (pending || active.has(run.assistantId))) continue;
      const pool = child ? children : classify ? classifying : active;
      const key = child ? run.id : run.assistantId;
      if (pool.size >= 2 || pool.has(key)) continue;
      if (prepared) decisions.delete(key);
      const control = new AbortController();
      const running = runState(run, 'running', { classifying: classify || undefined });
      const interactive = interactiveMessages.delete(run.messageId);
      const job = Promise.resolve().then(() => runWork(running, control, prepared, interactive)).finally(() => {
        pool.delete(key);
        kick();
      });
      pool.set(key, { control, job, run });
    }
  }

  const pendingDeliveries = () => [...store.byStatus('outbox', 'queued'), ...store.byStatus('outbox', 'tracking')]
    .filter(entry => entry.body.target.module !== 'code' || peers?.code);
  function armNext() {
    if (!started || closed) return;
    let earliest = Infinity;
    let listen = false;
    for (const rule of store.all('rule')) {
      if (!rule.enabled) continue;
      if (rule.type === 'connector') listen = true;
      else if (rule.nextRunAt) earliest = Math.min(earliest, Date.parse(rule.nextRunAt));
    }
    for (const entry of pendingDeliveries()) {
      if (!outgoing.has(entry.id)) earliest = Math.min(earliest, entry.next);
    }
    arm(earliest);
    subscribe(listen);
  }
  function processDue() {
    if (closed) return;
    enqueueDueSchedules(now());
    kick();
    for (const entry of pendingDeliveries()) void deliver(entry);
    armNext();
  }
  function start() {
    if (started || closed) return;
    for (const saved of store.all('rule')) if (saved.type === 'schedule') storedTarget(saved);
    started = true;
    // A run that waits for the receipt of Chat keeps waiting: its task was handed over before the restart.
    for (const run of store.byStatus('run', 'running')) {
      if (run.delivery === 'chat' && store.get('outbox', run.requestId)) continue;
      if (run.classifying) runState(run, 'queued', { classifying: undefined });
      else if (run.phase === 'subagent') returnChild(run, { error: 'Subagent interrupted by restart.' });
      else store.atomic(() => {
        const error = 'Interrupted by a service restart. Check any actions already taken before retrying.';
        runState(run, 'failed', { error });
        // A conversation may already have written or dispatched work. Never run it twice.
        if (conversationTurn(run)) {
          const messages = store.list('message', run.assistantId).filter(item => item.runId === run.id);
          const pending = messages.find(item => item.pending);
          if (pending) store.put('message', { ...pending, text: error, error: true, pending: undefined }, run.assistantId);
          else if (run.kind === 'delegation_result' && !messages.length) {
            putMessage(run.assistantId, 'assistant', error, { runId: run.id, error: true });
          }
          return;
        }
        // A background message is already visible once delivered. Settle only that notification, never a draft.
        if (run.kind !== 'schedule' && run.kind !== 'connector' && run.phase !== 'subagent_result') return;
        const key = notificationKey(run);
        const sent = store.get('message', key);
        if (sent?.pending && sent.text?.trim()) {
          store.put('message', { ...sent, pending: undefined }, run.assistantId);
        } else if (!sent && run.phase === 'subagent_result' && ['message', 'delegation_result'].includes(run.kind)) {
          putMessage(run.assistantId, 'assistant', error, { runId: run.id, error: true }, key);
        }
      });
    }
    const startup = now();
    for (const saved of store.all('rule')) {
      // Keep missed one-time work due. A claimed occurrence already has a null nextRunAt.
      if (saved.type !== 'schedule' || saved.schedule.unit === 'once' || !saved.enabled ||
          (saved.nextRunAt && Date.parse(saved.nextRunAt) >= startup)) continue;
      const next = occurrences(saved.schedule, startup)[0];
      store.put('rule', { ...saved, nextRunAt: next ? iso(next) : null }, saved.assistantId);
    }
    evidence?.flush();
    processDue();
  }
  async function stop() {
    closed = true;
    arm();
    decisions.clear();
    const jobs = working();
    for (const { control } of jobs) control.abort();
    await Promise.allSettled([subscribe(false), evidence?.stop(), ...jobs.map(({ job }) => job)]);
  }

  return {
    start, stop, processDue, syncEvents, models,
    assistants: listAssistants,
    createAssistant(value) {
      const { name, instruction = '' } = value;
      return store.put('assistant', { id: randomUUID(), ...preferences(value), name: text(name, 'assistant name', 120),
        instruction: text(instruction, 'assistant instruction', 8000, true),
        createdAt: iso(now()) });
    },
    assistant,
    editAssistant(owner, value) {
      const previous = assistant(owner);
      const { name = previous.name, instruction = previous.instruction ?? '' } = value;
      return store.put('assistant', { ...previous, ...preferences(value, previous), name: text(name, 'assistant name', 120),
        instruction: text(instruction, 'assistant instruction', 8000, true) });
    },
    async removeAssistant(owner) {
      assistant(owner);
      assertAvailable(owner);
      store.atomic(() => {
        for (const run of store.list('run', owner, 100_000)) interactiveMessages.delete(run.messageId);
        for (const entry of store.all('outbox')) {
          if (entry.assistantId === owner) store.remove('outbox', entry.id);
        }
        for (const kind of ['rule', 'message', 'run', 'chat-summary']) store.removeOwned(kind, owner);
        store.removeOwned(dreamQueue, owner);
        store.remove('assistant', owner);
      });
      armNext();
      decisions.delete(owner);
      await driver.closeAssistant?.(owner);
    },
    sources: listSources,
    searchMessages: args => messageSearch.search(args),
    readAmbientExcerpt: args => messageSearch.readExcerpt(args),
    async conversations(sourceId, cursor, participant) {
      id(sourceId, 'source');
      const source = (await listSources()).find(item => item.id === sourceId && item.kind === 'chat' && item.readEnabled === true);
      if (!source) throw new HttpError(404, 'Chat connector source not found.');
      return (await connector('/internal/v1/actions', { action: 'list_conversations', sourceId, input: { cursor, participant, limit: 25 } })).result;
    },
    messages(owner) {
      assistant(owner);
      const history = store.list('message', owner).reverse();
      const answered = new Set(history.flatMap(message => message.role === 'user' && message.replyTo ? [message.replyTo] : []));
      return history.map(message => message.kind === 'question'
        ? { ...message, needsReply: !answered.has(message.id) } : message);
    },
    enqueueUser,
    rules(owner) {
      assistant(owner);
      const rules = store.list('rule', owner, 1000);
      for (const saved of rules) if (saved.type === 'schedule') storedTarget(saved);
      return rules.reverse();
    },
    createRule: (owner, value) => saveRule(owner, value),
    editRule: (owner, ruleId, value) => saveRule(owner, value, rule(owner, ruleId)),
    removeRule(owner, ruleId) { removeTrigger(owner, ruleId); },
    runs(owner, ruleId) {
      rule(owner, ruleId);
      // Neither source data, internal child results nor local attachments are public run history.
      return store.ruleRuns(owner, ruleId, 1000)
        .map(({ event, conditions, attachments, assignment, childResult, phase, classifying, ...run }) => run);
    },
    scheduleManagement,
    manualRun, delegated, receipt,
    schedules: () => store.all('rule').filter(item => item.type === 'schedule').map(scheduleView),
    schedule: ruleId => scheduleView(schedule(ruleId)),
    createSchedule: (owner, value) => scheduleView(saveSchedule(owner, value)),
    editSchedule: (ruleId, value) => scheduleView(saveSchedule(schedule(ruleId).assistantId, value, schedule(ruleId))),
    deleteSchedule(ruleId) {
      removeTrigger(schedule(ruleId).assistantId, ruleId);
    },
    deliveries,
  };
}
