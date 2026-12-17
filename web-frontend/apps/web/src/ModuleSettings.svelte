<script lang="ts">
  import {onMount} from 'svelte';
  import {language, translate, type Language} from './i18n/index.ts';
  import {settingsText} from './i18n/settings.ts';
  let {module, endpoint, mountExport, title}: {module: string; endpoint: string; mountExport: string; title: string} = $props();
  let root: HTMLDivElement;
  let status = $state<'loading' | 'ready' | 'failed' | 'incompatible'>('loading');
  let setLanguage = $state<((locale: Language) => void)>();

  $effect(() => {
    setLanguage?.($language);
  });

  onMount(() => {
    let cancelled = false;
    let unmount: (() => void) | undefined;
    void (async () => {
      try {
        const app: Record<string, unknown> = await import(/* @vite-ignore */ module);
        if (cancelled) return;
        const mount = app[mountExport];
        if (typeof mount !== 'function') {
          status = 'incompatible';
          return;
        }
        const cleanup = await mount(root, endpoint, {locale: $language});
        if (typeof cleanup === 'function') unmount = cleanup;
        if (cancelled) unmount?.();
        else {
          if (typeof app.setLanguage === 'function') setLanguage = app.setLanguage as (locale: Language) => void;
          status = 'ready';
        }
      } catch {
        if (!cancelled) {
          root.replaceChildren();
          status = 'failed';
        }
      }
    })();
    return () => {
      cancelled = true;
      unmount?.();
    };
  });
</script>

<div bind:this={root}></div>
{#if status === 'loading'}
  <p role="status">{translate($language, settingsText.moduleLoading)}</p>
{:else if status === 'incompatible'}
  <p role="status">{translate($language, settingsText.moduleIncompatible, {title})}</p>
{:else if status === 'failed'}
  <p role="alert">{translate($language, settingsText.moduleFailed, {title})}</p>
{/if}
