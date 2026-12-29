<script lang="ts">
  import {onMount, tick} from 'svelte';
  import {SortableList} from '@ibobbyts/svelte-ui-utils/sortable-list';
  import {language, translator, translateDetail, type MessageKey} from './i18n';
  import {Dropdown} from '@ibobbyts/svelte-ui-utils/dropdown';

  type CatalogModel = {
    id: string; name?: string; provider: string; model: string;
    memorySupported?: boolean; memoryDefaultEffort?: string; efforts?: {id: string}[];
  };
  type ModelRow = CatalogModel & {unavailable?: boolean};
  type Provider = {id: string; name: string};
  type Surface = 'chat' | 'ambient' | 'memory';
  type Assignment = {models: string[]; defaultModel: string | null; reasoningEffort?: string};
  type Assignments = Record<Surface, Assignment>;
  type SearchProvider = {id: string; name: string; available: boolean; unavailableUntil: number | null};
  type SearchProviders = {order: string[]; items: SearchProvider[]};
  // applied is false while a saved selection is not yet in the runtime files.
  type Settings = {
    catalog: CatalogModel[];
    providers: Provider[];
    assignments: Assignments;
    assignmentRevision?: string;
    searchProviders: SearchProviders;
    applied?: boolean;
  };
  const surfaces = ['chat', 'ambient', 'memory'] as const;

  let {endpoint}: {endpoint: string} = $props();
  let settings = $state<Settings>();
  let assignments = $state<Assignments>();
  let searchOrder = $state<string[]>([]);
  let saving = $state(false);
  let loadError = $state(false);
  let feedback = $state<{key: MessageKey; error?: boolean; detail?: string; conflict?: boolean}>();
  let t = $derived(translator($language));
  let filter = $state('');
  let providerNames = $derived(new Map(settings?.providers?.map(item => [item.id, item.name])));
  let available = $derived(new Set(settings?.catalog?.map(({id}) => id)));
  let assignedUnavailable = $derived([...new Set(surfaces.flatMap(id => assignments?.[id].models ?? []))]
    .filter(id => !available.has(id)));
  let catalogRows = $derived<ModelRow[]>([
    ...(settings?.catalog ?? []),
    ...assignedUnavailable.map(id => ({id, model: id, provider: '', unavailable: true})),
  ]);
  let models = $derived(catalogRows.filter(({name, model, provider}) =>
    [name, model, providerNames.get(provider)].some(value => value?.toLowerCase().includes(filter.trim().toLowerCase()))));
  let activeChatModels = $derived(assignments?.chat.models.filter(id => available.has(id)).length ?? 0);
  let memoryModel = $derived(settings?.catalog.find(entry => entry.id === assignments?.memory.defaultModel));
  let effortOptions = $derived((memoryModel?.efforts ?? []).map(({id}) => ({value: id, label: id})));
  let searchItems = $derived(settings?.searchProviders.items ?? []);
  let orderedSearchProviders = $derived.by(() => {
    const byId = new Map(searchItems.map(item => [item.id, item]));
    return searchOrder.flatMap(id => byId.get(id) ?? []);
  });
  let excludedSearchProviders = $derived(searchItems.filter(item => !searchOrder.includes(item.id)));
  let accessChanged = $derived(Boolean(settings && assignments && !sameAssignments(assignments, settings.assignments)));
  let orderChanged = $derived(Boolean(settings && !sameOrder(searchOrder, settings.searchProviders.order)));
  let changed = $derived(accessChanged || orderChanged);
  let missingChat = $derived(accessChanged && available.size > 0 && !activeChatModels);
  // The service keeps trying to publish a selection it saved but could not publish. The same can be asked for here.
  const notApplied = $derived(settings?.applied === false);

  function copyAssignment(assignment: Assignment | undefined): Assignment {
    return {...assignment, models: [...(assignment?.models ?? [])], defaultModel: assignment?.defaultModel ?? null};
  }

  function copyAssignments(value: Partial<Assignments> | undefined): Assignments {
    return {
      chat: copyAssignment(value?.chat),
      ambient: copyAssignment(value?.ambient),
      memory: copyAssignment(value?.memory),
    };
  }

  function sameAssignments(left: Assignments, right: Assignments): boolean {
    return surfaces.every(surface => {
      const a = left[surface];
      const b = right[surface];
      return a.defaultModel === b.defaultModel && a.reasoningEffort === b.reasoningEffort &&
        a.models.length === b.models.length &&
        a.models.every((id, index) => id === b.models[index]);
    });
  }

  function sameOrder(left: string[], right: string[]): boolean {
    return left.length === right.length && left.every((id, index) => id === right[index]);
  }

  async function request(path = '', method = 'GET', change?: object): Promise<Settings> {
    const response = await fetch(endpoint + path, {
      method, signal: AbortSignal.timeout(10000), cache: 'no-store',
      ...(change && {headers: {'content-type': 'application/json'}, body: JSON.stringify(change)}),
    });
    if (!response.ok) {
      const payload = response.status === 400 || response.status === 409 ? await response.json().catch(() => null) : null;
      const detail = typeof payload?.error === 'string' ? payload.error : '';
      throw Object.assign(new Error(detail), { status: response.status });
    }
    return response.json();
  }

  function acceptSettings(value: Settings) {
    settings = value;
    assignments = copyAssignments(value.assignments);
    searchOrder = [...value.searchProviders.order];
  }

  async function load() {
    loadError = false;
    saving = true;
    try {
      acceptSettings(await request());
      feedback = undefined;
    } catch { loadError = true; }
    finally { saving = false; }
  }

  async function save(retryPublish = false) {
    if (saving || !settings || !assignments || (retryPublish ? changed : !changed || missingChat)) return;
    const onlyOrder = orderChanged && !accessChanged;
    const change = retryPublish ? {retryPublish} : {
      ...(accessChanged && {assignments, assignmentRevision: settings.assignmentRevision}),
      ...(orderChanged && {searchProviders: {order: searchOrder}}),
    };
    saving = true;
    feedback = undefined;
    try {
      acceptSettings(await request('', 'PATCH', change));
      feedback = {key: onlyOrder ? 'orderSaved' : 'accessSaved'};
      window.dispatchEvent(new Event('fairy:models-changed'));
    } catch (failure) {
      const status = (failure as {status?: number})?.status ?? 0;
      feedback = {key: onlyOrder ? 'orderFailed' : 'accessFailed', error: true, conflict: status === 409,
        detail: failure instanceof Error ? failure.message : undefined};
      // A failed publish can follow a successful write. Never rebase an unsaved draft onto another editor’s revision.
      if (status >= 500) {
        const latest = await request().catch(() => undefined);
        if (latest && (!accessChanged || sameAssignments(assignments, latest.assignments)) &&
            (!orderChanged || sameOrder(searchOrder, latest.searchProviders.order))) acceptSettings(latest);
      }
    } finally { saving = false; }
  }

  function clearFeedback() {
    if (feedback) feedback = undefined;
  }

  function updateSelection(surface: Surface, models: string[], defaultModel: string | null) {
    if (!assignments) return;
    const next: Assignment = {models, defaultModel};
    if (surface === 'memory' && defaultModel) {
      next.reasoningEffort = defaultModel === assignments.memory.defaultModel
        ? assignments.memory.reasoningEffort
        : settings?.catalog.find(entry => entry.id === defaultModel)?.memoryDefaultEffort;
    }
    assignments = {...assignments, [surface]: next};
    clearFeedback();
  }

  function assign(surface: Surface, model: string, enabled: boolean) {
    if (!assignments) return;
    const current = assignments[surface];
    const selected = enabled ? [...current.models, model] : current.models.filter(id => id !== model);
    const fallback = selected.find(id => available.has(id));
    const keepDefault = current.defaultModel && selected.includes(current.defaultModel) &&
      (available.has(current.defaultModel) || !fallback);
    const defaultModel = keepDefault ? current.defaultModel : fallback ?? selected[0] ?? null;
    updateSelection(surface, selected, defaultModel);
  }

  function chooseDefault(surface: Surface, model: string | string[]) {
    if (typeof model !== 'string' || !assignments?.[surface].models.includes(model)) return;
    updateSelection(surface, assignments[surface].models, model);
  }

  function chooseEffort(value: string | string[]) {
    if (!assignments || typeof value !== 'string' || !effortOptions.some(option => option.value === value)) return;
    assignments.memory.reasoningEffort = value;
    clearFeedback();
  }

  function defaultOptions(surface: Surface) {
    const assignment = assignments?.[surface];
    const choices = (settings?.catalog ?? []).filter(model => assignment?.models.includes(model.id))
      .map(({id, model, name, provider}) => ({value: id, label: name ?? model, secondaryText: providerNames.get(provider)}));
    const current = assignment?.defaultModel;
    if (current && !available.has(current)) {
      return [...choices, {value: current, label: t('unavailableModel', {model: current}), disabled: true}];
    }
    return choices;
  }

  function toggleSearchProvider(id: string, include: boolean) {
    if (saving || searchOrder.includes(id) === include) return;
    searchOrder = include ? [...searchOrder, id] : searchOrder.filter(value => value !== id);
    clearFeedback();
  }

  function setSearchProviderOrder(visibleIds: string[]) {
    const visible = new Set(visibleIds);
    let nextIndex = 0;
    // Only visible providers move between their slots. Ids that are no longer in items keep their places.
    searchOrder = searchOrder.map(id => visible.has(id) ? visibleIds[nextIndex++] ?? id : id);
    clearFeedback();
  }

  function reorderSearchProviders(items: SearchProvider[]) {
    if (saving) return;
    setSearchProviderOrder(items.map(item => item.id));
  }

  async function moveSearchProvider(event: KeyboardEvent & {currentTarget: HTMLButtonElement}, id: string) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    if (saving) return;
    const current = orderedSearchProviders;
    const index = current.findIndex(item => item.id === id);
    const targetIndex = index + (event.key === 'ArrowUp' ? -1 : 1);
    if (index < 0 || targetIndex < 0 || targetIndex >= current.length) return;
    const next = [...current];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(targetIndex, 0, moved);
    const row = event.currentTarget;
    setSearchProviderOrder(next.map(item => item.id));
    await tick();
    if (document.activeElement === document.body) row.focus();
  }

  function localTime(timestamp: number): string {
    const date = new Date(timestamp);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }

  function searchProviderStatus(item: SearchProvider): string {
    if (!item.available) return t('unavailable');
    return item.unavailableUntil !== null && item.unavailableUntil > Date.now()
      ? t('unavailableUntil', {time: localTime(item.unavailableUntil)})
      : t('available');
  }

  onMount(() => { void load(); });
