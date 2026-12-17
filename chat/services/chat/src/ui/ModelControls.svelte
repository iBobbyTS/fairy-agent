<script lang="ts">
  import { language, t } from './i18n';
  import { chatText } from './locale-text';
  import { Dropdown } from '@ibobbyts/svelte-ui-utils/dropdown';
  import '@ibobbyts/svelte-ui-utils/style.css';
  import Icon from './Icon.svelte';
  import type { ModelCatalog, ModelChoice } from './api';

  let { catalog, choice, onChange, disabled }: {
    catalog: ModelCatalog | null;
    choice: ModelChoice;
    onChange: (choice: ModelChoice) => void;
    disabled: boolean;
  } = $props();

  let open = $state(false);
  let container = $state<HTMLDivElement>();
  let trigger = $state<HTMLButtonElement>();
  let menu = $state<HTMLDivElement>();
  const id = $props.id();
  const model = $derived(catalog?.models.find(item => item.id === choice.model));
  const effort = $derived(model?.efforts.find(item => item.id === (choice.effort || model?.defaultEffort)));
  const effortNames = {
    off: chatText.off, low: chatText.low, medium: chatText.medium, high: chatText.high,
    xhigh: chatText.extraHigh, max: chatText.max, minimal: chatText.minimal,
  };
  const effortLabel = $derived(effort && ($language === 'zh-CN' && Object.hasOwn(effortNames, effort.id)
    ? $t(effortNames[effort.id as keyof typeof effortNames])
    : effort.name));
  const modelOptions = $derived.by(() => {
    const models = catalog?.models ?? [];
    return models.map(item => ({ value: item.id, label: item.provider && models.some(other => other !== item && other.name === item.name)
      ? `${item.name ?? item.id} · ${item.provider}` : item.name ?? item.id }));
  });
  const modelLabel = $derived(modelOptions.find(item => item.value === model?.id)?.label ?? (catalog ? $t(chatText.noModelsAvailable) : $t(chatText.model)));
  const effortOptions = $derived(model?.efforts ?? []);
  const effortIndex = $derived(Math.max(0, effortOptions.findIndex(item => item.id === effort?.id)));
  const lastEffort = $derived(effortOptions.length - 1);

  // The menu of the home page opens downward from its trigger. Where that would leave the visible area, as on a
  // phone held sideways, it opens upward from its trigger; where it fits neither way, it opens as a sheet over the
  // bottom of the chat, which can scroll.
  let placement = $state<'down' | 'up' | 'sheet'>('down');
  let sheetRoom = $state(0);
  let sheetBottom = $state(8);

  $effect(() => {
    const element = open ? menu : undefined;
    if (!element) {
      placement = 'down';
      sheetRoom = 0;
      return;
    }
    const place = () => {
      const height = element.scrollHeight;
      // The chat ends where its layout ends: the bottom tabs of the Portal stand below it on a phone.
      const layout = element.closest('.ac-layout')?.getBoundingClientRect();
      const viewport = window.visualViewport;
      const visibleBottom = Math.min(window.innerHeight, viewport ? viewport.offsetTop + viewport.height : Infinity,
        layout?.height ? layout.bottom : Infinity);
      const visibleTop = Math.max(0, layout?.top ?? 0, viewport ? viewport.offsetTop : 0);
      const anchor = trigger?.getBoundingClientRect() ?? element.getBoundingClientRect();
      const clear = 8;
      placement = height + clear <= visibleBottom - anchor.bottom ? 'down'
        : height + clear <= anchor.top - visibleTop ? 'up' : 'sheet';
      // A sheet is placed against the bottom of what is visible, above the tabs when there are any.
      sheetRoom = Math.max(0, visibleBottom - visibleTop - 16);
      sheetBottom = Math.max(8, window.innerHeight - visibleBottom);
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  });

  function closeOutside(event: PointerEvent) {
    if (open && event.target instanceof Node && !container?.contains(event.target)) open = false;
  }

  function closeOnEscape(event: KeyboardEvent) {
    if (open && event.key === 'Escape' && event.target instanceof Node && container?.contains(event.target)) {
      event.stopPropagation();
      open = false;
      trigger?.focus();
    }
  }
</script>

<svelte:document onpointerdown={closeOutside} />
<svelte:window onkeydown={closeOnEscape} />

<div class="ac-model-control" bind:this={container} onfocusout={event => {
  if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) open = false;
}}>
  <button bind:this={trigger} type="button" class="ac-model-trigger" aria-label={$t(chatText.modelAndThinkingDepth)}
    aria-expanded={open} disabled={disabled || !catalog?.models.length} onclick={() => open = !open}>
    <Icon name="tuning" />
    <span>{modelLabel}{#if effort}<small>{effortLabel}</small>{/if}</span>
    <Icon name="down" />
  </button>
  {#if open}
    <div bind:this={menu} class="ac-options" data-place={placement} style:--ac-sheet-room={sheetRoom ? sheetRoom + 'px' : undefined}
      style:--ac-sheet-bottom={sheetRoom ? sheetBottom + 'px' : undefined}
      role="group" aria-label={$t(chatText.modelAndThinkingDepthSettings)}>
      <div class="ac-option">
        <label for={id + '-model'}>{$t(chatText.model)}</label>
        <Dropdown id={id + '-model'} ariaLabel={$t(chatText.model)} value={model?.id ?? ''} placeholder={$t(chatText.chooseAModel)}
          options={modelOptions} disabled={disabled || !modelOptions.length} portal
          onChange={value => {
            const selected = catalog?.models.find(item => item.id === value);
            if (selected && selected.id !== model?.id) onChange({ model: selected.id, effort: selected.defaultEffort ?? '' });
          }} />
      </div>
      {#if effort}
        <div class="ac-option ac-effort">
          <label for={id + '-effort'}>{$t(chatText.thinkingDepth)}</label>
          <output for={id + '-effort'}>{effortLabel}</output>
          <div class="ac-effort-slider" style:--ac-effort={(lastEffort ? effortIndex / lastEffort * 100 : 0) + '%'}>
            <div class="ac-effort-track" aria-hidden="true">
              {#if lastEffort}
                {#each effortOptions as option (option.id)}<span></span>{/each}
              {/if}
            </div>
            <input id={id + '-effort'} type="range" min="0" max={lastEffort} step="1" value={effortIndex}
              aria-valuetext={effortLabel} disabled={disabled || !lastEffort}
              oninput={event => onChange({ ...choice, effort: effortOptions[event.currentTarget.valueAsNumber].id })} />
          </div>
        </div>
      {/if}
    </div>
  {/if}
</div>
