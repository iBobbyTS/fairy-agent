import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcileRead } from '../src/ui/widget-state.ts';

test('a saved state that could not be read is not the same as no saved state', () => {
  const local = { months: 12 };
  const elsewhere = { months: 48 };
  // Nothing is written while the saved state is unknown, whatever this browser has kept.
  assert.deepEqual(reconcileRead('unread', undefined, local), { kind: 'unread' });
  assert.deepEqual(reconcileRead('unread', { months: 24 }, local), { kind: 'unread' });
  // No saved state moves the copy of this browser over, with the change that was held meanwhile.
  assert.deepEqual(reconcileRead(null, undefined, local), { kind: 'create', values: local });
  assert.deepEqual(reconcileRead(null, { months: 24 }, local), { kind: 'create', values: { months: 24 } });
  assert.deepEqual(reconcileRead(null), { kind: 'show', values: undefined });
  // A state saved elsewhere is shown, and is not replaced by the older copy of this browser.
  assert.deepEqual(reconcileRead(elsewhere, undefined, local), { kind: 'show', values: elsewhere });
  assert.deepEqual(reconcileRead(elsewhere, { months: 48 }, local), { kind: 'show', values: elsewhere },
    'a held change that equals what is stored is no conflict');
  assert.deepEqual(reconcileRead(elsewhere, { months: 24 }, local), { kind: 'conflict', saved: elsewhere });
});
