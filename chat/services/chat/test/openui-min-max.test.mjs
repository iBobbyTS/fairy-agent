import assert from 'node:assert/strict';
import test from 'node:test';
import { createStreamingParser, createStore, evaluateRoot } from '@openuidev/lang-core';
import { library } from '@openuidev/intelligent-ui-library';
import { normalizeTwoArgMinMax } from '../src/openui/min-max.ts';
import { promptOptions } from '../src/openui/prompt-options.ts';

const schema = library.toJSONSchema();

/** Evaluate the first child's text through the real OpenUI parser/evaluator. */
function evaluateText(program) {
  const parsed = createStreamingParser(schema, library.root).set(program, true);
  const store = createStore();
  store.initialize(parsed.stateDeclarations ?? {}, {});
  const errors = [];
  const root = evaluateRoot(parsed, {
    library,
    ctx: {
      getState: name => store.get(name),
      resolveRef: () => null,
      functions: {},
      actions: schema.actions,
      reportError: message => errors.push(message),
    },
    errors,
  });
  return { text: root?.props.children?.[0]?.props.text, errors };
}

const max = expression => `root = Col([status])\nsavings = 41\nstatus = Text("" + ${expression})`;

test('two numeric Min/Max arguments behave like one numeric array after normalization', () => {
  for (const [expression, expected] of [
    ['@Max(41, 0.01)', '41'],
    ['@Max(0, 0.01)', '0.01'],
    ['@Max(-5, 0.01)', '0.01'],
    ['@Min(41, 0.01)', '0.01'],
    ['@Min(-5, 0.01)', '-5'],
  ]) {
    const result = evaluateText(max(normalizeTwoArgMinMax(expression)));
    assert.equal(result.text, expected, expression);
    assert.deepEqual(result.errors, [], expression);
  }
  assert.equal(evaluateText(max('@Max([0, 0.01])')).text, '0.01');
  assert.equal(evaluateText(max('@Min([-5, 0.01])')).text, '-5', 'the existing array form still works');
});

test('raw engine semantics confirm the bug this compatibility layer guards', () => {
  assert.equal(evaluateText(max('@Max(41, 0.01)')).text, '0');
  assert.equal(evaluateText(max('@Min(41, 0.01)')).text, '0');
});

test('normalization handles reactive values, derived values and nested calls', () => {
  const reactive = 'root = Col([status])\n$savings = 41\nstatus = Text("" + @Max($savings, 0.01))';
  assert.equal(evaluateText(reactive).text, '0');
  assert.equal(evaluateText(normalizeTwoArgMinMax(reactive)).text, '41');
  const nested = '@Max(@Min(41, 0.01), 0.005)';
  assert.equal(normalizeTwoArgMinMax(nested), '@Max([@Min([41, 0.01]), 0.005])');
  assert.equal(evaluateText(max(normalizeTwoArgMinMax(nested))).text, '0.01');
});

test('normalization leaves strings, comments, identifiers and other arities untouched', () => {
  const untouched = [
    'Text("@Max(41, 0.01)")',
    "Text('@Min(41, 0.01)')",
    '// @Max(41, 0.01)',
    '# @Min(41, 0.01)',
    '@Maximum(41, 0.01)',
    '@Max([41, 0.01])',
    '@Max(41)',
    '@Min(41, 0.01, 2)',
    '@Max(41,)',
    '@Max([41, 0.01], 2)',
    '@Max({a: 41}, 0.01)',
  ];
  for (const source of untouched) assert.equal(normalizeTwoArgMinMax(source), source);
  assert.equal(
    normalizeTwoArgMinMax('@Max(41, // note\n0.01)'),
    '@Max([41, // note\n0.01])',
  );
  assert.equal(evaluateText(max(normalizeTwoArgMinMax('@Max(41, // note\n0.01)'))).text, '41');
});

test('normalization is idempotent, tolerates streaming prefixes, and bounds pathological input', () => {
  const source = '@Max(41, 0.01) + @Min(2, 3)';
  const normalized = normalizeTwoArgMinMax(source);
  assert.equal(normalized, '@Max([41, 0.01]) + @Min([2, 3])');
  assert.equal(normalizeTwoArgMinMax(normalized), normalized);
  assert.equal(normalizeTwoArgMinMax('@Max(41, '), '@Max(41, ');
  assert.equal(normalizeTwoArgMinMax('@Max(41, 0.01'), '@Max(41, 0.01');
  const deep = '@Max('.repeat(100) + '41, 0.01' + ')'.repeat(100);
  const bounded = normalizeTwoArgMinMax(deep);
  assert.equal(typeof bounded, 'string');
  assert.ok(bounded.length >= deep.length);
  const huge = '@Max(41, 0.01)' + ' '.repeat(200_000);
  assert.equal(normalizeTwoArgMinMax(huge), huge);
});

test('OpenUI prompt tells the model the array form and bottom-aligned mixed rows', () => {
  const rules = promptOptions.additionalRules.join('\n');
  assert.match(rules, /@Max\(\[a, b\]\)/);
  assert.match(rules, /never @Max\(a, b\)/);
  assert.match(rules, /Row mixes labeled inputs or selects with an unlabeled Button or SegmentedControl/);
  assert.match(rules, /set Row align to "end"/);
});
