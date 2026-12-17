<script lang="ts">
  import {onMount} from 'svelte';
  import {
    ArtifactError, fileResourceId, loadArtifact, readFileBytes, renameFile, sameOriginFileUrl,
    type ArtifactEdit, type ArtifactFileRecord, type ArtifactUse,
  } from './artifact-api.ts';
import {chatMessageHash} from './artifact-links.ts';
  import {decodeText, filePreview, fileSizeText, looseText, maxTextBytes, readsAsText, sampleBytes} from './text-files.ts';
  import ArtifactColumns from './ArtifactColumns.svelte';
  import ArtifactDocument from './ArtifactDocument.svelte';
  import ArtifactLink from './ArtifactLink.svelte';
  import ArtifactRename from './ArtifactRename.svelte';
  import ArtifactUses from './ArtifactUses.svelte';
  import Icon from './Icon.svelte';
  import {language, translate} from './i18n/index.ts';
  import {artifactText} from './i18n/artifacts.ts';

  let {id, revisionId, onEdit, onClose, onChange = () => {}, toolsOpen = false, onToolsChange = () => {}, sheet = false, onSheetChange = () => {}, onLayout = () => {}, onTitle = () => {}}: {
    id: string; revisionId?: string;
    onEdit: (edit: ArtifactEdit) => void;
    onClose: () => void;
    // Called with renamed once the name was changed, so the list shows it at once.
    onChange?: (renamed?: boolean) => void;
    // The tools column beside the file is shared by every open artifact. Its button stands in the bar of the panel,
    // which also opens the sheet the tools become where the columns do not fit.
    toolsOpen?: boolean; onToolsChange?: (open: boolean) => void;
    sheet?: boolean; onSheetChange?: (open: boolean) => void; onLayout?: (compact: boolean) => void;
    // The name of the file, once it was changed.
    onTitle?: (title: string) => void;
  } = $props();
  let t = $derived((key: keyof typeof artifactText, values?: Record<string, string | number>) =>
    translate($language, artifactText[key], values));
  let record = $state<ArtifactFileRecord>();
  let loading = $state(true);
  let unavailable = $state(false);
  let failed = $state(false);
  let renaming = false;
  let reading = false;
  // A file up to this size is read into the page to be saved under its name.
  const maxNamedBytes = 100 * 1024 * 1024;
  // The file opened for writing, once its bytes say it is text that comes back as it went.
  let writing = $state<ArtifactFileRecord>();
  let editor = $state<{requestClose: () => void}>();
  let text = $state<string>();
  let truncated = $state(false);
  let alive = true;

  let download = $derived(sameOriginFileUrl(record?.downloadUrl));
  let preview = $derived(sameOriginFileUrl(record?.previewUrl ?? record?.downloadUrl));
  let name = $derived(record?.title || t('file'));
  // What the file is shown as: the preview kind the Chat service states, or what the page works out itself from the
  // name and type where an older service states none.
  let kind = $derived(record ? filePreview(record.title, record.mediaType, record.previewKind) : undefined);

  async function loadFile() {
    loading = true;
    unavailable = false;
    failed = false;
    writing = undefined;
    try {
      const value = await loadArtifact(id, revisionId);
      if (!alive) return;
      if (value.kind !== 'file') {
        failed = true;
        return;
      }
      record = value;
      await open(value);
    } catch (reason) {
      if (!alive) return;
      if (reason instanceof ArtifactError && reason.status === 404) unavailable = true;
      else failed = true;
    } finally {
      if (alive) loading = false;
    }
  }

  // A file that is text is opened for writing where the service keeps versions of files: Markdown as a document is,
  // and any other text as it is, unrendered. What is not text, more than the page reads whole, or would not come back
  // as it went is shown alone.
  async function open(value: ArtifactFileRecord) {
    const shownAs = filePreview(value.title, value.mediaType, value.previewKind);
    // Media and documents are read from their address. Only text is read into the page; a file whose kind the
    // service does not know is read as a sample first to see whether it is text at all.
    let read;
    if (shownAs === 'unknown') {
      read = await readFileBytes(value, sampleBytes);
      if (!readsAsText(read.bytes.subarray(0, sampleBytes))) return;
      if (read.truncated) read = await readFileBytes(value);
    } else if (shownAs === 'text') {
      read = await readFileBytes(value, maxTextBytes);
    } else return;
    const decoded = decodeText(read.bytes, !read.truncated);
    // Text by its name or kind is shown even where its bytes are not text in their encoding.
    const shown = decoded?.text ?? (shownAs === 'unknown' ? undefined : looseText(read.bytes, !read.truncated));
    if (!alive || shown === undefined) return;
    text = shown;
    truncated = read.truncated;
    // Writing needs the whole file, bytes that read as text and come back as they went, and a service that keeps
    // versions of files. A file that more than one project holds as a source is left alone: a new version of it
    // would be the source of one project and not of the others.
    if (!read.truncated && readsAsText(read.bytes) && value.resourceId && (value.projectIds?.length ?? 0) <= 1) writing = value;
  }

  // The content holds the file alone, so its name is changed from the tools column. The service renames the resource
  // the file belongs to, which it names by the ID of the file, and answers with its reason where it takes no name.
  // The link and the download of the file address the file itself, so a rename leaves them as they are.
  async function rename(value: string): Promise<string | undefined> {
    if (!record || renaming) return t('renameError');
    renaming = true;
    try {
      const resource = await fileResourceId(record.id);
      await renameFile(resource, value);
      if (!alive) return;
      record = {...record, title: value};
      onTitle(value);
      onChange(true);
    } catch (reason) {
      return reason instanceof ArtifactError && reason.detail ? reason.detail : t('renameError');
    } finally {
      renaming = false;
    }
  }

  // A file is saved under the name the library shows for it. The service names the address of the content by the
  // name the file was uploaded with, and a browser takes the name that address sends over the one a link carries, so
  // the file is read into the page and saved under its name instead. A file too large to be read is left to its
  // address, and is saved under the name it was uploaded with.
  async function saveFile(event: MouseEvent, url: string) {
    if (!record || (record.bytes ?? 0) > maxNamedBytes) return;
    event.preventDefault();
    if (reading) return;
    reading = true;
    try {
      const response = await fetch(url, {signal: AbortSignal.timeout(120_000)});
      if (!response.ok) throw Error('The file is unavailable.');
      const href = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = href;
      link.download = record.title;
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
    } catch {
      location.assign(url);
    } finally {
      reading = false;
    }
  }

  // The file is written in no editor, so a chat that carries it opens at once. On a phone the tools are a sheet over
  // the page and the file a sheet over its conversation, which both go first.
  function openUse(use: ArtifactUse, tools: {compact: boolean; close: () => void}, element: HTMLButtonElement) {
    const hash = chatMessageHash(use);
    if (!hash) return;
    if (tools.compact) tools.close();
    if (element.closest('dialog.artifact-panel-mobile')) onClose();
    location.hash = hash;
  }

  // A file that is written is closed as a document is: a save that is running ends first, and unsaved changes ask.
  export async function requestClose() {
    if (editor) await editor.requestClose();
    else onClose();
  }

  onMount(() => {
    void loadFile();
    return () => { alive = false; };
  });
