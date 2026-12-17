<script lang="ts">
  import type {Snippet} from 'svelte';
  import Icon from './Icon.svelte';

  let {title, suffix, desktop, backHref, backLabel, actions}: {
    title: string; suffix?: string; desktop: boolean; backHref?: string; backLabel?: string; actions?: Snippet;
  } = $props();
</script>

<header class="page-header" class:wide={desktop}>
  {#if backHref}
    <a class="page-back" href={backHref} aria-label={backLabel}><Icon name="back" /></a>
  {/if}
  <h1 title={suffix ? title + ' · ' + suffix : title}>
    <span class="page-name">{title}</span>{#if suffix}<span class="page-suffix">{' · ' + suffix}</span>{/if}
  </h1>
  {#if actions}<div class="page-actions">{@render actions()}</div>{/if}
</header>

<style>
  .page-header {display:grid;grid-template-columns:44px minmax(0,1fr) 44px;align-items:center;gap:4px;
    flex:none;min-height:54px;padding:4px 8px;background:var(--agent-page);border-bottom:1px solid var(--agent-border-soft)}
  h1 {grid-column:2;grid-row:1;min-width:0;margin:0;font-size:1.0625rem;font-weight:650;line-height:1.25;
    display:flex;justify-content:center}
  .page-name,.page-suffix {min-width:0;overflow:hidden;text-overflow:ellipsis}
  .page-name {white-space:nowrap}
  .page-suffix {flex:none;max-width:75%;white-space:pre}
  .wide {display:flex;gap:8px;padding-inline:12px}
  .wide h1 {justify-content:start;flex:1}
  .wide:not(:has(.page-back)) h1 {padding-inline-start:8px}
  .page-back {grid-column:1;grid-row:1;display:grid;place-items:center;width:44px;height:44px;
    flex:none;border-radius:8px;color:var(--agent-text);text-decoration:none}
  .page-back:hover,.page-back:focus-visible {background:var(--agent-hover)}
  .page-back :global(svg) {width:20px;height:20px}
  .page-actions {grid-column:3;grid-row:1;justify-self:end}
  .page-actions :global(.icon-btn) {border-color:transparent;background:transparent}
  .page-actions :global(.icon-btn:hover:not(:disabled)) {background:var(--agent-hover)}
</style>
