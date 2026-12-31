export type ScheduleUnit = 'once' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year';

export interface Schedule {
  unit: ScheduleUnit;
  interval: number;
  startDate: string;
  time: string;
  timeZone: string;
  weekdays?: number[];
  monthMode?: 'day' | 'last' | 'weekday';
  day?: number;
  ordinal?: number;
  weekday?: number;
  month?: number;
}

// Where the occurrence of a scheduled task runs.
export type ScheduleTarget =
  | {module: 'ambient'; assistant_id?: string}
  // An existing chat, by its ID.
  | {module: 'chat'; thread_id: string}
  // A new chat for every occurrence, with the title and the filing fixed when the task is made.
  | {module: 'chat'; title: string; organization: 'none' | 'group' | 'project'; collection_id?: string};

export type Owner = 'chat' | 'ambient';
export type TaskTarget =
  | {kind: 'ambient'; assistantId: string}
  | {kind: 'thread'; threadId: string}
  | {kind: 'new_chat'; title: string; organization: 'none'; collectionId: null}
  | {kind: 'new_chat'; title: string; organization: 'group' | 'project'; collectionId: string};

export interface ManagedTask {
  id: string;
  owner: Owner;
  assistantId?: string;
  name: string;
  prompt: string;
  schedule: Schedule;
  target: TaskTarget;
  enabled: boolean;
  nextRunAt: number | null;
  sourceThreadId?: string;
  runs: {id: string; status: string; startedAt: number; dueAt: number; threadId?: string; detail?: string}[];
}

export interface TaskList {tasks: ManagedTask[]; unavailable?: Owner}

export function taskKey(task: Pick<ManagedTask, 'owner' | 'id'>) {
  return task.owner + '/' + encodeURIComponent(task.id);
}

export function formTarget(target: TaskTarget): ScheduleTarget {
  if (target.kind === 'ambient') return {module: 'ambient', assistant_id: target.assistantId};
  if (target.kind === 'thread') return {module: 'chat', thread_id: target.threadId};
  return {module: 'chat', title: target.title, organization: target.organization,
    ...(target.collectionId && {collection_id: target.collectionId})};
}

export function taskTarget(target: ScheduleTarget, assistantId?: string) {
  if (target.module === 'ambient') return {kind: 'ambient', assistant_id: target.assistant_id || assistantId};
  if ('thread_id' in target) return {kind: 'thread', thread_id: target.thread_id};
  return {kind: 'new_chat', title: target.title, organization: target.organization,
    ...(target.organization !== 'none' && {collection_id: target.collection_id})};
}

