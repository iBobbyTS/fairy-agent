import {writable} from 'svelte/store';

export type Language = 'en' | 'zh-CN';
export const language = writable<Language>('en');

const messages = {
  model: {en: 'Model', 'zh-CN': '模型'},
  chat: {en: 'Chat', 'zh-CN': '聊天'},
  ambient: {en: 'Ambient', 'zh-CN': '助理'},
  memory: {en: 'Memory', 'zh-CN': '记忆'},
  access: {en: 'Model access', 'zh-CN': '模型使用权限'},
  accessHint: {en: 'Choose models for Chat, Ambient and Memory. Dream and chat summaries use the Memory default.', 'zh-CN': '选择聊天、助理和记忆可使用的模型。Dream 和聊天摘要使用记忆的默认模型。'},
  memoryEffort: {en: 'Dream reasoning effort', 'zh-CN': 'Dream 推理强度'},
  findModel: {en: 'Find a model', 'zh-CN': '查找模型'},
  availableModels: {en: 'Available models', 'zh-CN': '可用模型'},
  available: {en: 'Available', 'zh-CN': '可用'},
  unavailable: {en: 'Unavailable', 'zh-CN': '不可用'},
  unavailableUntil: {en: 'Unavailable until {time}', 'zh-CN': '不可用，{time} 恢复'},
  unavailableModel: {en: '{model} (unavailable)', 'zh-CN': '{model}（不可用）'},
  useModel: {en: 'Use {model} in {app}', 'zh-CN': '在{app}中使用 {model}'},
  noMatches: {en: 'No models match that search.', 'zh-CN': '没有符合条件的模型。'},
  defaultModel: {en: '{app} default', 'zh-CN': '{app}的默认模型'},
  noneSelected: {en: 'No models selected', 'zh-CN': '尚未选择模型'},
  noModels: {en: 'No models are available.', 'zh-CN': '没有可用模型。'},
  selectForChat: {en: 'Select at least one available model for Chat.', 'zh-CN': '请为聊天选择至少一个可用模型。'},
  saveAccess: {en: 'Save model access', 'zh-CN': '保存模型权限'},
  saveBoth: {en: 'Save access and search order', 'zh-CN': '保存模型权限和搜索顺序'},
  saveOrder: {en: 'Save search order', 'zh-CN': '保存搜索顺序'},
  orderSaved: {en: 'Search order saved.', 'zh-CN': '已保存搜索顺序。'},
  orderFailed: {en: 'Could not save search order.', 'zh-CN': '无法保存搜索顺序。'},
  reload: {en: 'Discard changes and reload', 'zh-CN': '放弃更改并重新加载'},
  remove: {en: 'Remove', 'zh-CN': '移除'},
  removeSearch: {en: 'Remove {name} from search order', 'zh-CN': '从搜索顺序移除 {name}'},
  addSearch: {en: 'Add {name}', 'zh-CN': '加入 {name}'},
  notInOrder: {en: 'Not in the search order', 'zh-CN': '未加入搜索顺序'},
  noSearchSelected: {en: 'No configured providers are in the search order.', 'zh-CN': '搜索顺序中没有已配置的供应商。'},
  searchProvider: {en: 'Search Provider', 'zh-CN': '搜索供应商'},
  searchProviderHint: {en: 'Drag a row to reorder, or focus it and use the up and down arrows.', 'zh-CN': '拖动标题行排序，聚焦后用上下箭头。'},
  noSearchProviders: {
    en: 'No search providers are available. Configure the official DeepSeek key or sign in to Codex when deploying.',
    'zh-CN': '没有可用的搜索供应商：部署时配置 DeepSeek 官方 key 或登录 Codex。',
  },
  loadFailed: {en: 'Could not load model settings.', 'zh-CN': '无法加载模型设置。'},
  retry: {en: 'Retry', 'zh-CN': '重试'},
  loading: {en: 'Loading model settings…', 'zh-CN': '正在加载模型设置…'},
  accessSaved: {en: 'Model access saved.', 'zh-CN': '已保存模型权限。'},
  accessFailed: {en: 'Could not save model access.', 'zh-CN': '无法保存模型权限。'},
  notApplied: {en: 'The saved model access is not in effect yet. The service keeps trying to publish it.', 'zh-CN': '已保存的模型权限尚未生效。服务会继续尝试发布。'},
} as const;

const detailTranslations: Readonly<Record<string, string>> = {
  'Wait for the model catalogue to recover before the first save.': '请等待模型目录恢复后再首次保存。',
  'Model access changed. Reload settings before editing again.': '模型权限已更改。请重新加载设置后再编辑。',
  'Choose a default for each app that has models.': '请为每个已分配模型的功能选择一个默认模型。',
  'Select models from the configured providers.': '请从已配置的供应商中选择模型。',
  'Keep at least one available model assigned to Chat.': '请为聊天保留至少一个可用模型。',
  'Choose an available model for Memory.': '请为记忆选择一个可用模型。',
  'Choose a supported reasoning effort for Memory.': '请选择记忆所用模型支持的推理强度。',
  'Keep known search providers in the order.': '请保留已知搜索供应商的顺序。',
};

export type MessageKey = keyof typeof messages;

export function translator(locale: Language) {
  return (key: MessageKey, params: Record<string, string> = {}) =>
    messages[key][locale].replace(/\{(\w+)\}/g, (match, name: string) => params[name] ?? match);
}

export function translateDetail(locale: Language, detail: string) {
  return locale === 'zh-CN' && Object.hasOwn(detailTranslations, detail) ? detailTranslations[detail] : detail;
}
