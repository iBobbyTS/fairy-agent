import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { normalizeSchedule, occurrences, type TaskSchedule } from '../../../../packages/runtime/schedule.mjs';
import { deadline } from './deadline.mjs';

export type { TaskSchedule };

// Where an occurrence runs.
export type TaskTarget =
  // A fresh chat for every occurrence. Its title and filing are fixed when the task is created.
  { kind: 'new_chat'; title: string; organization: 'none'; collectionId: null }
  | { kind: 'new_chat'; title: string; organization: 'group' | 'project'; collectionId: string }
  // An existing chat. An occurrence lands on its default branch and queues while that branch is busy.
  | { kind: 'thread'; threadId: string }
  // An Ambient assistant that receives the scheduled task in a separate run.
  | { kind: 'ambient'; assistantId: string };

export type TaskRun = {
  id: string;
  dueAt: number;
  startedAt: number;
  finishedAt?: number;
  status: 'running' | 'delivered' | 'completed' | 'failed' | 'interrupted';
  threadId?: string;
  assistantId?: string;
  detail?: string;
};

export interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  schedule: TaskSchedule;
  target: TaskTarget;
  enabled: boolean;
  nextRunAt: number | null;
  sourceThreadId?: string;
  runs: TaskRun[];
}

export class ScheduledTaskError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function nextScheduledTime(schedule: TaskSchedule, after: number): number | null {
  return occurrences(taskSchedule(schedule), after)[0] ?? null;
}

function text(input: unknown, label: string, max: number) {
  if (typeof input !== 'string' || !input.trim() || input.length > max) {
    throw new ScheduledTaskError(400, `Enter a ${label} up to ${max} characters.`);
  }
  return input.trim();
}

export function taskSchedule(input: unknown): TaskSchedule {
  try { return normalizeSchedule(input); }
  catch (error) {
    const reason = error instanceof Error ? error.message : 'Invalid schedule';
    throw new ScheduledTaskError(400, reason.replace('Invalid start date', 'Invalid date'));
  }
}

function nextRequired(schedule: TaskSchedule, now: number) {
  const next = nextScheduledTime(schedule, now);
  if (next === null) throw new ScheduledTaskError(400, 'Choose a time in the future.');
  return next;
}

type RunTask = (task: Readonly<ScheduledTask>, reportThread: (id: string) => void, signal: AbortSignal) =>
  Promise<{ status: 'delivered' | 'completed' | 'failed' | 'interrupted'; detail?: string }>;

type ResolveTarget = (target: TaskTarget, current?: TaskTarget) => TaskTarget;
const reference = /^[A-Za-z0-9_-]{1,160}$/;

// Stored tasks and their conversation cards share the same target representation.
export function taskTarget(input: unknown): TaskTarget {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ScheduledTaskError(400, 'Choose where the task runs: a new chat, an existing chat, or an Ambient assistant.');
  }
  const fields = input as Record<string, unknown>;
  const { kind } = fields;
  if (kind === 'new_chat') {
    const { organization, collectionId } = fields;
    if (organization !== 'none' && organization !== 'group' && organization !== 'project') {
      throw new ScheduledTaskError(400, 'File each new chat in a group, a project, or none.');
    }
    const title = text(fields.title, 'chat title', 120);
    if (organization === 'none' && collectionId === null) return { kind, title, organization, collectionId };
    if (organization === 'none' || typeof collectionId !== 'string' || !reference.test(collectionId)) {
      throw new ScheduledTaskError(400, 'Choose the ' + organization + ' that holds each new chat.');
    }
    return { kind, title, organization, collectionId };
  }
  const key = kind === 'thread' ? 'threadId' : kind === 'ambient' ? 'assistantId' : undefined;
  const value = key && fields[key];
  if (!key || typeof value !== 'string' || !reference.test(value)) {
    throw new ScheduledTaskError(400, 'Choose the existing chat or the Ambient assistant the task runs in.');
  }
  return kind === 'thread' ? { kind: 'thread', threadId: value } : { kind: 'ambient', assistantId: value };
}

