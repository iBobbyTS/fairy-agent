import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activateArtifactTab, addArtifactTab, artifactTabKey, artifactTabsKey, closeArtifactTab, emptyArtifactTabs,
  mergeArtifactTab, previewArtifactTab, readArtifactTabs, replacedDocument, sameArtifactTarget, writeArtifactTabs,
} from '../apps/web/src/artifact-tabs.ts';

const accountId = '0b5c5e2a-4b1e-4c84-9e39-1f6f0f9c2a11';
const document = id => ({kind: 'document', id});
const file = id => ({kind: 'file', id});
const draft = (id = 'draft-1') => ({kind: 'email_draft', accountId, draftId: id});

function memoryStorage(value) {
  const data = new Map(value === undefined ? [] : [[artifactTabsKey, value]]);
  const calls = [];
  return {
    calls,
    getItem(key) { calls.push(['get', key]); return data.has(key) ? data.get(key) : null; },
    setItem(key, next) { calls.push(['set', key]); data.set(key, next); },
  };
}

test('add appends a new target and activates it', () => {
  const first = addArtifactTab(emptyArtifactTabs(), document('a'));
  assert.deepEqual(first, {tabs: [document('a')], active: 0});
  const second = addArtifactTab(first, draft());
  assert.deepEqual(second.tabs, [document('a'), draft()]);
  assert.equal(second.active, 1);
  const third = addArtifactTab(second, file('f'));
  assert.equal(third.active, 2);
  assert.deepEqual(third.tabs.map(artifactTabKey), ['document:a', 'email_draft:' + accountId + ':draft-1', 'file:f']);
});

test('add activates an existing target in place', () => {
  const record = {tabs: [document('a'), file('f')], active: 0};
  const reopened = addArtifactTab(record, {kind: 'document', id: 'a', revisionId: 'rev-2'});
  assert.equal(reopened.active, 0);
  assert.deepEqual(reopened.tabs.map(artifactTabKey), ['document:a', 'file:f']);
  const moved = addArtifactTab(record, file('f'));
  assert.equal(moved.active, 1);
  assert.deepEqual(moved.tabs, record.tabs);
  const distinct = addArtifactTab(record, file('a'));
  assert.deepEqual(distinct.tabs.map(artifactTabKey), ['document:a', 'file:f', 'file:a']);
  assert.equal(distinct.active, 2);
});

test('opening an exact document save retargets one tab without disturbing the preview', () => {
  const first = {...document('a'), revisionId: 'first'};
  const middle = {...document('a'), revisionId: 'middle'};
  const record = {tabs: [first, file('f')], active: 1, preview: 1};
  const opened = previewArtifactTab(record, middle);
  assert.deepEqual(opened, {tabs: [middle, file('f')], active: 0, preview: 1});
  assert.deepEqual(record.tabs[0], first);
  const storage = memoryStorage();
  writeArtifactTabs(storage, 'chat:a', opened);
  assert.deepEqual(readArtifactTabs(storage, 'chat:a'), opened);
  const latest = addArtifactTab(opened, document('a'));
  assert.deepEqual(latest, {...opened, tabs: [document('a'), file('f')]});
  assert.deepEqual(addArtifactTab(latest, middle), opened);
  const preview = previewArtifactTab(emptyArtifactTabs(), first);
  assert.deepEqual(previewArtifactTab(preview, middle), {...preview, tabs: [middle]});
  assert.deepEqual(addArtifactTab(preview, middle), {tabs: [middle], active: 0});
});

test('only a disappearing document preview needs to finish saving before replacement', () => {
  const open = document('a');
  const record = {tabs: [open, document('b')], active: 1, preview: 0};
  assert.equal(replacedDocument(open, previewArtifactTab(record, file('f')).tabs), open);
  assert.equal(replacedDocument(open, previewArtifactTab(record, document('b')).tabs), undefined);
  assert.equal(replacedDocument(open, previewArtifactTab(record, {...open, revisionId: 'middle'}).tabs), undefined);
  assert.equal(replacedDocument(open, addArtifactTab(record, file('f')).tabs), undefined);
  assert.equal(replacedDocument(file('f'), [open]), undefined);
  assert.equal(replacedDocument(open, [draft()]), open);
});

test('add keeps an existing title and fills a missing one', () => {
  const record = {tabs: [{kind: 'document', id: 'a', title: 'Plan'}], active: 0};
  assert.deepEqual(addArtifactTab(record, {kind: 'document', id: 'a', title: 'Other'}).tabs, record.tabs);
  assert.deepEqual(addArtifactTab({tabs: [document('a')], active: 0}, {kind: 'document', id: 'a', title: 'Plan'}).tabs,
    [{kind: 'document', id: 'a', title: 'Plan'}]);
});

