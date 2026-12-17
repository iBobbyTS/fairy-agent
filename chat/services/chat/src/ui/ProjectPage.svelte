<script lang="ts">
  import { language, t } from './i18n';
  import { chatText } from './locale-text';
  import { Dropdown } from '@ibobbyts/svelte-ui-utils/dropdown';
  import { onDestroy, untrack } from 'svelte';
  import TimeText from '@agent/ui/TimeText.svelte';
  import { messageOf, readDraft, request, storeDraft, type ChatFile, type Collection, type DraftArtifact, type ModelCatalog, type ModelChoice, type Thread, type ThreadPage } from './api';
  import { confirmFileBytes, maxFileBytes } from '../host/upload-limits.mjs';
  import Composer from './Composer.svelte';
  import FilePreview from './FilePreview.svelte';
  import Icon from './Icon.svelte';
  import IconButton from './IconButton.svelte';
  import { startUpload } from './resumable-upload';

  let { apiBase, project, catalog, choice, onModel, goToChat, manage, onFiles, onSend, sendDisabled, sendError, fileLibraryRevision = 0,
    showHeader = true, textarea = $bindable() }: {
    apiBase: string;
    project: Collection;
    catalog: ModelCatalog | null;
    choice: ModelChoice;
    onModel: (choice: ModelChoice) => void;
    goToChat: (thread: Thread) => void;
    manage: () => void;
    onFiles?: (attach: (file: ChatFile) => void) => void;
    onSend: (text: string, files: ChatFile[], artifacts: DraftArtifact[]) => void;
    sendDisabled: boolean;
    sendError?: string;
    fileLibraryRevision?: number;
    showHeader?: boolean;
    textarea?: HTMLTextAreaElement;
  } = $props();

  const lifetime = new AbortController();
  onDestroy(() => lifetime.abort());
  const draftKey = untrack(() => 'chat-draft:' + apiBase + '/project/' + project.id);
  const initialDraft = readDraft(draftKey);
  let text = $state(initialDraft.text);
  let attachments = $state<ChatFile[]>(initialDraft.files);
  let artifacts = $state<DraftArtifact[]>(initialDraft.artifacts);
  $effect(() => storeDraft(draftKey, text, attachments, artifacts));

  type ProjectThread = Thread & { preview?: string };
  let chats = $state.raw<ProjectThread[]>([]);
  let next = $state<number | null>(0);
  let loadingChats = $state(false);
  let chatError = $state('');
  let currentTab = $state<'chats' | 'sources'>('chats');
  let sources = $state.raw<ChatFile[]>([]);
  const sortOptions = $derived([
    { value: 'newest', label: $t(chatText.newest) },
    { value: 'oldest', label: $t(chatText.oldest) },
    { value: 'name', label: $t(chatText.name) },
  ]);
  const typeOptions = $derived([
    { value: 'all', label: $t(chatText.all) },
    { value: 'document', label: $t(chatText.documents) },
    { value: 'image', label: $t(chatText.images) },
    { value: 'audio', label: $t(chatText.audio) },
    { value: 'video', label: $t(chatText.video) },
    { value: 'other', label: $t(chatText.otherFiles) },
  ]);
  let sourceSort = $state('newest');
  let sourceType = $state('all');
  const visibleSources = $derived.by(() => {
    const filtered = sources.filter(file => sourceType === 'all' || fileType(file) === sourceType);
    if (sourceSort === 'oldest') return filtered.reverse();
    if (sourceSort === 'name') return filtered.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    return filtered;
  });
  let sourceError = $state('');
  let loadingSources = $state(false);
  let sourcesLoaded = $state(false);
  let uploading = $state('');
  let uploadPhase = $state<'checking' | 'uploading' | 'finishing'>('checking');
  let uploadPercent = $state(0);
  let activeUpload: ReturnType<typeof startUpload> | undefined;
  type SourceUpload = { file: File; target?: ChatFile };
  let failedUploads = $state.raw<(SourceUpload & { task: ReturnType<typeof startUpload> })[]>([]);
  let removing = $state('');
  let largeFiles = $state.raw<File[]>([]);
  let confirmDialog: HTMLDialogElement;
  let picker = $state<HTMLInputElement>();
  let replacing = $state<ChatFile>();
  let replacePicker = $state<HTMLInputElement>();
  let activeFile = $state<ChatFile>();
  const titleId = $props.id();
  const confirmationTitle = titleId + '-confirmation';
  const sourcesPath = $derived(apiBase + '/collections/' + project.id + '/sources');
  const canUpload = $derived(sourcesLoaded && !loadingSources && !uploading && !removing && !largeFiles.length);

  function fileType(file: ChatFile) {
    const family = file.mediaType.split('/')[0];
    if (family === 'image' || family === 'audio' || family === 'video') return family;
    if (family === 'text' || file.mediaType === 'application/pdf' || /\.(pdf|docx|xlsx|pptx)$/i.test(file.name)) return 'document';
    return 'other';
  }

  $effect(() => untrack(() => { void loadChats(0); }));
  let loadedLibraryRevision = untrack(() => fileLibraryRevision);
  $effect(() => {
    if (fileLibraryRevision === loadedLibraryRevision) return;
    loadedLibraryRevision = fileLibraryRevision;
    untrack(() => {
      if (currentTab === 'sources') void loadSources();
      else sourcesLoaded = false;
    });
  });

  async function loadChats(offset: number | null) {
    if (offset === null || loadingChats) return;
    loadingChats = true;
    chatError = '';
    const query = new URLSearchParams({ collection: project.id, limit: '24', offset: String(offset), preview: '1' });
    try {
      const result = await request<Omit<ThreadPage, 'items'> & { items: ProjectThread[] }>(apiBase + '/threads?' + query, undefined, 'GET', lifetime.signal);
      const known = new Set(chats.map(chat => chat.id));
      chats = offset === 0 ? result.items : [...chats, ...result.items.filter(chat => !known.has(chat.id))];
      next = result.next;
    } catch (error) {
      if (!lifetime.signal.aborted) chatError = messageOf(error);
    } finally {
      loadingChats = false;
    }
  }

  function openSources() {
    currentTab = 'sources';
    if (!sourcesLoaded) void loadSources();
  }

  $effect(() => {
    if (currentTab !== 'sources' || !sources.some(file => file.indexStatus === 'processing')) return;
    const timer = setInterval(() => {
      if (uploading || removing || loadingSources) return;
      void request<ChatFile[]>(sourcesPath, undefined, 'GET', lifetime.signal).then(result => {
        if (!uploading && !removing && !lifetime.signal.aborted) sources = result;
      }).catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  });

  async function loadSources() {
    if (loadingSources || uploading || removing) return;
    loadingSources = true;
    sourceError = '';
    try {
      sources = await request<ChatFile[]>(sourcesPath, undefined, 'GET', lifetime.signal);
      sourcesLoaded = true;
    } catch (error) {
      if (!lifetime.signal.aborted) sourceError = messageOf(error);
    } finally {
      loadingSources = false;
    }
  }

  function selectFiles(items: FileList, replace?: ChatFile) {
    replacing = replace;
    if (uploading || removing || loadingSources) return;
    sourceError = '';
    const files = Array.from(items);
    const oversized = files.find(file => file.size > maxFileBytes);
    if (oversized) sourceError = $t(chatText.nameExceeds10Gib, { name: oversized.name });
    const accepted = files.filter(file => file.size <= maxFileBytes);
    if (accepted.some(file => file.size > confirmFileBytes)) {
      largeFiles = accepted;
      confirmDialog.showModal();
    } else if (accepted.length) void upload(accepted);
  }

  function finishConfirmation(event: SubmitEvent) {
    event.preventDefault();
    const accepted = largeFiles;
    largeFiles = [];
    confirmDialog.close();
    if (event.submitter instanceof HTMLButtonElement && event.submitter.value === 'upload') void upload(accepted);
    else replacing = undefined;
  }

  function upload(files: File[]) {
    const target = replacing;
    replacing = undefined;
    return uploadSources(files.map(file => ({ file, target })));
  }

  async function uploadSources(pending: SourceUpload[]) {
    const failed: string[] = [];
    for (const { file, target } of pending) {
      if (lifetime.signal.aborted) return;
      uploading = file.name;
      const task = startUpload({
        apiBase, file, confirmed: file.size > confirmFileBytes, signal: lifetime.signal,
        target: { projectId: project.id, ...(target && { replace: target.id }) },
        onProgress(phase, percent) {
          uploadPhase = phase;
          uploadPercent = percent;
        },
      });
      activeUpload = task;
      try {
        const result = await task.completion;
        if (target) sources = sources.map(source => source.id === target.id ? result : source);
        else if (!sources.some(source => source.id === result.id)) sources = [result, ...sources];
      } catch (error) {
        if (lifetime.signal.aborted) return;
        if (activeUpload !== task) break;
        failed.push(`${file.name}: ${messageOf(error)}`);
        failedUploads = [...failedUploads, { file, target, task }];
      } finally {
        if (activeUpload === task) activeUpload = undefined;
      }
    }
    if (failed.length) sourceError = [sourceError, ...failed].filter(Boolean).join(' ');
    uploading = '';
  }

  async function retryUploads() {
    const retry = failedUploads;
    failedUploads = [];
    sourceError = '';
    await uploadSources(retry);
  }

  async function remove(file: ChatFile) {
    removing = file.id;
    sourceError = '';
    try {
      await request(sourcesPath + '/' + file.id, undefined, 'DELETE', lifetime.signal);
      sources = sources.filter(source => source.id !== file.id);
    } catch (error) {
      if (!lifetime.signal.aborted) sourceError = messageOf(error);
    } finally {
      removing = '';
    }
  }

  function sizeLabel(bytes: number) {
    if (bytes < 1024) return `${bytes} B`;
    const unit = bytes < 1024 ** 2 ? 1 : bytes < 1024 ** 3 ? 2 : 3;
    return `${(bytes / 1024 ** unit).toFixed(1)} ${['KiB', 'MiB', 'GiB'][unit - 1]}`;
  }
</script>

<section class="ac-project" aria-labelledby={showHeader ? titleId : undefined} aria-label={showHeader ? undefined : project.name}>
  <div class="ac-content-width project-body">
    {#if showHeader}
      <header class="project-header">
        <Icon name="project" />
        <h1 id={titleId}>{project.name}</h1>
        <IconButton icon="more" label={$t(chatText.manageProjectName, { name: project.name })} onclick={manage} />
      </header>
    {/if}

    <Composer {apiBase} bind:files={attachments} bind:artifacts={artifacts} bind:value={text} bind:textarea {catalog} {choice} {onModel}
      onSend={() => onSend(text, attachments, artifacts)} disabled={sendDisabled} placeholder={$t(chatText.newChatInName, { name: project.name })} {onFiles} />
    {#if sendError}<p role="alert">{sendError}</p>{/if}

    <div class="project-toolbar">
      <div class="project-tabs" role="group" aria-label={$t(chatText.projectView)}>
        <button type="button" aria-pressed={currentTab === 'chats'} onclick={() => currentTab = 'chats'}>{$t(chatText.chats)}</button>
        <button type="button" aria-pressed={currentTab === 'sources'} onclick={openSources}>{$t(chatText.sources)}</button>
      </div>
      {#if currentTab === 'sources'}
        <div class="source-filters" role="group" aria-label={$t(chatText.sourceFilters)}>
          {#if onFiles}<IconButton icon="folder" label={$t(chatText.manageProjectFiles)} disabled={sendDisabled} onclick={() => onFiles(file => {
            if (!attachments.some(item => item.id === file.id)) attachments = [...attachments, file];
          })} />{/if}
          <Dropdown ariaLabel={$t(chatText.sortSources)} options={sortOptions} value={sourceSort} portal
            onChange={value => { if (typeof value === 'string') sourceSort = value; }} />
          <Dropdown ariaLabel={$t(chatText.sourceType)} options={typeOptions} value={sourceType} portal
            onChange={value => { if (typeof value === 'string') sourceType = value; }} />
        </div>
      {/if}
    </div>

    {#if currentTab === 'chats'}
      {#if chats.length}
        <ul class="project-list" aria-label={$t(chatText.projectChats)}>
          {#each chats as chat (chat.id)}
            <li>
              <button type="button" class="chat-row" onclick={() => goToChat(chat)}>
                <span class="row-text">
                  <span class="row-title">{chat.title}{chat.archived ? ' · Archived' : ''}</span>
                  {#if chat.preview}<span class="row-caption">{chat.preview}</span>{/if}
                </span>
                <TimeText value={chat.lastCompletedAt} locale={$language} class="list-row-time" />
              </button>
            </li>
          {/each}
        </ul>
      {:else if !loadingChats && !chatError}<p>{$t(chatText.noChatsInThisProjectYet)}</p>{/if}
      {#if chatError}<p role="alert">{chatError}</p>{/if}
      {#if next !== null}
        <button class="project-action" type="button" disabled={loadingChats} onclick={() => loadChats(next)}>
          {loadingChats ? $t(chatText.loadingChats) : chatError ? $t(chatText.retry) : $t(chatText.loadMoreChats)}
        </button>
      {/if}
    {:else}
      <input type="file" multiple hidden bind:this={picker} onchange={({ currentTarget }) => {
        if (currentTarget.files) selectFiles(currentTarget.files);
        currentTarget.value = '';
      }} />
      <input type="file" hidden aria-label={$t(chatText.chooseReplacementFile)} bind:this={replacePicker} onchange={({ currentTarget }) => {
        if (currentTarget.files?.length) selectFiles(currentTarget.files, replacing);
        else replacing = undefined;
        currentTarget.value = '';
      }} />
      {#if loadingSources}<p role="status">{$t(chatText.loadingSources)}</p>{/if}
      {#if uploading}
        <div class="source-upload-status">
          <span role="status">{$t(uploadPhase === 'checking' ? chatText.checkingName : uploadPhase === 'finishing' ? chatText.finishingName : chatText.uploadingName, { name: uploading })}…</span>
          <progress max="100" value={uploadPercent} aria-label={$t(chatText.progressForName, { name: uploading })}></progress>
          <IconButton icon="close" label={$t(chatText.cancelUploadName, { name: uploading })} disabled={uploadPhase === 'finishing'} onclick={() => {
            activeUpload?.cancel();
            activeUpload = undefined;
          }} />
        </div>
      {/if}
      {#if sourceError}<p role="alert">{sourceError}</p>{/if}
      {#if failedUploads.length}
        <div class="sources-heading">
          <button type="button" class="project-action" disabled={!canUpload} onclick={retryUploads}>{$t(chatText.retryFailedUploads)}</button>
          <button type="button" class="project-action" disabled={!canUpload} onclick={() => {
            for (const pending of failedUploads) pending.task.cancel();
            failedUploads = [];
            sourceError = '';
          }}>{$t(chatText.discardFailedUploads)}</button>
        </div>
      {/if}
      {#if sources.length}
        <div class="sources-heading">
          <span>{$t(sources.length === 1 ? chatText.countSource : chatText.countSources, { count: sources.length })}</span>
          <button class="project-action" type="button" disabled={!canUpload} onclick={() => picker?.click()}>
            <Icon name="plus" /> {$t(chatText.addSources)}
          </button>
        </div>
        {#if visibleSources.length}
        <ul class="project-list" aria-label={$t(chatText.projectSources)}>
          {#each visibleSources as file (file.id)}
            <li class="source-row">
              <button type="button" class="source-open" onclick={() => activeFile = file} aria-label={$t(chatText.previewName, { name: file.name })}>
                <Icon name="file" />
                <span class="row-text"><span class="row-title" title={file.name}>{file.name}</span><span class="row-caption" title={file.indexError}>{sizeLabel(file.bytes)}{#if file.indexStatus === 'processing'} · {$t(chatText.indexing)}{:else if file.indexStatus === 'partial'} · {$t(chatText.partiallyIndexed)}{:else if file.indexStatus === 'failed'} · {$t(chatText.indexingFailed)}{/if}</span></span>
              </button>
              <a class="ac-icon" href={sourcesPath + '/' + file.id} download={file.name} aria-label={$t(chatText.downloadName, { name: file.name })} title={$t(chatText.downloadName, { name: file.name })}>
                <Icon name="download" />
              </a>
              <IconButton icon="retry" label={$t(chatText.replaceName, { name: file.name })} disabled={Boolean(uploading || removing || loadingSources)} onclick={() => {
                replacing = file;
                replacePicker?.click();
              }} />
              <IconButton icon="close" label={$t(chatText.removeName, { name: file.name })} disabled={Boolean(uploading || removing)} onclick={() => remove(file)} />
            </li>
          {/each}
        </ul>
        {:else}<p>{$t(chatText.noSourcesMatchThisFilter)}</p>{/if}
      {:else if sourcesLoaded}
        <div class="sources-empty">
          <h2>{$t(chatText.addContextToYourProject)}</h2>
          <p>{$t(chatText.projectSourcesHint)}</p>
          <button class="project-action ac-primary" type="button" disabled={!canUpload} onclick={() => picker?.click()}>{$t(chatText.addSources)}</button>
        </div>
      {:else if !loadingSources && sourceError}
        <button type="button" class="project-action" onclick={loadSources}>{$t(chatText.retry)}</button>
      {/if}
    {/if}
  </div>
</section>

{#if activeFile}
  <FilePreview url={sourcesPath + '/' + activeFile.id} file={activeFile} modal={true} onClose={() => activeFile = undefined} />
{/if}

<dialog class="ac-organizer-dialog ac-upload-confirmation" aria-labelledby={confirmationTitle} bind:this={confirmDialog}
  oncancel={() => { largeFiles = []; replacing = undefined; }}>
  <h2 id={confirmationTitle}>{$t(chatText.confirmLargeUpload)}</h2>
  <form method="dialog" onsubmit={finishConfirmation}>
    <p>{$t(chatText.theseFilesExceed100Mib)}</p>
    <ul>
      {#each largeFiles.filter(file => file.size > confirmFileBytes) as file}
        <li>{file.name} <span>({sizeLabel(file.size)})</span></li>
      {/each}
    </ul>
    <div class="ac-organizer-footer">
      <button value="cancel">{$t(chatText.cancel)}</button>
      <button class="ac-primary" value="upload">{$t(chatText.upload)}</button>
    </div>
  </form>
</dialog>

<style>
  .ac-project { flex: 1; min-height: 0; overflow: auto; padding: clamp(.9rem, 4cqw, 2.5rem) var(--ac-gutter); }
  .project-body { padding-block-end: 1rem; }
  .project-body :global(.ac-options) { bottom: auto; top: calc(100% + .35rem); }
  .project-header { display: flex; align-items: center; gap: .65rem; margin-block-end: 1.15rem; }
  .project-header > :global(svg) { width: 1.8rem; height: 1.8rem; flex: none; }
  .project-header h1 { font-size: clamp(1.3rem, 4cqw, 1.85rem); line-height: 1.15; margin: 0; flex: 1; overflow-wrap: anywhere; }
  .project-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .45rem .65rem; margin-block: 1.3rem .65rem; }
  .project-tabs, .source-filters { display: flex; align-items: center; gap: .25rem; }
  .project-tabs button { border-radius: 999px; padding: .57rem .85rem; color: var(--agent-text-muted); }
  .project-tabs button[aria-pressed='true'] { background: var(--agent-selected); color: var(--agent-text); }
  .project-tabs button:hover { color: var(--agent-text); background: var(--agent-hover); }
  .source-filters :global(.suu-dropdown__button) { border-color: transparent; background: transparent; color: var(--agent-text-muted); }
  .source-filters :global(.suu-dropdown__button:hover) { color: var(--agent-text); background: var(--agent-hover); }
  .project-list { padding: 0; margin: 0 0 .75rem; list-style: none; }
  .project-list li { border-block-end: 1px solid var(--agent-border); }
  .source-upload-status { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
  .source-upload-status > span { overflow-wrap: anywhere; }
  .source-upload-status > progress { width: 6rem; min-width: 0; }
  .chat-row, .source-open { display: flex; align-items: center; text-align: start; gap: .7rem; color: inherit; background: transparent; border: 0; }
  .chat-row { width: 100%; min-height: 3.35rem; padding: .7rem .6rem; justify-content: space-between; }
  .chat-row:hover, .source-open:hover { background: var(--agent-hover); }
  .row-text { display: grid; gap: .22rem; min-width: 0; }
  .row-title, .row-caption { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .row-caption, .ac-project p { color: var(--agent-text-muted); font-size: .86rem; }
  .chat-row :global(.list-row-time) { white-space: nowrap; flex: none; }
  .sources-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem; margin: .75rem 0 .35rem; }
  .sources-heading > span { color: var(--agent-text-muted); font-size: .86rem; }
  .sources-empty { display: grid; align-content: center; justify-items: center; gap: .7rem; min-block-size: clamp(13rem, 42dvh, 24rem); padding: 1.4rem; text-align: center; border: 1px dashed var(--agent-border-strong); border-radius: 12px; }
  .sources-empty h2 { margin: 0; font-size: 1.15rem; font-weight: 600; }
  .sources-empty p { margin: 0; line-height: 1.5; }
  .sources-empty .project-action { margin-block-start: .45rem; border-radius: 999px; padding: .5rem .9rem; }
  .project-action { display: inline-flex; align-items: center; gap: .25rem; color: var(--agent-text); background: var(--agent-subtle); border: 1px solid var(--agent-border); border-radius: .5rem; padding: .4rem .65rem; }
  .project-action:hover:not(:disabled) { background: var(--agent-hover); }
  .project-action > :global(svg), .source-open > :global(svg) { width: 1rem; height: 1rem; flex: none; }
  .source-row { display: flex; align-items: center; gap: .2rem; padding-inline-end: .3rem; }
  .source-open { padding: .7rem .55rem; flex: 1; min-width: 0; }
</style>
