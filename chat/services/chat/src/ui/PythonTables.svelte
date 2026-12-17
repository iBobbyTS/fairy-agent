<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import { tick } from 'svelte';
  import DataTable from './DataTable.svelte';
  import { messageOf, request } from './api';
  import type { DisplayTable } from '../host/display-table.mjs';

  let { endpoint, onLoad }: { endpoint: string; onLoad: () => void } = $props();
  let region = $state<HTMLDivElement>();
  let tables = $state.raw<DisplayTable[]>();
  let error = $state('');
  let lifetime: AbortController;

  async function load(path: string, signal: AbortSignal) {
    error = '';
    try {
      const value = await request<DisplayTable[]>(path, undefined, 'GET', signal);
      if (signal.aborted) return;
      tables = value;
      await tick();
      if (!signal.aborted) onLoad();
    } catch (cause) {
      if (!signal.aborted) error = messageOf(cause);
    }
  }

  $effect(() => {
    const node = region;
    if (!node) return;
    const path = endpoint;
    const controller = new AbortController();
    lifetime = controller;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(item => item.isIntersecting)) return;
      observer.disconnect();
      void load(path, controller.signal);
    }, { rootMargin: '250px' });
    observer.observe(node);
    return () => { observer.disconnect(); controller.abort(); };
  });
</script>

<div bind:this={region}>
  {#if tables}
    {#each tables as table, index (index)}<DataTable {table} />{/each}
  {:else if error}
    <p role="alert">{error}</p>
    <button type="button" class="ac-text-button" onclick={() => void load(endpoint, lifetime.signal)}>{$t(chatText.retry)}</button>
  {:else}
    <span class="table-loading" role="status">{$t(chatText.loadingTable)}</span>
  {/if}
</div>

<style>
  .table-loading { color: var(--agent-text-muted); font-size: .85rem; }
</style>