test('close activates the previous tab and shifts the active index', () => {
  const record = {tabs: [document('a'), document('b'), document('c')], active: 2};
  const closed = closeArtifactTab(record, 2);
  assert.deepEqual(closed.tabs.map(artifactTabKey), ['document:a', 'document:b']);
  assert.equal(closed.active, 1);
  assert.equal(closeArtifactTab(record, 1).active, 1);
  assert.equal(closeArtifactTab({tabs: record.tabs, active: 2}, 0).active, 1);
  assert.equal(closeArtifactTab({tabs: record.tabs, active: 0}, 2).active, 0);
  const last = closeArtifactTab({tabs: [document('a')], active: 0}, 0);
  assert.deepEqual(last, emptyArtifactTabs());
  assert.deepEqual(closeArtifactTab(emptyArtifactTabs(), 0), emptyArtifactTabs());
});

test('phone width never reads or writes the record', () => {
  const storage = memoryStorage();
  assert.deepEqual(readArtifactTabs(storage, 'chat:thread-1', false), emptyArtifactTabs());
  writeArtifactTabs(storage, 'chat:thread-1', {tabs: [document('a')], active: 0}, false);
  assert.deepEqual(storage.calls, []);
});

test('returning to desktop merges the phone target into the frozen record', () => {
  const stored = {tabs: [document('a')], active: 0};
  const appended = mergeArtifactTab(stored, document('b'));
  assert.deepEqual(appended.tabs.map(artifactTabKey), ['document:a', 'document:b']);
  assert.equal(appended.active, 1);
  const activated = mergeArtifactTab(stored, {kind: 'document', id: 'a'});
  assert.equal(activated.active, 0);
  assert.deepEqual(activated.tabs, stored.tabs);
  assert.equal(mergeArtifactTab(stored, undefined), stored);
});

test('corrupted or foreign records read as empty', () => {
  assert.deepEqual(readArtifactTabs(memoryStorage('{not json'), 'chat:thread-1'), emptyArtifactTabs());
  assert.deepEqual(readArtifactTabs(memoryStorage('[]'), 'chat:thread-1'), emptyArtifactTabs());
  assert.deepEqual(readArtifactTabs(memoryStorage(JSON.stringify({other: {tabs: [document('a')], active: 0}})), 'chat:thread-1'),
    emptyArtifactTabs());
  assert.deepEqual(readArtifactTabs(memoryStorage(), 'chat:thread-1'), emptyArtifactTabs());
  assert.deepEqual(readArtifactTabs(undefined, 'chat:thread-1'), emptyArtifactTabs());
});

test('records round trip per scope and disappear when the last tab closes', () => {
  const storage = memoryStorage();
  writeArtifactTabs(storage, 'chat:a', {tabs: [document('a'), draft()], active: 1});
  writeArtifactTabs(storage, 'chat:b', {tabs: [file('f')], active: 0});
  assert.deepEqual(readArtifactTabs(storage, 'chat:a'), {tabs: [document('a'), draft()], active: 1});
  assert.deepEqual(readArtifactTabs(storage, 'chat:b'), {tabs: [file('f')], active: 0});
  writeArtifactTabs(storage, 'chat:a', emptyArtifactTabs());
  assert.deepEqual(readArtifactTabs(storage, 'chat:a'), emptyArtifactTabs());
  assert.deepEqual(readArtifactTabs(storage, 'chat:b').tabs, [file('f')]);
  const saved = JSON.parse(storage.getItem(artifactTabsKey));
  assert.deepEqual(Object.keys(saved), ['chat:b']);
});

test('unusable stored entries are dropped and the active index is clamped', () => {
  const stored = JSON.stringify({library: {tabs: [
    {kind: 'document', id: 'a', title: 'Plan'}, {kind: 'document'}, {kind: 'unknown', id: 'x'}, null, {kind: 'file', id: 'f'},
  ], active: 9}});
  const record = readArtifactTabs(memoryStorage(stored), 'library');
  assert.deepEqual(record.tabs, [{kind: 'document', id: 'a', title: 'Plan'}, {kind: 'file', id: 'f'}]);
  assert.equal(record.active, 0);
});

test('restoring tabs tracks the original active and preview slots across unusable entries', () => {
  const a = document('a'), b = document('b'), c = document('c');
  const restore = (tabs, active, preview) => readArtifactTabs(
    memoryStorage(JSON.stringify({library: {tabs, active, preview}})), 'library');
  const shifted = restore([null, a, b], 1, 1);
  assert.deepEqual(shifted, {tabs: [a, b], active: 0, preview: 0});
  assert.deepEqual(previewArtifactTab(shifted, c).tabs, [c, b]);
  assert.deepEqual(restore([null, a, {}, b], 3, 1), {tabs: [a, b], active: 1, preview: 0});
  const removed = restore([a, null, b], 1, 1);
  assert.deepEqual(removed, {tabs: [a, b], active: 0});
  assert.deepEqual(previewArtifactTab(removed, c).tabs, [a, b, c]);
  assert.deepEqual(restore([a, b], 0, 1), {tabs: [a, b], active: 0, preview: 1});
});