</script>

<section aria-label={t('model')}>
  {#if settings}
    {#if settings.catalog && assignments}
      <section class="model-section" aria-labelledby="assignments-title">
        <h2 id="assignments-title">{t('access')}</h2>
        <p class="hint">{t('accessHint')}</p>
        <div class="preferences access-settings">
          {#if catalogRows.length}
            {#if catalogRows.length > 8}
              <div class="preference model-filter">
                <label for="filter-models">{t('findModel')}</label>
                <input id="filter-models" type="search" bind:value={filter} />
              </div>
            {/if}
            <div class="model-list">
              <table aria-label={t('availableModels')}>
                <thead>
                  <tr>
                    <th scope="col">{t('model')}</th>
                    {#each surfaces as surface (surface)}<th scope="col">{t(surface)}</th>{/each}
                  </tr>
                </thead>
                <tbody>
                  {#each models as model (model.id)}
                    <tr>
                      <th scope="row">
                        {model.name ?? model.model}
                        <span class="hint">{model.unavailable ? t('unavailable') : providerNames.get(model.provider) ?? model.provider}</span>
                      </th>
                      {#each surfaces as surface (surface)}
                        {@const enabled = assignments[surface].models.includes(model.id)}
                        <td>
                          <label class="model-check">
                            <input type="checkbox" checked={enabled}
                              aria-label={t('useModel', {model: model.name ?? model.model, app: t(surface)})}
                              disabled={saving || (surface === 'memory' && !enabled && model.memorySupported === false) ||
                                (model.unavailable ? !enabled : surface === 'chat' && enabled && activeChatModels === 1)}
                              onchange={event => assign(surface, model.id, event.currentTarget.checked)} />
                          </label>
                        </td>
                      {/each}
                    </tr>
                  {:else}
                    <tr><td class="no-models" colspan={surfaces.length + 1}>{t('noMatches')}</td></tr>
                  {/each}
                </tbody>
              </table>
            </div>
            {#each surfaces as surface (surface)}
              <div class="preference model-setting access-default">
                <label for={surface + '-default-model'}>{t('defaultModel', {app: t(surface)})}</label>
                <Dropdown id={surface + '-default-model'} ariaLabel={t('defaultModel', {app: t(surface)})} menuAlign="right" portal
                  value={assignments[surface].defaultModel ?? ''} options={defaultOptions(surface)}
                  placeholder={t('noneSelected')} disabled={saving || !assignments[surface].models.some(id => available.has(id))}
                  onChange={value => chooseDefault(surface, value)} />
              </div>
            {/each}
            {#if effortOptions.length}
              <div class="preference model-setting access-default">
                <label for="memory-effort">{t('memoryEffort')}</label>
                <Dropdown id="memory-effort" ariaLabel={t('memoryEffort')} menuAlign="right" portal
                  value={assignments.memory.reasoningEffort ?? memoryModel?.memoryDefaultEffort ?? ''}
                  options={effortOptions} disabled={saving} onChange={chooseEffort} />
              </div>
            {/if}
          {:else}
            <p class="no-models">{t('noModels')}</p>
          {/if}
        </div>
        {#if notApplied}
          <p class="model-feedback" role="alert">{t('notApplied')}
            <button class="btn" type="button" disabled={saving || changed} onclick={() => void save(true)}>{t('retry')}</button>
          </p>
        {/if}
      </section>

      <section class="model-section" aria-labelledby="search-providers-title">
        <h2 id="search-providers-title">{t('searchProvider')}</h2>
        {#if orderedSearchProviders.length}
          <p class="hint">{t('searchProviderHint')}</p>
          <div class="search-provider-list">
            <SortableList items={orderedSearchProviders} disabled={saving} listRole="list"
              onReorder={reorderSearchProviders}>
              {#snippet children(item, _index, handle)}
                <div class="search-option">
                  <button type="button" class="search-provider-row" aria-keyshortcuts="ArrowUp ArrowDown"
                    {...handle} onkeydown={event => void moveSearchProvider(event, item.id)}>
                    <span class="search-provider-name">{item.name}</span>
                    <span class="hint search-provider-status">{searchProviderStatus(item)}</span>
                  </button>
                  <button class="btn" type="button" disabled={saving} aria-label={t('removeSearch', {name: item.name})}
                    onclick={() => toggleSearchProvider(item.id, false)}>{t('remove')}</button>
                </div>
              {/snippet}
            </SortableList>
          </div>
        {:else if searchItems.length}
          <p class="search-empty">{t('noSearchSelected')}</p>
        {:else}
          <p class="search-empty">{t('noSearchProviders')}</p>
        {/if}
        {#if excludedSearchProviders.length}
          <p class="hint excluded">{t('notInOrder')}</p>
          {#each excludedSearchProviders as item (item.id)}
            <button class="btn" type="button" disabled={saving}
              onclick={() => toggleSearchProvider(item.id, true)}>{t('addSearch', {name: item.name})}</button>
          {/each}
        {/if}
      </section>

      {#if catalogRows.length || searchItems.length || changed || feedback}
        <div class="save-access">
          {#if missingChat}
            <p class="model-feedback" role="status">{t('selectForChat')}</p>
          {:else if feedback}
            <p class="model-feedback" role={feedback.error ? 'alert' : 'status'}>{feedback.detail ? translateDetail($language, feedback.detail) : t(feedback.key)}</p>
            {#if feedback.conflict}
              <button class="btn" type="button" disabled={saving} onclick={() => void load()}>{t('reload')}</button>
            {/if}
          {/if}
          <button class="btn" type="button" disabled={saving || !changed || missingChat}
            onclick={() => void save()}>{t(orderChanged ? accessChanged ? 'saveBoth' : 'saveOrder' : 'saveAccess')}</button>
        </div>
      {/if}
    {/if}

  {:else if loadError}
    <p role="alert">{t('loadFailed')}</p>
    <button class="btn" type="button" onclick={() => void load()}>{t('retry')}</button>
  {:else}
    <p role="status">{t('loading')}</p>
  {/if}
</section>

<style>
  .model-section {container-type:inline-size;min-width:0}
  .model-section + .model-section {margin-top:24px}
  h2 {font-size:1rem;font-weight:650;margin:0 0 14px}
  .hint {font-size:.875rem;line-height:1.45;color:var(--agent-text-muted);overflow-wrap:anywhere}
  .preferences {margin:0;border:1px solid var(--agent-border-soft);border-radius:12px;background:var(--agent-surface)}
  .preference {display:grid;grid-template-columns:minmax(0,1fr) minmax(0,45%);align-items:center;gap:8px 16px;padding:12px 14px;font-size:.9375rem}
  .preference + .preference {border-top:1px solid var(--agent-border-soft)}
  .preference label {font-weight:550}
  .preference .hint {margin-top:3px}
  @container (max-width:480px) {
    .preference {grid-template-columns:minmax(0,1fr)}
    .preference .hint {margin-top:0}
  }
  .model-section > .hint {margin: -6px 0 10px}
  input[type="search"] {
    width: 100%; min-width: 0; min-height: 44px; padding: 8px 10px; border: 1px solid var(--agent-border-strong);
    border-radius: 8px; background: var(--agent-raised); color: var(--agent-text); font: inherit; font-size: 16px;
  }
  .preference.model-filter {grid-template-columns: minmax(0,1fr); gap: 4px}
  .model-list {max-height: 360px; overflow-y: auto}
  .model-list:first-child {border-radius: 11px 11px 0 0}
  table {width: 100%; border-collapse: collapse; table-layout: fixed}
  th, td {padding: 8px; text-align: center; font-size: 14px; border-bottom: 1px solid var(--agent-border)}
  th:first-child {width: auto; padding-left: 14px; text-align: left; overflow-wrap: anywhere}
  thead th {position: sticky; top: 0; z-index: 1; width: clamp(70px, 17vw, 108px); background: var(--agent-surface)}
  tbody th {font-weight: 600}
  tbody th .hint {display: block; font-weight: 400}
  th:not(:first-child), td {padding-block: 0}
  .model-check {display: inline-grid; place-items: center; width: 44px; min-height: 44px}
  .model-check input {width: 17px; height: 17px; margin: 0}
  .model-check input:enabled {cursor: pointer}
  .access-default + .access-default {border-top: 1px solid var(--agent-border)}
  .no-models {padding: 14px; text-align: left}
  .search-provider-list {margin:0;border:1px solid var(--agent-border-soft);border-radius:12px;background:var(--agent-surface);overflow:hidden}
  .search-provider-list :global(.suu-sortable-list__item + .suu-sortable-list__item) {border-top:1px solid var(--agent-border-soft)}
  .search-provider-row {display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 12px;width:100%;min-height:44px;margin:0;padding:12px 14px;border:0;background:transparent;color:inherit;font:inherit;font-size:.9375rem;text-align:left;cursor:grab;user-select:none}
  .search-option {display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;padding-right:12px}
  .model-section > .hint.excluded {margin:12px 0 6px}
  .search-provider-row:active {cursor:grabbing}
  .search-provider-row:focus-visible {outline:2px solid var(--agent-accent, currentColor);outline-offset:-2px;border-radius:11px}
  .search-provider-name {min-width:0;font-weight:550;overflow-wrap:anywhere}
  .search-provider-status {margin-left:auto;text-align:right}
  .search-empty {margin:0;padding:12px 14px;border:1px solid var(--agent-border-soft);border-radius:12px;background:var(--agent-surface);font-size:.9375rem;line-height:1.45}
  .save-access {display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 12px}
  .model-feedback {margin: 8px 0 0; font-size: 13px}
  .save-access .model-feedback {margin: 0 auto 0 0}
</style>
