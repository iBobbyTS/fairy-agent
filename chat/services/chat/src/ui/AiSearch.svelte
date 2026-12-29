<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import { messageOf, type AiSearchResult, type AiSource } from './api';

  let { result, onOpen }: {
    result: AiSearchResult;
    onOpen: (source: AiSource) => Promise<void>;
  } = $props();

  let opening = $state(false);
  let openError = $state('');

  async function open(source: AiSource) {
    if (opening) return;
    opening = true;
    openError = '';
    try {
      await onOpen(source);
    } catch (cause) {
      openError = messageOf(cause);
    } finally {
      opening = false;
    }
  }
</script>

<div class="ac-ai-search-results" aria-label={$t(chatText.aiSearchResults)} role="region">
  {#if openError}<p class="ac-search-note" role="alert">{openError}</p>{/if}
  {#if result.incomplete}
    <p class="ac-search-note" role="status">{$t(chatText.searchIncomplete)}</p>
  {:else if !result.sources.length}
    <p class="ac-search-note" role="status">{$t(chatText.noRelevantChatsFound)}</p>
  {/if}
  {#if result.sources.length}
    <ol>
      {#each result.sources as source (source.id)}
        <li><button class="ac-history-chat ac-ai-search-source" type="button" onclick={() => open(source)} disabled={opening}>
          <span title={source.title}>{source.title}</span>
          <span class="ac-search-paragraph">
            {#each source.excerpt as part}{#if part.match}<strong>{part.text}</strong>{:else}{part.text}{/if}{/each}
          </span>
        </button></li>
      {/each}
    </ol>
  {/if}
</div>
