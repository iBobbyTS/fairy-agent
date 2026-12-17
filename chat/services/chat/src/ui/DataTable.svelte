<script lang="ts">
  import { language, t } from './i18n';
  import { chatText } from './locale-text';
  import type { DisplayTable } from '../host/display-table.mjs';
  import Icon from './Icon.svelte';
  import { tableActions } from './table-controls';
  import type { TableCell } from './table-export';

  let { table }: { table: DisplayTable } = $props();
  let sort = $state<{ column: number; ascending: boolean }>();
  const collator = $derived(new Intl.Collator($language, { numeric: true, sensitivity: 'base' }));

  function compare(left: TableCell, right: TableCell) {
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    return collator.compare(String(left), String(right));
  }

  const rows = $derived.by(() => {
    if (!sort) return table.rows;
    const { column, ascending } = sort;
    return [...table.rows].sort((left, right) => {
      const a = left[column], b = right[column];
      if (a === null || b === null) return Number(a === null) - Number(b === null);
      return (ascending ? 1 : -1) * compare(a, b);
    });
  });
</script>

<div class="ac-prose ac-table-export ac-data-table"
  use:tableActions={{ rows: () => [table.columns, ...rows], filename: () => table.title }}>
  {#if table.title}<div class="data-title">{table.title}</div>{/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scroll region needs keyboard focus.) -->
  <div class="ac-table-scroll data-scroll" role="region" aria-label={table.title || $t(chatText.pythonDataTable)} tabindex="0">
    <table aria-label={table.title || $t(chatText.pythonDataTable)}>
      <thead>
        <tr>
          {#each table.columns as column, index (index)}
            <th scope="col" aria-sort={sort?.column === index ? sort.ascending ? 'ascending' : 'descending' : undefined}>
              <button type="button" title={$t(chatText.sortByColumn, { column })}
                onclick={() => { sort = { column: index, ascending: sort?.column === index ? !sort.ascending : true }; }}>
                {column}
                {#if sort?.column === index}<span class:ascending={sort.ascending}><Icon name="down" /></span>{/if}
              </button>
            </th>
          {/each}
        </tr>
      </thead>
      <tbody>
        {#each rows as row}
          <tr>{#each row as cell}<td>{cell === null ? '' : String(cell)}</td>{/each}</tr>
        {/each}
      </tbody>
    </table>
  </div>
</div>

<style>
  .data-title { font-weight: 650; padding-block-end: .45rem; }
  .data-scroll { max-height: 24rem; border: 1px solid var(--agent-border); border-radius: .6rem; }
  table { width: 100%; font-variant-numeric: tabular-nums; }
  th { position: sticky; inset-block-start: 0; background: var(--agent-surface); }
  th button { display: inline-flex; align-items: center; gap: .25rem; white-space: nowrap; text-align: start; }
  th button span { display: flex; opacity: .75; }
  .ascending { transform: rotate(180deg); }
  tr:last-child td { border-bottom: 0; }
  td { min-width: 4ch; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
