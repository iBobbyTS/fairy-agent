import { on } from 'svelte/events';
import { currentText, t } from './i18n';
import { iconPaths } from './icons';
import { chatText } from './locale-text';
import { copyTableRows, downloadTableRows, type TableCell } from './table-export';

export function appendTableControls(wrapper: HTMLElement) {
  const bar = document.createElement('div');
  bar.className = 'ac-table-export-bar';
  for (const action of ['copy', 'download'] as const) {
    const label = currentText(action === 'copy' ? chatText.copyTable : chatText.downloadTable);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ac-icon';
    button.dataset.tableAction = action;
    button.title = label;
    button.setAttribute('aria-label', label);
    if (action === 'download') button.setAttribute('aria-expanded', 'false');
    button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
      iconPaths[action] + '"/>' + (action === 'copy' ? '<path class="ac-table-copied" d="' + iconPaths.check + '"/>' : '') + '</svg>';
    bar.append(button);
  }
  const menu = document.createElement('div');
  menu.className = 'ac-table-formats';
  menu.setAttribute('popover', 'auto');
  menu.setAttribute('role', 'group');
  menu.setAttribute('aria-label', currentText(chatText.downloadFormat));
  for (const [format, label] of [['xlsx', 'Excel'], ['csv', 'CSV']]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.tableFormat = format;
    button.textContent = label;
    menu.append(button);
  }
  const status = document.createElement('span');
  status.className = 'ac-sr-only';
  status.setAttribute('role', 'status');
  wrapper.append(bar, menu, status);
}

type TableExport = { rows: () => TableCell[][]; filename?: () => string | undefined };

export function tableActions(node: HTMLElement, data?: TableExport) {
  if (data) appendTableControls(node);
  const unsubscribe = t.subscribe(translate => {
    for (const button of node.querySelectorAll<HTMLButtonElement>('button[data-table-action]')) {
      const label = translate(button.dataset.tableAction === 'copy' ? chatText.copyTable : chatText.downloadTable);
      button.title = label;
      button.setAttribute('aria-label', label);
    }
    for (const menu of node.querySelectorAll('.ac-table-formats')) menu.setAttribute('aria-label', translate(chatText.downloadFormat));
  });
  const click = on(node, 'click', async event => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>('button[data-table-action], button[data-table-format]');
    const wrapper = button?.closest('.ac-table-export');
    const table = wrapper?.querySelector('table');
    const menu = wrapper?.querySelector<HTMLElement>('.ac-table-formats');
    const status = wrapper?.querySelector<HTMLElement>('[role="status"]');
    if (!button || !table || !menu || !status) return;
    const { tableAction, tableFormat } = button.dataset;
    const rows = () => data?.rows() ?? Array.from(table.rows, row => Array.from(row.cells, cell => cell.innerText));
    if (tableAction === 'copy') {
      status.textContent = '';
      try {
        await copyTableRows(rows());
        status.textContent = currentText(chatText.tableCopied);
        button.dataset.copied = 'true';
        setTimeout(() => { delete button.dataset.copied; }, 1200);
      } catch {
        status.textContent = currentText(chatText.couldNotCopyTheTable);
      }
    } else if (tableAction === 'download') {
      if (menu.matches(':popover-open')) {
        menu.hidePopover();
        return;
      }
      menu.showPopover();
      const anchor = button.getBoundingClientRect();
      const { width, height } = menu.getBoundingClientRect();
      menu.style.left = Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8)) + 'px';
      menu.style.top = Math.max(8, anchor.bottom + height + 4 <= window.innerHeight
        ? anchor.bottom + 4 : anchor.top - height - 4) + 'px';
      menu.querySelector('button')?.focus({ preventScroll: true });
    } else if (tableFormat === 'csv' || tableFormat === 'xlsx') {
      downloadTableRows(rows(), tableFormat, data?.filename?.(), !data);
      menu.hidePopover();
      wrapper?.querySelector<HTMLButtonElement>('button[data-table-action="download"]')?.focus({ preventScroll: true });
    }
  });
  const toggle = on(node, 'beforetoggle', event => {
    if (!(event instanceof ToggleEvent && event.target instanceof HTMLElement)) return;
    event.target.closest('.ac-table-export')?.querySelector('button[data-table-action="download"]')
      ?.setAttribute('aria-expanded', String(event.newState === 'open'));
  }, { capture: true });
  return { destroy() { click(); toggle(); unsubscribe(); } };
}
