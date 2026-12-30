<script lang="ts">
  import TimeText from '@agent/ui/TimeText.svelte';
  import {ArtifactError, listArtifactUses, type ArtifactUse} from './artifact-api.ts';
  import Icon from './Icon.svelte';
  import {language, translate} from './i18n/index.ts';
  import {artifactText} from './i18n/artifacts.ts';

  // The chats that carry a file or a document: a tool row that counts them and unfolds their list. The tools of an
  // artifact are on the page twice, as a column and as the sheet of a phone, so each reads the chats while it is shown.
  let {kind, id, active, onopen}: {
    kind: 'document' | 'file';
    id: string;
    // Whether the tools that hold this row are on the page.
    active: boolean;
    // A chat opens at the message that carries the artifact last. The element is the row that was clicked.
    onopen: (use: ArtifactUse, element: HTMLButtonElement) => void;
  } = $props();
  let t = $derived((key: keyof typeof artifactText, values?: Record<string, string>) =>
    translate($language, artifactText[key], values));
  let uses = $state<ArtifactUse[]>();
  let failure = $state<'unavailable' | 'usesFailed'>();
  let open = $state(false);
  let reading: AbortController | undefined;

  async function load() {
    reading?.abort();
    const controller = reading = new AbortController();
    failure = undefined;
    try {
      const listed = await listArtifactUses({kind, id}, controller.signal);
      if (reading === controller) uses = listed.uses;
    } catch (reason) {
      if (reading !== controller) return;
      failure = reason instanceof ArtifactError && reason.status === 404 ? 'unavailable' : 'usesFailed';
      uses = undefined;
    }
  }

  // The count is in the title, so the chats are read once the row is shown. What was read before is read again, as a
  // message may have carried the artifact in the meantime.
  $effect(() => {
    if (active) void load();
  });

  function toggle() {
    open = !open;
    // Unfolding the list reads it again, for the same reason.
    if (open) void load();
  }

  let title = $derived(uses === undefined ? t('usesUnknown')
    : uses.length === 0 ? t('usesNone')
    : uses.length === 1 ? t('usesOne') : t('uses', {count: String(uses.length)}));
</script>

{#if failure}
  <div class="uses"><p role="alert">{t(failure)}
    <button type="button" class="artifact-btn quiet" onclick={() => void load()}>{t('retry')}</button>
  </p></div>
{:else if uses?.length === 0}
  <!-- Nothing to unfold: the count stands as a row of its own. -->
  <p class="tool-row tool-count"><Icon name="chat" /><span>{title}</span></p>
{:else}
  <button type="button" class="tool-row tool-expander" aria-expanded={open} onclick={toggle}>
    <Icon name="chat" /><span>{title}</span><Icon name="chevron" />
  </button>
  {#if open}
    <div class="uses" role="group" aria-label={title}>
      {#if !uses}
        <p role="status">{t('loading')}</p>
      {:else}
        {#each uses as use (use.threadId)}
          <button type="button" class="tool-row use" title={use.title}
            onclick={event => onopen(use, event.currentTarget)}>
            <span>{use.title}</span>
            <small>{use.archived ? t('archivedChat') + ' · ' : ''}<TimeText value={use.at} locale={$language} /></small>
          </button>
        {/each}
      {/if}
    </div>
  {/if}
{/if}

<style>
  /* The chats unfold under the row, as the versions of a document do. A chat is named on one line and dated under it. */
  .uses{max-height:min(46vh,380px);overflow:auto;display:grid;gap:1px;padding-inline-start:12px}
  .use{display:grid;justify-items:start;gap:1px;min-height:0;padding:5px 8px}
  .use span,.use small{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .use small{color:var(--agent-text-muted);font-size:12px}
  .uses p{margin:0;padding:6px 8px;font-size:13px;color:var(--agent-text-muted)}
  .uses .artifact-btn{min-height:0;padding:0 4px;font-size:inherit;font-weight:inherit}
</style>
