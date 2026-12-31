import type { Language } from './i18n';

const labels: Record<string, [string, string]> = {
  queued: ['Queued', '排队中'], delivered: ['Delivered', '已交付'], accepted: ['Accepted', '已接收'],
  running: ['Running', '执行中'], waiting_input: ['Waiting for input', '等待回复'],
  completed: ['Completed', '已完成'], failed: ['Failed', '失败'], cancelled: ['Cancelled', '已取消'],
  unavailable: ['Original branch only', '仅原分支可查看'],
};

export function handoffState(state: string, language: Language) {
  return labels[state]?.[language === 'zh-CN' ? 1 : 0] ?? state;
}
