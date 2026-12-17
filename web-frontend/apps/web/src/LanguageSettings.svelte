<script lang="ts">
  import {language, languagePreference, setLanguagePreference} from './i18n/index.ts';
  import {settingsTranslator} from './i18n/settings.ts';
  import SettingsField from './settings/SettingsField.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';

  let {active}: {active: boolean} = $props();
  let t = $derived(settingsTranslator($language));
</script>

{#if active}
  <SettingsSection surface>
    <SettingsField label={t('language')} description={t('languageHint')}>
      <select class="setting-control" value={$languagePreference} onchange={event => {
        const value = event.currentTarget.value;
        if (value === 'system' || value === 'en' || value === 'zh-CN') setLanguagePreference(value);
      }}>
        <option value="system">{t('systemLanguage')}</option>
        <option value="zh-CN" lang="zh-CN">简体中文</option>
        <option value="en" lang="en">English</option>
      </select>
    </SettingsField>
  </SettingsSection>
{/if}
