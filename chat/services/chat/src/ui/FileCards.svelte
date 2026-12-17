<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import type { ChatFile } from './api';
  import Icon from './Icon.svelte';

  let { apiBase, files, delivery = false, onPreview }: {
    apiBase: string; files: ChatFile[]; delivery?: boolean;
    onPreview: (url: string, file: ChatFile) => void;
  } = $props();

  function describe(file: ChatFile) {
    if (file.mediaType.startsWith('audio/')) return { icon: 'audio', label: $t(chatText.audio) } as const;
    if (file.mediaType.startsWith('video/')) return { icon: 'video', label: $t(chatText.video) } as const;
    const document = /\.(?:txt|md|markdown|pdf|rtf|docx?|odt|csv|xlsx?|pptx?)$/i.test(file.name);
    return { icon: 'file', label: $t(document ? chatText.document : chatText.file) } as const;
  }
</script>

{#snippet download(file: ChatFile, url: string)}
  <a class="ac-icon" href={url} download={file.name} aria-label={$t(chatText.downloadName, { name: file.name })} title={$t(chatText.downloadName, { name: file.name })}>
    <Icon name="download" />
  </a>
{/snippet}

<div class="ac-files" class:ac-deliveries={delivery} class:ac-attachments={!delivery}>
  {#each files as file (file.id)}
    {@const url = apiBase + '/files/' + file.id}
    {@const preview = file.mediaType.startsWith('image/')}
    <div class="ac-file" class:ac-file-preview={preview}>
      <button type="button" class="ac-file-open" aria-label={$t(chatText.previewName, { name: file.name })} onclick={() => onPreview(url, file)}>
        {#if preview}
          <span class="ac-file-thumbnail"><img src={url + '?preview'} alt={file.name} loading="lazy" /></span>
        {:else}
          {@const type = describe(file)}
          <span class="ac-file-symbol"><Icon name={type.icon} /></span>
          <span class="ac-file-info">
            <span class="ac-file-name" title={file.name}>{file.name}</span>
            <span class="ac-file-type">{type.label}</span>
          </span>
        {/if}
      </button>
      {@render download(file, url)}
    </div>
  {/each}
</div>
