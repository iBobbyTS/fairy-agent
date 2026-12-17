<script lang="ts">
  import type {Snippet} from 'svelte';
  import PageHeader from './PageHeader.svelte';
  import './settings/settings.css';

  let {title, suffix, selected, backHref, backLabel, headerActions, navigation, children, desktop}: {
    title: string; suffix?: string; selected?: string; backHref?: string; backLabel?: string;
    headerActions?: Snippet; navigation: Snippet; children: Snippet;
    desktop: boolean;
  } = $props();
  let content = $state<HTMLDivElement>();

  $effect(() => {
    if (selected && content) content.scrollTop = 0;
  });
</script>

<div class="settings-shell">
  <PageHeader {title} {suffix} {desktop} {backHref} {backLabel} actions={headerActions} />
  <div class="settings-layout" class:wide={desktop} class:category-selected={Boolean(selected)}>
    <div class="settings-navigation">{@render navigation()}</div>
    <div class="settings-content" bind:this={content}>
      <div class="settings-page" hidden={!selected}>{@render children()}</div>
    </div>
  </div>
</div>

<style>
  .settings-shell {display:flex;flex-direction:column;flex:1;min-width:0;min-height:0}
  .settings-layout {--settings-page-width:46rem;--settings-page-padding:clamp(16px,4vw,24px);
    display:flex;flex:1;min-width:0;min-height:0;overflow:hidden}
  .settings-navigation,.settings-content {min-width:0;min-height:0;flex:1;overflow:auto;overscroll-behavior:contain}
  .settings-layout:not(.category-selected) .settings-content,
  .settings-layout:not(.wide).category-selected .settings-navigation {display:none}
  .settings-content:has(:global(.setting-actions-sticky)) {scroll-padding-block-end:72px}
  .wide.category-selected .settings-navigation {flex:0 0 clamp(10rem,24%,15rem);border-inline-end:1px solid var(--agent-border-soft)}
  .wide:not(.category-selected) .settings-navigation {max-width:var(--settings-page-width)}
  .settings-page {width:min(100%,var(--settings-page-width));margin-inline:auto;
    padding:16px var(--settings-page-padding) 24px}
  .wide .settings-page {padding-top:18px}
</style>
