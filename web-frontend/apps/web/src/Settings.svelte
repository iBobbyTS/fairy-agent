<script lang="ts">
  import SettingsLayout from './SettingsLayout.svelte';
  import {language} from './i18n/index.ts';
  import {settingsTranslator} from './i18n/settings.ts';
  import SettingsNavigation from './settings/SettingsNavigation.svelte';
  import ModuleSettings from './ModuleSettings.svelte';
  import type {SettingsPanel} from './settings/panel.ts';
  import {localizedSettingsGroups, settingsPanels, settingsPanelTitle} from './settings/registry.ts';
  import type {ChatMount} from './types.ts';

  let {current, chat, desktop, network}: {current?: SettingsPanel; chat?: ChatMount; desktop: boolean; network?: import('svelte').Snippet<[string]>} = $props();
  let t = $derived(settingsTranslator($language));
  let groups = $derived(localizedSettingsGroups($language));
  let currentTitle = $derived(current ? settingsPanelTitle($language, current) : undefined);
</script>

{#snippet headerAction()}
  {#if current?.headerAction}<current.headerAction />{/if}
{/snippet}

<SettingsLayout title={t('settings')} suffix={currentTitle} selected={current?.id}
  headerActions={current?.headerAction ? headerAction : undefined}
  backHref={current ? '#settings' : undefined} backLabel={t('backToSettings')} {desktop}>
{#snippet navigation()}
  {@render network?.('settings-connection-mode')}
  <SettingsNavigation label={t('settingsSections')} {groups} selected={current?.id} baseHref="#settings" />
{/snippet}
<div class="settings">
  {#each settingsPanels as panel (panel.id)}
    {@const active = panel.id === current?.id}
    {@const title = settingsPanelTitle($language, panel)}
    {#if active || (panel.source === 'portal' && panel.keepMounted)}
      <section hidden={!active}>
        {#if panel.source === 'portal'}
          <panel.component {active} />
        {:else if panel.source === 'module'}
          <ModuleSettings module={panel.module} endpoint={panel.endpoint} mountExport={panel.mountExport} {title} />
        {:else if chat}
          {#if panel.source === 'chat-module'}
            <ModuleSettings module={chat.module} endpoint={chat.apiBase} mountExport={panel.mountExport} {title} />
          {:else}
            <panel.component apiBase={chat.apiBase} />
          {/if}
        {:else}
          <p role="status">{t('unavailable', {title})}</p>
        {/if}
      </section>
    {/if}
  {/each}
</div>
</SettingsLayout>
