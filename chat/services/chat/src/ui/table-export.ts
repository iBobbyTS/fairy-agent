import { strToU8, zipSync } from 'fflate';

export type TableCell = string | number | boolean | null;

function spreadsheetText(cell: TableCell) {
  if (typeof cell !== 'string') return cell === null ? '' : String(cell);
  const value = cell;
  // Spreadsheet applications recognize formulas even inside quoted fields.
  const formula = /^[\s\uFEFF]*[=+@\-]/u.test(value) && !/^-?\d+(?:\.\d+)?$/.test(value);
  return formula ? "'" + value : value;
}

export function csvRow(row: TableCell[]) {
  return row.map(value => '"' + spreadsheetText(value).replaceAll('"', '""') + '"').join(',');
}

export function tableCsv(rows: TableCell[][]) {
  return '\uFEFF' + rows.map(csvRow).join('\r\n') + '\r\n';
}

function xmlText(value: string) {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/gu, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\r', '&#13;');
}

function sheetCell(cell: TableCell, inferNumber: boolean) {
  if (cell === null) return '<c/>';
  if (typeof cell === 'number') return '<c><v>' + cell + '</v></c>';
  if (typeof cell === 'boolean') return '<c t="b"><v>' + Number(cell) + '</v></c>';
  const value = cell;
  if (inferNumber && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && value.replace(/[-.]/g, '').length <= 15) {
    return '<c><v>' + value + '</v></c>';
  }
  return '<c t="inlineStr"><is><t xml:space="preserve">' + xmlText(value) + '</t></is></c>';
}

export function tableWorkbook(rows: TableCell[][], inferNumbers = true) {
  const ns = 'http://schemas.openxmlformats.org';
  const sheetRows = rows.map((row, index) =>
    '<row r="' + (index + 1) + '">' + row.map(value => sheetCell(value, inferNumbers && index > 0)).join('') + '</row>').join('');
  return zipSync({
    '[Content_Types].xml': strToU8('<Types xmlns="' + ns + '/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'),
    '_rels/.rels': strToU8('<Relationships xmlns="' + ns + '/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="' + ns + '/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    'xl/workbook.xml': strToU8('<workbook xmlns="' + ns + '/spreadsheetml/2006/main" xmlns:r="' + ns +
      '/officeDocument/2006/relationships"><sheets><sheet name="Table" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships xmlns="' + ns + '/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="' + ns + '/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': strToU8('<worksheet xmlns="' + ns + '/spreadsheetml/2006/main"><sheetData>' +
      sheetRows + '</sheetData></worksheet>'),
  });
}

export function copyTableRows(rows: TableCell[][]) {
  const text = rows.map(row => row.map(cell => {
    const value = spreadsheetText(cell);
    return /[\t\r\n"]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
  }).join('\t')).join('\n');
  return navigator.clipboard.writeText(text);
}

export function downloadTableRows(rows: TableCell[][], format: 'csv' | 'xlsx', title?: string, inferNumbers = true) {
  const data = format === 'csv'
    ? new Blob([tableCsv(rows)], { type: 'text/csv;charset=utf-8' })
    : new Blob([new Uint8Array(tableWorkbook(rows, inferNumbers))], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  const url = URL.createObjectURL(data);
  const link = document.createElement('a');
  link.href = url;
  const filename = title?.replace(/[^\p{L}\p{N} ._()-]+/gu, '_').slice(0, 96).trim().replace(/^\.+|\.+$/g, '');
  link.download = (filename || 'table') + '.' + format;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