export function newSchedule(): Schedule {
  const now = new Date();
  const date = new Date(now.valueOf() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  return {
    unit: 'day', interval: 1, startDate: date, time: '09:00',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, weekdays: [],
    monthMode: 'day', day: now.getDate(), month: now.getMonth() + 1, ordinal: 1, weekday: 1,
  };
}

// Send only the active controls. Hidden values stay in the editor when switching units.
export function scheduleInput(schedule: Schedule): Schedule {
  const {unit, interval, startDate, time, timeZone, weekdays, monthMode, day, ordinal, weekday, month} = schedule;
  const input = {unit, interval: unit === 'once' ? 1 : interval, startDate, time, timeZone};
  if (unit === 'week') return {...input, weekdays};
  if (unit === 'year') return {...input, month, day};
  if (unit !== 'month') return input;
  if (monthMode === 'weekday') return {...input, monthMode, ordinal, weekday};
  return monthMode === 'last' ? {...input, monthMode} : {...input, monthMode: 'day', day};
}

export type Language = 'en' | 'zh-CN';
type Translation = Record<Language, string>;
export function translate(locale: Language, message: Translation, values: Record<string, string | number> = {}) {
  return message[locale].replace(/\{(\w+)\}/g, (token, key: string) => String(values[key] ?? token));
}

export const runStates: Record<string, Translation> = {
  queued: {en: 'Queued', 'zh-CN': '已排队'},
  accepted: {en: 'Accepted', 'zh-CN': '已接受'},
  running: {en: 'Running', 'zh-CN': '运行中'},
  needs_input: {en: 'Waiting for reply', 'zh-CN': '等待回复'},
  waiting_input: {en: 'Waiting for reply', 'zh-CN': '等待回复'},
  completed: {en: 'Completed', 'zh-CN': '已完成'},
  failed: {en: 'Failed', 'zh-CN': '失败'},
  skipped: {en: 'Skipped', 'zh-CN': '已跳过'},
  cancelled: {en: 'Cancelled', 'zh-CN': '已取消'},
  interrupted: {en: 'Interrupted', 'zh-CN': '已中断'},
  delivered: {en: 'Delivered', 'zh-CN': '已送达'},
};

export function runStatus(locale: Language, status: string) {
  return Object.hasOwn(runStates, status) ? translate(locale, runStates[status]) : status.replaceAll('_', ' ');
}

export function ownerLabel(task: {owner?: Owner; assistantId?: string}, name?: string) {
  return task.owner === 'ambient' ? ['Ambient', name || task.assistantId].filter(Boolean).join(' · ') : 'Chat';
}

export const scheduleText = {
  invalidZone: {en: 'Choose a valid time zone.', 'zh-CN': '请选择有效的时区。'},
  previewFailed: {en: 'Could not preview this schedule. Check the date and frequency.', 'zh-CN': '无法预览运行时间，请检查日期和频率。'},
  targetFailed: {en: 'Could not load destinations.', 'zh-CN': '无法加载运行位置。'},
  owner: {en: 'Managed by', 'zh-CN': '管理方'},
  taskName: {en: 'Task name', 'zh-CN': '任务名称'},
  chatUnavailable: {en: 'Chat tasks are temporarily unavailable.', 'zh-CN': '暂时无法加载 Chat 定时任务。'},
  ambientUnavailable: {en: 'Ambient tasks are temporarily unavailable.', 'zh-CN': '暂时无法加载 Ambient 定时任务。'},
  noRuns: {en: 'No runs yet.', 'zh-CN': '暂无运行记录。'},
  openResult: {en: 'Open result', 'zh-CN': '打开结果'},
  repeatUnit: {en: 'Repeat unit', 'zh-CN': '重复单位'},
  repeatEvery: {en: 'Repeat every', 'zh-CN': '重复间隔'},
  startDate: {en: 'Start date', 'zh-CN': '开始日期'},
  time: {en: 'Time', 'zh-CN': '运行时间'},
  timeZone: {en: 'Time zone', 'zh-CN': '时区'},
  daysOfWeek: {en: 'Days of the week', 'zh-CN': '每周运行日'},
  runOn: {en: 'Run on', 'zh-CN': '运行日期'},
  dayOfMonth: {en: 'Day of month', 'zh-CN': '指定日期'},
  lastDayOfMonth: {en: 'Last day of the month', 'zh-CN': '当月最后一天'},
  weekdayOfMonth: {en: 'Weekday in the month', 'zh-CN': '当月第几次周几'},
  month: {en: 'Month', 'zh-CN': '月份'},
  day: {en: 'Day', 'zh-CN': '日期'},
  occurrence: {en: 'Occurrence', 'zh-CN': '次序'},
  weekday: {en: 'Weekday', 'zh-CN': '星期几'},
  nextRuns: {en: 'Next runs', 'zh-CN': '接下来的运行时间'},
  calculating: {en: 'Calculating…', 'zh-CN': '正在计算…'},
  completeSchedule: {en: 'Complete the schedule to see upcoming runs.', 'zh-CN': '填写完整的计划后可预览运行时间。'},
  everyUnit: {en: 'Every {unit}', 'zh-CN': '每{unit}'},
  everyNumberOfUnits: {en: 'Every {duration}', 'zh-CN': '每{duration}'},
  lastDay: {en: 'Last day', 'zh-CN': '最后一天'},
  monthlyDay: {en: 'Day {day}', 'zh-CN': '{day} 日'},
  monthlyWeekday: {en: '{ordinal} {weekday}', 'zh-CN': '{ordinal}个{weekday}'},
  noFuture: {en: 'No upcoming runs. Choose another date or time.', 'zh-CN': '没有后续运行时间，请更改日期或时间。'},
  runsHere: {en: 'Runs in this Assistant', 'zh-CN': '在此助理中运行'},
  runsInAssistant: {en: 'Runs in another Assistant', 'zh-CN': '在另一个助理中运行'},
  runsInAssistantNamed: {en: 'Runs in the Assistant “{name}”', 'zh-CN': '在助理「{name}」中运行'},
  runsInChat: {en: 'Runs in an existing chat', 'zh-CN': '在已有对话中运行'},
  runsInChatNamed: {en: 'Runs in the chat “{title}”', 'zh-CN': '在对话「{title}」中运行'},
  runsInChatMissing: {en: 'Runs in a chat that cannot be found · {id}', 'zh-CN': '在找不到的对话中运行 · {id}'},
  newChat: {en: 'A new chat “{title}” every run, {filed}', 'zh-CN': '每次新建对话「{title}」，{filed}'},
  filedNone: {en: 'not filed', 'zh-CN': '不分组'},
  filedGroup: {en: 'filed in a group', 'zh-CN': '归入群组'},
  filedProject: {en: 'filed in a project', 'zh-CN': '归入项目'},
  filedGroupNamed: {en: 'filed in the group “{name}”', 'zh-CN': '归入群组「{name}」'},
  filedProjectNamed: {en: 'filed in the project “{name}”', 'zh-CN': '归入项目「{name}」'},
  filedGroupMissing: {en: 'filed in a group that cannot be found · {id}', 'zh-CN': '归入找不到的群组 · {id}'},
  filedProjectMissing: {en: 'filed in a project that cannot be found · {id}', 'zh-CN': '归入找不到的项目 · {id}'},
  nextRun: {en: 'Next run', 'zh-CN': '下次运行'},
  runsWhere: {en: 'Runs in', 'zh-CN': '运行位置'},
  assistant: {en: 'Assistant', 'zh-CN': '助理'},
  chooseAssistant: {en: 'Choose an assistant', 'zh-CN': '选择助理'},
  newChatEveryRun: {en: 'A new chat for every run', 'zh-CN': '每次新建对话'},
  chat: {en: 'Chat', 'zh-CN': '对话'},
  chooseChat: {en: 'Choose a chat', 'zh-CN': '选择对话'},
  loadingChats: {en: 'Loading…', 'zh-CN': '正在加载…'},
  noChats: {en: 'No chats yet.', 'zh-CN': '暂无对话。'},
  chatTitle: {en: 'Title of each new chat', 'zh-CN': '每次新建对话的标题'},
  fileIn: {en: 'File in', 'zh-CN': '归入'},
  project: {en: 'Project', 'zh-CN': '项目'},
  group: {en: 'Group', 'zh-CN': '群组'},
  chooseCollection: {en: 'Choose one', 'zh-CN': '请选择'},
};

export const scheduleUnits = {
  once: {en: 'Once', 'zh-CN': '仅一次'},
  minute: {en: 'Minute', 'zh-CN': '分钟'},
  hour: {en: 'Hour', 'zh-CN': '小时'},
  day: {en: 'Day', 'zh-CN': '天'},
  week: {en: 'Week', 'zh-CN': '周'},
  month: {en: 'Month', 'zh-CN': '月'},
  year: {en: 'Year', 'zh-CN': '年'},
};

export const scheduleOrdinals = {
  1: {en: 'First', 'zh-CN': '第一'},
  2: {en: 'Second', 'zh-CN': '第二'},
  3: {en: 'Third', 'zh-CN': '第三'},
  4: {en: 'Fourth', 'zh-CN': '第四'},
  5: {en: 'Fifth', 'zh-CN': '第五'},
  '-1': {en: 'Last', 'zh-CN': '最后一'},
};

export function localizedWeekdays(locale: Language) {
  const format = new Intl.DateTimeFormat(locale, {weekday: 'long', timeZone: 'UTC'});
  return Array.from({length: 7}, (_, index) => format.format(Date.UTC(2024, 0, index + 1)));
}

export function localizedMonths(locale: Language) {
  const format = new Intl.DateTimeFormat(locale, {month: 'long', timeZone: 'UTC'});
  return Array.from({length: 12}, (_, month) => format.format(Date.UTC(2024, month, 1)));
}

type LegacySchedule = {frequency: 'once' | 'daily' | 'weekly'; date?: string; weekdays?: number[]; time: string; timeZone: string};

// Chat cards saved before the shared calendar used Sunday 0, rather than ISO Sunday 7.
export function describeSchedule(locale: Language, schedule: Schedule | LegacySchedule): string {
  if ('frequency' in schedule) {
    return describeSchedule(locale, {
      unit: schedule.frequency === 'weekly' ? 'week' : schedule.frequency === 'daily' ? 'day' : 'once',
      startDate: schedule.date ?? '', time: schedule.time, timeZone: schedule.timeZone, interval: 1,
      weekdays: schedule.weekdays?.map(day => day || 7),
    });
  }
  const {unit, interval, weekdays: days, time, timeZone, monthMode, day, month, ordinal, weekday} = schedule;
  if (unit === 'once') return [translate(locale, scheduleUnits.once), schedule.startDate, time, timeZone].join(' · ');
  const repeat = (interval ?? 1) === 1
    ? translate(locale, scheduleText.everyUnit, {unit: translate(locale, scheduleUnits[unit]).toLocaleLowerCase(locale)})
    : translate(locale, scheduleText.everyNumberOfUnits, {
        duration: new Intl.NumberFormat(locale, {style: 'unit', unit, unitDisplay: 'long'}).format(interval),
      });
  let detail = '';
  if (unit === 'week') {
    const weekdays = localizedWeekdays(locale);
    detail = new Intl.ListFormat(locale, {style: 'short', type: 'unit'}).format((days ?? []).map(value => weekdays[value - 1]));
  } else if (unit === 'year' && month && day) {
    detail = new Intl.DateTimeFormat(locale, {month: 'long', day: 'numeric', timeZone: 'UTC'}).format(Date.UTC(2024, month - 1, day));
  } else if (unit === 'month') {
    if (monthMode === 'last') detail = translate(locale, scheduleText.lastDay);
    else if (monthMode === 'weekday') {
      const occurrence = ordinal === -1 || ordinal === 2 || ordinal === 3 || ordinal === 4 || ordinal === 5 ? ordinal : 1;
      detail = translate(locale, scheduleText.monthlyWeekday, {
        ordinal: translate(locale, scheduleOrdinals[occurrence]),
        weekday: localizedWeekdays(locale)[(weekday ?? 1) - 1],
      });
    } else if (day) detail = translate(locale, scheduleText.monthlyDay, {day});
  }
  const start = unit === 'minute' || unit === 'hour' ? schedule.startDate : '';
  return [repeat, detail, start, time, timeZone].filter(Boolean).join(' · ');
}
