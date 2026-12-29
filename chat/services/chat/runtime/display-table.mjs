export const displayTableFilename = '.fairy-display-tables.jsonl';
export const maxDisplayTableBytes = 256 * 1024;
const maxTables = 4;
const maxRows = 200;
const maxColumns = 32;
const maxCells = 8192;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function boundedString(value, max) {
  return typeof value === 'string' && Buffer.byteLength(value) <= max;
}

function validCell(value) {
  return value === null || typeof value === 'boolean' ||
    (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) ||
    boundedString(value, 2048);
}

export function isDisplayTables(value) {
  if (!Array.isArray(value) || value.length > maxTables) return false;
  let cells = 0;
  for (const table of value) {
    if (!table || typeof table !== 'object' || Array.isArray(table) ||
        Object.keys(table).some(key => key !== 'title' && key !== 'columns' && key !== 'rows') ||
        (table.title !== undefined && !boundedString(table.title, 160)) ||
        !Array.isArray(table.columns) || !table.columns.length || table.columns.length > maxColumns ||
        !table.columns.every(column => boundedString(column, 128)) ||
        !Array.isArray(table.rows) || table.rows.length > maxRows) return false;
    for (const row of table.rows) {
      if (!Array.isArray(row) || row.length !== table.columns.length || !row.every(validCell)) return false;
      cells += row.length;
      if (cells > maxCells) return false;
    }
  }
  return Buffer.byteLength(JSON.stringify(value)) <= maxDisplayTableBytes;
}

export function parseDisplayTableRecords(bytes) {
  if (bytes.length > maxDisplayTableBytes) return;
  try {
    const lines = utf8.decode(bytes).split('\n');
    if (lines.at(-1) === '') lines.pop();
    if (lines.length > maxTables) return;
    const tables = lines.map(line => JSON.parse(line));
    if (isDisplayTables(tables)) return tables;
  } catch {
    return;
  }
}
