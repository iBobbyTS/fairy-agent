<script lang="ts">
  import {onMount} from 'svelte';
  import {language} from './i18n/index.ts';
  import {settingsTranslator, type SettingsKey} from './i18n/settings.ts';
  import SettingsActions from './settings/SettingsActions.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';

  let {apiBase}: {apiBase: string} = $props();
  type Preferences = {content: string; revision: number};
  const limit = 1200;
  let t = $derived(settingsTranslator($language));
  let current = $state<Preferences>();
  let draft = $state('');
  let count = $derived(Array.from(draft.trim()).length);
  let pending = $state<'saving' | 'moduleLoading'>();
  let busy = $derived(Boolean(pending));
  let conflict = $state(false);
  let saved = $state(false);
  let error = $state<SettingsKey>();
  let editor = $state<HTMLTextAreaElement>();
  let retry = $state<HTMLButtonElement>();
  let focusPending = $state(false);

  export function focusEditor() {
    if (busy) {
      focusPending = true;
      return;
    }
    const target = error === 'memoryPreferencesLoadFailed' ? retry : editor;
    target?.focus({preventScroll: true});
    target?.scrollIntoView({block: 'center'});
  }

  $effect(() => {
    if (focusPending && !busy) {
      focusPending = false;
      focusEditor();
    }
  });

  function focusFromRoute() {
    if (location.hash === '#settings/memory/preferences') focusEditor();
  }

  function useCurrent(value: Preferences) {
    current = value;
    draft = value.content;
    conflict = false;
    error = undefined;
  }

  async function request(change?: Preferences) {
    pending = change ? 'saving' : 'moduleLoading';
    saved = false;
    error = undefined;
    try {
      const response = await fetch(apiBase + '/memory/preferences', {
        signal: AbortSignal.timeout(10000), cache: 'no-store',
        ...(change && {method: 'PUT', headers: {'content-type': 'application/json'}, body: JSON.stringify(change)}),
      });
      if (change && response.status === 409) {
        // Keep the draft while fetching the new revision. Never retry a write automatically.
        conflict = true;
        await request();
        return;
      }
      if (change && (response.status === 400 || response.status === 422)) {
        error = 'memoryPreferencesInvalid';
        return;
      }
      if (!response.ok) throw new Error();
      const result = await response.json() as Preferences;
      if (typeof result?.content !== 'string' || !Number.isSafeInteger(result.revision) || result.revision < 0) throw new Error();
      if (conflict && !change) current = result;
      else useCurrent(result);
      saved = Boolean(change);
    } catch {
      error = change ? 'memoryPreferencesSaveFailed' : 'memoryPreferencesLoadFailed';
    } finally {
      pending = undefined;
    }
  }

  function save(content: string) {
    if (!current || busy || error === 'memoryPreferencesLoadFailed' || content === current.content) return;
    if (!content && !window.confirm(t('confirmClearPreferences'))) return;
    if (content && conflict && !window.confirm(t('confirmReplacePreferences'))) return;
    void request({content, revision: current.revision});
  }

  onMount(() => {
    void request();
    focusFromRoute();
  });
</script>

<svelte:window onhashchange={focusFromRoute} />

<SettingsSection title={t('memoryPreferences')} surface>
  {#if current}
    <p class="setting-hint" id="preferences-hint">{t('memoryPreferencesHint')}</p>
    <textarea bind:this={editor} class="setting-control" rows="3" aria-label={t('memoryPreferences')} placeholder={t('memoryPreferencesExample')}
      aria-describedby="preferences-hint preferences-count" aria-invalid={count > limit} disabled={busy}
      bind:value={draft} oninput={() => { saved = false; if (error !== 'memoryPreferencesLoadFailed') error = undefined; }}></textarea>
    <SettingsActions>
      <span class="setting-hint" id="preferences-count" class:over-limit={count > limit}>
        {t(count > limit ? 'memoryTextTooLong' : 'memoryTextCount', {
          count: count.toLocaleString($language), limit: limit.toLocaleString($language),
        })}
      </span>
      {#if busy || saved}<span class="setting-hint" role="status">{t(pending ?? 'saved')}</span>{/if}
    </SettingsActions>
  {/if}
  {#if error}<p class="setting-feedback" role="alert">{t(error)}</p>{/if}
  {#if error === 'memoryPreferencesLoadFailed'}
    <SettingsActions>
      <button bind:this={retry} class="setting-button secondary" type="button"
        onclick={() => { focusPending = true; void request(); }}>{t('retry')}</button>
    </SettingsActions>
  {:else if !current}
    <p class="setting-hint" role="status">{t('moduleLoading')}</p>
  {:else}
    {#if conflict && !busy}
      <p class="setting-feedback" role="alert">{t('memoryPreferencesConflict')}</p>
      <p class="latest">{current.content || t('memoryPreferencesEmpty')}</p>
    {/if}
    <SettingsActions>
      <button class="setting-button" type="button" disabled={busy || count > limit || draft.trim() === current.content}
        onclick={() => save(draft.trim())}>{t(conflict ? 'replacePreferences' : 'savePreferences')}</button>
      {#if conflict}
        <button class="setting-button secondary" type="button" disabled={busy} onclick={() => current && useCurrent(current)}>{t('useLatestPreferences')}</button>
      {:else if current.content}
        <button class="setting-button secondary" type="button" disabled={busy} onclick={() => save('')}>{t('clearPreferences')}</button>
      {/if}
    </SettingsActions>
  {/if}
</SettingsSection>

<style>
  .over-limit {color:var(--agent-danger)}
  .latest {white-space:pre-wrap;overflow-wrap:anywhere}
</style>
