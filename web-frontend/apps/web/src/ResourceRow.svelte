<script lang="ts">
  import type {Snippet} from 'svelte';
  import Icon from './Icon.svelte';

  let {label, icon, href, onclick, subtitle, time, accessory, device, state, current, disabled, inlineSubtitle}: {
    label: string;
    icon: 'add' | 'device' | 'code' | 'artifacts' | 'port-forward' | 'model' | 'personalization' | 'memory' | 'tasks' | 'notifications' | 'connectors' | 'settings';
    href?: string;
    onclick?: (event: MouseEvent) => void;
    subtitle?: string;
    time?: Snippet;
    accessory?: Snippet;
    device?: string;
    state?: string;
    current?: boolean;
    disabled?: boolean;
    inlineSubtitle?: boolean;
  } = $props();
</script>

{#snippet content()}
  <span class="list-row-icon"><Icon name={icon} /></span>
  <span class="list-row-title">{label}</span>
  {#if subtitle}<span class="list-row-subtitle">{subtitle}</span>{/if}
  {#if time}{@render time()}{/if}
  {#if accessory}<span class="list-row-accessory">{@render accessory()}</span>{/if}
{/snippet}

{#if href}
  <a class="list-row" class:list-row-single={!subtitle} class:list-row-inline={inlineSubtitle} {href} {onclick} aria-current={current ? 'page' : undefined}>{@render content()}</a>
{:else}
  <button type="button" class="list-row" class:list-row-single={!subtitle} data-device={device} data-state={state} {disabled} {onclick}>
    {@render content()}
  </button>
{/if}
