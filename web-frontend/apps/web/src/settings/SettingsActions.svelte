<script lang="ts">
  import type {Snippet} from 'svelte';

  let {children, placement}: {children: Snippet; placement?: 'sticky' | 'separated'} = $props();
</script>

<div class="setting-actions" class:setting-actions-sticky={placement === 'sticky'}
  class:setting-actions-separated={placement === 'separated'}>
  {@render children()}
</div>
