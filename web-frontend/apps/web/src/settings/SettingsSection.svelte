<script lang="ts">
  import type {Snippet} from 'svelte';

  let {title, actions, children, surface = false}: {
    title?: string; actions?: Snippet; children: Snippet; surface?: boolean;
  } = $props();
  const headingId = $props.id();
</script>

<section class="setting-section" class:setting-card={surface} aria-labelledby={title ? headingId : undefined}>
  {#if title || actions}
    <header class="setting-section-header">
      {#if title}<h2 id={headingId}>{title}</h2>{/if}
      {#if actions}<div class="setting-section-actions">{@render actions()}</div>{/if}
    </header>
  {/if}
  {@render children()}
</section>
