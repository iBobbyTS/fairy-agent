import {writable} from 'svelte/store';

export type Language = 'en' | 'zh-CN';
export type LanguagePreference = Language | 'system';
export type Translation = Readonly<Record<Language, string>>;
type Values = Readonly<Record<string, string | number>>;

const preferenceKey = 'fairy.language';

function parsePreference(value: string | null): LanguagePreference {
  return value === 'en' || value === 'zh-CN' ? value : 'system';
}

function savedPreference() {
  try {
    return parsePreference(localStorage.getItem(preferenceKey));
  } catch {
    return 'system';
  }
}

function resolve(preference: LanguagePreference): Language {
  if (preference !== 'system') return preference;
  const systemLanguage = typeof navigator === 'undefined' ? '' : navigator.language;
  return /^zh(?:-|$)/i.test(systemLanguage) ? 'zh-CN' : 'en';
}

let preference = savedPreference();
const selected = writable<LanguagePreference>(preference);
const effective = writable<Language>(resolve(preference));

export const languagePreference = {subscribe: selected.subscribe};
export const language = {subscribe: effective.subscribe};

function update(next: LanguagePreference) {
  preference = next;
  selected.set(next);
  effective.set(resolve(next));
}

export function setLanguagePreference(next: LanguagePreference) {
  update(next);
  try {
    localStorage.setItem(preferenceKey, next);
  } catch {
    // The current tab can still switch language when browser storage is blocked.
  }
}

export function initializeLanguage() {
  function syncSystemLanguage() {
    effective.set(resolve(preference));
  }

  function syncSavedPreference(event: StorageEvent) {
    if (event.key === preferenceKey || event.key === null) update(savedPreference());
  }

  language.subscribe(value => { document.documentElement.lang = value; });
  window.addEventListener('languagechange', syncSystemLanguage);
  window.addEventListener('storage', syncSavedPreference);
}

export function translate(locale: Language, message: Translation, values: Values = {}): string {
  return message[locale].replace(/\{(\w+)\}/g, (placeholder, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : placeholder,
  );
}
