<script lang="ts">
  import { onMount } from 'svelte';

  interface Memory {
    id: string;
    scope: string;
    enabled: boolean;
    sourceRef: string;
    content: string;
  }

  let { memories }: { memories: string } = $props();
  let items = $state.raw<Memory[]>([]);
  let status = $state('Loading…');
  let busy = $state(false);

  async function request(path: string, method: 'GET' | 'POST' | 'DELETE') {
    const response = await fetch(path, { method, credentials: 'same-origin' });
    if (!response.ok) throw new Error(`Request failed (${response.status}).`);
    return response;
  }

  async function update(action?: () => Promise<Response>) {
    if (busy) return;
    busy = true;
    status = action ? 'Saving…' : 'Loading…';
    try {
      if (action) await action();
      const response = await request(memories, 'GET');
      const result: { items: Memory[] } = await response.json();
      items = result.items;
      status = items.length ? `${items.length} ${items.length === 1 ? 'memory' : 'memories'}` : 'No memories yet.';
    } catch (error) {
      status = error instanceof Error ? error.message : 'Memory is unavailable.';
    } finally {
      busy = false;
    }
  }

  function remove(path: string) {
    if (window.confirm('Delete this memory?')) void update(() => request(path, 'DELETE'));
  }

  onMount(() => { void update(); });
</script>

<section class="memory-manager agent-theme">
  <header>
    <h1>Memory</h1>
    <button type="button" disabled={busy} onclick={() => update()}>Refresh</button>
  </header>
  <p role="status">{status}</p>
  <ul>
    {#each items as item (item.id)}
      {@const path = `${memories}/${encodeURIComponent(item.id)}`}
      <li>
        <div class="memory-meta">
          <span>{item.scope}</span>
          <span>{item.enabled ? 'Enabled' : 'Disabled'}</span>
          <code>{item.sourceRef}</code>
        </div>
        <p class="memory-content">{item.content}</p>
        <div class="memory-actions">
          <button type="button" disabled={busy || !item.enabled}
            onclick={() => update(() => request(path + '/disable', 'POST'))}>Disable</button>
          <button type="button" disabled={busy} onclick={() => remove(path)}>Delete</button>
        </div>
      </li>
    {/each}
  </ul>
</section>
