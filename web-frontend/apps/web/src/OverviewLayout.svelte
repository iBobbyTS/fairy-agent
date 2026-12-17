<script lang="ts">
  import type {Snippet} from 'svelte';
  let {label, cards, children, status}: {label:string;cards:Snippet;children?:Snippet;status?:Snippet} = $props();
</script>

<div class="overview">
  <section aria-label={label}>
    {#if status}{@render status()}{/if}
    <div class="card-grid">{@render cards()}</div>
  </section>
  {#if children}
    <hr />
    {@render children()}
  {/if}
</div>

<style>
  .overview {width:100%;padding:clamp(14px,3vw,34px)}
  .card-grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr));gap:12px}
  hr {margin:clamp(18px,3vw,28px) 0;border:0;border-top:1px solid var(--agent-border-soft)}
</style>
