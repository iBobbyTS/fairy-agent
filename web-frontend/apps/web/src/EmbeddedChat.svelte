<script lang="ts">
  import {onDestroy} from 'svelte';
  import type {ArtifactEdit} from './artifact-api.ts';
  import {language, translate, type Language} from './i18n/index.ts';
  import {chatMountText} from './i18n/chat.ts';
  import type {ChatMount, ChatNavigation} from './types.ts';

  interface ChatModule {
    mount(root: HTMLElement, options: {
      apiBase: string;
      startInList: boolean;
      syncLocation: boolean;
      locale?: Language;
      desktopQuery: MediaQueryList;
      onPortalNavigation: (state: ChatNavigation) => void;
    }): void | (() => void) | Promise<void | (() => void)>;
    setLanguage?: (locale: Language) => void;
    setArtifactPanel?: (open: boolean) => void;
  }

  let {active, chat, desktopQuery, onNavigation}: {
    active: boolean; chat?: ChatMount; desktopQuery?: MediaQueryList; onNavigation: (state: ChatNavigation) => void;
  } = $props();
  let root: HTMLDivElement;
  let status = $state<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  let unmount: void | (() => void);
  let mountedModule = $state<ChatModule>();
  let destroyed = false;
  let pendingEdit: ArtifactEdit | undefined;
  let pendingPanel: boolean | undefined;

  async function load(config: ChatMount, target: HTMLDivElement, query: MediaQueryList) {
    status = 'loading';
    try {
      const app: ChatModule = await import(/* @vite-ignore */ config.module);
      if (destroyed) return;
      status = 'ready';
      unmount = await app.mount(target, {apiBase: config.apiBase, startInList: true, syncLocation: true, desktopQuery: query, onPortalNavigation: onNavigation, locale: $language});
      if (destroyed) unmount?.();
      else {
        mountedModule = app;
        if (pendingPanel !== undefined) {
          setArtifactPanel(pendingPanel);
          pendingPanel = undefined;
        }
        if (pendingEdit) {
          editArtifact(pendingEdit);
          pendingEdit = undefined;
        }
      }
    } catch {
      target.replaceChildren();
      status = 'failed';
    }
  }

  $effect(() => {
    if (active && chat && desktopQuery && status === 'idle') void load(chat, root, desktopQuery);
  });

  $effect(() => {
    mountedModule?.setLanguage?.($language);
  });

  export function dispatch(action: 'show-list' | 'header-left' | 'toggle-history' | 'new-chat' | 'manage-project') {
    root.dispatchEvent(new Event('agent-chat:' + action));
  }

  export function setArtifactPanel(open: boolean) {
    if (!mountedModule) pendingPanel = open;
    else mountedModule.setArtifactPanel?.(open);
  }

  export function editArtifact(edit: ArtifactEdit) {
    if (!mountedModule) pendingEdit = edit;
    else document.dispatchEvent(new CustomEvent('fairy:edit-artifact', {detail:edit}));
  }

  onDestroy(() => {
    destroyed = true;
    unmount?.();
  });
</script>

<div class="mount-root" data-mount="chat" bind:this={root} hidden={status !== 'ready'}></div>
<div class="empty" data-mount-status hidden={status === 'ready'}>
  <p role="status">
    {translate($language, chatMountText[status === 'loading' ? 'loading' : status === 'failed' ? 'failed' : 'unconfigured'])}
  </p>
</div>
