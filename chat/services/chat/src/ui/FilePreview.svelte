<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import type { ChatFile } from './api';
  import Icon from './Icon.svelte';
  import IconButton from './IconButton.svelte';
  import Markdown from './Markdown.svelte';

  let { url, previewUrl, file, modal, onClose }: {
    url: string;
    previewUrl?: string;
    file?: ChatFile;
    modal: boolean;
    onClose: () => void;
  } = $props();

  let dialog = $state<HTMLDialogElement>();
  let detail = $state.raw<ChatFile | undefined>(undefined);
  let content = $state<string>();
  let failed = $state(false);
  let partial = $state(false);
  const maxTextPreviewBytes = 512 * 1024;
  const pdfPreview = $derived(detail?.mediaType === 'application/pdf' || Boolean(detail && /\.(docx|xlsx|pptx)$/i.test(detail.filename ?? detail.name)));
  const source = $derived(previewUrl ?? url + '?preview');

  $effect(() => {
    const element = dialog;
    if (!element) return;
    if (modal) element.showModal();
    else element.show();
    return () => element.close();
  });

  $effect(() => {
    const controller = new AbortController();
    const known = file;
    const path = url;
    const previewPath = source;
    detail = known;
    content = undefined;
    failed = false;
    partial = false;
    async function load() {
      const signal = controller.signal;
      const get = async (target: string, headers?: HeadersInit) => {
        const response = await fetch(target, { signal, headers });
        if (!response.ok) throw new Error($t(chatText.filePreviewIsUnavailable));
        return response;
      };
      const info: ChatFile = known ?? await (await get(path + '?meta')).json();
      if (signal.aborted) return;
      detail = info;
      // Code and extensionless uploads often have the generic download type. Inspect bytes, not a suffix list.
      if (info.mediaType.startsWith('text/') || (info.mediaType === 'application/octet-stream' &&
          !/\.(pdf|docx|xlsx|pptx)$/i.test(info.filename ?? info.name))) {
        const limited = info.bytes > maxTextPreviewBytes;
        const response = await get(previewPath, limited ? { Range: 'bytes=0-' + (maxTextPreviewBytes - 1) } : undefined);
        if (limited && response.status !== 206) {
          await response.body?.cancel();
          throw new Error($t(chatText.filePreviewRangeIsUnavailable));
        }
        const data = new Uint8Array(await response.arrayBuffer());
        const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8';
        const body = new TextDecoder(encoding, { fatal: true }).decode(data, { stream: limited });
        if (body.startsWith('%PDF-') || /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/u.test(body)) throw new Error($t(chatText.filePreviewIsUnavailable));
        if (!signal.aborted) {
          partial = limited;
          content = body;
        }
      }
    }
    void load().catch(() => { if (!controller.signal.aborted) failed = true; });
    return () => controller.abort();
  });
</script>

<svelte:window onkeydown={event => {
  if (!modal && !event.defaultPrevented && event.key === 'Escape') onClose();
}} />

<dialog class="ac-preview" class:ac-preview-modal={modal} bind:this={dialog} aria-label={$t(chatText.filePreview)}
  oncancel={event => { event.preventDefault(); onClose(); }}>
  <header class="ac-preview-header">
    <h2 title={detail?.name}>{detail?.name ?? $t(chatText.filePreview)}</h2>
    <a href={url} download={detail?.filename ?? detail?.name ?? ''} class="ac-icon" aria-label={$t(chatText.downloadFile)} title={$t(chatText.downloadFile)}>
      <Icon name="download" />
    </a>
    <IconButton icon="close" label={$t(chatText.closePreview)} onclick={onClose} />
  </header>
  <div class="ac-preview-content" class:ac-preview-pdf={pdfPreview}>
    {#if failed}
      <p role="status">{$t(chatText.previewUnavailableYouCanDownloadTheFile)}</p>
    {:else if !detail}
      <p role="status">{$t(chatText.loadingPreview)}</p>
    {:else if detail.mediaType.startsWith('image/')}
      <img src={source} alt={detail.name} onerror={() => failed = true} />
    {:else if detail.mediaType.startsWith('audio/')}
      <audio controls src={source} aria-label={detail.name} onerror={() => failed = true}></audio>
    {:else if detail.mediaType.startsWith('video/')}
      <!-- svelte-ignore a11y_media_has_caption (Uploaded videos may not contain captions.) -->
      <video controls playsinline src={source} aria-label={detail.name} onerror={() => failed = true}></video>
    {:else if pdfPreview}
      {#if navigator.pdfViewerEnabled}
        <iframe src={source} title={detail.name}></iframe>
      {/if}
      <a href={source} target="_blank" rel="noopener noreferrer">{$t(chatText.openPdfInBrowser)}</a>
    {:else if detail.mediaType.startsWith('text/') || detail.mediaType === 'application/octet-stream'}
      {#if partial}<p role="status">{$t(chatText.previewTruncated)}</p>{/if}
      {#if content === undefined}
        <p role="status">{$t(chatText.loadingPreview)}</p>
      {:else if detail.mediaType === 'text/markdown'}
        <Markdown text={content} />
      {:else}
        <pre>{content}</pre>
      {/if}
    {:else}
      <p role="status">{$t(chatText.previewUnavailableForThisFileType)}</p>
    {/if}
  </div>
</dialog>