test('a file is one tab by its resource, however many versions it has', () => {
  const first = {kind: 'file', id: 'v1', resourceId: 'r', title: 'plan.md'};
  assert.equal(artifactTabKey(first), 'file:resource:r');
  const opened = addArtifactTab(emptyArtifactTabs(), first);
  // The version that is current names the file in the list: it is the tab that is open, under the name it already has.
  const again = addArtifactTab(opened, {kind: 'file', id: 'v2', resourceId: 'r', title: 'roadmap.md'});
  assert.equal(again.active, 0);
  assert.deepEqual(again.tabs, [first]);
  assert.equal(sameArtifactTarget(first, {kind: 'file', id: 'v1'}), true);
  assert.equal(sameArtifactTarget(first, {kind: 'file', id: 'v2'}), false);
  assert.equal(sameArtifactTarget(first, {kind: 'file', id: 'v2', resourceId: 'other'}), false);
  assert.equal(sameArtifactTarget(first, {kind: 'document', id: 'v1'}), false);
  // A tab that was kept before the resource of its file was known takes it from the file that is opened now.
  const kept = addArtifactTab({tabs: [{kind: 'file', id: 'v1'}], active: 0}, first);
  assert.deepEqual(kept.tabs, [first]);
  const storage = memoryStorage();
  writeArtifactTabs(storage, 'library', {tabs: [first], active: 0});
  assert.deepEqual(readArtifactTabs(storage, 'library').tabs, [first]);
  assert.deepEqual(readArtifactTabs(memoryStorage(JSON.stringify({library: {tabs: [{kind: 'file', id: 'v1', resourceId: 'r'}], active: 0}})), 'library').tabs,
    [{kind: 'file', id: 'v1', resourceId: 'r'}]);
});

test('tab keys group by kind and ignore revisions', () => {
  assert.equal(artifactTabKey({kind: 'document', id: 'a', revisionId: 'rev-1'}), 'document:a');
  assert.equal(artifactTabKey({kind: 'file', id: 'f', revisionId: 'rev-1'}), 'file:f');
  assert.equal(artifactTabKey(draft()), 'email_draft:' + accountId + ':draft-1');
});

test('a single click previews in one tab that another single click replaces', () => {
  const first = previewArtifactTab(emptyArtifactTabs(), document('a'));
  assert.deepEqual(first, {tabs: [document('a')], active: 0, preview: 0});
  const other = previewArtifactTab(first, file('f'));
  assert.deepEqual(other, {tabs: [file('f')], active: 0, preview: 0});
  // Another preview holds the same place beside tabs that stay, and only the preview leaves.
  const pinned = addArtifactTab(other, document('b'));
  assert.deepEqual(pinned, {tabs: [file('f'), document('b')], active: 1, preview: 0});
  const replaced = previewArtifactTab(pinned, draft());
  assert.deepEqual(replaced.tabs.map(artifactTabKey), ['email_draft:' + accountId + ':draft-1', 'document:b']);
  assert.equal(replaced.active, 0);
  assert.equal(replaced.preview, 0);
  // Choosing a tab that is already open only shows it; it does not replace the preview or become pinned.
  assert.deepEqual(previewArtifactTab(pinned, document('b')), {...pinned, active: 1});
  assert.deepEqual(previewArtifactTab(pinned, file('f')), {...pinned, active: 0});
});

test('opening a preview tab for keeps pins it where it is', () => {
  const previewed = previewArtifactTab(emptyArtifactTabs(), document('a'));
  const pinned = addArtifactTab(previewed, document('a'));
  assert.deepEqual(pinned, {tabs: [document('a')], active: 0});
  assert.equal('preview' in pinned, false);
  const next = previewArtifactTab(pinned, file('f'));
  assert.deepEqual(next.tabs.map(artifactTabKey), ['document:a', 'file:f']);
  assert.equal(next.preview, 1);
  // A tab that was replaced by a more recently previewed file takes the current target and its place.
  const moved = previewArtifactTab(next, document('b'));
  assert.deepEqual(moved.tabs.map(artifactTabKey), ['document:a', 'document:b']);
  assert.equal(moved.active, 1);
  assert.equal(moved.preview, 1);
});

test('closing a tab keeps the preview at the target it names', () => {
  const record = {tabs: [document('a'), document('b'), document('c')], active: 2, preview: 2};
  const before = closeArtifactTab(record, 0);
  assert.equal(before.preview, 1);
  assert.equal(before.active, 1);
  assert.equal(closeArtifactTab(record, 1).preview, 1);
  assert.equal('preview' in closeArtifactTab(record, 2), false);
  assert.equal(closeArtifactTab(record, 1).active, 1);
  assert.deepEqual(activateArtifactTab(record, 0), {...record, active: 0});
});

test('the preview tab is kept with the record and an unusable index is dropped', () => {
  const storage = memoryStorage();
  writeArtifactTabs(storage, 'library', {tabs: [document('a'), file('f')], active: 1, preview: 0});
  assert.deepEqual(readArtifactTabs(storage, 'library'), {tabs: [document('a'), file('f')], active: 1, preview: 0});
  writeArtifactTabs(storage, 'library', emptyArtifactTabs());
  const stored = JSON.stringify({library: {tabs: [document('a')], active: 0, preview: 4}});
  assert.deepEqual(readArtifactTabs(memoryStorage(stored), 'library'), {tabs: [document('a')], active: 0});
});
