import { defineTool } from '../../../../packages/runtime/tools.mjs';
import type { JsonValue } from '../../../../packages/runtime/index.mjs';
import type { ScheduledTask, ScheduledTasksService } from './scheduled-tasks.mjs';

const output = {
  schema: { type: 'object' as const, properties: {
    text: { type: 'string' as const, required: true as const },
    card: { type: 'object' as const, additionalProperties: true as const },
  }, additionalProperties: false as const },
  render: (_args: unknown, result: { text: string }) => [{ type: 'text' as const, text: result.text }],
  // The conversation shows the card of a created, edited, or deleted task. It carries every field, because a
  // stored result is read again later.
  presentationMeta: (_args: unknown, result: { card?: Record<string, JsonValue> }) =>
    result.card ? { kind: 'chat-scheduled-task', task: result.card } : null,
};
const taskId = { type: 'string', required: true, description: 'Exact scheduled task ID.' } as const;
const taskName = { type: 'string', description: 'Short title of the scheduled task.' } as const;
const prompt = { type: 'string', description: 'Complete instruction for one run. Include the context it needs and omit credentials.' } as const;
const schedule = {
  type: 'object',
  properties: {
    frequency: { type: 'string', enum: ['once', 'daily', 'weekly'], required: true },
    timeZone: { type: 'string', description: 'The user’s IANA time zone, such as America/Edmonton. Ask if it is unknown.', required: true },
    time: { type: 'string', description: 'Local wall time in 24-hour HH:mm format.', required: true },
    date: { type: 'string', description: 'Local YYYY-MM-DD. Required for a one-time task.' },
    weekdays: { type: 'array', items: { type: 'integer' }, description: 'Required weekly. Sunday is 0, Saturday is 6.' },
  },
  additionalProperties: false,
  description: 'When one run starts.',
} as const;
const target = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['new_chat', 'thread', 'ambient'], required: true,
      description: 'new_chat starts a fresh chat for every run. thread runs in a chat that already exists. ambient runs in an Ambient assistant.' },
    title: { type: 'string', description: 'new_chat: required. The title of every chat the task starts.' },
    organization: { type: 'string', enum: ['none', 'group', 'project'],
      description: 'new_chat: required. Where each chat is filed. Choose none unless the user names a group or project.' },
    collection_id: { type: 'string', description: 'new_chat with a group or project: its exact ID from chat_list_project.' },
    thread_id: { type: 'string', description: 'thread: the ID of the existing chat, from chat_list_project or search_chats.' },
      assistant_id: { type: 'string', description: 'ambient: the ID from list_ambient_assistants.' },
  },
  additionalProperties: false,
  description: 'Where each run happens.',
} as const;
const enabled = { type: 'boolean', description: 'false pauses the task. true resumes it.' } as const;

function view(task: ScheduledTask) {
  const { runs, approvalId: _approval, pendingEdit, ...rest } = task;
  return { ...rest, nextRunAt: rest.nextRunAt === null ? null : new Date(rest.nextRunAt).toISOString(),
    pendingEdit: pendingEdit && { name: pendingEdit.name, prompt: pendingEdit.prompt, schedule: pendingEdit.schedule },
    lastRun: runs[0] ? { status: runs[0].status, finishedAt: runs[0].finishedAt } : null };
}

function card(task: ScheduledTask, action: 'created' | 'edited' | 'deleted'): Record<string, JsonValue> {
  const { frequency, timeZone, time, date, weekdays } = task.schedule;
  return { id: task.id, action, name: task.name, prompt: task.prompt, target: task.target ?? null,
    schedule: { frequency, timeZone, time, ...(date && { date }), ...(weekdays && { weekdays }) },
    nextRunAt: task.nextRunAt === null ? null : new Date(task.nextRunAt).toISOString(), enabled: task.enabled };
}

export function scheduledTaskTools(tasks: ScheduledTasksService, sourceThread: (sessionId: string) => string | undefined) {
  function source(agent: { id: string } | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    const thread = agent && sourceThread(agent.id);
    if (!thread) throw new Error('Scheduled task management is only available in a user chat.');
    return thread;
  }
  const created = (task: ScheduledTask, action: 'created' | 'edited' | 'deleted') => ({ text: JSON.stringify(view(task)), card: card(task, action) });

  return [
    defineTool({
      name: 'list_scheduled_tasks',
      description: 'List the scheduled tasks of the user with where each one runs, whether it is enabled, and its next run. Use it when the user asks about existing tasks. Do not call it to read back a task you just created or changed.',
      parameters: {},
      output,
      async execute(_args, { agent, signal }) {
        source(agent, signal);
        return { text: JSON.stringify(tasks.list().map(view)) };
      },
    }),
    defineTool({
      name: 'view_scheduled_task',
      description: 'Read the instruction, schedule, target, latest run, and a change that still awaits the user in the panel. Use it for a known task ID. Do not call it to verify a task you just created or changed.',
      parameters: { taskId },
      output,
      async execute({ taskId }, { agent, signal }) {
        source(agent, signal);
        return { text: JSON.stringify(view(tasks.get(taskId))) };
      },
    }),
    defineTool({
      name: 'create_scheduled_task',
      description: 'Create a scheduled task from what the user asked for. It takes effect at once and the conversation shows its card, so do not ask for an approval and do not read the task back. For new_chat, give the title of each chat it starts and where the chats are filed. For thread, use the ID of the existing chat. For ambient, use the ID from the ambient tool.',
      parameters: { name: { ...taskName, required: true }, prompt: { ...prompt, required: true },
        schedule: { ...schedule, required: true }, target: { ...target, required: true } },
      output,
      async execute(input, { agent, signal }) {
        return created(tasks.create(input, source(agent, signal)), 'created');
      },
    }),
    defineTool({
      name: 'edit_scheduled_task',
      description: 'Change an existing scheduled task as the user asked. The change replaces the task at once and the conversation shows its card. Supply only the fields that change, including target to move the task to another chat or assistant. Do not read the task back to verify.',
      parameters: { taskId, name: taskName, prompt, schedule, target, enabled },
      output,
      async execute({ taskId, ...input }, { agent, signal }) {
        source(agent, signal);
        return created(tasks.update(taskId, input), 'edited');
      },
    }),
    defineTool({
      name: 'delete_scheduled_task',
      description: 'Delete an existing scheduled task and its run history by exact ID, and show its card as deleted. Use it only when the user explicitly asks to delete the task itself. To pause a task, use edit_scheduled_task with enabled false.',
      parameters: { taskId },
      output,
      async execute({ taskId }, { agent, signal }) {
        source(agent, signal);
        const task = tasks.get(taskId);
        tasks.remove(taskId);
        return created(task, 'deleted');
      },
    }),
  ];
}