function requestedTarget(input: unknown) {
  if (!input || typeof input !== 'object') return taskTarget(input);
  const { kind, title, organization, collection_id, thread_id, assistant_id } = input as Record<string, unknown>;
  return taskTarget({ kind, title, organization, collectionId: collection_id ?? null, threadId: thread_id, assistantId: assistant_id });
}

const taskFields = ['name', 'prompt', 'schedule', 'target'];
const savedFields = new Set([...taskFields, 'id', 'enabled', 'nextRunAt', 'sourceThreadId', 'runs']);

function checkInput(input: Record<string, unknown>) {
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new ScheduledTaskError(400, 'Choose whether the task should run.');
  }
  if (Object.keys(input).some(key => !taskFields.includes(key) && key !== 'enabled')) {
    throw new ScheduledTaskError(400, 'Unexpected scheduled task field.');
  }
}

function checkSaved(task: ScheduledTask) {
  if (!task || typeof task !== 'object' || Object.keys(task).some(key => !savedFields.has(key)) ||
      typeof task.id !== 'string' || !reference.test(task.id) || typeof task.enabled !== 'boolean' ||
      (task.nextRunAt !== null && !Number.isFinite(task.nextRunAt)) || !Array.isArray(task.runs)) {
    throw new Error('Invalid scheduled task.');
  }
  text(task.name, 'task name', 120);
  text(task.prompt, 'task instruction', 8000);
  task.schedule = taskSchedule(task.schedule);
  taskTarget(task.target);
}

