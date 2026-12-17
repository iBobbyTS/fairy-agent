import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const DAY = 86_400_000;
const HOUR = 3_600_000;

// Where an occurrence runs. A task made before targets existed has none and starts a fresh unfiled chat.
export type TaskTarget =
  // A fresh chat for every occurrence. Its title and filing are fixed when the task is created.
  { kind: 'new_chat'; title: string; organization: 'none' | 'group' | 'project'; collectionId: string | null }
  // An existing chat. An occurrence lands on its default branch and queues while that branch is busy.
  | { kind: 'thread'; threadId: string }
  // An Ambient assistant, which starts the task when idle or takes it into its running conversation.
  | { kind: 'ambient'; assistantId: string };

export type TaskSchedule = {
  frequency: 'once' | 'daily' | 'weekly';
  timeZone: string;
  time: string;
  date?: string;
  weekdays?: number[];
};

export type TaskRun = {
  id: string;
  dueAt: number;
  startedAt: number;
  finishedAt?: number;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  threadId?: string;
  detail?: string;
};

export interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  schedule: TaskSchedule;
  target?: TaskTarget;
  pending: boolean;
  approvalId?: string;
  pendingEdit?: Pick<ScheduledTask, 'name' | 'prompt' | 'schedule' | 'sourceThreadId'> & { approvalId: string };
  enabled: boolean;
  nextRunAt: number | null;
  sourceThreadId?: string;
  runs: TaskRun[];
}

export class ScheduledTaskError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function formatter(timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
}

function localAsUtc(time: number, zone: Intl.DateTimeFormat) {
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(piece => piece.type === type)?.value);
  const parts = zone.formatToParts(time);
  return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'));
}

function wallTime(wall: number, zone: Intl.DateTimeFormat) {
  const candidates = new Set<number>();
  for (const sample of [wall - 36 * HOUR, wall, wall + 36 * HOUR]) {
    candidates.add(wall - (localAsUtc(sample, zone) - sample));
  }
  let exact = Infinity;
  let adjusted: { instant: number; local: number } | undefined;
  for (const instant of candidates) {
    const local = localAsUtc(instant, zone);
    if (local === wall) exact = Math.min(exact, instant);
    if (local > wall && (!adjusted || local < adjusted.local)) adjusted = { instant, local };
  }
  // Repeated local times run once, at the earlier instant. A skipped time shifts by the DST gap.
  return exact === Infinity ? adjusted?.instant ?? wall : exact;
}

function dateStart(date: string) {
  const parsed = Date.parse(date + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed) ||
      new Date(parsed).toISOString().slice(0, 10) !== date || date < '2000-01-01') {
    throw new ScheduledTaskError(400, 'Choose a valid date.');
  }
  return parsed;
}

export function nextScheduledTime(schedule: TaskSchedule, after: number): number | null {
  const zone = formatter(schedule.timeZone);
  const [hours, minutes] = schedule.time.split(':').map(Number);
  const time = hours * HOUR + minutes * 60_000;
  if (schedule.frequency === 'once') {
    const instant = wallTime(dateStart(schedule.date!) + time, zone);
    return instant > after ? instant : null;
  }
  const firstDay = Math.floor(localAsUtc(after, zone) / DAY) * DAY;
  for (let day = firstDay; day <= firstDay + 7 * DAY; day += DAY) {
    if (schedule.frequency === 'weekly' && !schedule.weekdays?.includes(new Date(day).getUTCDay())) continue;
    const instant = wallTime(day + time, zone);
    if (instant > after) return instant;
  }
  return null;
}

function text(input: unknown, label: string, max: number) {
  if (typeof input !== 'string' || !input.trim() || input.length > max) {
    throw new ScheduledTaskError(400, `Enter a ${label} up to ${max} characters.`);
  }
  return input.trim();
}

