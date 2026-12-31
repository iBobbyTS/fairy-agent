import assert from 'node:assert/strict';
import test from 'node:test';
import { turnBudget } from '../src/deadlines.mjs';

test('each turn can pay for at most one VM cold start and cancellation still wins', t => {
  t.mock.timers.enable({apis: ['Date','setTimeout'], now: 100});
  const parent = new AbortController();
  using normal = turnBudget(parent.signal);
  using cold = turnBudget(parent.signal);
  using cancelled = turnBudget(parent.signal);
  cold.reserve(240_000);
  cancelled.reserve(360_000);
  t.mock.timers.tick(180_000);
  assert.ok(normal.signal.aborted);
  assert.ok(!cold.signal.aborted);
  cold.reserve(240_000);
  cold.reserve(360_000);
  t.mock.timers.tick(360_000);
  assert.ok(cold.signal.aborted);
  using late = turnBudget(parent.signal);
  late.reserve(360_000);
  parent.abort();
  assert.ok(late.signal.aborted);
});
