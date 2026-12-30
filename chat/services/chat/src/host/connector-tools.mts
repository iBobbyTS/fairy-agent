import { connectorDescriptions } from './connector-descriptions.mjs';
import { createHash } from 'node:crypto';
import { defineTool } from '../../../../packages/runtime/tools.mjs';

type Source = {
  id: string;
  kind: 'mail' | 'calendar' | 'chat';
  provider: 'gmail' | 'google-chat' | 'outlook';
  label: string;
  email: string;
  readEnabled?: boolean;
  draftEnabled?: boolean;
  allowAutoReply?: boolean;
  calendarWrite?: boolean;
};
type Access = 'read' | 'draftRead' | 'draft' | 'send' | 'calendarWrite';
export type ConnectorRun = {
  writable: boolean;
  sources: Source[];
  confirm: (prompt: string, signal: AbortSignal) => Promise<boolean>;
  // Reads the settings of the accounts again, for a turn that is still running.
  reload?: (signal: AbortSignal) => Promise<Source[]>;
  loadedAt?: number;
};

const required = { type: 'string', required: true } as const;
const optional = { type: 'string' } as const;
const integer = { type: 'integer' } as const;
const flag = { type: 'boolean' } as const;
const ids = { type: 'array', items: { type: 'string' } } as const;
const mailFilters = { folder: { type: 'string', enum: ['all', 'inbox', 'sent', 'drafts'] } as const,
  after: optional, before: optional, unread: flag, has_attachment: flag, limit: integer, cursor: optional };
const mailMode = { type: 'string', required: true, enum: ['new', 'reply', 'reply_all', 'forward'] } as const;
const draftFields = { to: ids, cc: ids, bcc: ids, subject: optional, text: optional, html: optional };
const composeFields = { ...draftFields, mode: mailMode, message_id: optional };
const chatConversationType = { type: 'string', enum: ['direct', 'group', 'channel'] } as const;
const chatPage = { limit: integer, cursor: optional };
const chatTime = { after: optional, before: optional };
type ToolField = typeof chatConversationType | typeof required | typeof optional | typeof integer | typeof flag | typeof ids | typeof mailFilters.folder | typeof mailMode;
const eventFields = { subject: required, start: required, end: required };
const output = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
};

function canUse(source: Source, access: Access) {
  switch (access) {
    case 'read': return source.readEnabled === true;
    case 'draftRead': return source.draftEnabled === true || source.readEnabled === true;
    case 'draft': return source.draftEnabled === true;
    case 'send': return source.allowAutoReply === true;
    case 'calendarWrite': return source.calendarWrite === true;
  }
}

