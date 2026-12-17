<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import Icon from './Icon.svelte';
  import { messageOf, type AiSearchResult, type AiSource } from './api';

  let { enabled, busy, error, result, onToggle, onOpen }: {
    enabled: boolean; busy: boolean; error?: string; result?: AiSearchResult;
    onToggle: () => void; onOpen: (source: AiSource) => Promise<void>;
  } = $props();

  let opening = $state(false);
  let openError = $state('');
  const resultsId = $props.id();

  async function open(source: AiSource | undefined) {
    if (opening || !source) return;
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

<div class="ac-ai-search">
  <button class="ac-nav-action ac-ai-search-trigger" type="button" role="switch" aria-checked={enabled}
    onclick={() => { openError = ''; onToggle(); }} aria-controls={resultsId}>
    <Icon name="idea" /> {$t(chatText.aiSearch)} <span class="ac-ai-switch" aria-hidden="true"></span>
  </button>
  <div id={resultsId} hidden={!enabled}>
    {#if enabled}
      {#if busy}<p class="ac-ai-search-status" role="status">{$t(chatText.searchingWithAi)}</p>{/if}
      {#if error || (result && openError)}<p class="ac-ai-search-status" role="alert">{error || openError}</p>{/if}
      {#if result}
        <div class="ac-ai-search-results" aria-label={$t(chatText.aiSearchResults)} role="region">
          {#if !result.sources.length}
            <p class="ac-ai-search-status">{$t(chatText.noRelevantChatsFound)}</p>
          {:else}
            {#each result.claims as claim}
              <p>{claim.text}
                {#each claim.citations as id (id)}
                  <button class="ac-ai-search-citation" type="button" aria-label={$t(chatText.openSourceId, { id })} disabled={opening}
                    onclick={() => open(result?.sources.find(source => source.id === id))}>[{id}]</button>
                {/each}
              </p>
            {/each}
            {#if result.answerStatus}
              <p class="ac-ai-search-status">{result.answerStatus === 'unavailable'
                ? $t(chatText.aiCouldNotSummarizeTheseResults) : $t(chatText.insufficientSearchEvidence)}</p>
            {/if}
            <ol>
              {#each result.sources as source (source.id)}
                <li><button class="ac-history-chat ac-ai-search-source" type="button" onclick={() => open(source)} disabled={opening}>
                  <span title={source.title}>{#if result.claims.length}[{source.id}]{' '}{/if}{source.title}</span>
                  <span class="ac-search-paragraph">
                    {#each source.excerpt as part}{#if part.match}<strong>{part.text}</strong>{:else}{part.text}{/if}{/each}
                  </span>
                </button></li>
              {/each}
            </ol>
          {/if}
        </div>
      {/if}
    {/if}
  </div>
</div>
