<script lang="ts">
  import {onMount} from 'svelte';
  import {Dropdown} from '@ibobbyts/svelte-ui-utils/dropdown';
  import '@ibobbyts/svelte-ui-utils/style.css';
  import {language} from './i18n/index.ts';
  import {settingsTranslator, type SettingsKey} from './i18n/settings.ts';
  import SettingsActions from './settings/SettingsActions.svelte';
  import SettingsRow from './settings/SettingsRow.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';

  const levels = ['More', 'Default', 'Less'] as const;
  const fields = [
    {key: 'tone', hint: 'toneHint', options: ['Default', 'Professional', 'Friendly', 'Candid', 'Quirky', 'Efficient', 'Cynical']},
    {key: 'warmth', hint: 'warmthHint', options: levels},
    {key: 'enthusiasm', hint: 'enthusiasmHint', options: levels},
    {key: 'emoji', hint: 'emojiHint', options: levels},
    {key: 'visualization', hint: 'visualizationHint', options: ['Default', 'Simple']},
    {key: 'headers', hint: 'headersHint', options: levels},
  ] as const;

  let {apiBase}: {apiBase?: string} = $props();
  let values = $state<Record<string, string>>();
  let saving = $state(false);
  let error = $state<SettingsKey>();
  let t = $derived(settingsTranslator($language));
  let instructions = $state('');
  let instructionsStatus = $state<SettingsKey>();
  let instructionsError = $state(false);
  let instructionsDirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let composing = false;

  async function request(change?: Record<string, string>) {
    const response = await fetch(apiBase + '/personalization', {
      signal: AbortSignal.timeout(10000), cache: 'no-store',
      ...(change && {
        method: 'PATCH', headers: {'content-type': 'application/json'},
        body: JSON.stringify(change), keepalive: true,
      }),
    });
    if (!response.ok) throw Error();
    return await response.json() as Record<string, string>;
  }

  async function load() {
    error = undefined;
    try {
      values = await request();
      instructions = values.customInstructions ?? '';
    } catch { error = 'personalizationLoadFailed'; }
  }

  async function save(key: string, value: string) {
    if (saving || value === values?.[key]) return;
    saving = true;
    error = undefined;
    try {
      values = await request({[key]: value});
      if (!instructionsDirty) instructions = values.customInstructions ?? '';
    } catch { error = 'personalizationSaveFailed'; }
    finally {
      saving = false;
      if (!timer && !instructionsError) void saveInstructions();
    }
  }

  async function saveInstructions() {
    clearTimeout(timer);
    timer = undefined;
    if (!values || saving || composing || !instructionsDirty) return;
    if (instructions === (values.customInstructions ?? '')) {
      instructionsDirty = false;
      return;
    }
    const submitted = instructions;
    saving = true;
    instructionsError = false;
    instructionsStatus = 'saving';
    try {
      values = await request({customInstructions: submitted});
      if (instructions === submitted) {
        instructionsDirty = false;
        instructionsStatus = 'saved';
      }
    } catch {
      instructionsError = true;
      instructionsStatus = undefined;
    } finally {
      saving = false;
      if (!timer && instructions !== submitted) void saveInstructions();
    }
  }

  function editInstructions(value: string) {
    instructions = value;
    instructionsDirty = true;
    instructionsError = false;
    instructionsStatus = undefined;
    clearTimeout(timer);
    timer = composing ? undefined : setTimeout(() => void saveInstructions(), 500);
  }

  function flushInstructions() {
    if (!instructionsError) void saveInstructions();
  }

  onMount(() => {
    if (apiBase) void load();
    window.addEventListener('pagehide', flushInstructions);
    return () => {
      window.removeEventListener('pagehide', flushInstructions);
      flushInstructions();
    };
  });
</script>

<section class="preferences" aria-label={t('personalization')}>
  {#if values}
    <SettingsSection surface>
      {#each fields as field (field.key)}
        <SettingsRow>
          <div>
            <label for={'personalization-' + field.key}>{t(field.key)}</label>
            <p class="setting-hint">{t(field.hint)}</p>
          </div>
          <Dropdown id={'personalization-' + field.key} ariaLabel={t(field.key)} menuAlign="right" portal
            value={values[field.key]} options={field.options.map(option => ({value: option, label: t(option)}))} disabled={saving}
            onChange={value => { if (typeof value === 'string') void save(field.key, value); }} />
        </SettingsRow>
      {/each}
      <SettingsRow stacked>
        <div class="instructions-header">
          <label for="personalization-custom-instructions">{t('customInstructions')}</label>
          <SettingsActions>
            {#if instructionsError}
              <span class="setting-feedback" role="alert">{t('saveFailed')}</span>
              <button class="setting-button secondary" type="button" onclick={() => void saveInstructions()}>{t('retry')}</button>
            {:else}
              <span class="setting-hint" role="status">{instructionsStatus ? t(instructionsStatus) : ''}</span>
            {/if}
          </SettingsActions>
        </div>
        <textarea class="setting-control" id="personalization-custom-instructions" rows="4" maxlength="4000"
          value={instructions}
          oninput={event => editInstructions(event.currentTarget.value)}
          oncompositionstart={() => { composing = true; clearTimeout(timer); timer = undefined; }}
          oncompositionend={event => { composing = false; editInstructions(event.currentTarget.value); }}
          onblur={flushInstructions}></textarea>
      </SettingsRow>
    </SettingsSection>
  {:else if !apiBase}
    <p class="setting-hint" role="status">{t('chatUnavailable')}</p>
  {:else if !error}
    <p class="setting-hint" role="status">{t('personalizationLoading')}</p>
  {/if}
  {#if error}
    <SettingsActions>
      <p class="setting-feedback" role="alert">{t(error)}</p>
      {#if !values}<button class="setting-button secondary" type="button" onclick={() => void load()}>{t('retry')}</button>{/if}
    </SettingsActions>
  {/if}
</section>

<style>
  .instructions-header {display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px}
</style>
