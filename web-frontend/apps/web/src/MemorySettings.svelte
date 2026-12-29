<script lang="ts">
  import {onMount} from 'svelte';
  import TimeText from '@agent/ui/TimeText.svelte';
  import {Dropdown} from '@ibobbyts/svelte-ui-utils/dropdown';
  import {language} from './i18n/index.ts';
  import {settingsTranslator, type SettingsKey} from './i18n/settings.ts';
  import SettingsActions from './settings/SettingsActions.svelte';
  import SettingsRow from './settings/SettingsRow.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';

  let {apiBase}: {apiBase: string} = $props();

  type Source = {threadId: string; branchId: string; messageId: number; observedAt?: number};
  const kindLabels = {
    core: 'memoryKindCore', fact: 'memoryKindFact', preference: 'memoryKindPreference',
    state: 'memoryKindState', decision: 'memoryKindDecision', open: 'memoryKindOpen',
    episode: 'memoryKindEpisode',
  } as const;
  type Entry = {
    id: string; key: string; title: string; timestamp: string; sources: Source[]; muted: boolean;
    topic?: string; kind?: keyof typeof kindLabels;
  };
  type Space = {id: string; label: string};
  type Page = {items: Entry[]; next: number | null};
  type MemoryAction = 'save' | 'mute' | 'unmute';
  type ActionError = {id: string; key: SettingsKey; detail: string};

  let spaces = $state<Space[]>([]);
  let enabled = $state<boolean>();
  let space = $state('');
  let query = $state('');
  let submittedQuery = $state('');
  let items = $state<Entry[]>([]);
  let next = $state<number | null>(null);
  let busy = $state(false);
  let pending = $state<string>();
  let editing = $state<string>();
  let draft = $state('');
  let error = $state<SettingsKey>();
  let detail = $state('');
  let actionError = $state<ActionError>();
  let t = $derived(settingsTranslator($language));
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
    if (id === 'code:global') return t('memoryScopeCodeGlobal');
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

  async function request<T>(params = new URLSearchParams(), change?: {method: 'PATCH' | 'DELETE'; body: object}): Promise<T> {
    const response = await fetch(apiBase + '/memory?' + params, {
      signal: AbortSignal.timeout(10000), cache: 'no-store',
      ...(change && {method: change.method, headers: {'content-type': 'application/json'}, body: JSON.stringify(change.body)}),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => null);
      throw new Error(typeof result?.error === 'string' ? result.error : '');
    }
    return await response.json().catch(() => null) as T;
  }

  async function mutate(body: {space: string; id: string; action: MemoryAction; text?: string}) {
    const result = await request<{ok?: unknown}>(new URLSearchParams(), {method: 'PATCH', body});
    if (result?.ok !== true) throw new Error();
  }

  async function load(page = 1) {
    if (!space) return;
    const selectedSpace = space;
    const serial = ++requested;
    busy = true;
    error = undefined;
    detail = '';
    if (page === 1) {
      submittedQuery = query.trim();
      items = [];
      next = null;
      editing = undefined;
      draft = '';
      actionError = undefined;
    }
    try {
      const params = new URLSearchParams({space: selectedSpace, page: String(page), q: submittedQuery});
      const result = await request<Page>(params);
      if (serial !== requested || selectedSpace !== space) return;
      if (!result || !Array.isArray(result.items)) throw new Error();
      items = page === 1 ? result.items : [...items, ...result.items.filter(entry => !items.some(previous => entry.id === previous.id))];
      next = typeof result.next === 'number' ? result.next : null;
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
      spaces = result.spaces;
      enabled = result.enabled;
      if (!spaces.some(item => item.id === space)) {
        space = preferredSpace(spaces);
        query = '';
        submittedQuery = '';
        items = [];
        next = null;
        editing = undefined;
        draft = '';
        actionError = undefined;
      }
      if (enabled && space) await load();
      else {
        items = [];
        next = null;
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
    clearActionError();
    space = value;
    void load();
  }

  function search(event: SubmitEvent) {
    event.preventDefault();
    if (busy || pending) return;
    void load();
  }

  function startEdit(entry: Entry) {
    if (busy || pending || editing) return;
    editing = entry.id;
    draft = entry.title;
    actionError = undefined;
  }

  function cancelEdit() {
    if (pending) return;
    editing = undefined;
    draft = '';
    actionError = undefined;
  }

  async function saveEdit(entry: Entry) {
    const text = draft.trim();
    if (busy || pending || !text || text === entry.title) return;
    const selectedSpace = space;
    pending = entry.id;
    clearActionError(entry.id);
    try {
      await mutate({space: selectedSpace, id: entry.id, action: 'save', text});
      if (selectedSpace === space) {
        items = items.map(item => item.id === entry.id ? {...item, title: text} : item);
        editing = undefined;
        draft = '';
      }
    } catch (cause) {
      showActionError(entry.id, 'memorySaveFailed', cause);
    } finally {
      pending = undefined;
    }
  }

  async function toggleMute(entry: Entry) {
    if (busy || pending) return;
    const selectedSpace = space;
    const action: MemoryAction = entry.muted ? 'unmute' : 'mute';
    pending = entry.id;
    clearActionError(entry.id);
    try {
      await mutate({space: selectedSpace, id: entry.id, action});
      if (selectedSpace === space) {
        items = items.map(item => item.id === entry.id ? {...item, muted: action === 'mute'} : item);
      }
    } catch (cause) {
      showActionError(entry.id, action === 'mute' ? 'memoryMuteFailed' : 'memoryUnmuteFailed', cause);
    } finally {
      pending = undefined;
    }
  }

  async function remove(entry: Entry) {
    if (busy || pending || !window.confirm(t('confirmDeleteMemory'))) return;
    const selectedSpace = space;
    pending = entry.id;
    clearActionError(entry.id);
    try {
      await request<unknown>(new URLSearchParams(), {method: 'DELETE', body: {space: selectedSpace, id: entry.id}});
    } catch (cause) {
      showActionError(entry.id, 'memoryDeleteFailed', cause);
      pending = undefined;
      return;
    }
    pending = undefined;
    if (selectedSpace !== space) return;
    items = items.filter(item => item.id !== entry.id);
    editing = undefined;
    draft = '';
    if (!items.length && next === null) await init();
    else await load();
  }

  onMount(() => { void init(); });
</script>

{#if enabled === false}
  <p class="setting-hint">{t('memoryDisabled')}</p>
{:else if enabled}
  {#if !spaces.length}
    <p class="setting-hint">{t('noMemorySpaces')}</p>
  {:else}
    <section class="memory-panel" aria-label={t('chatMemory')}>
      <div class="memory-controls">
        <Dropdown options={spaces.map(item => ({value: item.id, label: spaceLabel(item)}))} value={space}
          ariaLabel={t('memorySpace')} disabled={busy || Boolean(pending) || Boolean(editing)} onChange={selectSpace} />
      </div>
      <form class="memory-search" onsubmit={search}>
        <input class="setting-control" type="search" aria-label={t('searchMemories')} placeholder={t('searchMemories')} maxlength="300" bind:value={query} />
        <SettingsActions><button class="setting-button" type="submit" disabled={busy || Boolean(pending)}>{t('search')}</button></SettingsActions>
      </form>
      {#if items.length}
        <SettingsSection surface>
          {#each items as entry (entry.id)}
            {@const kind = entry.kind && kindLabels[entry.kind]}
            <SettingsRow stacked>
              {#if kind || entry.topic}
                <span class="setting-hint">{[kind && t(kind), entry.topic].filter(Boolean).join(' · ')}</span>
              {/if}
              {#if editing === entry.id}
                <div class="memory-edit">
                  <label for={`memory-edit-${entry.id}`}>{t('memorySummary')}</label>
                  <textarea id={`memory-edit-${entry.id}`} class="setting-control" rows="3" maxlength="2000"
                    disabled={Boolean(pending)} bind:value={draft}></textarea>
                </div>
              {:else}
                <details>
                  <summary>
                    <span class="memory-title">{entry.title}</span>
                    {#if entry.muted}<span class="memory-badge">{t('memoryMuted')}</span>{/if}
                  </summary>
                  <div class="memory-detail">
                    <p class="setting-hint"><TimeText value={entry.timestamp} locale={$language} /></p>
                    <p class="memory-sources-label">{t('memorySources')}</p>
                    {#if entry.sources.length}
                      <ul class="memory-source-links">
                        {#each entry.sources as source, index}
                          <li><a href={`#chat/${source.threadId}/${source.branchId}/${source.messageId}`}>{t('openSourceMessage', {index: index + 1})}</a></li>
                        {/each}
                      </ul>
                    {:else}
                      <p class="setting-hint">{t('noMemorySources')}</p>
                    {/if}
                  </div>
                </details>
              {/if}
              {#if entry.muted && editing !== entry.id}
                <p class="setting-hint memory-muted-hint">{t('memoryMutedHint')}</p>
              {/if}
              {#if editing === entry.id}
                <SettingsActions>
                  <button class="setting-button" type="button" disabled={Boolean(pending) || !draft.trim() || draft.trim() === entry.title}
                    onclick={() => void saveEdit(entry)}>{pending === entry.id ? t('saving') : t('save')}</button>
                  <button class="setting-button secondary" type="button" disabled={Boolean(pending)} onclick={cancelEdit}>{t('cancelEdit')}</button>
                </SettingsActions>
              {:else}
                <SettingsActions>
                  <button class="setting-button secondary" type="button" disabled={busy || Boolean(pending) || Boolean(editing)}
                    onclick={() => startEdit(entry)}>{t('editMemory')}</button>
                  <button class="setting-button secondary" type="button" disabled={busy || Boolean(pending) || Boolean(editing)}
                    onclick={() => void toggleMute(entry)}>{entry.muted ? t('restoreMemory') : t('muteMemory')}</button>
                  <button class="setting-button danger" type="button" disabled={busy || Boolean(pending) || Boolean(editing)}
                    onclick={() => void remove(entry)}>{t('delete')}</button>
                </SettingsActions>
              {/if}
              {#if actionError?.id === entry.id}
                <p class="setting-feedback" role="alert">{t(actionError.key)}{#if actionError.detail} <span>{actionError.detail}</span>{/if}</p>
              {/if}
            </SettingsRow>
          {/each}
        </SettingsSection>
      {/if}
      {#if next !== null}
        <SettingsActions>
          <button class="setting-button secondary" type="button" disabled={busy || Boolean(pending) || Boolean(editing)}
            onclick={() => { if (next) void load(next); }}>{t('moreMemories')}</button>
        </SettingsActions>
      {:else if !items.length && !busy && !error}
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
  .memory-panel {display:grid;gap:12px}
  .memory-controls,.memory-search {display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .memory-search input {flex:1;min-width:0}
  details {min-width:0;align-self:start;overflow-wrap:anywhere}
  summary {cursor:pointer;font-weight:600;overflow-wrap:anywhere}
  .memory-title {overflow-wrap:anywhere}
  .memory-badge {display:inline-block;margin-inline-start:6px;padding:1px 7px;border:1px solid var(--agent-border-strong);border-radius:999px;font-size:.78rem;font-weight:500;vertical-align:middle;color:var(--agent-text-muted)}
  .memory-detail {display:grid;gap:6px;margin-top:6px}
  .memory-detail p {margin:0}
  .memory-sources-label {font-size:.875rem;font-weight:600}
  .memory-source-links {display:grid;gap:4px;margin:0;padding:0;list-style:none}
  .memory-edit {display:grid;gap:6px;min-width:0}
  .memory-edit label {font-weight:600}
  .memory-edit textarea {min-width:0}
  .memory-muted-hint {margin:0}
  a {color:inherit}
</style>
