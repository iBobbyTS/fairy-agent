import {translate, type Language} from './index.ts';
import type {Schedule, Source} from '../ambient-api.ts';

export const ambientText = {
  ambient: {en: 'Ambient', 'zh-CN': '助理'},
  assistants: {en: 'Assistants', 'zh-CN': '助理列表'},
  newAssistant: {en: 'New assistant', 'zh-CN': '新建助理'},
  loadingAssistants: {en: 'Loading assistants…', 'zh-CN': '正在加载助理…'},
  noAssistants: {en: 'Create an assistant to start a conversation or set up triggers.', 'zh-CN': '创建助理后即可开始对话或设置触发器。'},
  lastMessage: {en: 'Last message', 'zh-CN': '最近一条消息'},
  conversation: {en: 'Assistant conversation', 'zh-CN': '助理对话'},
  backToAssistants: {en: 'Back to assistants', 'zh-CN': '返回助理列表'},
  assistantSettings: {en: 'Assistant settings', 'zh-CN': '助理设置'},
  startConversation: {en: 'Start a conversation with {name}.', 'zh-CN': '与{name}开始对话。'},
  you: {en: 'You', 'zh-CN': '你'},
  reply: {en: 'Reply', 'zh-CN': '回复'},
  working: {en: 'Working…', 'zh-CN': '进行中…'},
  replyingTo: {en: 'Replying to {name}', 'zh-CN': '正在回复{name}'},
  clearReply: {en: 'Clear reply', 'zh-CN': '取消回复'},
  message: {en: 'Message', 'zh-CN': '消息'},
  messageAssistant: {en: 'Message {name}', 'zh-CN': '发消息给{name}'},
  send: {en: 'Send', 'zh-CN': '发送'},
  attachFiles: {en: 'Attach files', 'zh-CN': '添加文件'},
  uploadingName: {en: 'Uploading {name}', 'zh-CN': '正在上传 {name}'},
  retryUpload: {en: 'Try again', 'zh-CN': '重试'},
  retryUploadName: {en: 'Try again: {name}', 'zh-CN': '重试 {name}'},
  attachmentsFull: {en: 'You can attach up to {count} files or links.', 'zh-CN': '最多可附带 {count} 个文件或链接。'},
  confirmLargeUpload: {en: 'Upload large files?', 'zh-CN': '上传大文件？'},
  largeUploadWarning: {en: 'Files over 100 MiB need your confirmation before they are uploaded.', 'zh-CN': '超过 100 MiB 的文件需要确认后才会上传。'},
  settings: {en: 'Settings', 'zh-CN': '设置'},
  general: {en: 'General', 'zh-CN': '通用'},
  triggers: {en: 'Triggers', 'zh-CN': '触发器'},
  delegations: {en: 'Delegations', 'zh-CN': '委派任务'},
  backToSettings: {en: 'Back to Assistant settings', 'zh-CN': '返回助理设置'},
  backToConversation: {en: 'Back to conversation', 'zh-CN': '返回对话'},
  name: {en: 'Name', 'zh-CN': '名称'},
  instructions: {en: 'Instructions', 'zh-CN': '指令'},
  models: {en: 'Models', 'zh-CN': '模型'},
  mainModelId: {en: 'Main model', 'zh-CN': '主模型'},
  classifierModelId: {en: 'Classifier model', 'zh-CN': '分类模型'},
  defaultModel: {en: 'Use Ambient default', 'zh-CN': '跟随助理服务默认设置'},
  loadingModels: {en: 'Loading models…', 'zh-CN': '正在加载模型…'},
  modelsUnavailable: {en: 'The model list is unavailable.', 'zh-CN': '暂时无法获取模型列表。'},
  missingModel: {en: 'Unavailable: {id}', 'zh-CN': '不可用：{id}'},
  classificationHistory: {en: 'History for classification', 'zh-CN': '分类时参考的历史记录'},
  emailThreadCount: {en: 'Emails per thread (including the current email)', 'zh-CN': '同一邮件会话的邮件数（含当前邮件）'},
  emailCharacterLimit: {en: 'Total email body characters per thread', 'zh-CN': '同一邮件会话的正文总字符数上限'},
  chatHistoryCount: {en: 'Previous messages in the same Google Chat conversation', 'zh-CN': 'Google Chat 同一会话的历史消息数'},
  range: {en: '{min}–{max}', 'zh-CN': '{min}–{max}'},
  instructionsPlaceholder: {en: 'Add background and standing instructions for this assistant', 'zh-CN': '填写助理需要了解的背景信息和长期遵循的指令'},
  saved: {en: 'Settings saved', 'zh-CN': '设置已保存'},
  removeAssistant: {en: 'Delete assistant…', 'zh-CN': '删除助理…'},
  confirmAssistantRemoval: {en: 'Delete {name} and its conversation and triggers?', 'zh-CN': '确定删除「{name}」及其对话和触发器吗？'},
  noDelegations: {en: 'No delegated tasks.', 'zh-CN': '暂无委派任务。'},
  code: {en: 'Code', 'zh-CN': '代码'},
  chat: {en: 'Chat', 'zh-CN': '聊天'},
  openCode: {en: 'Open Code session', 'zh-CN': '打开代码会话'},
  openChat: {en: 'Open Chat conversation', 'zh-CN': '打开聊天会话'},
  assistantNotFound: {en: 'Assistant not found.', 'zh-CN': '找不到此助理。'},
  chooseAssistant: {en: 'Choose an assistant.', 'zh-CN': '请选择一个助理。'},
  create: {en: 'Create', 'zh-CN': '创建'},
  cancel: {en: 'Cancel', 'zh-CN': '取消'},
  save: {en: 'Save', 'zh-CN': '保存'},
  addTrigger: {en: 'Add trigger', 'zh-CN': '添加触发器'},
  editTrigger: {en: 'Edit trigger', 'zh-CN': '编辑触发器'},
  newTrigger: {en: 'New trigger', 'zh-CN': '新建触发器'},
  triggerType: {en: 'Trigger type', 'zh-CN': '触发类型'},
  schedule: {en: 'Schedule', 'zh-CN': '定时任务'},
  connector: {en: 'Connector', 'zh-CN': '连接器'},
  task: {en: 'Task', 'zh-CN': '任务'},
  source: {en: 'Information source', 'zh-CN': '信息来源'},
  chatScope: {en: 'Conversation scope', 'zh-CN': '会话范围'},
  selectChatScope: {en: 'Select a conversation scope', 'zh-CN': '请选择会话范围'},
  chatScopeAll: {en: 'All conversations', 'zh-CN': '全部会话'},
  chatScopeDirect: {en: 'Direct messages', 'zh-CN': '单聊'},
  chatScopeGroup: {en: 'Group chats', 'zh-CN': '群聊'},
  chatScopeChannel: {en: 'Spaces', 'zh-CN': '空间'},
  chatScopeSelected: {en: 'Selected conversations', 'zh-CN': '指定会话'},
  chatScopeParticipant: {en: 'Direct message by email', 'zh-CN': '按邮箱查找单聊'},
  chatScopeFind: {en: 'Find', 'zh-CN': '查找'},
  chatScopeNoMatch: {en: 'No matching direct message.', 'zh-CN': '未找到匹配的单聊。'},
  chatScopeLoad: {en: 'Load conversations', 'zh-CN': '加载会话'},
  chatScopeMore: {en: 'Load more', 'zh-CN': '加载更多'},
  chatScopeLoading: {en: 'Loading conversations…', 'zh-CN': '正在加载会话…'},
  chatScopeEmpty: {en: 'No conversations available.', 'zh-CN': '暂无可选会话。'},
  selectSource: {en: 'Select a source', 'zh-CN': '选择信息来源'},
  disconnectedSource: {en: 'Disconnected connector source', 'zh-CN': '已断开的连接器来源'},
  manageConnections: {en: 'Manage connections', 'zh-CN': '管理连接器'},
  mail: {en: 'Mail', 'zh-CN': '邮件'},
  calendar: {en: 'Calendar', 'zh-CN': '日历'},
  mustTakeOver: {en: 'Must take over', 'zh-CN': '必须接管'},
  ask: {en: 'Decide whether to ask', 'zh-CN': '判断是否询问'},
  askHint: {en: 'The main assistant uses the context to decide whether to ask you. A match does not automatically send a question.', 'zh-CN': '主助理会结合上下文决定是否询问你。匹配此条件不会自动提问。'},
  askTask: {en: 'Guidance for the assistant (optional)', 'zh-CN': '给主助理的任务说明（可选）'},
  ignore: {en: 'Ignore', 'zh-CN': '忽略'},
  taskConfigured: {en: 'Task configured', 'zh-CN': '已配置任务'},
  noTaskConfigured: {en: 'Not configured', 'zh-CN': '未配置'},
  whenThisHappens: {en: 'When this happens', 'zh-CN': '触发条件'},
  whatToDo: {en: 'What to do', 'zh-CN': '执行任务'},
  whenToIgnore: {en: 'When to ignore', 'zh-CN': '忽略条件'},
  enabled: {en: 'Enabled', 'zh-CN': '启用'},
  loadingTriggers: {en: 'Loading triggers…', 'zh-CN': '正在加载触发器…'},
  noTriggers: {en: 'No triggers yet.', 'zh-CN': '暂无触发器。'},
  nextRun: {en: 'Next run', 'zh-CN': '下次运行'},
  paused: {en: 'Paused', 'zh-CN': '已暂停'},
  edit: {en: 'Edit', 'zh-CN': '编辑'},
  pause: {en: 'Pause', 'zh-CN': '暂停'},
  resume: {en: 'Resume', 'zh-CN': '恢复'},
  runNow: {en: 'Run now', 'zh-CN': '立即运行'},
  runHistory: {en: 'Run history', 'zh-CN': '运行记录'},
  delete: {en: 'Delete', 'zh-CN': '删除'},
  loadingHistory: {en: 'Loading run history…', 'zh-CN': '正在加载运行记录…'},
  noRuns: {en: 'No runs yet.', 'zh-CN': '暂无运行记录。'},
  confirmTriggerRemoval: {en: 'Delete this trigger?', 'zh-CN': '确定删除此触发器吗？'},
  chooseWeekday: {en: 'Choose at least one weekday.', 'zh-CN': '至少选择一个星期几。'},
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
  serviceNotConfigured: {en: 'This service has not been configured.', 'zh-CN': '此服务尚未配置。'},
  serviceUnavailable: {en: 'The service is temporarily unavailable.', 'zh-CN': '服务暂时无法访问。'},
  serviceTimeout: {en: 'The request timed out.', 'zh-CN': '请求超时。'},
  requestFailed: {en: 'Request failed ({status}).', 'zh-CN': '请求失败（{status}）。'},
  previousRunPending: {en: 'The previous run is still pending.', 'zh-CN': '上一次运行仍未完成。'},
  triggerInactive: {en: 'The trigger was paused or removed before this run started.', 'zh-CN': '本次运行开始前，触发器已暂停或删除。'},
  eventIgnored: {en: 'The connector event did not require action.', 'zh-CN': '此连接器事件无需处理。'},
  runInterrupted: {en: 'Interrupted by a service restart. Check any actions already taken before retrying.', 'zh-CN': '服务重启中断了本次运行。请在重试前确认已执行的操作。'},
};

