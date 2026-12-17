import {mount, unmount} from 'svelte';
import '@ibobbyts/svelte-ui-utils/style.css';
import {language, type Language} from './i18n';
import ModelSettings from './ModelSettings.svelte';

export function setLanguage(locale: Language) {
  language.set(locale === 'zh-CN' ? 'zh-CN' : 'en');
}

export function mountModelSettings(root: HTMLElement, endpoint: string, options?: {locale: Language}): () => void {
  if (options) setLanguage(options.locale);
  const panel = mount(ModelSettings, {target: root, props: {endpoint}});
  return () => { void unmount(panel); };
}
