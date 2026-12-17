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
  const edits = createArtifactEdits(store, (id, input) => store.edit(id, input, 'chat'));
  const session = 'session-' + randomUUID();
  const doc = store.create({ title: 'Plan', markdown: '# Plan\n\nalpha\n\nbeta\n\ngamma' }, 'user');
  const head = () => store.read(doc.id);

  // Edits that save no version leave the library alone, and only this chat sees the working copy.
  const first = edits.edit(session, doc.id, edit('alpha', 'ALPHA'), false);
  assert.deepEqual(first, { id: doc.id, kind: 'document', title: 'Plan', revisionId: doc.revisionId, uncommitted: true, replaced: 1 });
  assert.equal(head().markdown, doc.markdown);
  assert.equal(head().revisionId, doc.revisionId);
  assert.equal(edits.working(session, doc.id).markdown, '# Plan\n\nALPHA\n\nbeta\n\ngamma');
  assert.equal(edits.working('another-chat', doc.id), undefined);
  assert.throws(() => edits.edit(session, randomUUID(), edit('alpha', 'x'), false), { status: 404 });
  assert.throws(() => edits.edit(session, 'not-an-id', edit('alpha', 'x'), false), { status: 400 });
  assert.throws(() => edits.edit(session, doc.id, edit('ALPHA ALPHA', 'x'), false), /was not found in “Plan”/);
  assert.throws(() => edits.edit(session, doc.id, edit('a', 'b'), false), /occurs 4 times in “Plan”/);
  assert.equal(edits.working(session, doc.id).markdown, '# Plan\n\nALPHA\n\nbeta\n\ngamma');

  // The edit that saves makes one version out of everything the task changed.
  const saved = edits.edit(session, doc.id, edit('beta', 'BETA'), true);
  assert.equal(saved.uncommitted, false);
  assert.equal(saved.revisionId, head().revisionId);
  assert.equal(head().markdown, '# Plan\n\nALPHA\n\nBETA\n\ngamma');
  assert.equal(store.revisions(doc.id).items.length, 2);
  assert.equal(edits.working(session, doc.id), undefined);
  // Nothing that was changed makes no version.
  const same = edits.edit(session, doc.id, edit('gamma', 'gamma'), true);
  assert.equal(same.revisionId, saved.revisionId);
  assert.equal(store.revisions(doc.id).items.length, 2);

  // A turn that ends with edits that changed nothing has nothing to save or to show.
  edits.edit(session, doc.id, edit('gamma', 'gamma'), false);
  assert.deepEqual(edits.settle(session), { saved: [], unsaved: [] });
  assert.equal(store.revisions(doc.id).items.length, 2);

  // A turn that ends with open edits saves them, as one version per document.
  const other = store.create({ title: 'Notes', markdown: 'one' }, 'user');
  edits.edit(session, doc.id, edit('gamma', 'GAMMA'), false);
  edits.edit(session, other.id, edit('one', 'two'), false);
  assert.deepEqual(edits.settle(session).unsaved, []);
  assert.equal(head().markdown, '# Plan\n\nALPHA\n\nBETA\n\nGAMMA');
  assert.equal(store.read(other.id).markdown, 'two');
  assert.equal(store.revisions(doc.id).items.length, 3);
  assert.deepEqual(edits.settle(session), { saved: [], unsaved: [] });

  // The user changed the document elsewhere while the task ran: the replacements go onto the latest version.
  edits.edit(session, doc.id, edit('GAMMA', 'Gamma'), false);
  store.edit(doc.id, { baseRevisionId: head().revisionId, find: '# Plan', replace: '# Roadmap' }, 'user');
  assert.equal(edits.settle(session).saved.length, 1);
  assert.equal(head().markdown, '# Roadmap\n\nALPHA\n\nBETA\n\nGamma');

  // A replacement that no longer applies drops the changes and says so. The library keeps the user's version.
  edits.edit(session, doc.id, edit('Gamma', 'gamma'), false);
  store.edit(doc.id, { baseRevisionId: head().revisionId, find: 'Gamma', replace: 'delta' }, 'user');
  const dropped = edits.settle(session);
  assert.equal(dropped.saved.length, 0);
  assert.equal(dropped.unsaved.length, 1);
  assert.equal(dropped.unsaved[0].title, 'Plan');
  assert.match(dropped.unsaved[0].reason, /changed while it was being edited/);
  assert.equal(head().markdown, '# Roadmap\n\nALPHA\n\nBETA\n\ndelta');
  assert.deepEqual(edits.settle(session), { saved: [], unsaved: [] });
  // The same holds for an edit that asks to save.
  edits.edit(session, doc.id, edit('delta', 'DELTA'), false);
  store.edit(doc.id, { baseRevisionId: head().revisionId, find: 'delta', replace: 'epsilon' }, 'user');
  assert.throws(() => edits.edit(session, doc.id, edit('BETA', 'beta'), true), /changed while it was being edited/);
  assert.equal(edits.working(session, doc.id), undefined);
  assert.equal(head().markdown, '# Roadmap\n\nALPHA\n\nBETA\n\nepsilon');

  // A deleted chat leaves nothing open behind.
  edits.edit(session, doc.id, edit('epsilon', 'EPSILON'), false);
  edits.discard(session);
  assert.deepEqual(edits.settle(session), { saved: [], unsaved: [] });
});
