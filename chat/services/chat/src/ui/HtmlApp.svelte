<script lang="ts">
  import { onDestroy } from 'svelte';
  import { appLimit, sandboxOrigin } from '../host/html-app.mts';
  import { t } from './i18n';
  import { chatText } from './locale-text';

  let { source, apiBase }: { source: string; apiBase: string } = $props();
  let phase = $state<'idle' | 'starting' | 'running' | 'failed' | 'disabled' | 'expired'>('idle');
  const oversized = $derived(new TextEncoder().encode(source).length > appLimit);
  const active = $derived(phase === 'starting' || phase === 'running');
  let slot: HTMLDivElement;
  let session: AbortController | undefined;

  function stop(next: 'idle' | 'failed' | 'disabled' | 'expired' = 'idle') {
    session?.abort();
    session = undefined;
    phase = next;
  }

  async function start(event: MouseEvent) {
    if (!event.isTrusted || oversized || document.hidden) return;
    stop();
    phase = 'starting';
    const current = session = new AbortController();
    const { signal } = current;
    let port: MessagePort | undefined;
    let deadline = setTimeout(() => stop('failed'), 12000);
    signal.addEventListener('abort', () => {
      clearTimeout(deadline);
      port?.close();
      slot.replaceChildren();
    }, { once: true });
    try {
      const res = await fetch(apiBase + '/html-sandbox', { signal, redirect: 'error', cache: 'no-store' });
      if (!res.ok) throw new Error('Configuration unavailable');
      const origin = sandboxOrigin((await res.json()).origin, location.origin);
      if (signal.aborted) return;
      if (!origin) return stop('disabled');
      const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
      const frame = document.createElement('iframe');
      frame.title = 'Fairy HTML sandbox';
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('credentialless', '');
      frame.referrerPolicy = 'no-referrer';
      // The boot frame is opaque. Accept only its one-time handshake, never app commands.
      function ready(message: MessageEvent) {
        if (message.source !== frame.contentWindow || message.origin !== 'null' || message.ports.length !== 1 ||
            message.data?.type !== 'fairy-app-ready' || message.data.token !== token || signal.aborted) return;
        window.removeEventListener('message', ready);
        port = message.ports[0];
        port.onmessage = ({ data }) => {
          if (signal.aborted || data !== 'mounted') return;
          port?.close();
          clearTimeout(deadline);
          phase = 'running';
          deadline = setTimeout(() => stop('expired'), 300000);
        };
        port.postMessage(source);
      }
      window.addEventListener('message', ready, { signal });
      frame.src = origin + '/v1/#' + token;
      slot.replaceChildren(frame);
    } catch {
      if (!signal.aborted) stop('failed');
    }
  }

  onDestroy(() => session?.abort());
</script>

<svelte:window onpagehide={() => stop()} />
<svelte:document onvisibilitychange={() => { if (document.hidden && active) stop(); }} />

<div class="ac-html-app">
  <div class="toolbar">
    <strong>{$t(chatText.isolatedApp)}</strong>
    {#if active}
      {#if phase === 'running'}<button type="button" data-app-restart onclick={start}>{$t(chatText.restartApp)}</button>{/if}
      <button type="button" data-app-stop onclick={() => stop()}>{$t(chatText.stop)}</button>
    {:else}
      <button type="button" data-app-run disabled={oversized} onclick={start}>{$t(chatText.runApp)}</button>
    {/if}
  </div>
  <div class="status" role="status">
    {#if oversized}{$t(chatText.appTooLarge)}{:else if phase === 'starting'}{$t(chatText.loading)}
    {:else if phase === 'failed'}{$t(chatText.appFailed)}{:else if phase === 'disabled'}{$t(chatText.appDisabled)}
    {:else if phase === 'expired'}{$t(chatText.appExpired)}{:else}{$t(chatText.appWarning)}{/if}
  </div>
  <div bind:this={slot} hidden={!active} class="slot"></div>
  <details><summary>{$t(chatText.appSource)}</summary><pre><code>{source}</code></pre></details>
</div>

<style>
  .ac-html-app { border: 1px solid var(--agent-border); border-radius: 14px; overflow: hidden; margin: 12px 0; min-width: 0; }
  .toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 12px 14px 4px; }
  strong { margin-right: auto; font-size: 15px; }
  button { cursor: pointer; color: inherit; font: inherit; font-size: 14px; padding: 6px 13px; border: 1px solid var(--agent-border); border-radius: 9px; background: var(--agent-raised); }
  button[data-app-run] { color: var(--agent-page); background: var(--agent-text); }
  button:disabled { opacity: .5; cursor: default; }
  .status, summary { padding: 8px 14px; font-size: 13px; line-height: 1.5; color: var(--agent-text-muted); }
  .slot :global(iframe) { display: block; border: 0; width: 100%; height: clamp(300px, 60vh, 620px); background: white; }
  summary { cursor: pointer; }
  pre { margin: 0; padding: 14px; max-height: 300px; overflow: auto; white-space: pre; }
</style>
