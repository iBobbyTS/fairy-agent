import { mergeText } from '@agent/contracts/document-merge';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createArtifactEdits, replaceText } from '../dist/host/artifact-edits.mjs';
import { createArtifactStore } from '../dist/host/artifact-store.mjs';

const edit = (oldString, newString, replaceAll = false) => ({ oldString, newString, replaceAll });

test('a literal replacement needs one match, or replace_all for many', () => {
  assert.deepEqual(replaceText('# Plan\n\nalpha beta alpha', edit('beta', 'BETA')), { replaced: 1, markdown: '# Plan\n\nalpha BETA alpha' });
  assert.deepEqual(replaceText('alpha beta alpha', edit('alpha', 'A', true)), { replaced: 2, markdown: 'A beta A' });
  assert.deepEqual(replaceText('alpha', edit('alpha', '')), { replaced: 1, markdown: '' });
  // Matches do not overlap.
  assert.deepEqual(replaceText('aaaa', edit('aa', 'b', true)), { replaced: 2, markdown: 'bb' });
  assert.deepEqual(replaceText('alpha', edit('gamma', 'x')), { error: 'missing' });
  assert.deepEqual(replaceText('alpha', edit('', 'x', true)), { error: 'missing' });
  assert.deepEqual(replaceText('alpha alpha', edit('alpha', 'x')), { error: 'ambiguous', found: 2 });
});