export function createScheduledTasks(path: string, runTask: RunTask, now = Date.now, resolveTarget: ResolveTarget = target => target) {
  let tasks: ScheduledTask[];
  let worker: AbortController | undefined;
  let running = false;
  let started = false;
  const arm = deadline(() => {
    void runDue().catch(() => {
      console.error('[agent-chat] Scheduled task could not be saved');
      if (started) arm(now() + 60_000);
    });
  }, now);

  function commit(value: ScheduledTask[]) {
    writeFileSync(path + '.new', JSON.stringify(value), { mode: 0o600 });
    renameSync(path + '.new', path);
    tasks = value;
  }
  try {
    tasks = JSON.parse(readFileSync(path, 'utf8')) as ScheduledTask[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    tasks = [];
  }
  // Validate the entire file before settling interrupted runs or arming any deadline.
  if (!Array.isArray(tasks)) throw new Error('Invalid scheduled tasks file.');
  tasks.forEach(checkSaved);
  if (tasks.some(task => task.runs.some(run => run.status === 'running'))) {
    commit(tasks.map(task => ({
      ...task, runs: task.runs.map(run => run.status !== 'running' ? run : {
        ...run, status: 'interrupted', finishedAt: now(), detail: 'Chat restarted during this run.',
      }),
    })));
  }

  function get(id: string) {
    const task = tasks.find(item => item.id === id);
    if (!task) throw new ScheduledTaskError(404, 'Scheduled task not found.');
    return task;
  }

  function save(task: ScheduledTask) {
    const existing = tasks.some(item => item.id === task.id);
    commit(existing ? tasks.map(item => item.id === task.id ? task : item) : [...tasks, task]);
    scheduleNext();
    return task;
  }

  function nameAndPrompt(input: Record<string, unknown>, current?: Pick<ScheduledTask, 'name' | 'prompt'>) {
    return {
      name: text(input.name ?? current?.name, 'task name', 120),
      prompt: text(input.prompt ?? current?.prompt, 'task instruction', 8000),
    };
  }

  // Saving a task from a conversation takes effect at once. A retried identical creation returns the same task.
  function create(input: Record<string, unknown>, sourceThreadId?: string) {
    checkInput(input);
    const schedule = taskSchedule(input.schedule);
    const fields = nameAndPrompt(input);
    const enabled = input.enabled !== false;
    const nextRunAt = enabled ? nextRequired(schedule, now()) : null;
    const target = resolveTarget(requestedTarget(input.target));
    const same = (task: ScheduledTask) => task.enabled === enabled && !task.runs.length && task.sourceThreadId === sourceThreadId &&
      task.name === fields.name && task.prompt === fields.prompt &&
      JSON.stringify(task.schedule) === JSON.stringify(schedule) && JSON.stringify(task.target) === JSON.stringify(target);
    return tasks.find(same) ?? save({ id: randomUUID(), ...fields, schedule, target, sourceThreadId,
      enabled, nextRunAt, runs: [] });
  }

  function requireIdle(task: ScheduledTask) {
    if (task.runs[0]?.status === 'running') throw new ScheduledTaskError(409, 'Wait for the current run to finish.');
  }

  function update(id: string, input: Record<string, unknown>) {
    checkInput(input);
    const task = get(id);
    requireIdle(task);
    const fields = nameAndPrompt(input, task);
    const schedule = input.schedule === undefined ? task.schedule : taskSchedule(input.schedule);
    const target = input.target === undefined ? task.target : resolveTarget(requestedTarget(input.target), task.target);
    const enabled = typeof input.enabled === 'boolean' ? input.enabled : task.enabled;
    const changed = JSON.stringify(schedule) !== JSON.stringify(task.schedule) ||
      JSON.stringify(target) !== JSON.stringify(task.target);
    let nextRunAt: number | null = null;
    if (enabled && (changed || !task.enabled || task.nextRunAt === null)) nextRunAt = nextRequired(schedule, now());
    else if (enabled) nextRunAt = task.nextRunAt;
    return save({ ...task, ...fields, schedule, target, enabled, nextRunAt });
  }

  function remove(id: string) {
    requireIdle(get(id));
    commit(tasks.filter(task => task.id !== id));
    scheduleNext();
  }

  function scheduleNext() {
    if (!started || running) return;
    let next = Infinity;
    for (const task of tasks) {
      if (task.enabled && task.nextRunAt !== null) next = Math.min(next, task.nextRunAt);
    }
    arm(next);
  }

  function record(taskId: string, run: TaskRun) {
    const current = get(taskId);
    save({ ...current, runs: current.runs.map(item => item.id === run.id ? run : item) });
  }

  async function runDue() {
    if (running) return;
    arm();
    const time = now();
    const due = tasks.filter(task => task.enabled && task.nextRunAt !== null && task.nextRunAt <= time)
      .sort((a, b) => a.nextRunAt! - b.nextRunAt!)[0];
    if (!due) {
      scheduleNext();
      return;
    }
    running = true;
    const controller = new AbortController();
    worker = controller;
    let entry: TaskRun = { id: randomUUID(), dueAt: due.nextRunAt!, startedAt: time, status: 'running',
      ...(due.target.kind === 'ambient' && { assistantId: due.target.assistantId }) };
    try {
      save({ ...due, nextRunAt: nextScheduledTime(due.schedule, time), runs: [entry, ...due.runs].slice(0, 20) });
      let outcome: Awaited<ReturnType<RunTask>>;
      try {
        outcome = await runTask(due, threadId => {
          entry = { ...entry, threadId };
          record(due.id, entry);
        }, controller.signal);
      } catch {
        outcome = controller.signal.aborted
          ? { status: 'interrupted', detail: 'Chat shut down during this run.' }
          : { status: 'failed', detail: 'Chat could not run this task.' };
      }
      record(due.id, { ...entry, ...outcome, finishedAt: now() });
    } finally {
      worker = undefined;
      running = false;
      scheduleNext();
    }
  }

  return {
    list: () => tasks,
    get, create, update, remove, runDue,
    start() {
      started = true;
      scheduleNext();
      return () => {
        started = false;
        arm();
        worker?.abort();
      };
    },
  };
}

export type ScheduledTasksService = ReturnType<typeof createScheduledTasks>;
