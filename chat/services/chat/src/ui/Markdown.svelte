<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import ArtifactCard from './ArtifactCard.svelte';
  import HtmlApp from './HtmlApp.svelte';
  import Icon from './Icon.svelte';
  import { formatMarkdown } from './markdown';
  import { tableActions } from './table-controls';

  let { text, streaming = false, apiBase = '/api/chat', apps = false }: { text: string; streaming?: boolean; apiBase?: string; apps?: boolean } = $props();
  let copied = $state<number | null>(null);
  let copyError = $state<number | null>(null);
  const sections = $derived(formatMarkdown(text, apps && !streaming));

  $effect(() => {
    if (copied === null && copyError === null) return;
    const timer = setTimeout(() => { copied = null; copyError = null; }, 1600);
    return () => clearTimeout(timer);
  });

  async function copy(code: string, index: number) {
    try {
      await navigator.clipboard.writeText(code);
      copyError = null;
      copied = index;
    } catch {
      copied = null;
      copyError = index;
    }
  }
</script>

<div class="ac-prose" use:tableActions>
  {#each sections as section, index (index)}
    {#if 'artifact' in section}
      <ArtifactCard {...section.artifact} {streaming} {apiBase} />
    {:else if 'app' in section}
      {#key section.app}<HtmlApp source={section.app} {apiBase} />{/key}
    {:else if 'code' in section}
      <div class="ac-code-block">
        <div class="ac-code-bar"><span>{section.language}</span>
          <button type="button" class="ac-code-copy" onclick={() => copy(section.code, index)}>
            <Icon name={copied === index ? 'check' : 'copy'} />
            {copyError === index ? $t(chatText.copyUnavailable) : copied === index ? $t(chatText.copied) : $t(chatText.copyCode)}
          </button>
        </div>
        <pre><code>{@html section.html}</code></pre>
      </div>
    {:else}
      <div class="ac-markdown-text">{@html section.html}</div>
    {/if}
  {/each}
</div>
