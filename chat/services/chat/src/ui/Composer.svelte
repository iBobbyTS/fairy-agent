<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import MessageInput from '@agent/ui/MessageInput.svelte';
  import '@agent/ui/composer.css';
  import { onDestroy, tick } from 'svelte';
  import { request, type ChatFile, type DraftArtifact, type ModelCatalog, type ModelChoice, type Thread, type ThreadPage } from './api';
import { artifactKey, artifactLinks, withoutArtifactLinks, type ArtifactLinkTarget } from './artifact-links';
  import IconButton from './IconButton.svelte';
  import Icon from './Icon.svelte';
  import ModelControls from './ModelControls.svelte';
  import FilePreview from './FilePreview.svelte';
  import { chatReference, referencePoint, referenceQuery } from './chat-references';
  import { confirmFileBytes, maxFileBytes } from '../host/upload-limits.mjs';
  import { startUpload } from './resumable-upload';

  let { value = $bindable(''), textarea = $bindable(), catalog, choice, onModel, onSend, onStop, onDraft, onFiles,
    disabled = false, readOnly = false, busy = false, apiBase, files = $bindable([]), artifacts = $bindable([]), placeholder,
    excludeThreadId }: {
    value?: string;
    apiBase: string;
    files?: ChatFile[];
    artifacts?: DraftArtifact[];
    textarea?: HTMLTextAreaElement;
    catalog: ModelCatalog | null;
    choice: ModelChoice;
    onModel: (value: ModelChoice) => void;
    onSend: () => void;
    onDraft?: (text: string, files: ChatFile[], artifacts: DraftArtifact[]) => void;
    onStop?: () => void;
    onFiles?: (attach: (file: ChatFile) => void) => void;
    disabled?: boolean;
    readOnly?: boolean;
    busy?: boolean;
    placeholder?: string;
    excludeThreadId?: string;
  } = $props();

  interface Upload {
    id: number;
    file: File;
    percent: number;
    phase: 'checking' | 'uploading' | 'finishing';
    error?: string;
    task?: ReturnType<typeof startUpload>;
  }
  let picker: HTMLInputElement;
  let uploads = $state.raw<Upload[]>([]);
  let largeFiles = $state.raw<File[]>([]);
  let confirmation: HTMLDialogElement;
  const confirmationTitle = $props.id();
  let uploadError = $state('');
  let preview = $state.raw<ChatFile>();
  let previewTrigger: HTMLElement | undefined;
  let referenceInput = $state.raw<ReturnType<typeof referenceQuery>>();
  let referenceResults = $state.raw<Thread[]>([]);
  let referenceActive = $state(0);
  let referenceStatus = $state<'searchingChats' | 'noMatchingChats' | 'chatSearchUnavailable' | 'referenceTooLong'>();
  const referenceListId = confirmationTitle + '-references';
  let counter = 0;
  let resolving = $state.raw<string[]>([]);
  let alive = true;
  const canSend = $derived(!disabled && !uploads.length && !resolving.length && !artifacts.some(item => item.unavailable) &&
    Boolean(value.trim() || files.length || artifacts.length));

  function checkReference(element: HTMLTextAreaElement) {
    const next = element.selectionStart === element.selectionEnd
      ? referenceQuery(element.value, element.selectionStart) : undefined;
    if (next?.start === referenceInput?.start && next?.end === referenceInput?.end && next?.query === referenceInput?.query) return;
    referenceInput = next;
  }

  $effect(() => {
    const token = referenceInput;
    referenceResults = [];
    referenceActive = 0;
    if (!token) return;
    referenceStatus = 'searchingChats';
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ limit: '9', q: token.query });
      void request<ThreadPage>(apiBase + '/threads?' + params, undefined, 'GET', controller.signal).then(page => {
        if (controller.signal.aborted) return;
        referenceResults = page.items.filter(item => item.id !== excludeThreadId).slice(0, 8);
        referenceStatus = referenceResults.length ? undefined : 'noMatchingChats';
      }).catch(() => { if (!controller.signal.aborted) referenceStatus = 'chatSearchUnavailable'; });
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  });

  async function selectReference(thread: Thread) {
    const token = referenceInput;
    if (!token || !textarea) return;
    const point = referencePoint(thread);
    const inserted = chatReference(thread.title, thread.id, point.branchId, point.messageId) + ' ';
    if (value.length - (token.end - token.start) + inserted.length > 8000) {
      referenceStatus = 'referenceTooLong';
      return;
    }
    value = value.slice(0, token.start) + inserted + value.slice(token.end);
    referenceInput = undefined;
    onDraft?.(value, files, artifacts);
    await tick();
    textarea?.focus();
    textarea?.setSelectionRange(token.start + inserted.length, token.start + inserted.length);
  }

  function closePreview() {
    preview = undefined;
    const trigger = previewTrigger;
    previewTrigger = undefined;
    void tick().then(() => trigger?.focus());
  }

  function change(id: number, properties: Partial<Upload>) {
    uploads = uploads.map(item => item.id === id ? { ...item, ...properties } : item);
  }

  function upload(id: number, file: File) {
    const task = startUpload({ apiBase, file, confirmed: file.size > confirmFileBytes,
      onProgress: (phase, percent) => change(id, { phase, percent }) });
    change(id, { task, error: undefined, percent: 0, phase: 'checking' });
    void task.completion.then(result => {
      if (!uploads.some(item => item.id === id && item.task === task)) return;
      uploads = uploads.filter(item => item.id !== id);
      if (!files.some(file => file.id === result.id)) files = [...files, result];
      onDraft?.(value, files, artifacts);
    }).catch(error => {
      if (uploads.some(item => item.id === id && item.task === task)) {
        change(id, { error: error instanceof Error ? error.message : $t(chatText.uploadFailed) });
      }
    });
  }

  function queue(file: File) {
    if (uploads.some(item => item.file === file)) return;
    const id = ++counter;
    uploads = [...uploads, { id, file, percent: 0, phase: 'checking' }];
    upload(id, file);
  }

  function add(items: FileList | File[]) {
    if (disabled) return;
    uploadError = '';
    const pending = [];
    for (const file of items) {
      if (file.size > maxFileBytes) uploadError = $t(chatText.nameExceeds10Gib, { name: file.name });
      else if (file.size > confirmFileBytes) pending.push(file);
      else queue(file);
    }
    if (pending.length) {
      largeFiles = pending;
      confirmation.showModal();
    }
  }

  function finishConfirmation(event: SubmitEvent) {
    event.preventDefault();
    const confirmed = largeFiles;
    largeFiles = [];
    confirmation.close();
    if (event.submitter instanceof HTMLButtonElement && event.submitter.value === 'upload' && !disabled) {
      for (const file of confirmed) queue(file);
    }
  }

  onDestroy(() => {
    alive = false;
    for (const item of uploads) item.task?.abort();
    uploads = [];
  });

  // A pasted link waits with the message as its artifact. Its name comes from the library. A link to an artifact that
  // no longer exists stays as well and keeps the message from being sent until it is removed.
  async function attachLink(target: ArtifactLinkTarget) {
    const key = artifactKey(target);
    if (artifacts.some(item => artifactKey(item) === key)) return;
    if (target.kind === 'email_draft') {
      artifacts = [...artifacts, target];
      onDraft?.(value, files, artifacts);
      return;
    }
    const entry: DraftArtifact = { kind: target.kind, id: target.id };
    artifacts = [...artifacts, entry];
    resolving = [...resolving, key];
    onDraft?.(value, files, artifacts);
    let named: DraftArtifact = { ...entry, unavailable: true };
    try {
      const record = await request<{ kind?: string; title?: string }>(apiBase + '/artifacts/' + encodeURIComponent(target.id));
      if (record.kind === 'document' || record.kind === 'file') {
        named = { kind: record.kind, id: target.id, ...(record.title ? { title: record.title } : {}) };
      }
    } catch {
      // The artifact is unavailable.
    }
    if (!alive) return;
    resolving = resolving.filter(item => item !== key);
    artifacts = artifacts.map(item => artifactKey(item) === key ? named : item);
    onDraft?.(value, files, artifacts);
  }

  function submit(event?: Event) {
    event?.preventDefault();
    if (canSend) {
      referenceInput = undefined;
      onSend();
    }
  }
