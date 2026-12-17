import MemorySettings from '../MemorySettings.svelte';
import Personalization from '../Personalization.svelte';
import {settingsText} from '../i18n/settings.ts';
import type {SettingsPanel} from './panel.ts';

export const chatPanels = [
  {id: 'chat-organizer', title: settingsText.chatOrganizer, group: settingsText.chat, icon: 'model', source: 'chat-module', mountExport: 'mountChatOrganizer'},
  {id: 'personalization', title: settingsText.personalization, group: settingsText.chat, icon: 'personalization', source: 'chat-api', component: Personalization},
  {id: 'memory', title: settingsText.memory, group: settingsText.chat, icon: 'memory', source: 'chat-api', component: MemorySettings},
  {id: 'tasks', title: settingsText.tasks, group: settingsText.chat, icon: 'tasks', source: 'chat-module', mountExport: 'mountScheduledTasks'},
] satisfies SettingsPanel[];
