import { HttpError, text } from './interop.mjs';
import { artifactTimeout } from './attachments.mjs';
import { scheduleCard } from './schedule-management.mjs';
import { scheduleResult } from '../../chat/packages/runtime/schedule-tools.mjs';
import { topicRequest } from '../../chat/packages/runtime/memory.mjs';
import { createMemoryPreferences, createMemoryUpdater, dreamContext } from './dream.mjs';
import { classificationContext } from './classification-context.mjs';

const iso = value => new Date(value).toISOString();
// A conversation turn ends with a private acknowledgment once its reply went out through the message tool.
const acknowledgment = /^(done|ok(?:ay)?|complete(?:d)?|finished?)[.!。]?$/i;
const completionOnly = result => !result?.trim() || acknowledgment.test(result.trim());
const missingReply = 'The Assistant finished without sending a reply. Ask again if you still need one.';
// One run can show this many opened artifacts; further opens still reach the model without a card message.
const cardLimit = 12;

const mailActions = new Set(['list_recent_mail', 'search_mail', 'read_mails', 'read_mail_thread', 'read_mail_attachment',
  'read_mail_draft', 'create_mail_draft', 'update_mail_draft', 'send_mail', 'send_mail_draft']);
const chatActions = new Set(['list_conversations', 'list_chat_messages', 'search_chat_messages', 'read_chat_messages',
  'read_chat_thread', 'read_chat_attachment']);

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

// A phase selects both its worker and what can safely happen if that worker stops.
// The durable kind remains the parent turn's kind throughout a child and its result.
const phaseOf = run => run.phase ?? run.kind;
const stages = {
  message: { priority: 0, conversation: true, restart: 'conversation' },
  delegation_result: { conversation: true, resuming: true, restart: 'conversation' },
  delegation: { restart: 'fail' },
  schedule: { restart: 'notice' },
  connector: { restart: 'notice' },
  subagent: { child: true, restart: 'returnChild' },
  subagent_result: { restart: 'notice' },
};

