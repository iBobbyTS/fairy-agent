<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import AssistantNotice from './AssistantNotice.svelte';
  import { acknowledgeDetached, claimWidgetDraft, encodeWidgetState, parseWidgetState, reconcilePreflight, reconcileRead, registerWidget,
    storeWidgetDraft, widgetWrite, type Values } from './widget-state';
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
  let saveFailed = $state(false);
  let unsavable = $state<'size' | 'encoding'>();
  let saveWarning = $state<HTMLDivElement>();
  const unsavedMessage = $derived($t(unsavable === 'size' ? chatText.interactionTooLarge : chatText.couldNotSaveInteraction));
  let unread = $state(false);
  let conflict = $state(false);
  let retryRead = () => {};
  let retrySave = () => {};
  let keepMine = () => {};
  let useSaved = () => {};

  $effect(() => {
    // A tracked oversized snapshot already owns the document guard, even after unmount.
    // Only edits without a document snapshot need a component-local fallback.
    if (!unsavable || (unsavable === 'size' && statePath && storageKey)) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  });

  function restore(key: string | undefined, session = false): Values | undefined {
    if (!key) return;
    try {
      const stored: unknown = JSON.parse((session ? sessionStorage : localStorage).getItem(key) ?? 'null');
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) return stored as Values;
    } catch {
      // Storage can be unavailable.
    }
  }

  $effect(() => {
    const element = target;
    const key = storageKey;
    const base = apiBase;
    const path = statePath;
    const draftKey = path && key ? key + ":draft" : undefined;
    const local = restore(key);
    let token = draftKey ? claimWidgetDraft(draftKey, restore(draftKey, true)) : undefined;
    let draft = token?.values;
    let expected: Values | null | undefined;
    let disposed = false;
    let runtime: Runtime;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let writing: Promise<void> | undefined;
    let reading: Promise<void> | undefined;
    unread = conflict = saveFailed = false;
    unsavable = undefined;

    // Only confirmed copies are shared between tabs. Unsent edits belong to this tab.
    function remember(values: Values) {
      if (!key) return;
      try { localStorage.setItem(key, JSON.stringify(values)); } catch { /* optional cache */ }
    }
    function setDraft(values?: Values, oversized?: { base: Values | null | undefined }) {
      draft = values;
      if (draftKey) token = storeWidgetDraft(draftKey, values ? { values, oversized } : undefined);
    }
    function changed(input: Values) {
      if (!key || disposed) return;
      const encoded = encodeWidgetState(input);
      unsavable = encoded.error;
      clearTimeout(timer);
      if (encoded.error === 'size') {
        setDraft(encoded.values, { base: conflict ? undefined : expected });
        return;
      }
      if (encoded.error) { setDraft(); return; }
      if (!path) { remember(encoded.values); return; }
      setDraft(encoded.values);
      if (!conflict && !unread) timer = setTimeout(retrySave, 200);
    }
    function mount(values?: Values) {
      renderer?.destroy();
      renderer = runtime.mountOpenUi(element, base, values, changed, (message, values) => onFollowup(message, values));
    }

    // Drain one immutable snapshot at a time. A response can acknowledge only its own edit.
    async function drain(url: string) {
      while (draft && expected !== undefined && !conflict && !unread && !unsavable) {
        const values = draft, sent = token;
        try {
          const response = await fetch(url, { method: 'PUT', keepalive: true, signal: AbortSignal.timeout(15000),
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(widgetWrite(expected, values)) });
          if (!response.ok) throw new Error();
          const kept = parseWidgetState(await response.json());
          if (disposed) {
            if (draftKey && sent && same(kept, values)) acknowledgeDetached(draftKey, sent);
            return;
          }
          if (!kept) { unread = true; return; }
          expected = kept;
          remember(kept);
          saveFailed = false;
          if (!same(kept, values)) {
            conflict = true;
            return;
          }
          if (draft === values) setDraft();
        } catch {
          if (disposed || !draft || unsavable) return;
          if (draft === values) saveFailed = true;
          else {
            // Its debounce may have elapsed behind this request. Start a new drain,
            // still conditional on the last confirmation: the failed PUT may have committed.
            clearTimeout(timer);
            timer = setTimeout(retrySave, 200);
          }
          return;
        }
      }
    }
    function save() {
      clearTimeout(timer);
      if (path && !writing) writing = drain(path).finally(() => { writing = undefined; });
      return writing;
    }
    retrySave = () => { void save(); };
    useSaved = () => {
      if (!expected) return;
      conflict = saveFailed = false;
      setDraft();
      mount(expected);
    };
    keepMine = () => {
      conflict = false;
      retrySave();
    };

    const read = async () => {
      if (!path) return null;
      try { return parseWidgetState(await request<unknown>(path, undefined, 'GET', AbortSignal.timeout(15000))); }
      catch { return 'unread' as const; }
    };
    function settle(result: Values | null | 'unread', first = false) {
      if (disposed || unsavable) return;
      if (first && token?.oversized) {
        unsavable = 'size';
        unread = result === 'unread';
        if (result !== 'unread') {
          expected = result;
          conflict = result !== null && !same(result, token.oversized.base);
          if (result) remember(result);
        }
        mount(token.values);
        return;
      }
      const plan = reconcileRead(result, draft, local);
      unread = result === 'unread';
      if (result === 'unread') {
        if (first) mount(draft ?? local);
        return;
      }
      expected = result;
      if (result) remember(result);
      if (plan.kind === 'conflict') {
        conflict = true;
        if (first) mount(draft);
      } else if (plan.kind === 'create') {
        setDraft(plan.values);
        if (first) mount(plan.values);
        retrySave();
      } else if (plan.kind === 'show') {
        setDraft();
        mount(plan.values);
      }
    }
    function reload() {
      return reading ??= read().then(result => settle(result)).finally(() => { reading = undefined; });
    }
    retryRead = () => { void reload(); };
    const online = () => {
      if (unread) retryRead();
      else if (saveFailed) retrySave();
    };
    const unregister = path && registerWidget(path, async () => {
      if (!unsavable && unread) await reload();
      if (!unsavable) await save();
      if (unsavable) { saveWarning?.focus(); return false; }
      if (conflict) throw new Error($t(chatText.chooseSavedState));
      if (disposed || draft || unread || expected === undefined) throw new Error($t(chatText.saveInteractiveBeforeFork));
      // A clean but stale tab must not silently fork a different state.
      const checked = expected;
      let current: Values | null;
      let version: string | null;
      try {
        const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
        version = response.headers.get('X-Widget-Version');
        if (!response.ok || !version) throw new Error();
        current = parseWidgetState(await response.json());
      } catch {
        throw new Error($t(chatText.checkInteractiveBeforeFork));
      }
      const result = reconcilePreflight(checked, expected, current);
      if (disposed || draft || unsavable) throw new Error($t(chatText.saveInteractiveBeforeFork));
      if (result === 'stale') throw new Error($t(chatText.checkInteractiveBeforeFork));
      if (result === 'match') return version;
      expected = current;
      if (result === 'conflict' && checked) {
        setDraft(checked);
        conflict = true;
        throw new Error($t(chatText.chooseSavedState));
      }
      mount(current ?? undefined);
      throw new Error($t(chatText.reviewUpdatedInteraction));
    }, draftKey);
    if (path) window.addEventListener('pagehide', retrySave);
    window.addEventListener('online', online);
    let theme: MediaQueryList | undefined;
    const updateTheme = () => { dark = getComputedStyle(element.parentElement ?? element).colorScheme === 'dark'; };
    updateTheme();
    theme = matchMedia('(prefers-color-scheme: dark)');
    theme.addEventListener('change', updateTheme);
    void Promise.all([loadOpenUi(base), read()]).then(([module, outcome]) => {
      if (disposed) return;
      runtime = module;
      if (path) settle(outcome, true);
      else mount(local);
    }).catch(() => { if (!disposed) failed = true; });
    return () => {
      retrySave();
      disposed = true;
      if (unregister) unregister();
      window.removeEventListener('pagehide', retrySave);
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

{#if unsavable}
  <div bind:this={saveWarning} tabindex="-1"><AssistantNotice text={unsavedMessage} alert /></div>
{:else if statePath && unread}
  <p role="status">{$t(chatText.savedStateUnread)}</p>
  <button type="button" class="ac-subtle" onclick={() => retryRead()}>{$t(chatText.retry)}</button>
{:else if statePath && conflict}
  <p role="status">{$t(chatText.savedStateChanged)}</p>
  <button type="button" class="ac-subtle" onclick={() => useSaved()}>{$t(chatText.useSavedState)}</button>
  <button type="button" class="ac-subtle" onclick={() => keepMine()}>{$t(chatText.keepMyChanges)}</button>
{/if}
{#if saveFailed && statePath && !unsavable && !conflict}
  <AssistantNotice text={$t(chatText.couldNotSaveInteraction)} alert />
  <button type="button" class="ac-subtle" onclick={() => retrySave()}>{$t(chatText.retrySavingInteraction)}</button>
{/if}
