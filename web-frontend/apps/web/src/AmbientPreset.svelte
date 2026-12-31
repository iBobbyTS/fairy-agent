<script lang="ts">
  import {language} from './i18n/index.ts';
  import {ambientTranslator} from './i18n/ambient.ts';
  import SettingsField from './settings/SettingsField.svelte';
  import type {AssistantPreset} from './ambient-api.ts';
  let {value = $bindable(), disabled = false}: {value: AssistantPreset; disabled?: boolean} = $props();
  const t = $derived(ambientTranslator($language));
</script>

<SettingsField label={t('preset')} description={t(value === 'code_manager' ? 'managerHelp' : 'personalHelp')}>
  <select name="preset" bind:value {disabled}>
    <option value="personal">{t('personal')}</option>
    <option value="code_manager">{t('manager')}</option>
  </select>
</SettingsField>
