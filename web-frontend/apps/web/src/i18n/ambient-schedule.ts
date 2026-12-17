import {translate, type Language} from './index.ts';

// What a scheduled task card says. The schedule itself is described by describeSchedule of the Ambient text.
export const ambientSchedulePhrases = {
  created: {en: 'Scheduled task created', 'zh-CN': '已创建定时任务'},
  edited: {en: 'Scheduled task updated', 'zh-CN': '已更新定时任务'},
  deleted: {en: 'Scheduled task deleted', 'zh-CN': '已删除定时任务'},
  noLongerRuns: {en: 'This task no longer runs', 'zh-CN': '任务已删除，不会再运行'},
  paused: {en: 'Paused', 'zh-CN': '已暂停'},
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
} as const;

export function ambientScheduleTranslator(locale: Language) {
  return (key: keyof typeof ambientSchedulePhrases, values?: Parameters<typeof translate>[2]) =>
    translate(locale, ambientSchedulePhrases[key], values);
}
