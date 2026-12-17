<script lang="ts">
  import type {Snippet} from 'svelte';

  let {children, stacked = false, hidden = false}: {
    children: Snippet; stacked?: boolean; hidden?: boolean;
  } = $props();
</script>

<div class="setting-row" class:setting-row-stacked={stacked} {hidden}>
  {@render children()}
</div>
