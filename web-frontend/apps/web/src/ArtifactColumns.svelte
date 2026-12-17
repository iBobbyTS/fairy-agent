<script lang="ts">
  import type {Snippet} from 'svelte';
  import Icon from './Icon.svelte';
  import {language, translate} from './i18n/index.ts';
  import {artifactText} from './i18n/artifacts.ts';

  // An artifact is a content column with a tools column beside it, and the content column holds the artifact alone:
  // no title and no button stand above it. Where both columns do not fit, as on a phone or in the narrow panel beside
  // a conversation, the tools open as a sheet over the content.
  let {open = false, onOpenChange = () => {}, sheet = false, onSheetChange = () => {}, onLayout = () => {}, label, content, tools}: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    // Whether the sheet is open. The panel owns it, as it owns the button that opens the tools.
    sheet?: boolean;
    onSheetChange?: (open: boolean) => void;
    // Whether the columns fit beside each other, once the column is on the page and its width is known.
    onLayout?: (compact: boolean) => void;
    label: string;
    content: Snippet;
    tools: Snippet<[{compact: boolean; close: () => void}]>;
  } = $props();

  // The tools column is 15 rem and the gap 14 px. Below this width the content would be narrower than on a phone.
  const bothColumns = 620;
  const id = $props.id();
  let width = $state(0);
  let dialog = $state<HTMLDialogElement>();
  let compact = $derived(width < bothColumns);
  let t = $derived((key: keyof typeof artifactText) => translate($language, artifactText[key]));

  // A column that is not on the page has no width and says nothing: what it said last stands.
  $effect(() => {
    if (width) onLayout(compact);
  });

  $effect(() => {
    const element = dialog;
    if (!element) return;
    if (compact && sheet && !element.open) element.showModal();
    else if ((!compact || !sheet) && element.open) element.close();
  });
</script>

<div class="artifact-columns" class:beside={!compact && open} bind:clientWidth={width}>
  <div class="artifact-content">{@render content()}</div>
  {#if !compact && open}
    <div class="artifact-divider" aria-hidden="true"></div>
    <aside class="artifact-tools" id={id + '-column'} aria-label={label}>
      <div class="tools-head">
        <button type="button" class="tools-close" aria-label={t('hideTools')} title={t('hideTools')}
          onclick={() => onOpenChange(false)}><Icon name="close" /></button>
      </div>
      <div class="tools-body">{@render tools({compact: false, close: () => onOpenChange(false)})}</div>
    </aside>
  {/if}
</div>

<dialog class="artifact-tools-sheet" id={id + '-sheet'} bind:this={dialog} aria-label={label}
  onclose={() => onSheetChange(false)}>
  <div class="tools-head">
    <button type="button" class="tools-close" aria-label={t('close')} title={t('close')} onclick={() => dialog?.close()}>
      <Icon name="close" />
    </button>
  </div>
  <div class="tools-body">{@render tools({compact: true, close: () => dialog?.close()})}</div>
</dialog>

<style>
  /* The columns fill the height of the pane, so a short artifact still reaches the bottom of the page. */
  .artifact-columns{display:grid;grid-template-columns:minmax(0,1fr);min-width:0;min-height:100%}
  /* A hairline divider stands between the content and its tools, so the column needs no card of its own. */
  .artifact-columns.beside{grid-template-columns:minmax(0,1fr) 1px 16rem;gap:14px}
  .artifact-content{min-width:0}
  .artifact-divider{background:var(--agent-border-soft)}
  .artifact-tools{position:sticky;top:0;align-self:start;min-width:0}
  .tools-head{display:flex;align-items:center;justify-content:flex-end;gap:6px;min-height:30px;padding:0 2px 2px}
  .tools-close{
    display:grid;place-items:center;flex:none;width:28px;height:28px;padding:0;border:0;border-radius:8px;
    background:transparent;color:var(--agent-text-muted);cursor:pointer;
  }
  .tools-close:hover{background:var(--agent-hover);color:var(--agent-text)}
  .tools-close :global(svg){width:16px;height:16px}
  .tools-body{display:grid;gap:2px;min-width:0}
  .artifact-tools-sheet[open]{
    position:fixed;inset:var(--vv-top,0px) 0 auto auto;margin:0;padding:14px 14px calc(14px + env(safe-area-inset-bottom));
    width:min(88vw,20rem);height:var(--vvh,100dvh);max-width:none;max-height:none;border:0;
    background:var(--agent-page);color:var(--agent-text);overflow:auto;overscroll-behavior:contain;
  }
  .artifact-tools-sheet::backdrop{background:color-mix(in srgb,var(--agent-scrim) 52%,transparent)}
  @media(max-width:700px){
    .tools-close{width:40px;height:40px}
  }
</style>
