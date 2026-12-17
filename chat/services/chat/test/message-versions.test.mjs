import assert from 'node:assert/strict';
import { test } from 'node:test';
import { versionsAt } from '../src/ui/message-versions.ts';

const root = { id: 'root', title: 'Original' };
const fork = (id, parentId, throughVersion, mode) => ({ id, title: id, parentId, throughVersion, mode });
const branches = [
  root,
  { id: 'first', title: 'Edited branch', parentId: 'root', throughVersion: 0 },
  fork('second', 'first', 0, 'edit'),
  fork('nested-1', 'second', 30, 'regenerate'),
  fork('nested-2', 'nested-1', 30, 'regenerate'),
  fork('second-deeper', 'nested-2', 52, 'edit'),
  fork('first-deeper', 'first', 30, 'edit'),
  fork('root-retry', 'root', 0, 'regenerate'),
];

test('each question and answer has its own versions, including at a nested turn', () => {
  const at = (id, boundary) => versionsAt(branches, id, ['second-deeper', 'first-deeper', 'root-retry'], boundary);
  assert.deepEqual(at('second-deeper', 0)('user'), { index: 3, total: 3, previous: 'first-deeper', next: undefined });
  assert.deepEqual(at('first-deeper', 0)('user'), { index: 2, total: 3, previous: 'root-retry', next: 'second-deeper' });
  assert.equal(at('second-deeper', 0)('assistant'), undefined);
  assert.equal(at('second-deeper', 30)('user'), undefined);
  assert.deepEqual(at('second-deeper', 30)('assistant'), { index: 3, total: 3, previous: 'nested-1', next: undefined });
  assert.deepEqual(at('second', 30)('assistant'), { index: 1, total: 3, previous: undefined, next: 'nested-1' });
  assert.deepEqual(at('root-retry', 0)('assistant'), { index: 2, total: 2, previous: 'root', next: undefined });
  assert.deepEqual(at('first-deeper', 30)('user'), { index: 2, total: 2, previous: 'first', next: undefined });
  assert.equal(at('first-deeper', 30)('assistant'), undefined);
  assert.equal(at('nested-1', 52)('user'), undefined);
});
