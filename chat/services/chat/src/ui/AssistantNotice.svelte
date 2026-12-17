<script lang="ts">
  type Action = { label: string; run: () => void };
  let { text, action, actions, disabled = false, alert = false }: {
    text: string;
    action?: Action;
    actions?: Action[];
    disabled?: boolean;
    alert?: boolean;
  } = $props();
  const visibleActions = $derived(actions ?? (action ? [action] : []));
</script>

<div class="ac-assistant-notice">
  <p role={alert ? 'alert' : 'status'}>{text}</p>
  {#each visibleActions as item (item.label)}
    <button type="button" class="ac-text-button" {disabled} onclick={item.run}>{item.label}</button>
  {/each}
</div>
