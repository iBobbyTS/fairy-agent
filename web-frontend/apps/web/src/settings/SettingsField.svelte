<script lang="ts">
  import type {Snippet} from 'svelte';

  let {label, description, inline = false, children}: {
    label: string; description?: string; inline?: boolean; children: Snippet;
  } = $props();
</script>

<!-- svelte-ignore a11y_label_has_associated_control (the children snippet supplies the native control) -->
<label class="setting-field" class:setting-field-inline={inline}>
  {#if inline}{@render children()}{/if}
  <span class="setting-field-copy">
    <span>{label}</span>
    {#if description}<span class="setting-hint">{description}</span>{/if}
  </span>
  {#if !inline}{@render children()}{/if}
</label>
