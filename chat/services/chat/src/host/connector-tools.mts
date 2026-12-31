import { connectorActions, connectorSources, type ConnectorAction } from '../../../../packages/runtime/connector.mjs';
import { createHash } from 'node:crypto';
import { defineTool } from '../../../../packages/runtime/tools.mjs';

type Source = {
  id: string;
  kind: ConnectorAction<'chat'>['kind'];
  provider: 'gmail' | 'google-chat' | 'outlook';
  label: string;
  email: string;
  readEnabled?: boolean;
  draftEnabled?: boolean;
  allowAutoReply?: boolean;
  calendarWrite?: boolean;
};
type Access = ConnectorAction<'chat'>['access'];
export type ConnectorRun = {
  writable: boolean;
  sources: Source[];
  confirm: (prompt: string, signal: AbortSignal) => Promise<boolean>;
  // Reads the settings of the accounts again, for a turn that is still running.
  reload?: (signal: AbortSignal) => Promise<Source[]>;
  loadedAt?: number;
};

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
    const attachment = body && 'action' in body && ['read_mail_attachment', 'read_chat_attachment'].includes(String(body.action));
    const timeout = attachment ? 240_000 + 120_000 : body ? 45_000 : 25_000;
    const result = await fetcher(new URL('/internal/chat/v1/' + path, endpoint), {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }), redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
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

  function action({ name, description, parameters, kind, access, request }: ConnectorAction<'chat'>) {
    const readOnly = access === 'read' || access === 'draftRead';
    const presentsDraft = access === 'draft' || access === 'draftRead';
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
        name, description, parameters, output,
        ...(presentsDraft && { presentationMeta: (args: { source_id: string; subject?: string; body_offset?: number }, value: string) => {
          if (args.body_offset) return null;
          const reference = draftReference(args.source_id, JSON.parse(value), args.subject);
          return reference ? { kind: 'chat-artifact', artifact: { kind: 'email_draft', ...reference } } : null;
        } }),
        async execute(fields, exec) {
          const payload = request(fields);
          const { sourceId, resourceId, input: args } = payload;
          const run = exec.agent && active(exec.agent.id);
          const source = run?.sources.find(item => item.id === sourceId && item.kind === kind && canUse(item, access));
          if (!run || !source || exec.parent || (!readOnly && !run.writable)) throw new Error('Select an enabled source from connector_sources.');

          const requestId = createHash('sha256').update(JSON.stringify(['chat', exec.agent!.id, exec.callId, name])).digest('hex');

          if (access === 'calendarWrite') {
            const updating = payload.action === 'update_calendar_event';
            const { subject, start, end } = args;
            if (updating && !resourceId?.trim()) throw new Error('Provide the exact event ID to update.');
            if (updating && subject === undefined && start === undefined && end === undefined) {
              throw new Error('Provide a subject, start or end to update.');
            }
            if ((!updating || subject !== undefined) && (typeof subject !== 'string' || !subject.trim() || subject.length > 512)) {
              throw new Error('Provide a title of up to 512 characters.');
            }
            for (const value of [start, end]) {
              if (updating && value === undefined) continue;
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
          let result: unknown;
          try {
            ({ result } = await call<{ result: unknown }>('actions', exec.signal, { ...payload, requestId }));
          } catch (error) {
            await settle(run, exec.signal, true);
            throw error;
          }
          await settle(run, exec.signal, false);
          const reference = presentsDraft && !args.body_offset && draftReference(sourceId, result, args.subject);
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
        ...connectorSources, output,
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
    ...connectorActions('chat').map(action),
  ];

  return {
    tools,
    async sources(signal: AbortSignal): Promise<Source[]> {
      const { sources } = await call<{sources: Source[]}>('sources', signal);
      return sources.filter(available);
    },
  };
}