export function createRunLifecycle({
  store, driver, connector, peers, dream, evidence, now, logger, isClosed,
  hash, assistant, putMessage, runState, listSources, matchesConnectorRule, messageSearch, scheduleManagement, handoffTools,
}) {
  const active = new Map();
  // Not persisted: a queued message recovered at startup cannot confer preference access.
  const interactiveMessages = new Set();
  const children = new Map();
  // The classifier has no access to the main Assistant session. Its I/O must not block a user turn.
  const classifying = new Map();
  const decisions = new Map();
  const working = () => [...active.values(), ...children.values(), ...classifying.values()];
  const notificationKey = (run, stage) => hash('notification', run.id, stage.phase);

  function runStage(run, prepared) {
    const phase = phaseOf(run);
    const nested = Boolean(run.phase);
    const replyRequired = phase === 'subagent_result' && stages[run.kind]?.conversation === true;
    const policy = stages[phase];
    const stage = { phase, nested, replyRequired, followup: nested || policy?.resuming, ...policy };
    // Chat owns the action as soon as the outbox row exists, even before a receipt arrives.
    if (run.delivery === 'chat' && store.get('outbox', run.requestId)) return { ...stage, restart: 'receipt' };
    // Only the classifier can be replayed, not a connector turn already acting on a decision.
    if (run.classifying || (run.status === 'queued' && phase === 'connector' && !prepared)) {
      return { ...stage, classify: true, restart: 'reclassify' };
    }
    return stage;
  }

  function steer(owner, asked, input, sent) {
    const running = active.get(owner);
    if (!running || running.run.source?.kind === 'schedule' ||
        (!running.stage.conversation && asked?.runId !== running.run.id) || running.steer?.(input) !== true) return false;
    // A steered message has no run of its own. Correlate it with the same final result by threadId.
    evidence?.record(running.run, sent.text, '', { eventId: sent.id });
    return true;
  }

  function turnMessages(run, stage) {
    const { phase, conversation, replyRequired, child, resuming } = stage;
    const notificationId = notificationKey(run, stage);
    const artifacts = new Map();
    let asked = false;
    // A run message carries the notification text and the final answer. A conversation turn opens a new in-progress
    // message for each message-tool reply, so replies stay in order. Opened artifacts are messages of their own.
    let live = notificationId;
    let serial = 0;
    let sent = 0;
    let cards = 0;
    let answered = false;
    let reply;
    const post = (fields = {}) => !live || isClosed() ? undefined : store.put('message', { ...(store.get('message', live) ?? {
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
      if (isClosed()) return;
      const known = artifacts.get(key);
      if (known) return store.put('message', { ...store.get('message', known), artifacts: [card] }, run.assistantId);
      // An opened artifact is a message of its own. Opening it again in this run updates that message.
      if (cards === cardLimit) logger.warn('Ambient run ' + run.id + ' opened more artifacts than it can show.');
      if (cards >= cardLimit) return;
      const id = hash('artifact', run.id, phase, key);
      artifacts.set(key, id);
      cards++;
      putMessage(run.assistantId, 'assistant', '', { runId: run.id, artifacts: [card] }, id);
      keepLast();
    };
    function keepLast() {
      // In a conversation turn the working message stays last, so it keeps reading as the current status.
      const waiting = conversation && live && store.get('message', live);
      if (waiting) {
        store.remove('message', live);
        store.put('message', waiting, run.assistantId);
      }
    }
    const open = () => { live = hash('notification', run.id, ++serial); post(); };
    const close = fields => {
      if (fields) settle(fields);
      else if (live) store.remove('message', live);
      live = null;
    };
    // The card of a scheduled task is a message of its own, as an opened artifact is.
    const showSchedule = (view, action) => {
      if (!isClosed()) {
        putMessage(run.assistantId, 'assistant', '', { runId: run.id, schedule: scheduleCard(view, action) },
          hash('schedule', run.id, view.id, action));
        keepLast();
      }
      return view;
    };
    function finish(result, assignment) {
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
      // Conversational final text is normally private. For automation the settled run result is the answer.
      return conversation || replyRequired || (reply && completionOnly(result)) ? reply : result;
    }
    function fail(reason) {
      if (conversation || (replyRequired && !reply)) {
        if (live) settle({ text: reason, error: true });
        else putMessage(run.assistantId, 'assistant', reason, { runId: run.id, error: true });
        live = null;
      } else if (store.get('message', notificationId)) {
        // Background failures get no error text, but must not leave the in-progress message open.
        settle();
      }
    }
    return {
      open, add, showSchedule, finish, fail, get reply() { return reply; },
      notify(value, final) {
        if (isClosed() || child) return { delivered: false };
        const body = text(value, 'message', 8000);
        if (!conversation) {
          // A background run shows one message. The final answer goes to the run record instead.
          if (store.get('message', notificationId)?.text) return { delivered: false, note: 'This run already sent its message.' };
          post({ text: body });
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
      // The model asks and keeps working. The answer arrives later as a new user message, in this run or in a new one.
      ask({ question, choices }, callId) {
        if (isClosed() || child) return { accepted: false };
        asked = true;
        const id = hash('question', run.id, callId ?? question);
        store.atomic(() => {
          if (store.get('message', id)) return;
          const options = Array.isArray(choices) ? choices.slice(0, 6).map(choice => text(choice, 'choice', 200)) : [];
          putMessage(run.assistantId, 'assistant', text(question, 'question', 4000), { runId: run.id, kind: 'question',
            asked: true, ...(options.length ? { choices: options } : {}) }, id);
          keepLast();
        });
        return { accepted: true, questionId: id, note: 'The answer arrives later as a new user message. Continue the work that does not depend on it.' };
      },
    };
  }

  function artifactTools(run, child, artifactSource, add) {
    const unconfirmedEdits = new Set();
    return {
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
        const timeout = action === 'read' && !fields.list_revisions ? 305_000 : artifactTimeout;
        const value = await peers.chat('/internal/v1/artifacts', { ...fields, action }, signal, timeout);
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
        if (isClosed()) return;
        if (child) return;
        for (const id of fileIds) {
          if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) continue;
          add({ kind: 'file', id, revisionId: id, open: true });
        }
      },
    };
  }

  function connectorAction(run, child, { event, source, availableSources }, artifactSource, add) {
    return function sourceAction(action, payload, signal, resourceId, requestedSourceId, callId, provider) {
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
    };
  }

  function searchTools() {
    const searchRefs = new Map();
    return {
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
    };
  }

  async function classify(run, owner, source, signal) {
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
  }

  async function prepareTurn(run, stage, signal, prepared, instruction) {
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
      sources = await listSources(signal);
      source = sources.find(item => item.id === event.sourceId);
      if (!source) throw new Error('This connector source is disconnected.');
      if (source.kind === 'chat' && event.eventType !== 'chat.message.created') {
        throw new Error('Invalid chat event.');
      }
      if (!source.readEnabled) {
        runState(run, 'skipped', { result: 'Reading is disabled for this connector source.' });
        return;
      }
      if (stage.classify) {
        await classify(run, owner, source, signal);
        return;
      }
      const classification = prepared?.classification;
      if (prepared) {
        if (classification.decision === 'must' && run.conditions.mustTask) instruction = run.conditions.mustTask;
        else if (classification.decision === 'ask') instruction = run.conditions.askTask || '';
        else throw new Error('Invalid classification for this rule.');
      }
    }
    const availableSources = source ? sources.filter(item => item.id === source.id ||
      (source.accountId && item.accountId === source.accountId && item.kind === 'calendar'))
      : await listSources(signal).catch(() => []);
    return { origin, owner, event, ruleId, conditions, source, availableSources, instruction };
  }

  async function runWork(run, activity, prepared, interactive) {
    const { control, stage } = activity;
    const { child, phase, resuming } = stage;
    const messages = turnMessages(run, stage);
    let assignment;
    const { classification, context } = prepared ?? {};
    let instruction = child ? run.assignment : run.instruction;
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
    try {
      if (phase === 'message') messages.open();
      const task = await prepareTurn(run, stage, control.signal, prepared, instruction);
      if (!task) return;
      const { origin, owner, event, ruleId, conditions, source, availableSources } = task;
      instruction = task.instruction;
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
      const artifactSource = { assistantId: owner.id, assistantName: owner.name };
      control.signal.throwIfAborted();
      // A rule can be paused, retargeted or removed while fetching context or asking the classifier.
      if (event && JSON.stringify(store.get('rule', ruleId)) !== JSON.stringify(conditions)) {
        runState(run, 'skipped', { result: 'The event rule changed while this event was being processed.' });
        return;
      }
      if (resuming) messages.open();
      const turnRun = stage.followup
        ? { ...run, originKind: origin.kind, kind: phase, event, instruction, attachments: undefined } : run;
      // Only the next ordinary main turn consumes a Chat summary. An asynchronous Code result is not that turn.
      const chatAnswers = !stage.followup ? store.list('chat-summary', owner.id, -1).reverse() : [];
      excluded.push(...chatAnswers.map(item => item.summary));
      const turn = {
        assistant: owner, run: turnRun, instruction, source, availableSources, personalization, dreams, signal: control.signal,
        classification, context, memoryPreferences, chatAnswers,
        updateMemory: manageMemory && createMemoryUpdater(dream, owner.id, dreams, instruction),
        spawnSubagent(task) {
          control.signal.throwIfAborted();
          if (stage.nested || assignment) throw new HttpError(409, 'Only one subagent may be assigned per main turn.');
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
        notify: messages.notify, ask: messages.ask,
        ...artifactTools(run, child, artifactSource, messages.add),
        sourceAction: connectorAction(run, child, task, artifactSource, messages.add),
        ...searchTools(),
        ...handoffTools(turnRun, instruction, stage),
        // Scheduled tasks take effect when the model saves them. The conversation then shows their card.
        async manageSchedule(request, signal) {
          if (isClosed() || child) {
            throw new HttpError(403, 'This run cannot manage scheduled tasks.');
          }
          const value = await scheduleManagement.manage(request, signal, run.assistantId);
          const action = { create: 'created', edit: 'edited', delete: 'deleted' }[request.action];
          return action ? messages.showSchedule(value, action) : scheduleResult(value);
        },
      };
      const result = await driver.run(turn).finally(() => { activity.steer = undefined; });
      if (isClosed()) return;
      store.atomic(() => {
        for (const answer of chatAnswers) store.remove('chat-summary', answer.id);
        if (child) {
          returnChild(run, { result });
          return;
        }
        const answer = messages.finish(result, assignment);
        if (assignment) {
          runState(run, 'queued', { phase: 'subagent', assignment, instruction,
            ...(omitEvidence || rules.size ? { omitPreferenceEvidence: true } : {}) });
          return;
        }
        runState(run, 'completed', { result, phase: undefined, assignment: undefined, childResult: undefined });
        recordAnswer(answer);
      });
    } catch (error) {
      if (!isClosed()) {
        const reason = error instanceof HttpError || error?.expected === true ? error.message : 'The Ambient task failed. Review the rule or model configuration before retrying.';
        if (child) return returnChild(run, { error: reason });
        store.atomic(() => {
          runState(run, 'failed', { error: reason });
          recordAnswer(messages.reply);
          messages.fail(reason);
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
    if (isClosed()) return;
    const queued = store.byStatus('run', 'queued');
    const priority = run => stages[phaseOf(run)]?.priority ?? 1;
    for (const run of queued.sort((a, b) => priority(a) - priority(b))) {
      const pending = decisions.get(run.assistantId);
      const prepared = pending?.id === run.id ? pending : undefined;
      const stage = runStage(run, prepared);
      const { child, classify } = stage;
      // Limit held context to one event per Assistant and keep event order intact.
      if (classify && (pending || active.has(run.assistantId))) continue;
      const pool = child ? children : classify ? classifying : active;
      const key = child ? run.id : run.assistantId;
      if (pool.size >= 2 || pool.has(key)) continue;
      if (prepared) decisions.delete(key);
      const control = new AbortController();
      const running = runState(run, 'running', { classifying: classify || undefined });
      const interactive = interactiveMessages.delete(run.messageId);
      const activity = { control, run, stage };
      activity.job = Promise.resolve().then(() => runWork(running, activity, prepared, interactive)).finally(() => {
        pool.delete(key);
        kick();
      });
      pool.set(key, activity);
    }
  }

  function interrupt(run, stage) {
    const error = 'Interrupted by a service restart. Check any actions already taken before retrying.';
    runState(run, 'failed', { error });
    // A conversation may already have written or dispatched work. Never run it twice.
    if (stage.restart === 'conversation') {
      const messages = store.list('message', run.assistantId).filter(item => item.runId === run.id);
      const pending = messages.find(item => item.pending);
      if (pending) store.put('message', { ...pending, text: error, error: true, pending: undefined }, run.assistantId);
      else if (stage.resuming && !messages.length) {
        putMessage(run.assistantId, 'assistant', error, { runId: run.id, error: true });
      }
      return;
    }
    // A background message is already visible once delivered. Settle only that notification, never a draft.
    if (stage.restart !== 'notice') return;
    const key = notificationKey(run, stage);
    const sent = store.get('message', key);
    if (sent?.pending && sent.text?.trim()) {
      store.put('message', { ...sent, pending: undefined }, run.assistantId);
    } else if (!sent && stage.replyRequired) {
      putMessage(run.assistantId, 'assistant', error, { runId: run.id, error: true }, key);
    }
  }

  function recover() {
    // A run that waits for the receipt of Chat keeps waiting: its task was handed over before the restart.
    for (const run of store.byStatus('run', 'running')) {
      const stage = runStage(run);
      if (stage.restart === 'receipt') continue;
      if (stage.restart === 'reclassify') runState(run, 'queued', { classifying: undefined });
      else if (stage.restart === 'returnChild') returnChild(run, { error: 'Subagent interrupted by restart.' });
      else store.atomic(() => interrupt(run, stage));
    }
  }

  function stop() {
    decisions.clear();
    const jobs = working();
    for (const { control } of jobs) control.abort();
    return Promise.allSettled(jobs.map(({ job }) => job));
  }

  return {
    kick, recover, stop, working, steer,
    markInteractive(messageId) { interactiveMessages.add(messageId); },
    forget(owner, messages) {
      for (const message of messages) interactiveMessages.delete(message);
      decisions.delete(owner);
    },
  };
}
