import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultEffort, selectableEfforts } from '../dist/host/reasoning-effort.mjs';

test('Chat chooses the first supported concrete effort in priority order', () => {
  const priority = ['medium', 'high', 'low', 'off', 'xhigh', 'max'];
  for (const [index, expected] of priority.entries()) {
    const available = priority.slice(index).reverse().map(id => ({ id, name: id }));
    assert.equal(defaultEffort(available), expected);
  }
  assert.equal(defaultEffort([{ id: 'low' }, { id: 'high' }, { id: 'max' }]), 'high');
  assert.deepEqual(selectableEfforts([{ id: 'off' }, { id: 'default' }]), [{ id: 'off' }]);
  assert.equal(defaultEffort(selectableEfforts([{ id: 'default' }])), undefined);
  assert.equal(defaultEffort(selectableEfforts()), undefined);
});
