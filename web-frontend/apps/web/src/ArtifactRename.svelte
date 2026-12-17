<script lang="ts">
  import {tick} from 'svelte';
  import Icon from './Icon.svelte';
  import {language, translate} from './i18n/index.ts';
  import {artifactText} from './i18n/artifacts.ts';
  import {fileStem} from './artifact-names.ts';

  // Rename stands in the tools column. In its place it opens a field with the name: Enter or Save keeps what was
  // written there, and Escape or Cancel puts the old name back. A name that was cleared, or left as it was, is not
  // saved.
  let {name, label, fieldLabel, maxlength = 240, disabled = false, keepExtension = false, apply}: {
    // The name as it is now.
    name: () => string;
    // The name ends in an extension that a new name keeps: the field selects the name without it, so that what is
    // typed replaces the name alone.
    keepExtension?: boolean;
    label: string;
    fieldLabel: string;
    maxlength?: number;
    disabled?: boolean;
    // Keeps the name, and answers with what went wrong. Without an answer the field closes.
    apply: (name: string) => Promise<string | undefined>;
  } = $props();
  let open = $state(false);
  let value = $state('');
  let failed = $state('');
  let saving = $state(false);
  let field = $state<HTMLInputElement>();
  let button = $state<HTMLButtonElement>();
  let t = $derived((key: keyof typeof artifactText) => translate($language, artifactText[key]));

  async function show() {
    value = name();
    failed = '';
    open = true;
    await tick();
    field?.focus();
    // What is typed replaces the selection, which leaves an extension that is kept where it stands.
    const stem = keepExtension ? fileStem(value) : '';
    if (stem && stem !== value) field?.setSelectionRange(0, stem.length);
    else field?.select();
  }

  async function close() {
    open = false;
    failed = '';
    await tick();
    button?.focus();
  }

  async function save() {
    if (saving) return;
    const next = value.trim();
    // A name that was cleared, or left as it was, closes the field without a save.
    if (!next || next === name()) {
      await close();
      return;
    }
    saving = true;
    const answer = await apply(next);
    saving = false;
    if (answer === undefined) await close();
    else failed = answer;
  }

  // The field may stand in a sheet that Escape would close. While the field is open, Escape is its own and closes
  // the field alone.
  $effect(() => {
    const dialog = open ? field?.closest('dialog') : undefined;
    if (!dialog) return;
    const keep = (event: Event) => event.preventDefault();
    dialog.addEventListener('cancel', keep);
    return () => dialog.removeEventListener('cancel', keep);
  });
</script>

{#if open}
  <form class="rename" onsubmit={event => { event.preventDefault(); void save(); }}>
    <input bind:this={field} bind:value aria-label={fieldLabel} {maxlength} spellcheck="false" autocomplete="off"
      onkeydown={event => { if (event.key === 'Escape') { event.preventDefault(); void close(); } }} />
    <div class="artifact-actions">
      <button type="button" class="artifact-btn quiet" onclick={() => void close()}>{t('cancel')}</button>
      <button type="submit" class="artifact-btn" disabled={saving}>{t(saving ? 'saving' : 'save')}</button>
    </div>
    {#if failed}<p class="artifact-note failure" role="alert">{failed}</p>{/if}
  </form>
{:else}
  <button type="button" class="tool-row" bind:this={button} onclick={show} {disabled}><Icon name="edit" />{label}</button>
{/if}

<style>
  .rename{display:grid;gap:6px;min-width:0;padding:2px 0 6px}
  .rename input{
    min-width:0;width:100%;margin:0;border:1px solid var(--agent-border);border-radius:9px;padding:7px 10px;
    background:var(--agent-page);color:var(--agent-text);font:inherit;font-size:16px;
  }
  .rename input:focus{outline:2px solid var(--agent-focus);outline-offset:1px}
  .failure{padding:0 2px;font-size:12px;color:var(--agent-text)}
</style>
