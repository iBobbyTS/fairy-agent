<script lang="ts">
  import type {Snippet} from 'svelte';
  let {desktop, children, navigation}: {desktop:boolean;children:Snippet;navigation:Snippet} = $props();
</script>

<div class="shell" class:desktop>
  {@render children()}
  {@render navigation()}
</div>
