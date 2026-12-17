import type {Component, ComponentProps} from 'svelte';
import type ResourceRow from '../ResourceRow.svelte';
import type {Translation} from '../i18n/index.ts';

interface SettingsEntry {
  id: string;
  title: Translation;
  group: Translation;
  icon: ComponentProps<typeof ResourceRow>['icon'];
  headerAction?: Component;
}

export type SettingsPanel = SettingsEntry & (
  | {source: 'portal'; component: Component<{active: boolean}>; keepMounted?: boolean}
  | {source: 'chat-api'; component: Component<{apiBase: string}>}
  | {source: 'chat-module'; mountExport: string}
  | {source: 'module'; module: string; endpoint: string; mountExport: string}
);
