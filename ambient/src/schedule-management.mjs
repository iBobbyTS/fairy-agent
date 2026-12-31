import { scheduleManager } from '../../chat/packages/runtime/schedule-tools.mjs';
import { HttpError, id } from './interop.mjs';

// Keep the native representation on disk and on older conversation cards.
function nativeTarget(target) {
  if (target.kind === 'ambient') return { module: 'ambient', assistantId: target.assistantId };
  if (target.kind === 'thread') return { module: 'chat', threadId: target.threadId };
  const { title, organization, collectionId } = target;
  return { module: 'chat', newChat: { title, organization, ...(collectionId && { collectionId }) } };
}

export function scheduleCard({ id, owner, assistantId, name, prompt, schedule, target, nextRunAt, enabled }, action) {
  return { id, owner, assistantId, name, action, task: prompt, schedule, target: nativeTarget(target), enabled,
    nextRunAt: nextRunAt === null ? null : new Date(nextRunAt).toISOString() };
}

function requested({ prompt, target, assistantId, ...fields }) {
  if (prompt !== undefined) fields.task = prompt;
  if (target !== undefined) {
    if (!target || !['ambient', 'thread', 'new_chat'].includes(target.kind)) throw new HttpError(400, 'Invalid target.');
    const { kind, ...selection } = target;
    if (kind === 'thread' && !selection.thread_id || kind === 'new_chat' && selection.thread_id !== undefined ||
        kind === 'ambient' && !selection.assistant_id) throw new HttpError(400, 'Invalid target selection.');
    fields.target = { ...selection, module: kind === 'ambient' ? 'ambient' : 'chat' };
  }
  return fields;
}

function history(run) {
  // Do not export event payloads, prompts, subagent data, file contents or successful run output.
  const problem = run.error ?? (['failed', 'skipped', 'cancelled'].includes(run.status) ? run.result : undefined);
  return { id: run.id, status: run.status, dueAt: Date.parse(run.scheduledAt ?? run.createdAt),
    startedAt: Date.parse(run.startedAt ?? run.createdAt), ...(run.finishedAt && { finishedAt: Date.parse(run.finishedAt) }),
    ...(typeof problem === 'string' && { detail: problem.slice(0, 500) }),
    ...(run.delivery === 'chat' ? { requestId: run.requestId } : { assistantId: run.assistantId }) };
}

export function ambientSchedules({ store, peers, now, saveSchedule, schedule, storedTarget, removeTrigger }) {
  function view(saved) {
    const { id, assistantId, name, task, schedule, nextRunAt, enabled } = saved;
    const selection = storedTarget(saved);
    const target = selection.module === 'ambient' ? { kind: 'ambient', assistantId: selection.assistantId ?? assistantId }
      : selection.threadId ? { kind: 'thread', threadId: selection.threadId }
        : { kind: 'new_chat', ...selection.newChat, collectionId: selection.newChat.collectionId ?? null };
    return { id, owner: 'ambient', assistantId, name: name ?? '', prompt: task, schedule, target, enabled,
      nextRunAt: nextRunAt ? Date.parse(nextRunAt) : null, runs: store.ruleRuns(assistantId, id).map(history) };
  }
  const event = rule => ({ ...rule, owner: 'ambient', readOnly: true });
  return scheduleManager('ambient', (action, taskId, input, speaker) => {
    if (action === 'list') {
      const rules = store.all('rule');
      return { tasks: rules.filter(rule => rule.type === 'schedule').map(view),
        events: rules.filter(rule => rule.type === 'connector').map(event) };
    }
    if (action === 'create') {
      if (!input.target) throw new HttpError(400, 'Choose a scheduled task target.');
      const owner = id(input.assistantId ?? speaker ?? input.target.assistant_id, 'owning Assistant');
      return view(saveSchedule(owner, requested(input)));
    }
    const rule = store.get('rule', taskId);
    if (rule?.type === 'connector') {
      if (action !== 'view') throw new HttpError(403, 'Event rules are read-only.');
      return event(rule);
    }
    const saved = schedule(taskId);
    if (action === 'edit') return view(saveSchedule(saved.assistantId, requested(input), saved));
    const result = view(saved);
    if (action === 'delete') removeTrigger(saved.assistantId, taskId);
    return result;
  }, (path, request, signal) => peers.chat(path, request, signal), HttpError, now);
}
