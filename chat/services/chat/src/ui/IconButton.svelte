<script lang="ts">
  import Icon from './Icon.svelte';
  import type { IconName } from './icons';

  let { icon, label, type = 'button', class: className = '', disabled, onclick }: {
    icon: IconName;
    label: string;
    type?: 'button' | 'submit';
    class?: string;
    disabled?: boolean;
    onclick?: () => void | Promise<void>;
  } = $props();
</script>

<button {type} class="ac-icon {className}" aria-label={label} title={label} data-icon={icon} {disabled} {onclick}>
  <Icon name={icon} />
</button>