export const scheduleUnits = {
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

export const ambientStates: Record<string, typeof ambientText.ambient> = {
  queued: {en: 'Queued', 'zh-CN': '已排队'},
  accepted: {en: 'Accepted', 'zh-CN': '已接受'},
  running: {en: 'Running', 'zh-CN': '运行中'},
  needs_input: {en: 'Waiting for reply', 'zh-CN': '等待回复'},
  waiting_input: {en: 'Waiting for reply', 'zh-CN': '等待回复'},
  completed: {en: 'Completed', 'zh-CN': '已完成'},
  failed: {en: 'Failed', 'zh-CN': '失败'},
  skipped: {en: 'Skipped', 'zh-CN': '已跳过'},
  cancelled: {en: 'Cancelled', 'zh-CN': '已取消'},
  tracking: {en: 'Tracking', 'zh-CN': '跟踪中'},
};

export function ambientTranslator(locale: Language) {
  return (key: keyof typeof ambientText, values?: Parameters<typeof translate>[2]) => translate(locale, ambientText[key], values);
}

export function ambientStatus(locale: Language, value: string) {
  return Object.hasOwn(ambientStates, value) ? translate(locale, ambientStates[value]) : value.replaceAll('_', ' ');
}

export function ambientSourceLabel(locale: Language, source: Source) {
  const account = source.accountLabel ?? source.label.replace(/ · (?:邮件|日历|Mail|Calendar)$/u, '');
  return account + ' · ' + (source.kind === 'chat' ? 'Google Chat' : source.provider === 'gmail' ? 'Gmail' : translate(locale, ambientText[source.kind]));
}

export function localizedWeekdays(locale: Language) {
  const format = new Intl.DateTimeFormat(locale, {weekday: 'long', timeZone: 'UTC'});
  return Array.from({length: 7}, (_, index) => format.format(Date.UTC(2024, 0, index + 1)));
}

export function localizedMonths(locale: Language) {
  const format = new Intl.DateTimeFormat(locale, {month: 'long', timeZone: 'UTC'});
  return Array.from({length: 12}, (_, month) => format.format(Date.UTC(2024, month, 1)));
}

export function describeSchedule(locale: Language, schedule: Schedule) {
  const {unit, interval, weekdays: days, time, timeZone, monthMode, day, month, ordinal, weekday} = schedule;
  const repeat = interval === 1
    ? translate(locale, ambientText.everyUnit, {unit: translate(locale, scheduleUnits[unit]).toLocaleLowerCase(locale)})
    : translate(locale, ambientText.everyNumberOfUnits, {
        duration: new Intl.NumberFormat(locale, {style: 'unit', unit, unitDisplay: 'long'}).format(interval),
      });
  let detail = '';
  if (unit === 'week') {
    const weekdays = localizedWeekdays(locale);
    detail = new Intl.ListFormat(locale, {style: 'short', type: 'unit'}).format((days ?? []).map(value => weekdays[value - 1]));
  } else if (unit === 'year' && month && day) {
    detail = new Intl.DateTimeFormat(locale, {month: 'long', day: 'numeric', timeZone: 'UTC'}).format(Date.UTC(2024, month - 1, day));
  } else if (unit === 'month') {
    if (monthMode === 'last') detail = translate(locale, ambientText.lastDay);
    else if (monthMode === 'weekday') {
      const occurrence = ordinal === -1 || ordinal === 2 || ordinal === 3 || ordinal === 4 || ordinal === 5 ? ordinal : 1;
      detail = translate(locale, ambientText.monthlyWeekday, {
        ordinal: translate(locale, scheduleOrdinals[occurrence]),
        weekday: localizedWeekdays(locale)[(weekday ?? 1) - 1],
      });
    } else if (day) detail = translate(locale, ambientText.monthlyDay, {day});
  }
  return [repeat, detail, ...(['minute', 'hour'].includes(unit) ? [] : [time, timeZone])].filter(Boolean).join(' · ');
}

const errors = new Map([
  [ambientText.serviceNotConfigured.en, ambientText.serviceNotConfigured],
  ['upstream_unavailable', ambientText.serviceUnavailable],
  ['The operation was aborted due to timeout', ambientText.serviceTimeout],
  ['Choose at least one weekday', ambientText.chooseWeekday],
  [ambientText.chooseWeekday.en, ambientText.chooseWeekday],
  [ambientText.previousRunPending.en, ambientText.previousRunPending],
  [ambientText.triggerInactive.en, ambientText.triggerInactive],
  [ambientText.eventIgnored.en, ambientText.eventIgnored],
  [ambientText.runInterrupted.en, ambientText.runInterrupted],
]);

export function ambientErrorMessage(locale: Language, value: string) {
  const text = errors.get(value);
  if (text) return translate(locale, text);
  const requestStatus = /^Request failed \((\d+)\)\.$/.exec(value)?.[1];
  return requestStatus ? translate(locale, ambientText.requestFailed, {status: requestStatus}) : value;
}
