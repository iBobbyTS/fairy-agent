import {translate, type Language} from './index.ts';
import {scheduleText} from '@agent/ui/schedule.ts';

export const ambientSchedulePhrases = {
  created: {en: 'Scheduled task created', 'zh-CN': '已创建定时任务'},
  edited: {en: 'Scheduled task updated', 'zh-CN': '已更新定时任务'},
  deleted: {en: 'Scheduled task deleted', 'zh-CN': '已删除定时任务'},
  noLongerRuns: {en: 'This task no longer runs', 'zh-CN': '任务已删除，不会再运行'},
  paused: {en: 'Paused', 'zh-CN': '已暂停'},
  ...scheduleText,
} as const;

export function ambientScheduleTranslator(locale: Language) {
  return (key: keyof typeof ambientSchedulePhrases, values?: Parameters<typeof translate>[2]) =>
    translate(locale, ambientSchedulePhrases[key], values);
}
