<script lang="ts">
  import type {ComponentProps} from 'svelte';
  import '@agent/ui/sidebar.css';
  import Icon from '../Icon.svelte';

  interface Entry {id: string; title: string; icon?: ComponentProps<typeof Icon>['name']}
  let {label, groups, selected, baseHref}: {
    label: string; groups: Iterable<readonly [string, readonly Entry[]]>;
    selected?: string; baseHref: string;
  } = $props();
</script>

<nav class="setting-nav fairy-sidebar" aria-label={label}>
  {#each groups as [heading, entries] (heading)}
    <section aria-label={heading || undefined}>
      {#if heading}<h2 class="setting-nav-group">{heading}</h2>{/if}
      {#each entries as entry (entry.id)}
        <a href={baseHref + '/' + entry.id} aria-current={entry.id === selected ? 'page' : undefined}>
          {#if entry.icon}<span class="setting-nav-icon"><Icon name={entry.icon} /></span>{/if}
          <span class="setting-nav-label">{entry.title}</span>
          <span class="setting-nav-arrow"><Icon name="chevron" /></span>
        </a>
      {/each}
    </section>
  {/each}
</nav>

<style>
  .setting-nav {padding:10px var(--fairy-sidebar-padding)}
  section + section {margin-top:12px}
  .setting-nav-group {margin:4px 0;padding-inline:var(--fairy-sidebar-row-padding);font-size:13px;
    color:var(--agent-text-muted);font-weight:600}
  a {display:flex;align-items:center;gap:10px;min-height:var(--fairy-sidebar-row-height);
    padding:4px var(--fairy-sidebar-row-padding);border-radius:8px;color:var(--agent-text);text-decoration:none}
  a:hover {background:var(--agent-hover)}
  a[aria-current=page] {background:var(--agent-selected)}
  .setting-nav-label {flex:1;min-width:0;overflow-wrap:anywhere}
  .setting-nav-icon,.setting-nav-arrow {display:grid;place-items:center;flex:none}
  .setting-nav-icon {width:28px;height:28px;border-radius:8px;background:var(--agent-subtle);color:var(--agent-text-muted)}
  .setting-nav-icon :global(svg) {width:17px;height:17px}
  .setting-nav-arrow {color:var(--agent-text-muted)}
  .setting-nav-arrow :global(svg) {width:16px;height:16px}
</style>