test('a task edits a working copy, saves one version, and follows a document that changed elsewhere', async t => {
  const home = await mkdtemp(join(tmpdir(), 'chat-artifact-edits-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = createArtifactStore(join(home, 'artifacts.sqlite'));
  t.after(() => store.close());
  const edits = createArtifactEdits(store, (id, input) => store.edit(id, input, 'chat').document);
  const session = 'session-' + randomUUID();
  const doc = store.create({ title: 'Plan', markdown: '# Plan\n\nalpha\n\nbeta\n\ngamma' }, 'user');
  const head = () => store.read(doc.id);
  const change = (id, { oldString, newString, replaceAll }, save) => edits.edit(session, id,
    { old_string: oldString, new_string: newString, replace_all: replaceAll }, save,
    edits.working(session, id)?.baseRevisionId ?? store.read(id)?.revisionId ?? doc.revisionId);

  // Edits that save no version leave the library alone, and only this chat sees the working copy.
  const first = change(doc.id, edit('alpha', 'ALPHA'), false);
  assert.deepEqual(first, { id: doc.id, kind: 'document', title: 'Plan', revisionId: doc.revisionId, uncommitted: true, replaced: 1 });
  assert.equal(head().markdown, doc.markdown);
  assert.equal(head().revisionId, doc.revisionId);
  assert.equal(edits.working(session, doc.id).markdown, '# Plan\n\nALPHA\n\nbeta\n\ngamma');
  assert.equal(edits.working('another-chat', doc.id), undefined);
  assert.throws(() => change(randomUUID(), edit('alpha', 'x'), false), { status: 404 });
  assert.throws(() => change('not-an-id', edit('alpha', 'x'), false), { status: 400 });
  assert.throws(() => change(doc.id, edit('ALPHA ALPHA', 'x'), false), /was not found in “Plan”/);
  assert.throws(() => change(doc.id, edit('a', 'b'), false), /occurs 4 times in “Plan”/);
  assert.equal(edits.working(session, doc.id).markdown, '# Plan\n\nALPHA\n\nbeta\n\ngamma');

  // The edit that saves makes one version out of everything the task changed.
  const saved = change(doc.id, edit('beta', 'BETA'), true);
  assert.equal(saved.uncommitted, false);
  assert.equal(saved.revisionId, head().revisionId);
  assert.equal(head().markdown, '# Plan\n\nALPHA\n\nBETA\n\ngamma');
  assert.equal(store.revisions(doc.id).items.length, 2);
  assert.equal(edits.working(session, doc.id), undefined);
  // Nothing that was changed makes no version.
  const same = change(doc.id, edit('gamma', 'gamma'), true);
  assert.equal(same.revisionId, saved.revisionId);
  assert.equal(store.revisions(doc.id).items.length, 2);

  // A turn that ends with edits that changed nothing has nothing to save or to show.
  change(doc.id, edit('gamma', 'gamma'), false);
  assert.deepEqual(edits.settle(session), { saved: [], unsaved: [] });
  assert.equal(store.revisions(doc.id).items.length, 2);

  // A turn that ends with open edits saves them, as one version per document.
  const other = store.create({ title: 'Notes', markdown: 'one' }, 'user');
  change(doc.id, edit('gamma', 'GAMMA'), false);
  change(other.id, edit('one', 'two'), false);
  assert.deepEqual(edits.settle(session).unsaved, []);
  assert.equal(head().markdown, '# Plan\n\nALPHA\n\nBETA\n\nGAMMA');
  assert.equal(store.read(other.id).markdown, 'two');
  assert.equal(store.revisions(doc.id).items.length, 3);
  assert.deepEqual(edits.settle(session), { saved: [], unsaved: [] });

  // The user changed the document elsewhere while the task ran: the disjoint edits merge.
  change(doc.id, edit('GAMMA', 'Gamma'), false);
  store.edit(doc.id, { baseRevisionId: head().revisionId, markdown: head().markdown.replace('# Plan', '# Roadmap') }, 'user');
  assert.equal(edits.settle(session).saved.length, 1);
  assert.equal(head().markdown, '# Roadmap\n\nALPHA\n\nBETA\n\nGamma');

  // A replacement that no longer applies drops the changes and says so. The library keeps the user's version.
  change(doc.id, edit('Gamma', 'gamma'), false);
  store.edit(doc.id, { baseRevisionId: head().revisionId, markdown: head().markdown.replace('Gamma', 'delta') }, 'user');
  const dropped = edits.settle(session);
  assert.equal(dropped.saved.length, 0);
  assert.equal(dropped.unsaved.length, 1);
  assert.equal(dropped.unsaved[0].title, 'Plan');
  assert.match(dropped.unsaved[0].reason, /same text or title changed/);
  assert.equal(head().markdown, '# Roadmap\n\nALPHA\n\nBETA\n\ndelta');
  assert.deepEqual(edits.settle(session), { saved: [], unsaved: [] });
  // The same holds for an edit that asks to save.
  change(doc.id, edit('delta', 'DELTA'), false);
  store.edit(doc.id, { baseRevisionId: head().revisionId, markdown: head().markdown.replace('delta', 'epsilon') }, 'user');
  assert.throws(() => change(doc.id, edit('BETA', 'beta'), true), /same text or title changed/);
  assert.equal(edits.working(session, doc.id), undefined);
  assert.equal(head().markdown, '# Roadmap\n\nALPHA\n\nBETA\n\nepsilon');

  // A deleted chat leaves nothing open behind.
  change(doc.id, edit('epsilon', 'EPSILON'), false);
  edits.discard(session);
  assert.deepEqual(edits.settle(session), { saved: [], unsaved: [] });
});

test('failed proposals never create or mutate a working copy, even at settlement', t => {
  const store = createArtifactStore(':memory:');
  t.after(() => store.close());
  const edits = createArtifactEdits(store, (id, input) => store.edit(id, input, 'chat').document);
  const doc = store.create({ title: 'Initial', markdown: 'one\ntwo' }, 'user');
  const change = args => edits.edit('s', doc.id, args, false, doc.revisionId);
  assert.throws(() => change({ old_string: 'one', new_string: 'oops', title: '  ' }), { status: 400 });
  assert.throws(() => change({ old_string: 'missing', new_string: 'oops' }), { status: 409 });
  assert.equal(edits.working('s', doc.id), undefined);
  change({ text: 'one\nvalid' });
  assert.throws(() => change({ text: 'invalid', title: 'x'.repeat(241) }), { status: 400 });
  store.edit(doc.id, { baseRevisionId: doc.revisionId, title: 'Human', markdown: 'first\ntwo' }, 'user');
  const {saved, unsaved} = edits.settle('s');
  assert.deepEqual(unsaved, []);
  assert.equal(saved[0].title, 'Human');
  assert.equal(saved[0].markdown, 'first\nvalid');
});

test('model-first commits retain unrelated edits and yield to the person on the same line and title', t => {
  const store = createArtifactStore(':memory:');
  t.after(() => store.close());
  const doc = store.create({ title: 'Title', markdown: 'a\nb\nc' }, 'user');
  const baseRevisionId = doc.revisionId;
  store.edit(doc.id, { baseRevisionId, title: 'Model', markdown: 'A\nB\nc' }, 'chat');
  const {document} = store.edit(doc.id, { baseRevisionId, title: 'Human', markdown: 'a\n手工\nc' }, 'user');
  assert.equal(document.title, 'Human');
  assert.equal(document.markdown, 'A\n手工\nc');
  assert.throws(() => store.edit(doc.id, {baseRevisionId, title: 'Other'}, 'user'), {status: 409});
  assert.throws(() => store.edit(doc.id, {baseRevisionId, title: 'Other'}, 'ambient'), {status: 409});
  assert.equal(store.revisions(doc.id).items.length, 3);
});

test('merging compares line ranges and insertion gaps, not syntax or literal matches on the latest text', () => {
  const base = 'x\ny\nz';
  assert.equal(mergeText(base, 'x\nnew\ny\nz', 'x\nY\nz', false), 'x\nnew\nY\nz');
  assert.equal(mergeText(base, 'x\nnew\ny\nz', 'x\nother\ny\nz', false), undefined);
  assert.equal(mergeText(base, 'x\nnew\ny\nz', 'x\nother\ny\nz', true), 'x\nother\ny\nz');
  assert.equal(mergeText(base, 'x\nz', 'x\nY\nz', false), undefined);
  assert.equal(mergeText(base, 'x\nz', 'X\ny\nz', false), 'X\nz');
  assert.equal(mergeText(base, 'x\ny\nY\nz', 'X\ny\nz', false), 'X\ny\nY\nz');
  assert.equal(mergeText(base, 'X\ny\nz', 'X\nY\nz', false), 'X\nY\nz');
  assert.equal(mergeText('a\r\nb\r\n', 'A\r\nb\r\n', 'a\r\n🌍\r\n', false), 'A\r\n🌍\r\n');
});

test('another human changing a separate line does not demote a human below a model', t => {
  const store = createArtifactStore(':memory:');
  t.after(() => store.close());
  const {id, revisionId: baseRevisionId} = store.create({title: 'Title', markdown: 'a\nb'}, 'user');
  const first = store.edit(id, {baseRevisionId, markdown: 'human\nb'}, 'user').document;
  store.edit(id, {baseRevisionId: first.revisionId, markdown: 'human\nmodel'}, 'ambient');
  const result = store.edit(id, {baseRevisionId, markdown: 'a\nmanual'}, 'user').document;
  assert.equal(result.markdown, 'human\nmanual');
});

test('a staged full edit never grants a newer unread base to the next edit', t => {
  const store = createArtifactStore(':memory:');
  t.after(() => store.close());
  const edits = createArtifactEdits(store, (id, input) => store.edit(id, input, 'chat').document);
  const {id, revisionId} = store.create({title: 'Title', markdown: 'a\nb'}, 'user');
  store.edit(id, {baseRevisionId: revisionId, markdown: 'mine\nb'}, 'user');
  const draft = edits.edit('s', id, {text: 'a\nbeta'}, false, revisionId);
  assert.equal(draft.revisionId, revisionId);
  edits.edit('s', id, {text: 'a\nfinished'}, true, draft.revisionId);
  assert.equal(store.read(id).markdown, 'mine\nfinished');
});
