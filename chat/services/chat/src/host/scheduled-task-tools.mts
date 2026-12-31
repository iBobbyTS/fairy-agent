import { defineTool } from '../../../../packages/runtime/tools.mjs';
import type { JsonValue } from '../../../../packages/runtime/index.mjs';
import { scheduleManager, scheduleTools, scheduleResult, type ScheduleRemote } from '../../../../packages/runtime/schedule-tools.mjs';
import { ScheduledTaskError, type ScheduledTask, type ScheduledTasksService } from './scheduled-tasks.mjs';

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
export function chatSchedules(tasks: ScheduledTasksService, remote: ScheduleRemote) {
  function view(task: ScheduledTask) {
    const { sourceThreadId, ...fields } = task;
    return { ...fields, owner: 'chat' };
  }
  return scheduleManager('chat', (action, id, input, source) => {
    if (action === 'list') return { tasks: tasks.list().map(view), events: [] };
    if (action === 'create') return view(tasks.create(input, source));
    if (action === 'edit') return view(tasks.update(id, input));
    const result = view(tasks.get(id));
    if (action === 'delete') tasks.remove(id);
    return result;
  }, remote, ScheduledTaskError);
}

export function scheduledTaskTools(tasks: ScheduledTasksService, sourceThread: (sessionId: string) => string | undefined,
  remote: ScheduleRemote = async () => { throw new ScheduledTaskError(503, 'Ambient is not configured.'); }) {
  const schedules = chatSchedules(tasks, remote);
  return scheduleTools.map(({ action, ...definition }) => defineTool({
    ...definition, output,
    async execute(input, { agent, signal, parent }) {
      const source = agent && !parent && sourceThread(agent.id);
      if (!source) throw new Error('Scheduled task management is only available in a user chat.');
      const value = await schedules.manage({ ...input, action }, signal, source);
      const text = JSON.stringify(scheduleResult(value));
      if (action === 'list' || action === 'view') return { text };
      const { id, owner, name, prompt, schedule, target, nextRunAt, enabled } = value as ScheduledTask & { owner: string };
      return { text, card: { id, owner, name, prompt, schedule, target, enabled,
        action: action === 'edit' ? 'edited' : action + 'd',
        nextRunAt: nextRunAt === null ? null : new Date(nextRunAt).toISOString() } };
    },
  }));
}
