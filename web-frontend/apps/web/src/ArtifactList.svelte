<script lang="ts">
  import TimeText from '@agent/ui/TimeText.svelte';
  import {language, translate} from './i18n/index.ts';
  import {artifactText} from './i18n/artifacts.ts';
  import {documentName} from './artifact-names.ts';
  import {ArtifactError, listArtifacts, type ArtifactListItem, type ArtifactSearchType, type ArtifactTarget} from './artifact-api.ts';
  import {sameArtifactTarget} from './artifact-tabs.ts';
  import Icon from './Icon.svelte';

  // The list always renders bare: as the list column of the artifact page, inside the artifact panel's picker,
  // or as the attachment picker of an email draft.
  let {onOpen, onPick, embedded = false, sidebar = false, active, disabled = false, refreshKey = 0}: {
    onOpen?: (target: ArtifactTarget, preview?: boolean) => void;
    onPick?: (item: Exclude<ArtifactListItem, {kind: 'email_draft'}>) => void;
    // Shown inside the artifact panel's picker: no page heading, and every kind can be opened.
    embedded?: boolean;
    // The list column of the artifact page: compact rows like the Chat history, without a page heading.
    sidebar?: boolean;
    // The artifact shown in the active tab. Its row is marked as the current one.
    active?: ArtifactTarget;
    disabled?: boolean;
    refreshKey?: number;
  } = $props();
  let query = $state('');
  let searchMode = $state<ArtifactSearchType>('exact_text');
  let result = $state<ArtifactListItem[]>([]);
  let next = $state<number | null>(null);
  let busy = $state(true);
  let incomplete = $state(false);
  let failure = $state<'loadError' | 'semanticUnavailable' | null>(null);
  let refresh = $state(0);
  let generation = 0;
  let t = $derived((key: keyof typeof artifactText, values?: Record<string, string>) => translate($language, artifactText[key], values));
  let shown = $derived(onPick ? result.filter(item => item.kind !== 'email_draft') : result);

  function failureFor(error: unknown, searchType: ArtifactSearchType) {
    return searchType === 'semantic' && error instanceof ArtifactError
      && (error.status === 503 || error.detail === 'search_type_mismatch')
      ? 'semanticUnavailable' as const : 'loadError' as const;
  }

  // Each request owns its list until the next one starts, so an older query or mode cannot overwrite what is shown.
  // An offset page uses the same generation, so it cannot append itself to a different search.
  $effect(() => {
    const text = query.trim();
    // An empty query only browses. Keep the selected mode for the next text, without asking for embeddings.
    const searchType: ArtifactSearchType = text ? searchMode : 'exact_text';
    void refresh;
    void refreshKey;
    const controller = new AbortController();
    const attempt = ++generation;
    busy = true;
    failure = null;
    incomplete = false;
    result = [];
    next = null;
    const timer = setTimeout(async () => {
      try {
        const page = await listArtifacts(text, 0, controller.signal, searchType);
        if (attempt !== generation || controller.signal.aborted) return;
        result = page.items;
        next = page.nextOffset ?? null;
        incomplete = page.incomplete === true;
      } catch (error) {
        if (attempt === generation && !controller.signal.aborted) failure = failureFor(error, searchType);
      } finally {
        if (attempt === generation && !controller.signal.aborted) busy = false;
      }
    }, text ? 220 : 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  });

  async function more() {
    const offset = next;
    if (busy || offset === null) return;
    const text = query.trim();
    const searchType: ArtifactSearchType = text ? searchMode : 'exact_text';
    const attempt = refresh;
    const key = refreshKey;
    const started = generation;
    const stillCurrent = () => started === generation && text === query.trim()
      && searchType === (text ? searchMode : 'exact_text') && attempt === refresh && key === refreshKey;
    busy = true;
    failure = null;
    try {
      const page = await listArtifacts(text, offset, undefined, searchType);
      if (!stillCurrent()) return;
      const known = new Set(result.map(item => item.kind + ':' + item.id));
      result = [...result, ...page.items.filter(item => !known.has(item.kind + ':' + item.id))];
      next = page.nextOffset ?? null;
      incomplete = page.incomplete === true;
    } catch (error) {
      if (stillCurrent()) {
        failure = failureFor(error, searchType);
        incomplete = false;
      }
    } finally {
      if (stillCurrent()) busy = false;
    }
  }

  function targetOf(item: ArtifactListItem): ArtifactTarget {
    if (item.kind === 'document') return {kind: 'document', id: item.id, title: item.title};
    // The version that is current names the file, and its resource is what keeps it the item it is.
    if (item.kind === 'file') return {kind: 'file', id: item.revisionId ?? item.id, ...(item.resourceId ? {resourceId: item.resourceId} : {}), title: item.title};
    return {kind: 'email_draft', accountId: item.accountId, draftId: item.draftId, title: item.title};
  }

  // A document is listed under the name of a Markdown file, with its extension.
  function shownName(item: ArtifactListItem) {
    return item.kind === 'document' ? documentName(item.title) : item.title;
  }

  // A click opens the item in the preview tab; a double click opens it for keeps.
  function open(item: ArtifactListItem, preview = true) {
    if (onPick && item.kind !== 'email_draft') return onPick(item);
    onOpen?.(targetOf(item), preview);
  }

</script>

<div class="artifact-list" class:sidebar>
  <label class="artifact-search">
    <Icon name="search" />
    <input type="search" bind:value={query} maxlength="180" placeholder={t(onPick ? 'searchFiles' : 'search')}
      aria-label={t(onPick ? 'searchFiles' : 'search')} />
  </label>
  <div class="search-mode" role="group" aria-label={t('searchMode')}>
    <button type="button" aria-pressed={searchMode === 'exact_text'} onclick={() => searchMode = 'exact_text'}>{t('searchExact')}</button>
    <button type="button" aria-pressed={searchMode === 'semantic'} onclick={() => searchMode = 'semantic'}>{t('searchSemantic')}</button>
  </div>
  <div class="artifact-items" aria-busy={busy}>
    {#each shown as item (item.kind + ':' + item.id)}
      {@const current = Boolean(active && sameArtifactTarget(active, targetOf(item)))}
      {@const when = item.updatedAt ?? item.at}
      {#snippet summary()}
        <span class="artifact-row-icon"><Icon name={item.kind === 'email_draft' ? 'mail' : item.kind === 'file' ? 'artifact-file' : 'artifact-document'} /></span>
        <span class="artifact-row-content">
          <strong>{shownName(item)}</strong>
          <small>{t(item.kind)}{#if when}{' · '}<TimeText value={when} locale={$language} />{/if}</small>
          {#if query.trim() && item.excerpt}<small class="artifact-excerpt">{item.excerpt}</small>{/if}
        </span>
      {/snippet}
      <div class="artifact-item">
        <button type="button" class="artifact-row" disabled={disabled} aria-current={current ? 'page' : undefined}
          title={sidebar ? shownName(item) : undefined} onclick={() => open(item)} ondblclick={() => open(item, false)}>
          {@render summary()}{#if !sidebar}<Icon name={onPick ? 'add' : 'chevron'} />{/if}
        </button>
      </div>
    {/each}
    {#if busy && !shown.length}
      <p class="artifact-note" role="status">{t('loading')}</p>
    {:else if failure}
      <div class="artifact-note search-error" role="alert">{t(failure)}
        <button type="button" class="artifact-btn quiet" onclick={() => refresh++}>{t('retry')}</button>
      </div>
    {:else if !shown.length && next === null && !incomplete}
      <div class="artifact-note empty">{t(query || onPick ? 'empty' : 'emptyLibrary')}</div>
    {/if}
    {#if incomplete}
      <p class="artifact-note search-incomplete" role="status">{t('searchIncomplete')}</p>
    {/if}
    {#if next !== null}
      <button type="button" class="artifact-btn quiet more" onclick={more} disabled={busy}>{t(busy ? 'loading' : 'more')}</button>
    {/if}
  </div>
</div>

<style>
  .artifact-list{width:100%;min-width:0}
  .artifact-search{display:flex;align-items:center;gap:10px;padding:0 13px;border-radius:12px;background:var(--agent-surface);border:1px solid var(--agent-border);color:var(--agent-text-muted)}
  .artifact-search :global(svg){width:18px;height:18px;flex:none}
  .artifact-search input{min-width:0;min-height:44px;width:100%;border:0;background:none;font:inherit;color:var(--agent-text)}
  .artifact-search input:focus-visible{outline:0}
  .artifact-search:focus-within{outline:2px solid var(--agent-focus);outline-offset:2px}
  .search-mode{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px;margin-top:8px;padding:2px;border:1px solid var(--agent-border);border-radius:10px;background:var(--agent-surface)}
  .search-mode button{min-width:0;min-height:36px;padding:4px 8px;border:0;border-radius:8px;background:transparent;color:var(--agent-text-muted);font:inherit;font-size:12px;font-weight:600;line-height:1.25;cursor:pointer;overflow-wrap:anywhere}
  .search-mode button:hover:not([aria-pressed=true]){background:var(--agent-hover);color:var(--agent-text)}
  .search-mode button[aria-pressed=true]{background:var(--agent-selected);color:var(--agent-text)}
  .search-mode button:focus-visible{outline:2px solid var(--agent-focus);outline-offset:1px}
  .artifact-items{margin-top:10px}
  .artifact-item{display:flex;align-items:center;gap:5px;border-bottom:1px solid var(--agent-border-soft);min-width:0}
  .artifact-row{min-width:0;display:flex;gap:13px;align-items:center;min-height:66px;width:100%;padding:9px 10px;border:none;border-radius:0;background:none;text-align:start;text-decoration:none;color:var(--agent-text);font:inherit}
  button.artifact-row:not(:disabled){cursor:pointer}
  button.artifact-row:hover:not(:disabled){background:var(--agent-hover);border-radius:9px}
  .artifact-row :global(svg){width:17px;height:17px;flex:none;color:var(--agent-text-muted)}
  .artifact-row-icon{display:grid;place-items:center;background:var(--agent-subtle);width:36px;height:36px;border-radius:10px;flex:none}
  .artifact-row-icon :global(svg){width:19px;height:19px;color:var(--agent-text)}
  .artifact-row-content{min-width:0;flex:1;display:grid;gap:1px}
  .artifact-row-content strong,.artifact-row-content small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .artifact-row-content strong{font-size:14px;font-weight:600}
  .artifact-row-content small{font-size:12px;color:var(--agent-text-muted)}
  .artifact-note.empty{padding:24px 10px}
  .search-error{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
  .search-incomplete{padding:10px 4px}
  .more{margin-top:9px}
  /* The list column of the artifact page: Chat-history rows, with the search and list staying in view and only the items scrolling. */
  .artifact-list.sidebar{display:flex;flex-direction:column;flex:1;min-height:0}
  .artifact-list.sidebar .artifact-search{border:0;background:transparent;border-radius:10px;padding:0 var(--fairy-sidebar-row-padding);margin-top:.5rem}
  .artifact-list.sidebar .artifact-search:hover,.artifact-list.sidebar .artifact-search:focus-within{background:var(--agent-hover)}
  .artifact-list.sidebar .artifact-search input{min-height:var(--fairy-sidebar-row-height)}
  .artifact-list.sidebar .search-mode{margin-top:.35rem}
  .artifact-list.sidebar .artifact-items{flex:1;min-height:0;margin-top:1.25rem;overflow:auto;overscroll-behavior:contain}
  .artifact-list.sidebar .artifact-item{display:block;border-bottom:0}
  .artifact-list.sidebar .artifact-row{gap:.55rem;min-height:3.3rem;padding:.4rem .65rem;border-radius:9px}
  .artifact-list.sidebar .artifact-row[aria-current]{background:var(--agent-selected)}
  .artifact-list.sidebar .artifact-row-icon{width:30px;height:30px;border-radius:8px}
  .artifact-list.sidebar .artifact-row-icon :global(svg){width:16px;height:16px}
  .artifact-list.sidebar .artifact-row-content{gap:0}
  .artifact-list.sidebar .artifact-row-content strong{font-size:.9375rem;font-weight:550;line-height:1.3}
  .artifact-list.sidebar .artifact-row-content small{font-size:.75rem;line-height:1.3}
  .artifact-list.sidebar .artifact-note.empty{padding:12px .65rem}
  @media(max-width:700px){.search-mode button{min-height:40px}}
</style>
