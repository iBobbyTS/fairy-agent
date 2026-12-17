<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import { onMount } from 'svelte';
  import { Dropdown } from '@ibobbyts/svelte-ui-utils/dropdown';
  import '@ibobbyts/svelte-ui-utils/style.css';
  import { messageOf, request } from './api';

  type Settings = { organizerModel: string | null; models: { id: string; name?: string }[] };
  let { apiBase }: { apiBase: string } = $props();
  let settings = $state<Settings>();
  let saving = $state(false);
  let error = $state('');
  let loadFailed = $state(false);
  let saved = $state(false);
  const path = $derived(apiBase + '/model-settings');
  const selected = $derived(settings?.organizerModel ?? settings?.models[0]?.id ?? '');
  const unavailable = $derived(Boolean(selected && !settings?.models.some(model => model.id === selected)));
  const options = $derived([
    ...(unavailable ? [{ value: selected, label: selected, disabled: true }] : []),
    ...(settings?.models.map(({ id, name }) => ({ value: id, label: name ?? id })) ?? []),
  ]);

  async function load() {
    loadFailed = false;
    error = '';
    try {
      settings = await request<Settings>(path, undefined, 'GET', AbortSignal.timeout(10000));
    } catch {
      loadFailed = true;
    }
  }

  async function save(value: string | string[]) {
    if (saving || typeof value !== 'string' || value === selected || !settings?.models.some(model => model.id === value)) return;
    saving = true;
    saved = false;
    error = '';
    try {
      settings = await request<Settings>(path, { organizerModel: value }, 'PATCH', AbortSignal.timeout(10000));
      saved = true;
    } catch (cause) {
      error = messageOf(cause);
    } finally {
      saving = false;
    }
  }

  onMount(() => { void load(); });
</script>

<section aria-label={$t(chatText.chatOrganizerSettings)}>
  {#if settings}
    <div class="organizer-card">
      <div>
        <label for="organizer-model">{$t(chatText.chatOrganizer)}</label>
        <div class="organizer-hint">{$t(chatText.chatOrganizerHint)}</div>
        {#if unavailable}<div class="organizer-hint" role="status">{$t(chatText.theSelectedModelIsUnavailable)}</div>{/if}
        {#if !settings.models.length}<div class="organizer-hint" role="status">{$t(chatText.noModelsSupportLowThinking)}</div>{/if}
      </div>
      <Dropdown id="organizer-model" ariaLabel={$t(chatText.chatOrganizer)} menuAlign="right" portal
        value={selected} {options} placeholder={$t(chatText.noAvailableModels)} disabled={saving || !settings.models.length}
        onChange={value => void save(value)} />
    </div>
    {#if saved}<p role="status">{$t(chatText.chatOrganizerSaved)}</p>{/if}
  {:else if !loadFailed}
    <p role="status">{$t(chatText.loadingChatOrganizer)}</p>
  {/if}
  {#if error || loadFailed}
    <p role="alert">{loadFailed ? $t(chatText.chatOrganizerLoadFailed) : error}</p>
    {#if !settings}<button class="btn" type="button" onclick={() => void load()}>{$t(chatText.retry)}</button>{/if}
  {/if}
</section>

<style>
  .organizer-card {
    display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px; align-items: center; padding: 14px;
    background: var(--agent-surface); border: 1px solid var(--agent-border); border-radius: 12px;
  }
  .organizer-hint { color: var(--agent-text-muted); font-size: 13px; margin-top: 3px; }
  .organizer-card :global(.suu-dropdown) { font-size: 14px; }
  .organizer-card :global(.suu-dropdown__button) { min-height: 36px; max-width: clamp(128px, 40vw, 280px); }
</style>
