import {chatPanels} from './chat.ts';
import {modelPanel} from './model.ts';
import {notificationsPanel} from './notifications.ts';
import LanguageSettings from '../LanguageSettings.svelte';
import {translate, type Language, type Translation} from '../i18n/index.ts';
import {settingsText} from '../i18n/settings.ts';
import type {SettingsPanel} from './panel.ts';

const generalPanel = {
  id: 'general', title: settingsText.general, group: settingsText.platform, icon: 'settings',
  source: 'portal', component: LanguageSettings,
} satisfies SettingsPanel;

export const settingsPanels: readonly SettingsPanel[] = [generalPanel, modelPanel, notificationsPanel, ...chatPanels];
export const settingsById = new Map(settingsPanels.map(panel => [panel.id, panel]));
const settingsGroups = new Map<Translation, SettingsPanel[]>();
for (const panel of settingsPanels) {
  const group = settingsGroups.get(panel.group);
  if (group) group.push(panel);
  else settingsGroups.set(panel.group, [panel]);
}

export function settingsPanelTitle(locale: Language, panel: SettingsPanel) {
  return translate(locale, panel.title);
}

export function localizedSettingsGroups(locale: Language) {
  return [...settingsGroups].map(([group, panels]) => [
    translate(locale, group),
    panels.map(panel => ({
      id: panel.id, icon: panel.icon, title: settingsPanelTitle(locale, panel),
    })),
  ] as const);
}