function scheduleOf(input: unknown): TaskSchedule {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ScheduledTaskError(400, 'Choose when the task should run.');
  }
  const { frequency, time: rawTime, timeZone: rawZone, date, weekdays } = input as Record<string, unknown>;
  if (frequency !== 'once' && frequency !== 'daily' && frequency !== 'weekly') {
    throw new ScheduledTaskError(400, 'Choose a one-time, daily, or weekly schedule.');
  }
  const time = text(rawTime, 'time', 5);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new ScheduledTaskError(400, 'Choose a time in HH:mm format.');
  }
  let timeZone: string;
  try {
    const zone = text(rawZone, 'time zone', 80);
    if (zone.startsWith('+') || zone.startsWith('-')) throw new Error('Expected an IANA time zone');
    timeZone = formatter(zone).resolvedOptions().timeZone;
  } catch {
    throw new ScheduledTaskError(400, 'Choose a valid time zone.');
  }
  if (frequency === 'once') {
    const day = text(date, 'date', 10);
    dateStart(day);
    return { frequency, timeZone, time, date: day };
  }
  if (frequency === 'weekly') {
    if (!Array.isArray(weekdays) || !weekdays.length || weekdays.length > 7 ||
        weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) {
      throw new ScheduledTaskError(400, 'Choose at least one weekday.');
    }
    return { frequency, timeZone, time, weekdays: [...new Set<number>(weekdays)].sort((a, b) => a - b) };
  }
  return { frequency, timeZone, time };
}

function nextRequired(schedule: TaskSchedule, now: number) {
  const next = nextScheduledTime(schedule, now);
  if (next === null) throw new ScheduledTaskError(400, 'Choose a time in the future.');
  return next;
}

type RunTask = (task: Readonly<ScheduledTask>, reportThread: (id: string) => void, signal: AbortSignal) =>
  Promise<{ status: 'completed' | 'failed' | 'interrupted'; detail?: string }>;

type ResolveTarget = (target: TaskTarget, current?: TaskTarget) => TaskTarget;
const reference = /^[A-Za-z0-9_-]{1,160}$/;

function targetOf(input: unknown, current: TaskTarget | undefined, resolve: ResolveTarget): TaskTarget | undefined {
  if (input === undefined) return current;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ScheduledTaskError(400, 'Choose where the task runs: a new chat, an existing chat, or an Ambient assistant.');
  }
  const fields = input as Record<string, unknown>;
  const { kind } = fields;
  if (kind === 'new_chat') {
    const { organization, collection_id } = fields;
    if (organization !== 'none' && organization !== 'group' && organization !== 'project') {
      throw new ScheduledTaskError(400, 'File each new chat in a group, a project, or none.');
    }
    const title = text(fields.title, 'chat title', 120);
    if (organization === 'none') return resolve({ kind, title, organization, collectionId: null }, current);
    if (typeof collection_id !== 'string' || !reference.test(collection_id)) {
      throw new ScheduledTaskError(400, 'Choose the ' + organization + ' that holds each new chat.');
    }
    return resolve({ kind, title, organization, collectionId: collection_id }, current);
  }
  const key = kind === 'thread' ? 'thread_id' : kind === 'ambient' ? 'assistant_id' : undefined;
  const value = key && fields[key];
  if (!key || typeof value !== 'string' || !reference.test(value)) {
    throw new ScheduledTaskError(400, 'Choose the existing chat or the Ambient assistant the task runs in.');
  }
  return resolve(kind === 'thread' ? { kind: 'thread', threadId: value } : { kind: 'ambient', assistantId: value }, current);
}

