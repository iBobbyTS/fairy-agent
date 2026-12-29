<script lang="ts">
  import {onMount} from 'svelte';
  import MemoryPreferences from './MemoryPreferences.svelte';
  import TimeText from '@agent/ui/TimeText.svelte';
  import {Dropdown} from '@ibobbyts/svelte-ui-utils/dropdown';
  import {language} from './i18n/index.ts';
  import {settingsTranslator, type SettingsKey} from './i18n/settings.ts';
  import SettingsActions from './settings/SettingsActions.svelte';
  import SettingsRow from './settings/SettingsRow.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';

  let {apiBase}: {apiBase: string} = $props();

  type Entry = {id: string; title: string; content: string; updatedAt: string};
  const editableCodeTitles = new Map<string, SettingsKey>([
    ['项目简介', 'memoryCodeOverview'], ['近期目标', 'memoryCodeGoals'], ['目录导航', 'memoryCodeStructure'],
  ]);
  type Space = {id: string; label: string};
  type Change = {action: 'save'; content: string} | {action: 'forget'};
  const actionErrors = {save: 'memorySaveFailed', forget: 'memoryDeleteFailed'} as const;
  type ActionError = {id: string; key: SettingsKey; detail: string};

  let spaces = $state<Space[]>([]);
  let enabled = $state<boolean>();
  let space = $state('');
  let query = $state('');
  let submittedQuery = $state('');
  let items = $state<Entry[]>([]);
  let busy = $state(false);
  let pending = $state<string>();
  let editing = $state<string>();
  let draft = $state('');
  let error = $state<SettingsKey>();
  let detail = $state('');
  let actionError = $state<ActionError>();
  let deleted = $state<SettingsKey>();
  let preferences = $state<ReturnType<typeof MemoryPreferences>>();
  let t = $derived(settingsTranslator($language));
  let codeProject = $derived(space.startsWith('code:unit:'));
  let draftLength = $derived(Array.from(draft.trim()).length);
  // A filtered list cannot tell us the space budget. The server always checks it.
  let draftLimit = $derived.by(() => {
    if (!editing || submittedQuery) return 1200;
    const others = items.reduce((sum, item) => sum + (item.id === editing ? 0 : Array.from(item.content).length), 0);
    return Math.min(1200, 6000 - others);
  });
  let requested = 0;

  function showError(key: SettingsKey, cause: unknown) {
    error = key;
    detail = cause instanceof Error ? cause.message : '';
  }

  function clearActionError(id?: string) {
    if (!id || actionError?.id === id) actionError = undefined;
  }

  function showActionError(id: string, key: SettingsKey, cause: unknown) {
    actionError = {id, key, detail: cause instanceof Error ? cause.message : ''};
  }

  function reveal(node: HTMLElement) {
    node.scrollIntoView({block: 'nearest'});
  }

  function shortId(value: string) {
    return value.length > 12 ? value.slice(0, 8) + '…' : value;
  }

  function spaceName(prefix: string, id: string, label: string) {
    const trimmed = label.trim();
    return trimmed && trimmed !== id ? trimmed : shortId(id.slice(prefix.length));
  }

  function projectName(id: string, label: string) {
    const trimmed = label.trim();
    if (trimmed && trimmed !== id) return trimmed;
    const scope = id.slice('code:unit:'.length);
    const key = /^(git|local):(.+)$/.exec(scope);
    if (!key) return shortId(scope);
    return key[1] + ':' + shortId(key[2]);
  }

  function spaceLabel({id, label}: Space) {
    if (id === 'chat:global') return t('memoryScopeChatGlobal');
    if (id === 'ambient:global') return t('memoryScopeAmbientGlobal');
    if (id === 'chat:unit:unfiled') return t('memoryScopeChatUnfiled');
    if (id.startsWith('chat:unit:')) return t('memoryScopeChatGroup', {name: spaceName('chat:unit:', id, label)});
    if (id.startsWith('code:unit:')) return t('memoryScopeCodeProject', {name: projectName(id, label)});
    if (id.startsWith('ambient:unit:')) return t('memoryScopeAmbientAssistant', {name: spaceName('ambient:unit:', id, label)});
    if (id.startsWith('ambient:other:')) return t('memoryScopeAmbientOther', {name: spaceName('ambient:other:', id, label)});
    const trimmed = label.trim();
    return trimmed && trimmed !== id ? trimmed : id;
  }

  function preferredSpace(list: Space[]) {
    return list.find(item => item.id === 'chat:global')?.id ?? list[0]?.id ?? '';
  }

  async function request<T>(params?: URLSearchParams, change?: Change & {space: string; id: string}): Promise<T> {
    const response = await fetch(apiBase + '/memory' + (params ? '?' + params : ''), {
      signal: AbortSignal.timeout(10000), cache: 'no-store',
      ...(change && {method: 'PATCH', headers: {'content-type': 'application/json'}, body: JSON.stringify(change)}),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => null);
      throw new Error(typeof result?.error === 'string' ? result.error : '');
    }
    return await response.json().catch(() => null) as T;
  }

  async function load() {
    if (!space) return;
    const selectedSpace = space;
    const serial = ++requested;
    busy = true;
    error = undefined;
    detail = '';
    submittedQuery = query.trim();
    items = [];
    editing = undefined;
    draft = '';
    actionError = undefined;
    try {
      const params = new URLSearchParams({space: selectedSpace, q: submittedQuery});
      const result = await request<{items: Entry[]}>(params);
      if (serial !== requested || selectedSpace !== space) return;
      if (!result || !Array.isArray(result.items)) throw new Error();
      items = result.items;
    } catch (cause) {
      if (serial === requested) showError('memoryLoadFailed', cause);
    } finally {
      if (serial === requested) busy = false;
    }
  }

  async function init() {
    const serial = ++requested;
    busy = true;
    error = undefined;
    detail = '';
    try {
      const result = await request<{enabled: boolean; spaces: Space[]}>();
      if (serial !== requested) return;
      if (!result || typeof result.enabled !== 'boolean' || !Array.isArray(result.spaces)) throw new Error();
      spaces = result.spaces.filter(item => item.id !== 'code:global');
      enabled = result.enabled;
      if (!spaces.some(item => item.id === space)) {
        space = preferredSpace(spaces);
        query = '';
        submittedQuery = '';
        items = [];
        editing = undefined;
        draft = '';
        actionError = undefined;
      }
      if (enabled && space) await load();
      else {
        items = [];
        busy = false;
      }
    } catch (cause) {
      if (serial === requested) {
        busy = false;
        showError('memorySpacesFailed', cause);
      }
    }
  }

  function retry() {
    if (error === 'memorySpacesFailed' || !enabled || !space) void init();
    else void load();
  }

  function selectSpace(value: unknown) {
    if (typeof value !== 'string' || value === space || busy || pending || editing) return;
    deleted = undefined;
    clearActionError();
    space = value;
    void load();
  }

  function search(event: SubmitEvent) {
    event.preventDefault();
    if (busy || pending || editing) return;
    deleted = undefined;
    void load();
  }

  function isMain(entry: Entry) {
    return !codeProject && entry.title === 'main';
  }

  function isTimeline(entry: Entry) {
    return codeProject && entry.title === '近期时间线';
  }

  function topicLabel(entry: Entry) {
    if (isMain(entry)) return t('memoryMain');
    if (isTimeline(entry)) return t('memoryCodeTimeline');
    const label = codeProject && editableCodeTitles.get(entry.title);
    return label ? t(label) : entry.title;
  }

  function canEdit(entry: Entry) {
    return !codeProject || editableCodeTitles.has(entry.title);
  }

  function canSave(entry: Entry) {
    return editing === entry.id && canEdit(entry) && !busy && !pending &&
      draftLength > 0 && draftLength <= draftLimit && draft.trim() !== entry.content;
  }

  function startEdit(entry: Entry) {
    if (busy || pending || editing || !canEdit(entry)) return;
    deleted = undefined;
    editing = entry.id;
    draft = entry.content;
    actionError = undefined;
  }

  function cancelEdit() {
    if (pending) return;
    editing = undefined;
    draft = '';
    actionError = undefined;
  }

  async function mutate(entry: Entry, change: Change) {
    if (busy || pending) return;
    if (change.action === 'save' && !canSave(entry)) return;
    deleted = undefined;
    if (change.action === 'forget' && !window.confirm(t(isMain(entry) ? 'confirmClearMain' : 'confirmDeleteMemory'))) return;
    const selectedSpace = space;
    pending = entry.id;
    clearActionError(entry.id);
    try {
      const result = await request<{ok?: unknown}>(undefined, {space: selectedSpace, id: entry.id, ...change});
      if (result?.ok !== true) throw new Error();
      if (selectedSpace !== space) return;
      if (change.action === 'forget') {
        deleted = codeProject ? 'memoryCodeDeleted' : isMain(entry) ? 'memoryMainCleared' : 'memoryDeleted';
      }
      if (change.action === 'forget' && items.length === 1) {
        items = [];
        await init();
      } else {
        // Edits can change the timestamp and whether the topic matches the search.
        await load();
      }
    } catch (cause) {
      showActionError(entry.id, actionErrors[change.action], cause);
    } finally {
      pending = undefined;
    }
  }

  onMount(() => { void init(); });
