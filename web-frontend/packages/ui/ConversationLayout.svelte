<script lang="ts">
  import type { Snippet } from 'svelte';
  let { narrow, listVisible, children, class: className = '', label }: {
    narrow: boolean; listVisible: boolean; children: Snippet; class?: string; label?: string;
  } = $props();
</script>

<div class="conversation-layout {className}" data-narrow={narrow} data-sidebar={listVisible} aria-label={label}>
  {@render children()}
</div>

<style>
  .conversation-layout {
    position:relative;display:grid;grid-template-columns:minmax(0,1fr);
    flex:1;min-height:0;min-width:0;overflow:hidden;
  }
  .conversation-layout[data-sidebar=true][data-narrow=false] {
    grid-template-columns:var(--conversation-sidebar-width, 16.25rem) minmax(0,1fr);
  }
</style>
