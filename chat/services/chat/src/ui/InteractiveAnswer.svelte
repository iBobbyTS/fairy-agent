<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import { reconcileRead, registerWidget, type Values } from './widget-state';
  import { request } from './api';
  import { loadOpenUi } from './openui';

  let { apiBase, program, streaming = false, storageKey, statePath, onFollowup }: {
    apiBase: string;
    program: string;
    streaming?: boolean;
    storageKey?: string;
    statePath?: string;
    onFollowup: (message: string, values?: Record<string, unknown>) => void;
  } = $props();

  type Runtime = typeof import('../openui/renderer');
  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

  let target: HTMLDivElement;
  let renderer = $state.raw<ReturnType<Runtime['mountOpenUi']>>();
  let failed = $state(false);
  let dark = $state(false);
  let pending: Values | undefined;
  let write = Promise.resolve();
  let latest: Values | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saveFailed = $state(false);
  // The saved state of this answer is kept by the server. Until it has been read, nothing is sent, and a change
  // the user makes meanwhile is held: the older copy of this browser must not replace what another device saved.
  let synced = false;
  let held: Values | undefined;
  let unread = $state(false);
  // The saved state changed elsewhere while a change was held. The user chooses which one to keep.
  let conflict = $state(false);
  let saved: Values | undefined;
  // The copy this browser kept, which is shown and moved over while the server has none.
  let copy: Values | undefined;
  let runtime: Runtime | undefined;
  let mount = (_values?: Values) => {};
  let reload = async (): Promise<'unread' | 'conflict' | 'synced'> => 'unread';

  // A state the server has none of is created from the copy of this browser. A record that another device saved
  // in the meantime is returned as it is, instead of being replaced.
  async function send(path: string, values: Values): Promise<Values> {
    const response = await fetch(path, { method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(synced ? { values } : { values, createOnly: true }) });
    if (!response.ok) throw new Error($t(chatText.couldNotSaveInteraction));
    return response.json();
  }

  function save(path: string) {
    clearTimeout(timer);
    const values = pending;
    if (!values) return write;
    pending = undefined;
    write = write.then(async () => {
      try {
        const kept = await send(path, values);
        synced = true;
        if (!same(kept, values)) {
          // Another device saved this answer first. It stays, and it is what is shown.
          latest = kept;
          mount(kept);
        }
        saveFailed = false;
        // A change made while this was written follows it.
        if (held) {
          pending = held;
          held = undefined;
          void save(path);
        }
      } catch {
        // A newer change is waiting for a write of its own. A held change has none until the state is read.
        if (latest === values || held) {
          pending = values;
          saveFailed = true;
        }
      }
    });
    return write;
  }

  function restore(key: string | undefined): Values | undefined {
    if (!key) return;
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) return stored as Values;
    } catch {
      // Storage can be unavailable.
    }
  }

  // Reads the saved state again and settles what is shown and what is sent on it.
  const settle = async (path: string): Promise<'unread' | 'conflict' | 'synced'> => {
    let read: 'unread' | Values | null;
    try { read = await request<Values | null>(path); } catch { read = 'unread'; }
    const plan = reconcileRead(read, held, pending ?? copy);
    if (plan.kind === 'unread') {
      unread = true;
      return 'unread';
    }
    unread = false;
    conflict = false;
    if (plan.kind === 'show') {
      synced = true;
      held = undefined;
      mount(plan.values);
    } else if (plan.kind === 'create') {
      // Nothing is stored: the copy of this browser, with the change that was held, moves over.
      pending = plan.values;
      held = undefined;
      void save(path);
    } else {
      conflict = true;
      saved = plan.saved;
      return 'conflict';
    }
    return 'synced';
  };

  function useSaved(path: string) {
    if (!saved) return;
    held = undefined;
    pending = undefined;
    conflict = false;
    latest = saved;
    mount(saved);
  }

  function keepMine(path: string) {
    if (!held) return;
    conflict = false;
    synced = true;
    pending = held;
    held = undefined;
    void save(path);
  }

  $effect(() => {
    const element = target;
    const key = storageKey;
    const base = apiBase;
    const path = statePath;
    let disposed = false;
    const unregister = path && registerWidget(path, async () => {
      if (unread) {
        if (await settle(path) === 'conflict') throw new Error($t(chatText.chooseSavedState));
      }
      await save(path);
      if (conflict) throw new Error($t(chatText.chooseSavedState));
      if (saveFailed || !synced && held || unread && held) throw new Error($t(chatText.saveInteractiveBeforeFork));
    });
    reload = () => settle(path ?? '');
    const flush = () => { if (path) void save(path); };
    if (path) window.addEventListener('pagehide', flush);
    // The saved state is read again when the connection returns.
    const online = () => { if (unread && path) void settle(path); };
    window.addEventListener('online', online);
    let theme: MediaQueryList | undefined;
    const updateTheme = () => { dark = getComputedStyle(element.parentElement ?? element).colorScheme === 'dark'; };
    updateTheme();
    theme = matchMedia('(prefers-color-scheme: dark)');
    theme.addEventListener('change', updateTheme);
    copy = restore(key);
    const local = copy;
    const changed = (values: Values) => {
      if (!storageKey) return;
      try {
        const json = JSON.stringify(values);
        if (new TextEncoder().encode(json).length > 16000) return;
        values = JSON.parse(json);
        latest = values;
        localStorage.setItem(storageKey, json);
      } catch {
        // The server can still save when browser storage is unavailable.
      }
      if (!path) return;
      if (synced || pending) {
        pending = values;
        clearTimeout(timer);
        timer = setTimeout(() => { void save(path); }, 200);
      } else {
        // The saved state is not known yet: the change waits until it is read.
        held = values;
      }
    };
    mount = values => {
      renderer?.destroy();
      renderer = runtime?.mountOpenUi(element, base, values, changed, (message, values) => onFollowup(message, values));
    };
    const stored = path ? request<Values | null>(path).catch(() => 'unread' as const) : Promise.resolve(null);
    void Promise.all([loadOpenUi(base), stored]).then(([module, outcome]) => {
      if (disposed) return;
      runtime = module;
      const plan = reconcileRead(outcome, undefined, local);
      if (plan.kind === 'unread') {
        // The saved state could not be read. That is not the same as none: the copy of this browser is shown
        // and nothing is sent until the state can be read.
        unread = true;
        mount(local);
        return;
      }
      if (plan.kind === 'create') {
        latest = pending = plan.values;
        mount(plan.values);
        void save(path!);
      } else {
        // A conflict needs a change that was held, which the first read does not have: what is stored is shown.
        mount(plan.kind === 'show' ? plan.values : local);
        synced = true;
      }
    }).catch(() => { if (!disposed) failed = true; });
    return () => {
      disposed = true;
      flush();
      if (unregister) unregister();
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('online', online);
      theme?.removeEventListener('change', updateTheme);
      renderer?.destroy();
      renderer = undefined;
    };
  });

  $effect(() => renderer?.render({ program, streaming, dark }));
</script>
<div class="ac-openui agent-theme" data-streaming={streaming} data-openui-theme={dark ? 'dark' : 'light'} bind:this={target}></div>
{#if failed}<p role="status">{$t(chatText.interactiveAnswerCouldNotLoad)}</p>{/if}

{#if statePath && unread}
  <p role="status">{$t(chatText.savedStateUnread)}</p>
  <button type="button" class="ac-subtle" onclick={() => void reload()}>{$t(chatText.retry)}</button>
{:else if statePath && conflict}
  <p role="status">{$t(chatText.savedStateChanged)}</p>
  <button type="button" class="ac-subtle" onclick={() => useSaved(statePath!)}>{$t(chatText.useSavedState)}</button>
  <button type="button" class="ac-subtle" onclick={() => keepMine(statePath!)}>{$t(chatText.keepMyChanges)}</button>
{/if}
{#if saveFailed && statePath}<button type="button" class="ac-subtle" onclick={() => { if (statePath) void save(statePath); }}>{$t(chatText.retrySavingInteraction)}</button>{/if}