</script>

{#if enabled === false}
  <p class="setting-hint">{t('memoryDisabled')}</p>
{:else if enabled}
  <div class="preferences"><MemoryPreferences {apiBase} bind:this={preferences} /></div>
  {#if deleted}
    <div class="deletion" use:reveal>
      <span role="status">{t(deleted)}</span>
      <SettingsActions>
        <button class="setting-button" type="button" onclick={() => { preferences?.focusEditor(); deleted = undefined; }}>
          {t('updateMemoryPreferences')}
        </button>
      </SettingsActions>
    </div>
  {/if}
  {#if !spaces.length}
    <p class="setting-hint">{t('noMemorySpaces')}</p>
  {:else}
    <section class="memory-panel" aria-label={t('memoryTopics')}>
      <div class="memory-controls">
        <Dropdown options={spaces.map(item => ({value: item.id, label: spaceLabel(item)}))} value={space}
          ariaLabel={t('memorySpace')} disabled={busy || Boolean(pending) || Boolean(editing)} onChange={selectSpace} />
      </div>
      <span class="setting-hint">{t(codeProject ? 'memoryCodeHint' : 'memoryTopicHint')}</span>
      <form class="memory-search" onsubmit={search}>
        <input class="setting-control" type="search" aria-label={t('searchMemories')} placeholder={t('searchMemories')} maxlength="300" disabled={Boolean(editing)} bind:value={query} />
        <SettingsActions><button class="setting-button" type="submit" disabled={busy || Boolean(pending) || Boolean(editing)}>{t('search')}</button></SettingsActions>
      </form>
      {#if items.length}
        <SettingsSection surface>
          {#each items as entry (entry.id)}
            <SettingsRow stacked>
              <span class="memory-topic">{topicLabel(entry)}</span>
              {#if isTimeline(entry)}
                <span class="setting-hint">{t('memoryTimelineHint')}</span>
              {/if}
              {#if editing === entry.id}
                <div class="memory-edit">
                  <label for={`memory-edit-${entry.id}`}>{t('memoryText')}</label>
                  <textarea id={`memory-edit-${entry.id}`} class="setting-control" rows="5"
                    aria-describedby="memory-count" aria-invalid={draftLength > draftLimit}
                    disabled={Boolean(pending)} bind:value={draft}></textarea>
                  <span id="memory-count" class="setting-hint" class:over-limit={draftLength > draftLimit}>
                    {t(draftLength > draftLimit ? 'memoryTextTooLong' : 'memoryTextCount', {
                      count: draftLength.toLocaleString($language), limit: draftLimit.toLocaleString($language),
                    })}
                  </span>
                  <span class="setting-hint">{t('memoryEditHint')}</span>
                </div>
              {:else}
                <details>
                  <summary>
                    <span class="memory-content">{entry.content || t('memoryEmptyContent')}</span>
                  </summary>
                  <p class="setting-hint"><TimeText value={entry.updatedAt} locale={$language} /></p>
                </details>
              {/if}
              {#if editing === entry.id}
                <SettingsActions>
                  <button class="setting-button" type="button" disabled={!canSave(entry)}
                    onclick={() => void mutate(entry, {action: 'save', content: draft.trim()})}>{pending === entry.id ? t('saving') : t('save')}</button>
                  <button class="setting-button secondary" type="button" disabled={Boolean(pending)} onclick={cancelEdit}>{t('cancelEdit')}</button>
                </SettingsActions>
              {:else}
                <SettingsActions>
                  {#if canEdit(entry)}
                    <button class="setting-button secondary" type="button" disabled={busy || Boolean(pending) || Boolean(editing)}
                      onclick={() => startEdit(entry)}>{t('editMemory')}</button>
                  {/if}
                  <button class="setting-button danger" type="button" disabled={!entry.content || busy || Boolean(pending) || Boolean(editing)}
                    onclick={() => void mutate(entry, {action: 'forget'})}>{t('delete')}</button>
                </SettingsActions>
              {/if}
              {#if actionError?.id === entry.id}
                <p class="setting-feedback" role="alert">{t(actionError.key)}{#if actionError.detail} <span>{actionError.detail}</span>{/if}</p>
              {/if}
            </SettingsRow>
          {/each}
        </SettingsSection>
      {:else if !busy && !error}
        <p class="setting-hint">{submittedQuery ? t('noMatchingMemories') : t('noMemories')}</p>
      {/if}
    </section>
  {/if}
{:else if !error}
  <p class="setting-hint" role="status">{t('memoryLoading')}</p>
{/if}
{#if busy && enabled !== undefined}<p class="setting-hint" role="status">{t('memoryLoading')}</p>{/if}
{#if error}
  <SettingsActions>
    <p class="setting-feedback" role="alert">{t(error)}{#if detail} <span>{detail}</span>{/if}</p>
    <button class="setting-button secondary" type="button" onclick={retry}>{t('retry')}</button>
  </SettingsActions>
{/if}

<style>
  .preferences {margin-bottom:16px}
  .deletion {display:grid;gap:8px;margin-bottom:16px;overflow-wrap:anywhere}
  .memory-panel {display:grid;gap:12px}
  .memory-controls,.memory-search {display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .memory-search input {flex:1;min-width:0}
  details {min-width:0;align-self:start;overflow-wrap:anywhere}
  .memory-topic {font-weight:600;overflow-wrap:anywhere}
  summary {cursor:pointer;overflow-wrap:anywhere}
  .memory-content {white-space:pre-wrap}
  details p {margin:6px 0 0}
  .memory-edit {display:grid;gap:6px;min-width:0}
  .memory-edit label {font-weight:600}
  .memory-edit .over-limit {color:var(--agent-danger)}
  .memory-edit textarea {min-width:0}
</style>
