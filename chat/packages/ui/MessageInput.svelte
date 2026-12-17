<script lang="ts">
  import type { HTMLTextareaAttributes } from 'svelte/elements';
  let { value = $bindable(''), element = $bindable(), onkeydown, onSend, ...attributes }: Omit<HTMLTextareaAttributes, 'value'> & {
    value?: string; element?: HTMLTextAreaElement; onSend: () => void;
  } = $props();

  function fit(input: HTMLTextAreaElement) {
    input.style.height = '0px';
    input.style.height = input.scrollHeight + 'px';
  }

  const nativeSizing = typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content');

  $effect(() => {
    value;
    if (element && !nativeSizing) fit(element);
  });

  $effect(() => {
    const input = element;
    if (!input || nativeSizing) return;
    let width = -1;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      if (width > 0) fit(input);
    });
    observer.observe(input);
    return () => observer.disconnect();
  });
</script>

<textarea {...attributes} bind:this={element} bind:value rows="1" maxlength="8000"
  onkeydown={event => {
    onkeydown?.(event);
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.shiftKey
      || event.key !== 'Enter' || element?.readOnly || element?.disabled) return;
    event.preventDefault();
    onSend();
  }}></textarea>
