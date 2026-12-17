import type {SettingsPanel} from './panel.ts';
import {settingsText} from '../i18n/settings.ts';

export const modelPanel = {
  id: 'model', title: settingsText.model, group: settingsText.platform, icon: 'model',
  source: 'module', module: '/__portal/model-settings.js', endpoint: '/api/platform/models', mountExport: 'mountModelSettings',
} satisfies SettingsPanel;
