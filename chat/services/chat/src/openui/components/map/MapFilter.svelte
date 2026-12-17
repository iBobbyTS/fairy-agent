<script lang="ts">
  import { Dropdown } from '@ibobbyts/svelte-ui-utils/dropdown';
  import '@ibobbyts/svelte-ui-utils/style.css';

  let { onChange }: { onChange: (category: string | null) => void } = $props();
  let value = $state('');
  let options = $state([{ value: '', label: 'All places' }]);

  export function update(categories: string[], category: string | null) {
    value = category ?? '';
    options = [{ value: '', label: 'All places' }, ...categories.map(label => ({ value: label, label }))];
  }
</script>

<Dropdown ariaLabel="Filter places" placeholder="All places" {value} {options} portal placement="down"
  maxWidth="180px" onChange={value => { if (typeof value === 'string') onChange(value || null); }} />
