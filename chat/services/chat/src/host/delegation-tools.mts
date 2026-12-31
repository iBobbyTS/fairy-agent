import { ambientSearch, ambientExcerpt } from '../../../../packages/runtime/ambient-history.mjs';
import { defineTool } from '../../../../packages/runtime/tools.mjs';
import { handoffTools } from '../../../../packages/runtime/handoff.mjs';
import type { SessionId } from '../../../../packages/runtime/session.mjs';
import { identifier, type createDelegations, type Target } from './delegations.mjs';

type Delegations = Pick<ReturnType<typeof createDelegations>, 'remote' | 'enqueue' | 'get' | 'list'>;
type Origin = { threadId: string; branchId: string };

const text = { schema: { type: 'string' } as const, render: (_args: unknown, result: string) => [{ type: 'text' as const, text: result }] };

/** The description of an Ambient assistant is its standing instruction, shortened so the list stays compact. */
export function listedAssistants(value: unknown) {
  const list = (value ?? {}) as { assistants?: unknown };
  const assistants = (Array.isArray(list.assistants) ? list.assistants : []).flatMap(item => {
    const assistant = item as { id?: unknown; name?: unknown; instruction?: unknown; preset?: unknown } | null;
    if (typeof assistant?.id !== 'string' || typeof assistant.name !== 'string') return [];
    const description = typeof assistant.instruction === 'string' ? assistant.instruction.trim() : '';
    return [{ id: assistant.id, name: assistant.name, ...(assistant.preset === 'code_manager' && { preset: assistant.preset }), description: description ? description.slice(0, 400) : '' }];
  });
  return assistants.length ? { assistants } : { assistants, note: 'No Ambient assistant exists yet.' };
}

/** Finding a target, delegating to it, and reading the receipt. Tool names carry no product name. */
export function delegationTools(delegations: Delegations, origin: (agentId: SessionId) => Origin, allowed: (agentId: SessionId, module: Target['module']) => boolean) {
  const [assistants, computers, delegate, status, list] = handoffTools('chat');
  return [
    defineTool({
      ...assistants,
      output: text,
      async execute() {
        return JSON.stringify(listedAssistants(await delegations.remote('ambient', '/api/ambient/assistants')));
      },
    }),
    defineTool({
      ...computers,
      output: text,
      async execute({ device_id }) {
        return JSON.stringify(await delegations.remote('code', '/internal/v1/code-targets' + (device_id ? '/' + identifier(device_id) : '')));
      },
    }),
    defineTool({
      ...delegate,
      output: { ...text, presentationMeta: (args, result) => ({
        kind: 'handoff', requestId: JSON.parse(result).requestId, module: args.module, title: args.instruction.slice(0, 160),
      }) },
      async execute({ module, instruction, assistant_id, device_id, workspace_id, session_id }, { agent }) {
        if (!agent || !allowed(agent.id, module)) throw new Error('This turn cannot delegate another task.');
        const target: Target = module === 'ambient' ? { module, assistantId: identifier(assistant_id) }
          : { module: 'code', deviceId: identifier(device_id), workspaceId: identifier(workspace_id),
            ...(session_id && { sessionId: identifier(session_id) }) };
        return JSON.stringify(delegations.enqueue(origin(agent.id), target, instruction));
      },
    }),
    defineTool({
      ...status,
      output: text,
      async execute({ request_id }, { agent }) {
        const receipt = agent && delegations.get(identifier(request_id), origin(agent.id));
        if (!receipt) throw new Error('Task not found in this branch.');
        return JSON.stringify(receipt);
      },
    }),
    defineTool({
      ...list, output: text,
      async execute(_args, { agent }) {
        if (!agent) throw new Error('A Chat branch is required.');
        return JSON.stringify(delegations.list(origin(agent.id)));
      },
    }),
  ];
}

/** Both products use the same history contract. Only Ambient resolves visible messages. */
export function ambientMessageSearch(delegations: Pick<Delegations, 'remote'>) {
  return defineTool({ ...ambientSearch, output: text,
    async execute(args, { signal }) { return JSON.stringify(await delegations.remote('ambient', '/internal/v1/messages/search', args, signal)); },
  });
}

export function ambientMessageExcerpt(delegations: Pick<Delegations, 'remote'>) {
  return defineTool({ ...ambientExcerpt, output: text,
    async execute(args, { signal }) { return JSON.stringify(await delegations.remote('ambient', '/internal/v1/messages/excerpt', args, signal)); },
  });
}
