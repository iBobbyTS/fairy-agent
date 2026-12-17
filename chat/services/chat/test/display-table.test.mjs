import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maxDisplayTableBytes, parseDisplayTableRecords } from '../runtime/display-table.mjs';

const encode = tables => Buffer.from(tables.map(table => JSON.stringify(table)).join('\n') + '\n');

test('display table wire format preserves scalar types and Unicode', () => {
  const tables = [{ title: '订单', columns: ['区域', 'Amount', 'Paid'], rows: [['北京\n分区', 14.125, true], ['大阪', null, false]] },
    { columns: ['No records'], rows: [] }];
  assert.deepEqual(parseDisplayTableRecords(encode(tables)), tables);
  assert.deepEqual(parseDisplayTableRecords(Buffer.from('')), []);
});

test('display file parser rejects malformed data, nested cells and excessive resources', () => {
  const normal = { columns: ['item'], rows: [[1]] };
  assert.equal(parseDisplayTableRecords(Buffer.from('{')), undefined);
  assert.equal(parseDisplayTableRecords(Buffer.from([0x7b, 0xff, 0x7d])), undefined);
  assert.equal(parseDisplayTableRecords(Buffer.from('{"columns":["x"],"rows":[[1e999]]}')), undefined);
  assert.equal(parseDisplayTableRecords(encode([{ ...normal, rows: [[{}]] }])), undefined);
  assert.equal(parseDisplayTableRecords(encode([{ ...normal, rows: [[1, 2]] }])), undefined);
  assert.equal(parseDisplayTableRecords(encode([{ ...normal, rows: [['京'.repeat(683)]] }])), undefined);
  assert.equal(parseDisplayTableRecords(encode([{ ...normal, extra: 'unexpected' }])), undefined);
  assert.equal(parseDisplayTableRecords(encode(Array(5).fill(normal))), undefined);
  assert.equal(parseDisplayTableRecords(encode([{ ...normal, rows: Array(201).fill([1]) }])), undefined);
  assert.equal(parseDisplayTableRecords(encode([{ columns: Array(33).fill('x'), rows: [] }])), undefined);
  const large = { columns: Array(32).fill('x'), rows: Array(129).fill(Array(32).fill(0)) };
  assert.equal(parseDisplayTableRecords(encode([large, large])), undefined);
  assert.equal(parseDisplayTableRecords(Buffer.alloc(maxDisplayTableBytes + 1, 0x20)), undefined);
});
