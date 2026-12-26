<script lang="ts">
  import Markdown from './Markdown.svelte';
  import InteractiveAnswer from './InteractiveAnswer.svelte';
  import { answerParts } from './openui';

  let { text, streaming = false, apiBase, storageKey, statePath, onFollowup, partial = false }: {
    text: string;
    partial?: boolean;
    streaming?: boolean;
    apiBase: string;
    storageKey?: string;
    statePath?: string;
    onFollowup: (message: string, values?: Record<string, unknown>) => void;
  } = $props();

  const parts = $derived(answerParts(text, streaming));
</script>

{#each parts as part, index}
  {#if part.kind === 'openui'}
    <InteractiveAnswer {apiBase} program={part.text} streaming={part.streaming}
      storageKey={storageKey && storageKey + '/' + index} statePath={statePath && statePath + '/' + index} {onFollowup} />
  {:else}
    <Markdown text={part.text} {streaming} {apiBase} apps={!partial} />
  {/if}
{/each}