</script>

<form class="fairy-composer ac-composer" onsubmit={submit}
  ondragover={event => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); }}
  ondrop={event => {
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    add(event.dataTransfer.files);
  }}>
    {#if files.length || uploads.length || artifacts.length}
      <div class="ac-uploads" aria-label={$t(chatText.attachments)}>
        {#each artifacts as artifact (artifactKey(artifact))}
          {@const name = artifact.unavailable ? $t(chatText.artifactUnavailable)
            : artifact.title || $t(artifact.kind === 'document' ? chatText.document : artifact.kind === 'file' ? chatText.file : chatText.emailDraft)}
          <div>
            <button type="button" class="ac-artifact-chip" class:unavailable={artifact.unavailable} title={name}
              onclick={() => document.dispatchEvent(new CustomEvent('fairy:open-artifact', { detail: artifact }))}
              ondblclick={() => document.dispatchEvent(new CustomEvent('fairy:pin-artifact', { detail: artifact }))}>
              <Icon name="file" /><span>{name}</span>
            </button>
            <IconButton icon="close" label={$t(chatText.removeName, { name })} onclick={() => {
              artifacts = artifacts.filter(item => item !== artifact);
              onDraft?.(value, files, artifacts);
            }} {disabled} />
          </div>
        {/each}
        {#each files as file (file.id)}
          <div><button type="button" class="ac-attachment-preview" title={$t(chatText.previewName, { name: file.name })} aria-label={$t(chatText.previewName, { name: file.name })}
            onclick={event => { preview = file; previewTrigger = event.currentTarget; }}>
            <Icon name="file" /><span>{file.name}</span>
          </button>
            <IconButton icon="close" label={$t(chatText.removeName, { name: file.name })} onclick={() => {
              files = files.filter(item => item.id !== file.id);
              onDraft?.(value, files, artifacts);
            }} {disabled} />
          </div>
        {/each}
        {#each uploads as pending (pending.id)}
          <div>
            <span title={pending.file.name}>{pending.file.name}</span>
            {#if pending.error}<span role="status">{pending.error}</span>
              <IconButton icon="retry" label={$t(chatText.retryName, { name: pending.file.name })} onclick={() => upload(pending.id, pending.file)} />
            {:else}
              {#if pending.phase !== 'uploading'}<span>{pending.phase === 'checking' ? $t(chatText.checking) : $t(chatText.finishing)}</span>{/if}
              <progress max="100" value={pending.percent}
                aria-label={$t(pending.phase === 'checking' ? chatText.checkingName : pending.phase === 'finishing' ? chatText.finishingName : chatText.uploadingName, { name: pending.file.name })}></progress>
            {/if}
            <IconButton icon="close" label={$t(chatText.removeName, { name: pending.file.name })} disabled={pending.phase === 'finishing' && !pending.error} onclick={() => {
              pending.task?.cancel();
              uploads = uploads.filter(item => item.id !== pending.id);
            }} />
          </div>
        {/each}
      </div>
    {/if}
    {#if uploadError}<p class="ac-upload-error" role="status">{uploadError}</p>{/if}
    <input type="file" multiple hidden bind:this={picker} onchange={() => {
      if (picker.files) add(picker.files);
      picker.value = '';
    }} />
    {#if referenceInput}
      <div class="ac-chat-reference-menu" aria-label={$t(chatText.referenceAnotherChat)}>
        {#if referenceStatus}<p role="status">{$t(chatText[referenceStatus])}</p>{/if}
        <ul id={referenceListId} aria-label={$t(chatText.matchingChats)}>
          {#each referenceResults as thread, index (thread.id)}
            <li><button type="button" class:active={index === referenceActive}
              onpointerdown={event => event.preventDefault()} onclick={() => void selectReference(thread)}>
              <Icon name="search" /><span>{thread.title}</span>
            </button></li>
          {/each}
        </ul>
      </div>
    {/if}
    <MessageInput aria-label={$t(chatText.message)} placeholder={placeholder ?? $t(chatText.askAnything)} readonly={readOnly} bind:element={textarea} bind:value onSend={submit}
      aria-controls={referenceInput ? referenceListId : undefined}
      oninput={event => { onDraft?.(event.currentTarget.value, files, artifacts); checkReference(event.currentTarget); }}
      onselect={event => checkReference(event.currentTarget)}
      onclick={event => checkReference(event.currentTarget)}
      onblur={event => { if (!(event.relatedTarget instanceof HTMLElement && event.relatedTarget.closest('.ac-chat-reference-menu'))) referenceInput = undefined; }}
      onpaste={event => {
        const plain = event.clipboardData?.getData('text/plain') ?? '';
        const items = event.clipboardData?.files;
        const links = disabled ? [] : artifactLinks(plain);
        if (items?.length && !plain) event.preventDefault();
        else if (links.length) event.preventDefault();
        if (items?.length) add(items);
        if (!links.length) return;
        // The rest of the pasted text takes the place of the selection, as a paste would have written it.
        const field = event.currentTarget;
        const rest = withoutArtifactLinks(plain, links);
        const start = field.selectionStart;
        const end = field.selectionEnd;
        value = value.slice(0, start) + rest + value.slice(end);
        onDraft?.(value, files, artifacts);
        void tick().then(() => {
          textarea?.focus();
          textarea?.setSelectionRange(start + rest.length, start + rest.length);
        });
        for (const link of links) void attachLink(link.target);
      }}
      onkeydown={event => {
        if (event.isComposing || event.keyCode === 229) return;
        if (referenceInput) {
          if (event.key === 'Escape') { event.preventDefault(); referenceInput = undefined; return; }
          if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && referenceResults.length) {
            event.preventDefault();
            referenceActive = (referenceActive + referenceResults.length + (event.key === 'ArrowDown' ? 1 : -1)) % referenceResults.length;
            return;
          }
          if (event.key === 'Enter' && !event.shiftKey && referenceResults[referenceActive]) {
            event.preventDefault();
            void selectReference(referenceResults[referenceActive]);
            return;
          }
        }
      }} />
    <div class="ac-composer-bar">
      <IconButton icon="attach" label={$t(chatText.attachFiles)} onclick={() => picker.click()} {disabled} />
      {#if onFiles}<IconButton icon="folder" label={$t(chatText.openFiles)} {disabled} onclick={() => onFiles(file => {
        if (!files.some(item => item.id === file.id)) files = [...files, file];
        onDraft?.(value, files, artifacts);
      })} />{/if}
      <ModelControls {catalog} {choice} onChange={onModel} {disabled} />
      {#if onStop}
        <IconButton icon="stop" label={$t(chatText.stop)} class="ac-stop" onclick={onStop} {disabled} />
      {/if}
      <IconButton icon="send" label={busy ? $t(chatText.queueMessage) : $t(chatText.send)} type="submit" class="ac-send" disabled={!canSend} />
    </div>
</form>

<dialog class="ac-organizer-dialog ac-upload-confirmation" aria-labelledby={confirmationTitle}
  bind:this={confirmation} oncancel={() => largeFiles = []}>
  <h2 id={confirmationTitle}>{$t(chatText.confirmLargeUpload)}</h2>
  <form method="dialog" onsubmit={finishConfirmation}>
    <p>{$t(chatText.largeUploadWarning)}</p>
    <ul>
      {#each largeFiles as file}
        <li>{file.name} <span>({(file.size / 1024 ** 2).toFixed(1)} MiB)</span></li>
      {/each}
    </ul>
    <div class="ac-organizer-footer">
      <button class="ac-subtle" value="cancel">{$t(chatText.cancel)}</button>
      <button class="ac-organizer-submit" value="upload">{$t(chatText.upload)}</button>
    </div>
  </form>
</dialog>

{#if preview}
  {#key preview.id}<FilePreview url={apiBase + '/files/' + preview.id} file={preview} modal onClose={closePreview} />{/key}
{/if}

<style>
  form { position: relative; }
  .ac-attachment-preview { min-width: 0; display: flex; gap: .3rem; align-items: center; text-align: start; }
  .ac-attachment-preview :global(svg) { width: 1rem; height: 1rem; flex: 0 0 auto; }
  .ac-attachment-preview span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .ac-uploads > div:has(span[role='status']) {
    display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 0 .5rem;
  }
  .ac-uploads span[role='status'] { grid-column: 1 / -1; grid-row: 2; padding-bottom: .25rem; overflow-wrap: anywhere; }
  .ac-attachment-preview:hover span { text-decoration: underline; }
  .ac-artifact-chip { min-width: 0; display: flex; gap: .3rem; align-items: center; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: start; cursor: pointer; }
  .ac-artifact-chip:hover span { text-decoration: underline; }
  .ac-artifact-chip :global(svg) { width: 1rem; height: 1rem; flex: 0 0 auto; }
  .ac-artifact-chip span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .ac-artifact-chip.unavailable { color: var(--agent-text-muted); }
  .ac-chat-reference-menu {
    position: absolute; z-index: 2; bottom: calc(100% + .4rem); inset-inline: 0;
    max-height: min(18rem, 45vh); overflow: auto; padding: .3rem;
    border: 1px solid var(--agent-border); border-radius: .85rem; background: var(--agent-surface);
  }
  .ac-chat-reference-menu p { margin: .45rem .6rem; color: var(--agent-text-muted); font-size: .82rem; }
  .ac-chat-reference-menu ul { list-style: none; padding: 0; margin: 0; }
  .ac-chat-reference-menu button { display: flex; align-items: center; gap: .5rem; padding: .45rem .6rem; width: 100%; min-width: 0; text-align: start; border-radius: .45rem; }
  .ac-chat-reference-menu button:hover, .ac-chat-reference-menu button.active { background: var(--agent-hover); }
  .ac-chat-reference-menu :global(svg) { width: .9rem; height: .9rem; flex: 0 0 auto; }
  .ac-chat-reference-menu span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ac-composer-bar :global(.ac-send) { flex: 0 0 auto; }
  .ac-composer-bar :global(.ac-stop) { flex: 0 0 auto; margin-inline-start: auto; align-self: center; }
  .ac-composer-bar:has(:global(.ac-stop)) :global(.ac-send) { margin-inline-start: 0; }
</style>
