import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { deadline } from './deadline.mjs';

const DAY = 86_400_000;
const HOUR = 3_600_000;

// Where an occurrence runs.
export type TaskTarget =
  // A fresh chat for every occurrence. Its title and filing are fixed when the task is created.
  { kind: 'new_chat'; title: string; organization: 'none'; collectionId: null }
  | { kind: 'new_chat'; title: string; organization: 'group' | 'project'; collectionId: string }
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
  target: TaskTarget;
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

export function taskSchedule(input: unknown): TaskSchedule {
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

function checkInput(input: Record<string, unknown>, edit = false) {
  if (Object.keys(input).some(key => !taskFields.includes(key) && !(edit && key === 'enabled'))) {
    throw new ScheduledTaskError(400, 'Unexpected scheduled task field.');
  }
}

function checkSaved(task: ScheduledTask) {
  if (!task || typeof task !== 'object' || Object.keys(task).some(key => !savedFields.has(key)) ||
      typeof task.id !== 'string' || !reference.test(task.id) || typeof task.enabled !== 'boolean' ||
      (task.nextRunAt !== null && !Number.isFinite(task.nextRunAt)) || !Array.isArray(task.runs)) {
    throw new Error('Invalid scheduled task.');
  }
  text(task.name, 'task name', 100);
  text(task.prompt, 'task instruction', 8000);
  taskSchedule(task.schedule);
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
      name: text(input.name ?? current?.name, 'task name', 100),
      prompt: text(input.prompt ?? current?.prompt, 'task instruction', 8000),
    };
  }

  // Saving a task from a conversation takes effect at once. A retried identical creation returns the same task.
  function create(input: Record<string, unknown>, sourceThreadId?: string) {
    checkInput(input);
    const schedule = taskSchedule(input.schedule);
    const fields = nameAndPrompt(input);
    const nextRunAt = nextRequired(schedule, now());
    const target = resolveTarget(requestedTarget(input.target));
    const same = (task: ScheduledTask) => task.enabled && !task.runs.length && task.sourceThreadId === sourceThreadId &&
      task.name === fields.name && task.prompt === fields.prompt &&
      JSON.stringify(task.schedule) === JSON.stringify(schedule) && JSON.stringify(task.target) === JSON.stringify(target);
    return tasks.find(same) ?? save({ id: randomUUID(), ...fields, schedule, target, sourceThreadId,
      enabled: true, nextRunAt, runs: [] });
  }

  function requireIdle(task: ScheduledTask) {
    if (task.runs[0]?.status === 'running') throw new ScheduledTaskError(409, 'Wait for the current run to finish.');
  }

  function update(id: string, input: Record<string, unknown>) {
    checkInput(input, true);
    const task = get(id);
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      throw new ScheduledTaskError(400, 'Choose whether the task should run.');
    }
    requireIdle(task);
    const fields = nameAndPrompt(input, task);
    const schedule = input.schedule === undefined ? task.schedule : taskSchedule(input.schedule);
    const target = input.target === undefined ? task.target : resolveTarget(requestedTarget(input.target), task.target);
    const enabled = input.enabled ?? task.enabled;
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
