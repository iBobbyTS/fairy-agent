import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { tableCsv, tableWorkbook } from '../src/ui/table-export.ts';

test('CSV preserves Unicode, quoting and literal formula-like strings', () => {
  assert.equal(tableCsv([['字段', '数量'], ['x,"y"', -3], ['=4+5', null]]),
    '\uFEFF"字段","数量"\r\n"x,""y""","-3"\r\n"\'=4+5",""\r\n');
});

test('Excel workbook represents Python data with numeric, Boolean and literal text cells', () => {
  const parts = unzipSync(tableWorkbook([['Text', 'Number', 'Flag'], ['007', 7, true], ['<b>&=X', null, false]], false));
  assert.ok(parts['[Content_Types].xml']);
  const xml = strFromU8(parts['xl/worksheets/sheet1.xml']);
  assert.match(xml, /<t xml:space="preserve">007<\/t>/);
  assert.match(xml, /<v>7<\/v>/);
  assert.match(xml, /<c t="b"><v>1<\/v><\/c>/);
  assert.match(xml, /&lt;b&gt;&amp;=X/);
  assert.doesNotMatch(xml, /<f>/);
});