</script>

{#if writing}
  <ArtifactDocument bind:this={editor} file={writing} {id} {revisionId} {onEdit} {onClose} {onChange}
    toolsOpen={toolsOpen} onToolsChange={onToolsChange} sheet={sheet} onSheetChange={onSheetChange} onLayout={onLayout}
    onTitle={onTitle} />
{:else}
  <ArtifactColumns open={toolsOpen} onOpenChange={onToolsChange} sheet={sheet} onSheetChange={onSheetChange} onLayout={onLayout}
    label={t('fileTools')}>
    {#snippet content()}
      <div class="artifact-file">
        {#if loading}
          <p class="artifact-note" role="status">{t('loading')}</p>
        {:else if unavailable}
          <p class="artifact-note" role="status">{t('artifactUnavailable')}</p>
        {:else if failed || !record}
          <div class="artifact-alert" role="alert">
            <p>{t('loadError')}</p>
            <button type="button" class="artifact-btn" onclick={() => void loadFile()}>{t('retry')}</button>
          </div>
        {:else if kind === 'image' && preview}
          <img src={preview} alt={name} onerror={() => failed = true} />
        {:else if kind === 'audio' && preview}
          <audio controls src={preview} aria-label={name} onerror={() => failed = true}></audio>
        {:else if kind === 'video' && preview}
          <!-- svelte-ignore a11y_media_has_caption (Uploaded videos may not contain captions.) -->
          <video controls playsinline src={preview} aria-label={name} onerror={() => failed = true}></video>
        {:else if (kind === 'pdf' || kind === 'office') && preview}
          {#if kind === 'office' || navigator.pdfViewerEnabled}
            <iframe class="file-frame" src={preview} title={name}></iframe>
          {/if}
          <a href={preview} target="_blank" rel="noopener noreferrer">{t('openInBrowser')}</a>
        {:else if text !== undefined}
          {#if truncated}<p class="artifact-note" role="status">{t('previewTruncated')}</p>{/if}
          <pre class="file-text">{text}</pre>
        {:else}
          <p class="artifact-note" role="status">{t('previewUnavailable')}</p>
        {/if}
      </div>
    {/snippet}
    {#snippet tools(close)}
      {#if record}
        {#if record.bytes}<p class="artifact-note tool-note">{t('fileSize', {size: fileSizeText(record.bytes, $language)})}</p>{/if}
        <ArtifactRename name={() => record?.title ?? ''} label={t('rename')} fieldLabel={t('name')} keepExtension apply={rename} />
        {#if download}
          <a class="tool-row" href={download} download={record.title}
            onclick={event => void saveFile(event, download)}><Icon name="download" />{t('download')}</a>
        {/if}
        <ArtifactLink target={() => ({kind: 'file', id, title: record?.title})} />
        {#if record.resourceId}
          <ArtifactUses kind="file" id={record.resourceId} active={close.compact ? sheet : toolsOpen}
            onopen={(use, element) => openUse(use, close, element)} />
        {/if}
      {:else if !loading}
        <p class="artifact-note">{t('unavailable')}</p>
      {/if}
    {/snippet}
  </ArtifactColumns>
{/if}

<style>
  .artifact-file{display:grid;gap:12px;min-width:0}
  .tool-note{padding:2px 8px;font-size:12px;white-space:nowrap}
  img,video{max-width:100%;height:auto;border-radius:9px}
  audio{width:100%}
  .file-frame{width:100%;height:min(70vh,640px);border:1px solid var(--agent-border);border-radius:9px;background:var(--agent-surface)}
  .file-text{margin:0;padding:12px;max-height:min(70vh,640px);overflow:auto;border:1px solid var(--agent-border);border-radius:9px;
    background:var(--agent-surface);font:14px/1.56 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
</style>