export function createConnectorTools(base: string, token: string, active: (id: string) => ConnectorRun | undefined, fetcher = fetch,
  recordDraft?: (reference: { accountId: string; draftId: string; title?: string }, sessionId: string) => void) {
  const endpoint = new URL(base);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || token.length < 32) {
    throw new Error('Invalid Chat Connector configuration');
  }

  async function call<T>(path: string, signal: AbortSignal, body?: object) {
    const result = await fetcher(new URL('/internal/chat/v1/' + path, endpoint), {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }), redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(body ? (('action' in body && ['read_mail_attachment', 'read_chat_attachment'].includes(String(body.action))) ? 120_000 : 45_000) : 25_000)]),
    });
    if (!result.ok) {
      if (result.status === 403) throw new Error('This operation is disabled for the selected Chat source.');
      const detail = await result.json().catch(() => undefined) as { error?: string } | undefined;
      throw new Error(detail?.error || 'The connector request did not complete (HTTP ' + result.status + ').');
    }
    return await result.json() as T;
  }

  // The settings of an account can change while a turn runs. After a refused action, and after a few seconds, the
  // snapshot of the turn is read again, so the next model step offers only the tools that are still allowed.
  async function settle(run: ConnectorRun, signal: AbortSignal, refused: boolean) {
    if (!run.reload || (!refused && Date.now() - (run.loadedAt ?? 0) < 5_000)) return;
    try {
      const sources = await run.reload(AbortSignal.any([signal, AbortSignal.timeout(2_000)]));
      if (!signal.aborted && Array.isArray(sources)) {
        run.sources = sources.filter(available);
        run.loadedAt = Date.now();
      }
    } catch {
      // The turn keeps its snapshot when the current settings cannot be read.
    }
  }

  function action(name: string, description: string, kind: Source['kind'], access: Access, command: string,
    fields: Record<string, ToolField>, resource?: string) {
    const readOnly = access === 'read' || access === 'draftRead';
    const presentsDraft = ['create_mail_draft', 'update_mail_draft', 'read_mail_draft'].includes(command);
    function draftReference(sourceId: string, result: unknown, subject?: unknown) {
      if (!result || typeof result !== 'object') return;
      const value = result as { draftId?: unknown; subject?: unknown };
      if (typeof value.draftId !== 'string' || !value.draftId) return;
      const accountId = sourceId.split(':')[0];
      if (!/^[a-f0-9-]{36}$/i.test(accountId)) return;
      const title = value.subject ?? subject;
      return { accountId, draftId: value.draftId, ...(typeof title === 'string' && { title }) };
    }
    return {
      when: (run: ConnectorRun) => (readOnly || run.writable) && run.sources.some(source => source.kind === kind && canUse(source, access)),
      definition: defineTool({
        name, description, parameters: { source_id: required, ...fields }, output,
        ...(presentsDraft && { presentationMeta: (args: { source_id: string; subject?: string; body_offset?: number }, value: string) => {
          if (args.body_offset) return null;
          const reference = draftReference(args.source_id, JSON.parse(value), args.subject);
          return reference ? { kind: 'chat-artifact', artifact: { kind: 'email_draft', ...reference } } : null;
        } }),
        async execute({ source_id, ...fields }, exec) {
          const args = fields as Record<string, unknown>;
          const run = exec.agent && active(exec.agent.id);
          const source = run?.sources.find(item => item.id === source_id && item.kind === kind && canUse(item, access));
          if (!run || !source || exec.parent || (!readOnly && !run.writable)) throw new Error('Select an enabled source from connector_sources.');

          const resourceId = resource && typeof args[resource] === 'string' ? args[resource] : undefined;
          const requestId = createHash('sha256').update(JSON.stringify(['chat', exec.agent!.id, exec.callId, name])).digest('hex');
          const send = <T,>(action: string, input: object = {}) => call<{result: T}>('actions', exec.signal, {
            action, sourceId: source.id, resourceId, requestId, input,
          });

          if (access === 'calendarWrite') {
            const { subject, start, end } = args;
            if (resource && !resourceId?.trim()) throw new Error('Provide the exact event ID to update.');
            if (resource && subject === undefined && start === undefined && end === undefined) {
              throw new Error('Provide a subject, start or end to update.');
            }
            if ((!resource || subject !== undefined) && (typeof subject !== 'string' || !subject.trim() || subject.length > 512)) {
              throw new Error('Provide a title of up to 512 characters.');
            }
            for (const value of [start, end]) {
              if (resource && value === undefined) continue;
              if (typeof value !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/i.test(value) || !Number.isFinite(Date.parse(value))) {
                throw new Error('Provide ISO 8601 times with UTC offsets.');
              }
            }
            if (typeof start === 'string' && typeof end === 'string' && Date.parse(end) <= Date.parse(start)) {
              throw new Error('The calendar event must end after it starts.');
            }
            const verb = resourceId ? 'Update personal appointment ' + resourceId + ' for ' : 'Create a personal appointment for ';
            const changes = [subject && 'Title: ' + subject, start && 'Start: ' + start, end && 'End: ' + end].filter(Boolean);
            if (!await run.confirm(verb + source.email + '?\n\n' + changes.join('\n'), exec.signal)) return '{"status":"cancelled"}';
          }
          if (resource) delete args[resource];
          let result: unknown;
          try {
            ({ result } = await send(command, args));
          } catch (error) {
            await settle(run, exec.signal, true);
            throw error;
          }
          await settle(run, exec.signal, false);
          const reference = presentsDraft && !args.body_offset && draftReference(source_id, result, args.subject);
          if (reference && recordDraft) {
            try { recordDraft(reference, exec.agent!.id); }
            catch { console.warn('[agent-chat] Could not register an email draft in the shared library'); }
          }
          return JSON.stringify(result);
        },
      }),
    };
  }

  function available(source: Source) {
    if (!['outlook', 'gmail', 'google-chat'].includes(source.provider)) return false;
    return canUse(source, 'read') || canUse(source, 'draft') || canUse(source, 'send') || canUse(source, 'calendarWrite');
  }

  const tools = [
    {
      when: (run: ConnectorRun) => run.sources.some(available),
      definition: defineTool({
        name: 'connector_sources', parameters: {}, output,
        description: connectorDescriptions.connector_sources,
        async execute(_args, { agent, parent }) {
          const run = agent && active(agent.id);
          if (!run || parent) throw new Error('Connectors are unavailable in this turn.');
          return JSON.stringify(run.sources.filter(available).map(source => ({
            id: source.id, kind: source.kind, provider: source.provider, label: source.label, email: source.email,
            read: canUse(source, 'read'), draft: run.writable && canUse(source, 'draft'), sendEmail: run.writable && canUse(source, 'send'),
            editCalendar: run.writable && canUse(source, 'calendarWrite'),
          })));
        },
      }),
    },
    action('connector_list_recent_mail', connectorDescriptions.connector_list_recent_mail, 'mail', 'read', 'list_recent_mail', mailFilters),
    action('connector_search_mail', connectorDescriptions.connector_search_mail, 'mail', 'read', 'search_mail',
      { ...mailFilters, query: optional, from: optional, subject: optional }),
    action('connector_read_mail', connectorDescriptions.connector_read_mail, 'mail', 'read', 'read_mails',
      { message_ids: ids, message_id: optional, body_offset: integer }, 'message_id'),
    action('connector_read_mail_thread', connectorDescriptions.connector_read_mail_thread, 'mail', 'read', 'read_mail_thread',
      { thread_id: required, cursor: optional }),
    action('connector_read_mail_attachment', connectorDescriptions.connector_read_mail_attachment, 'mail', 'read', 'read_mail_attachment',
      { message_id: required, attachment_id: required, page: integer, offset: integer, sheet: optional, range: optional, ocr: flag }, 'message_id'),
    action('connector_read_email_draft', connectorDescriptions.connector_read_email_draft, 'mail', 'draftRead', 'read_mail_draft',
      { draft_id: required, body_offset: integer }, 'draft_id'),
    action('connector_create_email_draft', connectorDescriptions.connector_create_email_draft, 'mail', 'draft', 'create_mail_draft', composeFields, 'message_id'),
    action('connector_update_email_draft', connectorDescriptions.connector_update_email_draft, 'mail', 'draft', 'update_mail_draft',
      { ...draftFields, draft_id: required, version: optional }, 'draft_id'),
    action('connector_send_email', connectorDescriptions.connector_send_email, 'mail', 'send', 'send_mail', composeFields, 'message_id'),
    action('connector_send_email_draft', connectorDescriptions.connector_send_email_draft, 'mail', 'send', 'send_mail_draft', { draft_id: required }, 'draft_id'),
    action('connector_list_calendar', connectorDescriptions.connector_list_calendar, 'calendar', 'read', 'list_calendar',
      { start: optional, end: optional }),
    action('connector_create_calendar_event', connectorDescriptions.connector_create_calendar_event, 'calendar', 'calendarWrite', 'create_calendar_event', eventFields),
    action('connector_update_calendar_event', connectorDescriptions.connector_update_calendar_event, 'calendar', 'calendarWrite', 'update_calendar_event',
      { event_id: required, subject: optional, start: optional, end: optional }, 'event_id'),
    action('connector_list_conversations', connectorDescriptions.connector_list_conversations, 'chat', 'read', 'list_conversations',
      { ...chatPage, type: chatConversationType, participant: optional }),
    action('connector_list_chat_messages', connectorDescriptions.connector_list_chat_messages, 'chat', 'read', 'list_chat_messages',
      { ...chatPage, ...chatTime, conversation_id: required }),
    action('connector_search_chat_messages', connectorDescriptions.connector_search_chat_messages, 'chat', 'read', 'search_chat_messages',
      { ...chatPage, ...chatTime, query: optional, conversation_id: optional, sender: optional }),
    action('connector_read_chat_messages', connectorDescriptions.connector_read_chat_messages, 'chat', 'read', 'read_chat_messages',
      { message_ids: ids, message_id: optional, body_offset: integer, attachment_offset: integer, context: integer }, 'message_id'),
    action('connector_read_chat_thread', connectorDescriptions.connector_read_chat_thread, 'chat', 'read', 'read_chat_thread',
      { ...chatPage, ...chatTime, thread_id: required }),
    action('connector_read_chat_attachment', connectorDescriptions.connector_read_chat_attachment, 'chat', 'read', 'read_chat_attachment',
      { message_id: required, attachment_id: required, page: integer, offset: integer, sheet: optional, range: optional, ocr: flag }, 'message_id'),
  ];

  return {
    tools,
    async sources(signal: AbortSignal): Promise<Source[]> {
      const { sources } = await call<{sources: Source[]}>('sources', signal);
      return sources.filter(available);
    },
  };
}
