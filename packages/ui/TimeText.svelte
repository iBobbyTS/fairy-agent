<script module lang="ts">
  let now = $state(new Date());
  // One minute is enough for the labels' today/year boundaries. Browsers clear this when the page unloads.
  if (typeof window !== 'undefined') setInterval(() => { now = new Date(); }, 60_000);
</script>

<script lang="ts">
  import {timeText, type TimeValue} from './time-format.ts';

  let {value, locale, timeZone, label, class: className = ''}: {
    value: TimeValue; locale: string; timeZone?: string; label?: string; class?: string;
  } = $props();

  const text = $derived(timeText(value, locale, {now, timeZone}));
</script>

{#if text}
  <time class={className} datetime={text.datetime} title={text.title}
    aria-label={label ? label + ': ' + text.title : undefined}>{text.label}</time>
{/if}