export function createScheduledTasks(path: string, runTask: RunTask, now = Date.now, resolveTarget: ResolveTarget = target => target) {
  let tasks: ScheduledTask[];
  let worker: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let started = false;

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
    scheduleTick();
    return task;
  }

  function nameAndPrompt(input: Record<string, unknown>, current?: Pick<ScheduledTask, 'name' | 'prompt'>) {
    return {
      name: text(input.name ?? current?.name, 'task name', 100),
      prompt: text(input.prompt ?? current?.prompt, 'task instruction', 8000),
    };
  }

  // Saving a task from a conversation takes effect at once. A retried identical creation returns the same task.
  function create(input: Record<string, unknown>, sourceThreadId?: string) {
    const schedule = scheduleOf(input.schedule);
    const fields = nameAndPrompt(input);
    const nextRunAt = nextRequired(schedule, now());
    const target = targetOf(input.target, undefined, resolveTarget)
      ?? { kind: 'new_chat' as const, title: 'Scheduled · ' + fields.name, organization: 'none' as const, collectionId: null };
    const same = (task: ScheduledTask) => task.enabled && !task.runs.length && task.sourceThreadId === sourceThreadId &&
      task.name === fields.name && task.prompt === fields.prompt &&
      JSON.stringify(task.schedule) === JSON.stringify(schedule) && JSON.stringify(task.target) === JSON.stringify(target);
    return tasks.find(same) ?? save({ id: randomUUID(), ...fields, schedule, target, sourceThreadId,
      pending: false, enabled: true, nextRunAt, runs: [] });
  }

  function approve(id: string, approvalId: unknown) {
    const task = get(id);
    const expected = task.pending ? task.approvalId : task.pendingEdit?.approvalId;
    if (!expected || approvalId !== expected) {
      throw new ScheduledTaskError(409, 'Reload the task and review its current details before approving.');
    }
    if (task.pending) {
      return save({ ...task, pending: false, approvalId: undefined,
        enabled: true, nextRunAt: nextRequired(task.schedule, now()) });
    }
    requireIdle(task);
    const edit = task.pendingEdit!;
    const changedSchedule = JSON.stringify(edit.schedule) !== JSON.stringify(task.schedule);
    const nextRunAt = changedSchedule ? nextRequired(edit.schedule, now()) : task.nextRunAt;
    return save({ ...task, name: edit.name, prompt: edit.prompt, schedule: edit.schedule,
      sourceThreadId: edit.sourceThreadId ?? task.sourceThreadId,
      pendingEdit: undefined, nextRunAt: task.enabled ? nextRunAt : null });
  }

  function requireIdle(task: ScheduledTask) {
    if (task.runs[0]?.status === 'running') throw new ScheduledTaskError(409, 'Wait for the current run to finish.');
  }

  // An edit replaces the task as it runs. A proposal or proposed edit that no one approved is superseded the same way.
  function update(id: string, input: Record<string, unknown>, _sourceThreadId?: string) {
    const task = get(id);
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      throw new ScheduledTaskError(400, 'Choose whether the task should run.');
    }
    if (task.pending && input.enabled === false) return task;
    if (!task.pending) requireIdle(task);
    const original = task.pending ? task : task.pendingEdit ?? task;
    const fields = nameAndPrompt(input, original);
    const schedule = input.schedule === undefined ? original.schedule : scheduleOf(input.schedule);
    const target = targetOf(input.target, task.target, resolveTarget);
    const enabled = input.enabled ?? (task.pending ? true : task.enabled);
    const changed = task.pending || JSON.stringify(schedule) !== JSON.stringify(task.schedule) ||
      JSON.stringify(target) !== JSON.stringify(task.target);
    let nextRunAt: number | null = null;
    if (enabled && (changed || !task.enabled || task.nextRunAt === null)) nextRunAt = nextRequired(schedule, now());
    else if (enabled) nextRunAt = task.nextRunAt;
    return save({ ...task, ...fields, schedule, target, enabled, nextRunAt, pending: false,
      approvalId: undefined, pendingEdit: undefined });
  }

  function remove(id: string) {
    requireIdle(get(id));
    commit(tasks.filter(task => task.id !== id));
    scheduleTick();
  }

  function dismiss(id: string, approvalId: unknown) {
    const task = get(id);
    const expected = task.pending ? task.approvalId : task.pendingEdit?.approvalId;
    if (!expected || approvalId !== expected) {
      throw new ScheduledTaskError(409, 'Reload the task to review the current proposal before dismissing.');
    }
    if (task.pending) remove(id);
    else save({ ...task, pendingEdit: undefined });
  }

  function scheduleTick() {
    clearTimeout(timer);
    if (!started || running) return;
    const next = tasks.reduce<number>((earliest, task) => Math.min(earliest, task.nextRunAt ?? Infinity), Infinity);
    if (!Number.isFinite(next)) return;
    timer = setTimeout(() => void tick().catch(() => {
      console.error('[agent-chat] Scheduled task could not be saved');
      if (started) timer = setTimeout(scheduleTick, 60_000);
    }), Math.min(2_147_483_647, Math.max(0, next - now())));
    timer.unref();
  }

  function record(taskId: string, run: TaskRun) {
    const current = get(taskId);
    save({ ...current, runs: current.runs.map(item => item.id === run.id ? run : item) });
  }

  async function tick() {
    if (running) return;
    const time = now();
    const due = tasks.filter(task => !task.pending && task.enabled && task.nextRunAt !== null && task.nextRunAt <= time)
      .sort((a, b) => a.nextRunAt! - b.nextRunAt!)[0];
    if (!due) {
      scheduleTick();
      return;
    }
    running = true;
    const controller = new AbortController();
    worker = controller;
    let entry: TaskRun = { id: randomUUID(), dueAt: due.nextRunAt!, startedAt: time, status: 'running' };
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
      scheduleTick();
    }
  }

  return {
    list: () => tasks,
    get, create, update, remove, approve, dismiss, tick,
    start() {
      started = true;
      scheduleTick();
      return () => {
        started = false;
        clearTimeout(timer);
        worker?.abort();
      };
    },
  };
}

export type ScheduledTasksService = ReturnType<typeof createScheduledTasks>;
