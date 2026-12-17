import Notifications from '../Notifications.svelte';
import {settingsText} from '../i18n/settings.ts';
import type {SettingsPanel} from './panel.ts';

export const notificationsPanel = {
  id: 'notifications', title: settingsText.notifications, group: settingsText.platform, icon: 'notifications',
  source: 'portal', component: Notifications, keepMounted: true,
} satisfies SettingsPanel;
