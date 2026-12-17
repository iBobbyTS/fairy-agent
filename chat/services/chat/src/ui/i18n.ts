import { derived, get, writable } from 'svelte/store';

export type Language = 'en' | 'zh-CN';
type Message = Readonly<Record<Language, string>>;
type Values = Readonly<Record<string, string | number>>;

export const languagePreferenceKey = 'fairy.language';

export function preferredLanguage(): Language {
  try {
    const stored = globalThis.localStorage?.getItem(languagePreferenceKey);
    if (stored === 'en' || stored === 'zh-CN') return stored;
  } catch {
    // Browsers can deny storage access in an embedded document.
  }
  return /^zh(?:-|$)/i.test(globalThis.navigator?.language ?? '') ? 'zh-CN' : 'en';
}

const locale = writable<Language>(preferredLanguage());
export const language = { subscribe: locale.subscribe };

export function setLanguage(value: Language) {
  locale.set(value);
}

export const t = derived(language, $language => (message: Message, values: Values = {}) =>
  message[$language].replace(/\{(\w+)\}/g, (token, key: string) => String(values[key] ?? token)),
);

export function currentText(message: Message, values?: Values) {
  return get(t)(message, values);
}
