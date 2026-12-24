import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculate, calculateTool } from '../dist/host/calculate.mjs';

test('evaluates common arithmetic, precedence and parentheses exactly', () => {
  assert.equal(calculate('2 + 3 * 4'), '14');
  assert.equal(calculate('(2 + 3) * 4'), '20');
  assert.equal(calculate('2 * (3 + (4 - 1))'), '12');
  assert.equal(calculate('1 - 2 - 3'), '-4');
  assert.equal(calculate('8 / 4 / 2'), '1');
  assert.equal(calculate('2 * -3'), '-6');
  assert.equal(calculate('--2'), '2');
  assert.equal(calculate('0.1 + 0.2'), '0.3');
  assert.equal(calculate('1e3 + 2.5e-1'), '1000.25');
  assert.equal(calculate('12 × 8'), '96');
  assert.equal(calculate('20 ÷ 4'), '5');
});

test('default formatting rounds repeating decimals and keeps exact integers intact', () => {
  assert.equal(calculate('1 / 3'), '0.333333333333');
  assert.equal(calculate('2 / 3'), '0.666666666667');
  assert.equal(calculate('1 / 8'), '0.125');
  assert.equal(calculate('2^100'), '1267650600228229401496703205376');
  assert.equal(calculate('0.29 * 100'), '29');
});

test('integer exponents are exact and rational roots honor precedence', () => {
  assert.equal(calculate('2^10'), '1024');
  assert.equal(calculate('2**10'), '1024');
  assert.equal(calculate('2^3^2'), '512');
  assert.equal(calculate('-2^2'), '-4');
  assert.equal(calculate('(-2)^3'), '-8');
  assert.equal(calculate('2^-2'), '0.25');
  assert.equal(calculate('(3/2)^3'), '3.375');
  assert.equal(calculate('9^0.5'), '3');
  assert.equal(calculate('27^(1/3)'), '3');
  assert.equal(calculate('(-8)^(1/3)'), '-2');
  assert.equal(calculate('2^0.5'), '1.41421356237');
  assert.throws(() => calculate('(-1)^0.5'), /no real result/i);
});

test('large reduced fractions reject oversized powers before expansion', () => {
  for (const expression of [
    '((2^1023 + 1) / (2^1023 + 2))^1024',
    '(2^1023 + 1)^1024',
    '(1 / (2^1023 + 1))^1024',
  ]) {
    const started = performance.now();
    assert.throws(() => calculate(expression), /too large/i, expression);
    assert.ok(performance.now() - started < 1000, `oversized power should be rejected cheaply: ${expression}`);
  }
});

test('ceil and floor use exact values instead of floating-point drift', () => {
  assert.equal(calculate('ceil(0.07 * 100)'), '7');
  assert.equal(calculate('floor(0.29 * 100)'), '29');
  assert.equal(calculate('ceil(-1.2)'), '-1');
  assert.equal(calculate('floor(-1.2)'), '-2');
  assert.equal(calculate('ceil(3) + floor(3.9)'), '6');
  assert.equal(calculate('ceil(27^(1/3))'), '3');
});

test('precision is rounded to decimal places, half away from zero', () => {
  assert.equal(calculate('1 / 3', { precision: 2 }), '0.33');
  assert.equal(calculate('2 / 3', { precision: 1 }), '0.7');
  assert.equal(calculate('1.005', { precision: 2 }), '1.01');
  assert.equal(calculate('-1.005', { precision: 2 }), '-1.01');
  assert.equal(calculate('2.5', { precision: 0 }), '3');
  assert.equal(calculate('-2.5', { precision: 0 }), '-3');
  assert.equal(calculate('1.999', { precision: 2 }), '2');
  assert.equal(calculate('2', { precision: 2 }), '2');
  assert.equal(calculate('0.004', { precision: 2 }), '0');
  assert.equal(calculate('-0.004', { precision: 2 }), '0');
  for (const precision of [-1, 13, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2']) {
    assert.throws(() => calculate('1', { precision }), /precision/i);
  }
});

test('the optional unit is a validated output label without conversion', () => {
  assert.equal(calculate('12 * 8', { unit: 'kg' }), '96 kg');
  assert.equal(calculate('1 / 3', { precision: 2, unit: '元' }), '0.33 元');
  assert.equal(calculate('10 / 2', { unit: '  km  ' }), '5 km');
  for (const unit of ['', '   ', 'kg\nm', 'x'.repeat(25), 3]) {
    assert.throws(() => calculate('1', { unit }), /unit/i);
  }
});

test('malformed, non-finite, oversized and executable-looking input is rejected', () => {
  const rejected = [
    ['', /expression/i],
    ['   ', /expression/i],
    ['1 / 0', /division by zero/i],
    ['0^-1', /division by zero/i],
    ['2 +', /ends before a value/i],
    ['(1 + 2', /opening parenthesis/i],
    ['1 + * 2', /expected a number/i],
    ['2(3 + 4)', /unexpected token/i],
    ['sqrt(9)', /ceil|floor/i],
    ['Math.PI', /ceil|floor/i],
    ['process.exit(7)', /ceil|floor/i],
    ['__import__("os")', /use only/i],
    ['1e309', /too large/i],
    ['2^1024', /too large/i],
    ['2^10000', /too large/i],
    ['9^9^9', /too large/i],
    ['9'.repeat(513), /512 characters/i],
    ['('.repeat(70) + '1' + ')'.repeat(70), /nested too deeply/i],
  ];
  for (const [expression, expected] of rejected) {
    assert.throws(() => calculate(expression), expected, expression);
  }
});

test('the host tool exposes its parameters and returns rendered text', async () => {
  assert.equal(calculateTool.name, 'calculate');
  assert.deepEqual(await calculateTool.execute({ expression: 'ceil(0.07 * 100)' }, {}), { text: '7' });
  assert.deepEqual(await calculateTool.execute({ expression: '12 * 8', precision: 0, unit: 'kg' }, {}), { text: '96 kg' });
  assert.deepEqual(calculateTool.output.render({}, { text: '7' }), [{ type: 'text', text: '7' }]);
});
