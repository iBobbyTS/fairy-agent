import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forkAttempt, hasForkDestination, hasTurnDestination, pendingTurns, rememberTurn, pendingForks, rememberFork, acknowledgeDetached, claimWidgetDraft, storeWidgetDraft, encodeWidgetState, parseWidgetState, reconcilePreflight, reconcileRead, registerWidget, saveBranchWidgets, widgetWrite } from '../src/ui/widget-state.ts';

test('only a reply pointing to a branch of the returned thread confirms a fork', () => {
  const thread = { id: 'child', branches: [{ id: 'original' }, { id: 'other' }] };
  assert.equal(hasForkDestination({ thread, branchId: 'original' }), true);
  for (const result of [undefined, null, {}, { thread }, { thread, branchId: 'missing' },
    { thread: { id: 'child' }, branchId: 'original' }, { thread: { ...thread, id: '' }, branchId: 'original' }]) {
    assert.equal(hasForkDestination(result), false);
  }
});

test('only explicit retries reuse a fork identity, independent of preflight completion order', () => {
  const versions = { '12:0': 'old', '4:1': 'other' };
  const first = forkAttempt(versions);
  assert.match(first.operationId, /^[a-f0-9]{32}$/);
  assert.equal(forkAttempt({ '4:1': 'other', '12:0': 'old' }, first), first);
  assert.notEqual(forkAttempt(versions).operationId, first.operationId);
  assert.equal(forkAttempt({ ...versions, '12:0': 'new' }, first), undefined);
  assert.equal(forkAttempt({}, first), undefined);
});

test('outstanding forks stay with their own branch and message when storage is blocked', () => {
  const a = '/chat/1', b = '/chat/10';
  const first = forkAttempt({}), second = forkAttempt({}), other = forkAttempt({});
  try {
    rememberFork(a, 1, first);
    rememberFork(a, 2, second);
    rememberFork(b, 1, other);
    assert.deepEqual(pendingForks(a), { 1: first, 2: second });
    rememberFork(a, 1);
    assert.deepEqual(pendingForks(a), { 2: second });
    assert.deepEqual(pendingForks(b), { 1: other });
  } finally {
    rememberFork(a, 1); rememberFork(a, 2); rememberFork(b, 1);
  }
});

test('a turn acknowledgement must identify this parent, message and action', () => {
  const path = '/api/chat/threads/thread/branches/parent';
  const body = { mode: 'edit', messageId: 8, text: 'changed' };
  const child = { id: 'child', parentId: 'parent', mode: 'edit', fromMessageId: 8 };
  const accepts = (branch, id = 'thread') => hasTurnDestination({ thread: { id, branches: [branch] }, branchId: branch.id }, path, 'parent', body);
  assert.equal(accepts(child), true);
  assert.equal(accepts(child, 'elsewhere'), false);
  for (const change of [{ id: 'parent' }, { parentId: 'elsewhere' }, { mode: 'regenerate' }, { fromMessageId: 9 }]) {
    assert.equal(accepts({ ...child, ...change }), false);
  }
  assert.equal(hasTurnDestination(undefined, path, 'parent', body), false);
});

test('turn retries restore only the original request in this tab and never replace standalone forks', () => {
  const path = '/thread/parent', key = 'chat-turns:' + path;
  const fork = forkAttempt({});
  const edit = { ...forkAttempt({ '2:0': 'v' }), body: { mode: 'edit', messageId: 4, text: 'original edit', model: 'm', reasoningEffort: 'high' } };
  const regen = { ...forkAttempt({}), body: { mode: 'regenerate', messageId: 5 } };
  const storage = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k),
  } });
  try {
    rememberFork(path, 5, fork);
    rememberTurn(path, 4, edit);
    rememberTurn(path, 5, regen);
    const saved = storage.get(key);
    rememberTurn(path, 4); rememberTurn(path, 5);
    assert.equal(storage.has(key), false);
    storage.set(key, saved);
    const restored = pendingTurns(path);
    assert.deepEqual(restored, { 4: edit, 5: regen });
    assert.equal(forkAttempt({ '2:0': 'v' }, restored[4]).operationId, edit.operationId);
    assert.equal(forkAttempt({ '2:0': 'changed' }, restored[4]), undefined);
    assert.deepEqual(pendingTurns(path + '2'), {});
    rememberTurn(path, 5);
    assert.deepEqual(pendingTurns(path), { 4: edit });
    assert.deepEqual(pendingForks(path), { 5: fork });
    rememberTurn(path, 4);
    for (const body of [undefined, { ...edit.body, mode: 'retry' }, { ...edit.body, text: null },
      { ...edit.body, messageId: 9 }, { ...edit.body, widgetVersions: {} }, { ...edit.body, model: 7 }]) {
      storage.set(key, JSON.stringify({ 4: { ...edit, body }, 5: regen }));
      assert.deepEqual(pendingTurns(path), { 5: regen });
    }
  } finally {
    rememberTurn(path, 4); rememberTurn(path, 5); rememberFork(path, 5);
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else delete globalThis.sessionStorage;
  }
});

