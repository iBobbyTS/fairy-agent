<script lang="ts">
  import {onMount, untrack} from 'svelte';
  import {requestJson, type AmbientModels, type Assistant} from './ambient-api.ts';
  import {language} from './i18n/index.ts';
  import {ambientTranslator} from './i18n/ambient.ts';
  import AmbientPreset from './AmbientPreset.svelte';
  import SettingsActions from './settings/SettingsActions.svelte';
  import SettingsField from './settings/SettingsField.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';

  let {assistant, pending, error, onSave}: {
    assistant: Assistant; pending: boolean; error: string;
    onSave: (changes: Partial<Assistant>) => Promise<boolean>;
  } = $props();
  const t = $derived(ambientTranslator($language));
  const modelFields = ['mainModelId', 'classifierModelId'] as const;
  const historyFields = [
    {key: 'emailThreadCount', min: 1, max: 10},
    {key: 'emailCharacterLimit', min: 1, max: 40000},
    {key: 'chatHistoryCount', min: 0, max: 30},
  ] as const;
  const numbers = $derived(new Intl.NumberFormat($language));

  // The parent keys this editor by assistant ID. Refreshing the sidebar must not replace a draft.
  const initial = untrack(() => assistant);
  let preset = $state(initial.preset ?? 'personal');
  let name = $state(initial.name);
  let instruction = $state(initial.instruction ?? '');
  let models = $state({
    mainModelId: initial.mainModelId ?? '',
    classifierModelId: initial.classifierModelId ?? '',
  });
  let history = $state(Object.fromEntries(historyFields.map(({key, max}) => [key, initial[key] ?? max])));
  let saved = $state(false);
  let catalog = $state.raw<AmbientModels>();
  let loading = $state(true);
  const defaultName = $derived(catalog?.models.find(model => model.id === catalog?.defaultModel)?.name);

  onMount(() => {
    void requestJson<AmbientModels>('/api/ambient/models').then(result => {
      if (Array.isArray(result?.models)) catalog = result;
    }).catch(() => {
      // Do not display upstream configuration errors in the model picker.
      catalog = undefined;
    }).finally(() => { loading = false; });
  });

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (pending || !name.trim()) return;
    saved = false;
    const changes: Partial<Assistant> = {name: name.trim(), instruction: instruction.trim(), ...history};
    if (preset !== (assistant.preset ?? 'personal')) changes.preset = preset;
    for (const key of modelFields) {
      // Keep an existing choice even when it is absent from the catalog. Clearing it explicitly sends null.
      const id = models[key] || null;
      if (id !== (assistant[key] ?? null)) changes[key] = id;
    }
    saved = await onSave(changes);
  }
</script>

<form class="setting-form" onsubmit={save} oninput={() => saved = false}>
  <SettingsField label={t('name')}><input type="text" bind:value={name} required maxlength="120" disabled={pending} /></SettingsField>
  <AmbientPreset bind:value={preset} disabled={pending} />
  <SettingsField label={t('instructions')}><textarea rows="5" bind:value={instruction} maxlength="8000" disabled={pending}></textarea></SettingsField>
  <SettingsSection title={t('models')}>
    {#each modelFields as key}
      <SettingsField label={t(key)}>
        <select name={key} bind:value={models[key]} disabled={pending || loading}>
          <option value="">{t('defaultModel')}{defaultName ? ' · ' + defaultName : ''}</option>
          {#if models[key] && !catalog?.models.some(model => model.id === models[key])}
            <option value={models[key]}>{loading || !catalog ? models[key] : t('missingModel', {id: models[key]})}</option>
          {/if}
          {#each catalog?.models ?? [] as model}
            <option value={model.id}>{model.name}</option>
          {/each}
        </select>
      </SettingsField>
    {/each}
    {#if loading}<p role="status" class="setting-hint">{t('loadingModels')}</p>
    {:else if !catalog?.models.length}<p role="status" class="setting-hint">{t('modelsUnavailable')}</p>{/if}
  </SettingsSection>
  <SettingsSection title={t('classificationHistory')}>
    {#each historyFields as {key, min, max}}
      <SettingsField label={t(key)} description={t('range', {min: numbers.format(min), max: numbers.format(max)})}>
        <input type="number" name={key} {min} {max} step="1" required bind:value={history[key]} disabled={pending} />
      </SettingsField>
    {/each}
  </SettingsSection>
  <SettingsActions placement="sticky">
    {#if error}<p class="setting-feedback" role="alert">{error}</p>{/if}
    <button type="submit" class="setting-button" disabled={pending || !name.trim()}>{t('save')}</button>
    {#if saved}<span class="setting-hint" role="status">{t('saved')}</span>{/if}
  </SettingsActions>
</form>
