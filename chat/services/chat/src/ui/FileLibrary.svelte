<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import { onDestroy, untrack } from 'svelte';
  import { messageOf, request, type ChatFile, type Collection, type ResourceFile, type ResourcePage, type ResourceScope } from './api';
  import { referenceHref } from './chat-references';
  import Icon from './Icon.svelte';
  import IconButton from './IconButton.svelte';

  let { apiBase, threadId, branchId, projectId, projects, initialScope = 'personal', onClose, onChange, onAttach }: {
    apiBase: string;
    threadId?: string;
    branchId?: string;
    projectId?: string;
    projects: Collection[];
    initialScope?: ResourceScope;
    onClose: () => void;
    onChange: () => void;
    onAttach: (file: ChatFile) => void;
  } = $props();

  type Action = 'rename' | 'add' | 'remove' | 'delete';
  let dialog: HTMLDialogElement;
  let searchInput: HTMLInputElement;
  const titleId = $props.id();
  const menuId = titleId + '-actions';
  let menu: HTMLDivElement;
  let menuTrigger: HTMLButtonElement | undefined;
  let results: HTMLDivElement;
  const lifetime = new AbortController();
  let scope = $state(untrack(() => initialScope));
  let project = $state(untrack(() => projectId ?? projects[0]?.id ?? ''));
  let query = $state('');
  let files = $state.raw<ResourceFile[]>([]);
  let nextOffset = $state<number | null>(null);
  let listParameters = $state.raw<URLSearchParams>();
  let loadController = $state.raw<AbortController>();
  let loading = $state(true);
  let error = $state('');
  let reload = $state(0);
  let selected = $state.raw<ResourceFile>();
  let action = $state<Action>();
  let draftName = $state('');
  let targetProject = $state('');
  let saving = $state(false);
  let actionError = $state('');
  let status = $state<keyof typeof chatText>();
  let versions = $state.raw<ResourceFile[]>();
  let loadingVersions = $state(false);
  let requestVersions: AbortController | undefined;
  let attaching = $state(false);
  let attachError = $state('');
  const availableProjects = $derived(projects.filter(item => item.kind === 'project'));
  const linkedProjects = $derived(selected ? new Set([
    ...(selected.projectIds ?? []), ...(selected.projectId ? [selected.projectId] : []),
  ]) : new Set<string>());
  const addTargets = $derived(availableProjects.filter(item => !linkedProjects.has(item.id)));
  const removeTargets = $derived(availableProjects.filter(item => linkedProjects.has(item.id)));
  const scopes = $derived([
    ...(threadId && branchId ? [{ id: 'chat', label: $t(chatText.thisChat) } as const] : []),
    ...(availableProjects.length ? [{ id: 'project', label: $t(chatText.project) } as const] : []),
    { id: 'personal', label: $t(chatText.myFiles) } as const,
  ]);
  const currentScope = $derived(scopes.some(item => item.id === scope) ? scope : 'personal');
  const currentProject = $derived(availableProjects.find(item => item.id === project)?.id ?? availableProjects[0]?.id);

  $effect(() => {
    dialog.showModal();
    searchInput.focus();
    return () => dialog.close();
  });
  onDestroy(() => lifetime.abort());

  $effect(() => {
    const value = query.trim();
    const selectedScope = currentScope;
    reload;
    const parameters = new URLSearchParams({ scope: selectedScope });
    if (value) parameters.set('query', value);
    if (selectedScope === 'chat' && threadId && branchId) {
      parameters.set('threadId', threadId);
      parameters.set('branchId', branchId);
    } else if (selectedScope === 'project' && currentProject) {
      parameters.set('projectId', currentProject);
    }
    const controller = new AbortController();
    // Reset stale results as soon as the authorization scope or search text changes.
    listParameters = parameters;
    loadController = controller;
    files = [];
    nextOffset = null;
    error = '';
    loading = true;
    attachError = '';
    untrack(closeActions);
    const timer = setTimeout(() => {
      void load(0, parameters, controller.signal);
    }, value ? 225 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  });

  async function load(offset: number, parameters: URLSearchParams, signal: AbortSignal) {
    loading = true;
    error = '';
    const filter = new URLSearchParams(parameters);
    filter.set('offset', String(offset));
    try {
      const response = await request<ResourcePage>(apiBase + '/resources?' + filter, undefined, 'GET', signal);
      if (signal.aborted) return;
      files = [...new Map([...files, ...response.files].map(file => [file.revisionId, file])).values()];
      nextOffset = response.nextOffset;
    } catch (cause) {
      if (!signal.aborted) error = messageOf(cause);
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  function resetSelection() {
    requestVersions?.abort();
    selected = undefined;
    action = undefined;
    actionError = '';
    versions = undefined;
    loadingVersions = false;
  }

  function closeActions() {
    if (menu.matches(':popover-open')) menu.hidePopover();
    menuTrigger = undefined;
    resetSelection();
  }

  function positionActions() {
    if (!menuTrigger) return;
    const anchor = menuTrigger.getBoundingClientRect();
    const bounds = dialog.getBoundingClientRect();
    const visible = results.getBoundingClientRect();
    if (anchor.bottom <= visible.top || anchor.top >= visible.bottom) {
      closeActions();
      return;
    }
    const below = bounds.bottom - anchor.bottom - 12;
    const above = anchor.top - bounds.top - 12;
    const openAbove = below < 220 && above > below;
    menu.style.right = Math.max(window.innerWidth - anchor.right, 8) + 'px';
    menu.style.top = openAbove ? 'auto' : anchor.bottom + 4 + 'px';
    menu.style.bottom = openAbove ? window.innerHeight - anchor.top + 4 + 'px' : 'auto';
    menu.style.maxHeight = Math.max(0, openAbove ? above : below) + 'px';
  }

  function toggleActions(file: ResourceFile, event: MouseEvent & { currentTarget: HTMLButtonElement }) {
    const trigger = event.currentTarget;
    if (menu.matches(':popover-open')) {
      const sameTrigger = menuTrigger === trigger;
      closeActions();
      if (sameTrigger) {
        event.preventDefault();
        return;
      }
    }
    resetSelection();
    selected = file;
    menuTrigger = trigger;
    positionActions();
  }

  function endpoint(file: ResourceFile) {
    return apiBase + '/resources/' + encodeURIComponent(file.resourceId);
  }

  function resourceUrl(path: string | undefined) {
    if (!path) return;
    const origin = new URL(apiBase, window.location.href);
    const result = new URL(path.startsWith(origin.pathname + '/') ? path : origin.pathname + path, origin);
    if (result.origin !== origin.origin || !result.pathname.startsWith(origin.pathname + '/')) return;
    return result.pathname + result.search + result.hash;
  }

  function downloadUrl(file: ResourceFile) {
    return resourceUrl(file.downloadUrl);
  }

  async function attachFile(file: ResourceFile) {
    if (attaching || saving) return;
    attaching = true;
    attachError = '';
    const { signal } = lifetime;
    try {
      const attachment = await request<ChatFile>(
        apiBase + '/resource-revisions/' + encodeURIComponent(file.revisionId) + '/attach', {}, 'POST', signal);
      if (signal.aborted) return;
      onAttach(attachment);
      onClose();
    } catch (cause) {
      if (!signal.aborted) attachError = messageOf(cause);
    } finally {
      attaching = false;
    }
  }

  async function showVersions(file: ResourceFile) {
    if (versions !== undefined || loadingVersions) {
      requestVersions?.abort();
      versions = undefined;
      loadingVersions = false;
      return;
    }
    action = undefined;
    actionError = '';
    const controller = new AbortController();
    requestVersions = controller;
    const { signal } = controller;
    loadingVersions = true;
    try {
      const response = await request<ResourceFile[] | { files: ResourceFile[] }>(
        endpoint(file) + '/revisions', undefined, 'GET', AbortSignal.any([lifetime.signal, signal]));
      if (!signal.aborted) versions = Array.isArray(response) ? response : response.files;
    } catch (cause) {
      if (!signal.aborted && !lifetime.signal.aborted) actionError = messageOf(cause);
    } finally {
      if (!signal.aborted) loadingVersions = false;
    }
  }

  function startAction(next: Action, file: ResourceFile) {
    requestVersions?.abort();
    loadingVersions = false;
    versions = undefined;
    actionError = '';
    action = next;
    draftName = file.name;
    if (next === 'add') targetProject = addTargets.find(item => item.id === projectId)?.id ?? addTargets[0]?.id ?? '';
    if (next === 'remove') targetProject = removeTargets.find(item => item.id === (currentScope === 'project' ? currentProject : projectId))?.id ??
      removeTargets[0]?.id ?? '';
  }

  async function saveChange(event: SubmitEvent, file: ResourceFile) {
    event.preventDefault();
    if (!action || saving) return;
    const name = draftName.trim();
    if (action === 'rename' && (!name || name.length > 240)) return;
    if ((action === 'add' || action === 'remove') && !targetProject) return;
    const operation = action;
    const path = endpoint(file);
    const { signal } = lifetime;
    saving = true;
    actionError = '';
    status = undefined;
    try {
      if (operation === 'rename') await request(path, { name }, 'PATCH', signal);
      if (operation === 'add') await request(path + '/links', { projectId: targetProject, revisionId: file.revisionId }, 'POST', signal);
      if (operation === 'remove') await request(path + '/links/' + encodeURIComponent(targetProject), undefined, 'DELETE', signal);
      if (operation === 'delete') await request(path, undefined, 'DELETE', signal);
      if (signal.aborted) return;
      status = ({ rename: 'fileRenamed', add: 'addedToProject', remove: 'removedFromProject', delete: 'fileDeleted' } as const)[operation];
      reload++;
      onChange();
    } catch (cause) {
      if (!signal.aborted) actionError = messageOf(cause);
    } finally {
      saving = false;
    }
  }

  async function retryIndex(file: ResourceFile) {
    if (saving || attaching) return;
    const { signal } = lifetime;
    saving = true;
    actionError = '';
    status = undefined;
    try {
      await request(apiBase + '/resource-revisions/' + encodeURIComponent(file.revisionId) + '/retry-index', {}, 'POST', signal);
      if (signal.aborted) return;
      status = 'indexingQueued';
      reload++;
      onChange();
    } catch (cause) {
      if (!signal.aborted) actionError = messageOf(cause);
    } finally {
      saving = false;
    }
  }

  function sizeLabel(size: number) {
    if (size >= 1024 ** 3) return (size / 1024 ** 3).toFixed(1) + ' GiB';
    if (size >= 1024 ** 2) return (size / 1024 ** 2).toFixed(1) + ' MiB';
    if (size >= 1024) return (size / 1024).toFixed(1) + ' KiB';
    return size + ' B';
  }

  function indexLabel(value?: ResourceFile['indexStatus']) {
    if (value === 'processing') return $t(chatText.indexing);
    if (value === 'partial') return $t(chatText.partiallyIndexed);
    if (value === 'failed') return $t(chatText.indexingFailed);
  }

  function sourceHref(file: ResourceFile) {
    if (file.threadId && file.branchId && file.messageId !== undefined) {
      return referenceHref({ threadId: file.threadId, branchId: file.branchId, messageId: String(file.messageId) });
    }
  }
</script>

<dialog class="file-library" bind:this={dialog} aria-labelledby={titleId} oncancel={event => {
  event.preventDefault();
  if (!saving) onClose();
}}>
  <header>
    <h2 id={titleId}>{$t(chatText.files)}</h2>
    <IconButton icon="retry" label={$t(chatText.refreshFiles)} onclick={() => { reload++; }} disabled={saving || loading || attaching} />
    <IconButton icon="close" label={$t(chatText.closeFiles)} onclick={onClose} disabled={saving} />
  </header>
  <div class="file-library-controls">
    <div class="file-library-scope" role="group" aria-label={$t(chatText.fileScope)}>
      {#each scopes as item (item.id)}
        <button type="button" aria-pressed={currentScope === item.id} disabled={saving || attaching} onclick={() => {
          scope = item.id;
          status = undefined;
        }}>{item.label}</button>
      {/each}
    </div>
    {#if currentScope === 'project'}
      <label class="file-library-project">
        <span class="ac-sr-only">{$t(chatText.project)}</span>
        <select bind:value={project} disabled={saving || attaching}>
          {#each availableProjects as item (item.id)}
            <option value={item.id}>{item.name}</option>
          {/each}
        </select>
      </label>
    {/if}
    <label class="file-library-search">
      <Icon name="search" />
      <input bind:this={searchInput} bind:value={query} type="search" aria-label={$t(chatText.searchFiles)}
        placeholder={$t(chatText.searchNamesOrContents)} maxlength="180" disabled={saving || attaching} />
    </label>
  </div>
  <div class="file-library-results" bind:this={results} aria-busy={loading} onscroll={positionActions}>
    {#if attachError}<p class="notice" role="alert">{attachError}</p>{/if}
    {#if status}<p class="notice" role="status">{$t(chatText[status])}</p>{/if}
    {#if error}
      <p class="notice" role="alert">{error}</p>
      <button class="ac-text-button" type="button" onclick={() => reload++}>{$t(chatText.retry)}</button>
    {/if}
    {#if files.length}
      <ul aria-label={$t(chatText.files)}>
        {#each files as file (file.revisionId)}
          {@const url = downloadUrl(file)}
          {@const expanded = selected?.revisionId === file.revisionId}
          <li>
            <div class="file-library-row">
              <button class="file-library-open" type="button" aria-label={$t(chatText.addNameToChat, { name: file.name })} disabled={attaching || saving}
                onclick={() => void attachFile(file)}>
                <span class="file-symbol"><Icon name="file" /></span>
                <span class="file-details">
                  <strong title={file.name}>{file.name}</strong>
                  <span title={file.indexError}>{sizeLabel(file.bytes)}{#if file.location && file.location !== 'Filename'} · {file.location}{/if}{#if indexLabel(file.indexStatus)} · {indexLabel(file.indexStatus)}{/if}{#if file.coverage && file.indexStatus !== 'ready'} · {file.coverage.through}/{file.coverage.total} {file.coverage.unit}{/if}</span>
                  {#if file.excerpt && file.location !== 'Filename'}<span class="file-excerpt">{file.excerpt}</span>{/if}
                </span>
              </button>
              {#if url}
                <a class="ac-icon" href={url} download={file.filename ?? file.name} aria-label={$t(chatText.downloadName, { name: file.name })} title={$t(chatText.downloadName, { name: file.name })}>
                  <Icon name="download" />
                </a>
              {/if}
              <button type="button" class="ac-icon" aria-label={$t(chatText.actionsForName, { name: file.name })} title={$t(chatText.actionsForName, { name: file.name })}
                aria-expanded={expanded} popovertarget={menuId} popovertargetaction="show" disabled={saving || attaching}
                onclick={event => toggleActions(file, event)}><Icon name="more" /></button>
            </div>
          </li>
        {/each}
      </ul>
    {:else if !loading && !error}
      <p class="notice empty">{query.trim() ? $t(chatText.noMatchingFiles) : $t(chatText.noFilesInThisScopeYet)}</p>
    {/if}
    {#if loading}<p class="notice" role="status">{$t(chatText.loadingFiles)}</p>{/if}
    {#if nextOffset !== null && listParameters && loadController && !error}
      <button class="ac-text-button load-more" type="button" disabled={loading || saving || attaching}
        onclick={() => void load(nextOffset!, listParameters!, loadController!.signal)}>{$t(chatText.loadMore)}</button>
    {/if}
  </div>
  <div class="file-library-menu" id={menuId} bind:this={menu} popover="auto" role="group" aria-label={$t(chatText.fileActions)}
    ontoggle={() => { if (!menu.matches(':popover-open')) closeActions(); }}>
    {#if selected}
      {@const file = selected}
      {@const source = sourceHref(file)}
      <div class="file-library-menu-items">
        {#if source}<a href={source} onclick={onClose}>{$t(chatText.openSourceMessage)}</a>{/if}
        <button type="button" disabled={saving} aria-expanded={versions !== undefined || loadingVersions}
          onclick={() => void showVersions(file)}>{$t(chatText.versions)}</button>
        <button type="button" disabled={saving} onclick={() => startAction('rename', file)}>{$t(chatText.rename)}</button>
        {#if file.indexError}
          <button type="button" disabled={saving} onclick={() => void retryIndex(file)}>{$t(chatText.retryIndexing)}</button>
        {/if}
        {#if addTargets.length}<button type="button" disabled={saving} onclick={() => startAction('add', file)}>{$t(chatText.addToProject)}</button>{/if}
        {#if removeTargets.length}<button type="button" disabled={saving} onclick={() => startAction('remove', file)}>{$t(chatText.removeFromProject)}</button>{/if}
        <button type="button" disabled={saving} onclick={() => startAction('delete', file)}>{$t(chatText.deleteFile)}</button>
      </div>
      {#if actionError}<p class="notice" role="alert">{actionError}</p>{/if}
      {#if loadingVersions}<p class="notice" role="status">{$t(chatText.loadingVersions)}</p>
      {:else if versions}
        {#if versions.length}
          <ol class="file-library-versions" aria-label={$t(chatText.versionsOfName, { name: file.name })}>
            {#each versions as version (version.revisionId)}
              {@const versionUrl = downloadUrl(version)}
              <li>
                <button type="button" class="version-open" disabled={saving || attaching}
                  aria-label={$t(chatText.addNameToChat, { name: version.filename ?? version.name })} onclick={() => void attachFile(version)}>
                  <span title={version.filename ?? version.name}>{version.filename ?? version.name}</span>
                  <span>{sizeLabel(version.bytes)}{#if version.revisionId === file.revisionId} · {$t(chatText.shownVersion)}{/if}</span>
                </button>
                {#if versionUrl}<a class="ac-icon" href={versionUrl} download={version.filename ?? version.name} aria-label={$t(chatText.downloadVersionName, { name: version.filename ?? version.name })}><Icon name="download" /></a>{/if}
              </li>
            {/each}
          </ol>
        {:else}<p class="notice">{$t(chatText.noOtherVersionsAreAvailable)}</p>{/if}
      {/if}
      {#if action}
        <form class="file-action-form" onsubmit={event => void saveChange(event, file)}>
          {#if action === 'rename'}
            <label>
              {$t(chatText.displayName)}
              <input type="text" bind:value={draftName} maxlength="240" required disabled={saving} />
            </label>
          {:else if action === 'add' || action === 'remove'}
            <label>
              {action === 'add' ? $t(chatText.addThisVersionTo) : $t(chatText.removeAccessFrom)}
              <select bind:value={targetProject} disabled={saving}>
                {#each action === 'add' ? addTargets : removeTargets as item (item.id)}
                  <option value={item.id}>{item.name}</option>
                {/each}
              </select>
            </label>
            <p class="notice">{action === 'add' ? $t(chatText.addVersionHint) : $t(chatText.removeAccessHint)}</p>
          {:else}
            <p class="notice">{$t(chatText.deleteFileAndVersions, { name: file.name })}</p>
          {/if}
          <div class="file-library-actions">
            <button class="ac-text-button" type="button" disabled={saving} onclick={() => { action = undefined; actionError = ''; }}>{$t(chatText.cancel)}</button>
            <button class="ac-text-button ac-primary" type="submit" disabled={saving || (action === 'rename' && !draftName.trim())}>
              {saving ? $t(chatText.saving) : { rename: $t(chatText.saveName), add: $t(chatText.addVersion), remove: $t(chatText.removeAccess), delete: $t(chatText.confirmDelete) }[action]}
            </button>
          </div>
        </form>
      {/if}
    {/if}
  </div>
</dialog>

<svelte:window onresize={positionActions} />

<style>
  .file-library {
    width: min(44rem, calc(100vw - 2rem));
    height: min(40rem, calc(100dvh - 2rem));
    max-width: none;
    max-height: none;
    padding: 0;
    border: 1px solid var(--agent-border);
    border-radius: 1rem;
    background: var(--agent-page);
    color: var(--agent-text);
    box-shadow: 0 .5rem 2rem var(--agent-shadow);
    overflow: hidden;
  }
  .file-library[open] { display: flex; flex-direction: column; }
  .file-library::backdrop { background: var(--agent-scrim); }
  .file-library header { display: flex; flex: none; align-items: center; gap: .3rem; padding: .55rem .75rem .4rem 1rem; }
  .file-library h2 { flex: 1; font-size: 1.2rem; line-height: 1.3; margin: 0; }
  .file-library-controls { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: .55rem; padding: .45rem 1rem .75rem; border-bottom: 1px solid var(--agent-border-soft); }
  .file-library-scope { display: flex; flex-wrap: wrap; gap: .2rem; }
  .file-library-scope button { padding: .28rem .65rem; border-radius: 1rem; font-size: .87rem; color: var(--agent-text-muted); }
  .file-library-scope button:hover, .file-library-scope button[aria-pressed='true'] { color: var(--agent-text); background: var(--agent-hover); }
  .file-library-project { min-width: 0; max-width: 100%; margin-inline-start: auto; }
  select, .file-action-form input { min-height: 2.1rem; max-width: 100%; color: var(--agent-text); background: var(--agent-raised); border: 1px solid var(--agent-border); border-radius: .45rem; padding: .24rem .4rem; font: inherit; }
  .file-library-project select { width: min(13rem, 100%); }
  .file-library-search { flex: 1 0 100%; min-width: 0; display: flex; gap: .55rem; align-items: center; border: 1px solid var(--agent-border); border-radius: .6rem; color: var(--agent-text-muted); padding-inline: .62rem; }
  .file-library-search:focus-within { outline: 1px solid var(--agent-border-strong); }
  .file-library-search :global(svg) { width: 18px; height: 18px; flex: none; }
  .file-library-search input { background: transparent; padding: .38rem 0; outline: none; border: 0; min-width: 0; flex: 1; }
  .file-library-results { min-height: 0; flex: 1; overflow: auto; overscroll-behavior: contain; padding: .25rem .8rem .8rem; }
  .file-library-results ul, .file-library-versions { margin: 0; padding: 0; list-style: none; }
  .file-library-results ul > li + li { border-top: 1px solid var(--agent-border-soft); }
  .file-library-row { display: flex; align-items: flex-start; min-width: 0; padding: .34rem 0; }
  .file-library-row > .ac-icon { align-self: center; }
  .file-library-open { flex: 1; min-width: 0; display: flex; align-items: flex-start; gap: .65rem; text-align: start; padding: .34rem .2rem; border-radius: .55rem; }
  .file-library-open:hover:not(:disabled) { background: var(--agent-hover); }
  .file-symbol { width: 2rem; height: 2rem; flex: none; display: grid; place-items: center; background: var(--agent-subtle); border-radius: .5rem; color: var(--agent-text-muted); }
  .file-symbol :global(svg) { width: 1.08rem; height: 1.08rem; }
  .file-details { display: grid; gap: .08rem; min-width: 0; flex: 1; line-height: 1.42; }
  .file-details strong, .version-open > span:first-child { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .file-details strong { font-weight: 570; }
  .file-details > span, .version-open > span + span, .notice { color: var(--agent-text-muted); font-size: .84rem; }
  .file-excerpt { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; }
  .file-library-menu {
    position: fixed;
    inset: auto;
    margin: 0;
    width: min(23rem, calc(100vw - 2rem));
    padding: .3rem;
    border: 1px solid var(--agent-border);
    border-radius: .65rem;
    background: var(--agent-raised);
    color: var(--agent-text);
    box-shadow: 0 5px 18px var(--agent-shadow);
    overflow: auto;
  }
  .file-library-menu:popover-open { display: grid; gap: .35rem; }
  .file-library-menu-items { display: grid; }
  .file-library-menu-items > :is(a, button) {
    display: flex;
    align-items: center;
    min-height: 34px;
    padding: .3rem .55rem;
    border-radius: .4rem;
    color: inherit;
    text-align: start;
    text-decoration: none;
    font-size: .875rem;
  }
  .file-library-menu-items > :is(a, button):is(:hover, :focus-visible) { background: var(--agent-hover); }
  .file-library-actions { display: flex; flex-wrap: wrap; gap: .35rem; }
  .file-library-actions button { min-height: 32px; }
  .file-library-versions { display: grid; gap: .15rem; }
  .file-library-versions li { display: flex; align-items: center; gap: .4rem; border: 1px solid var(--agent-border-soft); padding: .15rem .3rem; border-radius: .45rem; min-width: 0; }
  .version-open { display: grid; flex: 1; min-width: 0; padding: .15rem .3rem; text-align: start; font-size: .87rem; line-height: 1.35; }
  .file-action-form { display: grid; gap: .5rem; padding: .5rem; border: 1px solid var(--agent-border-soft); border-radius: .6rem; min-width: 0; }
  .file-action-form label { display: grid; gap: .18rem; color: var(--agent-text-muted); font-size: .85rem; min-width: 0; }
  .notice { margin: .25rem 0; overflow-wrap: anywhere; }
  .notice[role='alert'] { color: var(--agent-text); }
  .empty { padding: 1rem .3rem; text-align: center; }
  .load-more { display: block; margin: .55rem auto 0; }
  @media (max-width: 540px) {
    .file-library { width: calc(100vw - 1rem); height: min(39rem, calc(100dvh - 1rem)); }
    .file-library-controls { padding-inline: .65rem; }
    .file-library-results { padding-inline: .5rem; }
    .file-library-project { margin-inline-start: 0; }
  }
</style>