test('only a record or explicit JSON null can confirm widget state', () => {
  const saved = { rows: [], count: 0 };
  assert.equal(parseWidgetState(saved), saved);
  assert.equal(parseWidgetState(null), null);
  for (const invalid of [undefined, [], false, 0, '']) {
    assert.throws(() => parseWidgetState(invalid), /Invalid widget state/);
  }
});

test('only an unconfirmed tab draft can create state after a confirmed empty read', () => {
  const draft = { months: 24 }, saved = { months: 48 };
  assert.deepEqual(reconcileRead('unread', draft), { kind: 'unread' });
  assert.deepEqual(reconcileRead(null), { kind: 'show', values: undefined });
  assert.deepEqual(reconcileRead(null, draft), { kind: 'create', values: draft });
  assert.deepEqual(reconcileRead(saved), { kind: 'show', values: saved });
  assert.deepEqual(reconcileRead(saved, { ...saved }), { kind: 'show', values: saved });
  assert.deepEqual(reconcileRead(saved, draft), { kind: 'conflict', saved });
});

test('widget restoration ignores shared browser state and recovers the current tab draft', () => {
  const key = 'chat-openui:/chat/1/answer:0:0/0:draft';
  const session = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const local = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let stored = null;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => '{"months":12}' } });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: name => name === key ? stored : null, removeItem: () => { stored = null; },
  } });
  try {
    assert.equal(claimWidgetDraft(key), undefined);
    stored = '{"months":24}';
    const draft = claimWidgetDraft(key);
    assert.deepEqual(draft.values, { months: 24 });
    acknowledgeDetached(key, draft);
    assert.equal(claimWidgetDraft(key), undefined);
  } finally {
    storeWidgetDraft(key);
    if (session) Object.defineProperty(globalThis, 'sessionStorage', session); else delete globalThis.sessionStorage;
    if (local) Object.defineProperty(globalThis, 'localStorage', local); else delete globalThis.localStorage;
  }
});

test('preflight checks belong to the confirmed snapshot from which they started', () => {
  const checked = { note: 'earlier' }, latest = { note: 'latest' };
  assert.equal(reconcilePreflight(checked, latest, checked), 'stale');
  assert.equal(reconcilePreflight(checked, latest, latest), 'stale');
  assert.equal(reconcilePreflight(checked, { ...checked }, checked), 'stale');
  assert.equal(reconcilePreflight(checked, checked, { ...checked }), 'match');
  assert.equal(reconcilePreflight(checked, checked, latest), 'conflict');
  assert.equal(reconcilePreflight(null, null, latest), 'review');
  assert.equal(reconcilePreflight(checked, checked, null), 'review');
  assert.equal(reconcilePreflight(null, null, null), 'match');
});

test('the first manual edit cannot replace a record created after the empty read', () => {
  const values = { note: 'local' };
  assert.deepEqual(widgetWrite(null, values), { values, createOnly: true });
});

test('each subsequent edit is conditional on the exact saved snapshot, including an empty object', () => {
  const values = { note: 'mine' };
  for (const expected of [{}, { note: 'shared' }]) {
    assert.deepEqual(widgetWrite(expected, values), { values, expected });
  }
});

test('interactive answers count UTF-8 JSON bytes and recover after a smaller edit', () => {
  const exact = { note: '表'.repeat(5329) + 'ab' };
  assert.equal(Buffer.byteLength(JSON.stringify(exact)), 16000);
  const encoded = encodeWidgetState(exact);
  assert.deepEqual(encoded.values, exact);
  assert.notEqual(encoded.values, exact);
  assert.equal(encodeWidgetState({ note: exact.note + '!' }).error, 'size');
  assert.equal(encodeWidgetState({ note: String.fromCharCode(10).repeat(8000) }).error, 'size');
  assert.equal(encodeWidgetState({ note: 'ok' }).json, '{"note":"ok"}');
});

test('non-serializable state never reaches the write queue', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  assert.equal(encodeWidgetState(cyclic).error, 'encoding');
});

test('an inline save warning blocks only its branch until recovery', async () => {
  let writable = false;
  const unregister = registerWidget('/chat/1/widgets/2/0', async () => writable);
  const other = registerWidget('/chat/10/widgets/2/0', async () => 'version');
  try {
    assert.equal(await saveBranchWidgets('/chat/1'), false);
    assert.deepEqual(await saveBranchWidgets('/chat/10'), { '2:0': 'version' });
    writable = true;
    assert.deepEqual(await saveBranchWidgets('/chat/1'), {});
  } finally {
    unregister();
    other();
  }
});

test('detached acknowledgements belong to one edit and one mount, not to equal values', () => {
  const key = 'chat-openui:/chat/1/answer:0:0/0:draft';
  const sent = storeWidgetDraft(key, { values: { name: 'same' } });
  try {
    const next = claimWidgetDraft(key);
    acknowledgeDetached(key, sent);
    assert.deepEqual(claimWidgetDraft(key).values, next.values);
    storeWidgetDraft(key, { values: { name: 'new' } });
    acknowledgeDetached(key, next);
    assert.equal(claimWidgetDraft(key).values.name, 'new');
    const owner = claimWidgetDraft(key);
    acknowledgeDetached(key, owner);
    assert.equal(claimWidgetDraft(key), undefined);
  } finally { storeWidgetDraft(key); }
});

test('oversized document drafts are immutable and block only their paged-out branch', async () => {
  const key = 'chat-openui:/chat/1/answer:0:0/0:draft';
  const input = { name: '测'.repeat(6000) };
  const encoded = encodeWidgetState(input);
  input.name = 'short';
  storeWidgetDraft(key, { values: encoded.values, oversized: { base: null } });
  try {
    const restored = claimWidgetDraft(key);
    assert.equal(restored.values.name.length, 6000);
    assert.equal(restored.oversized.base, null);
    assert.equal(await saveBranchWidgets('/chat/1'), 'hidden');
    assert.deepEqual(await saveBranchWidgets('/chat/10'), {});
  } finally { storeWidgetDraft(key); }
});

test('a replaced saver or new edit invalidates a parallel branch preflight', async () => {
  const path = '/chat/1/widgets/2/0', key = 'chat-openui:/chat/1/answer:0:0/0:draft';
  const old = registerWidget(path, async () => 'old', key);
  const checking = saveBranchWidgets('/chat/1');
  const current = registerWidget(path, async () => 'current', key);
  old();
  try {
    assert.equal(await checking, 'changed');
    const raced = saveBranchWidgets('/chat/1');
    storeWidgetDraft(key, { values: { name: 'changed' } });
    assert.equal(await raced, 'changed');
    storeWidgetDraft(key);
    assert.deepEqual(await saveBranchWidgets('/chat/1'), { '2:0': 'current' });
  } finally { current(); storeWidgetDraft(key); }
});

test('one document guard survives unmount, another save and stale acknowledgements until the final owner confirms', t => {
  const target = new EventTarget();
  const add = t.mock.method(target, 'addEventListener');
  const remove = t.mock.method(target, 'removeEventListener');
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const a = 'chat-openui:/chat/1/answer/0:draft', b = 'chat-openui:/chat/2/answer/0:draft';
  const guarded = () => !target.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  Object.defineProperty(globalThis, 'window', { configurable: true, value: target });
  try {
    const unregister = registerWidget('/chat/1/widgets/1/0', async () => false, a);
    const old = storeWidgetDraft(a, { values: { name: 'restored' } });
    unregister();
    assert.equal(guarded(), true);
    const large = storeWidgetDraft(b, { values: { name: '测'.repeat(6000) }, oversized: { base: null } });
    const current = claimWidgetDraft(a);
    acknowledgeDetached(b, large);
    acknowledgeDetached(a, old);
    assert.equal(guarded(), true);
    assert.equal(add.mock.callCount(), 1);
    assert.equal(remove.mock.callCount(), 0);
    acknowledgeDetached(a, current);
    assert.equal(guarded(), false);
    assert.equal(remove.mock.callCount(), 1);
    storeWidgetDraft(b, { values: { name: 'another edit' } });
    assert.equal(guarded(), true);
    storeWidgetDraft(b);
    assert.equal(guarded(), false);
    assert.equal(add.mock.callCount(), 2);
    assert.equal(remove.mock.callCount(), 2);
  } finally {
    storeWidgetDraft(a); storeWidgetDraft(b);
    if (original) Object.defineProperty(globalThis, 'window', original);
    else delete globalThis.window;
  }
});
