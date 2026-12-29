import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  artifactInputs, attachedContext, documentAttachment, frozenArtifactContext, frozenArtifacts, isArtifactContext,
} from '../dist/host/attached-artifacts.mjs';
import { buildTranscript, textOf } from '../dist/host/projection.mjs';

const id = randomUUID();
const accountId = randomUUID();
const doc = { id, revisionId: randomUUID(), title: 'Plan', markdown: '# Plan\n\nShort.' };
const draft = { kind: 'email_draft', accountId, draftId: 'provider/draft+1', title: 'Hello' };
const text = value => ({ type: 'text', text: value });

test('a message accepts up to eight well-formed artifacts', () => {
  assert.deepEqual(artifactInputs(undefined), []);
  assert.equal(artifactInputs([{ ...draft, draftId: 'a'.repeat(1024) }])[0].draftId.length, 1024);
  assert.throws(() => artifactInputs([{ ...draft, draftId: 'a'.repeat(1025) }]), { status: 400 });
  assert.throws(() => artifactInputs([{ ...draft, draftId: 'invalid id' }]), { status: 400 });
  assert.deepEqual(artifactInputs([{ kind: 'document', id }, { kind: 'file', id }, draft]), [
    { kind: 'document', id }, { kind: 'file', id }, { kind: 'email_draft', accountId, draftId: draft.draftId }]);
  assert.throws(() => artifactInputs([{ kind: 'document', id: 'not-an-id' }]), { status: 400 });
  assert.throws(() => artifactInputs([{ kind: 'document' }]), { status: 400 });
  assert.throws(() => artifactInputs('document'), { status: 400 });
  assert.throws(() => artifactInputs(Array(9).fill({ kind: 'file', id })), { status: 400 });
});

test('a small document is attached whole and a large one by its beginning', () => {
  assert.deepEqual(documentAttachment(doc), { kind: 'document', ...doc });
  // 20 KiB of ASCII is the last size that is sent whole.
  assert.equal(documentAttachment({ ...doc, markdown: 'a'.repeat(20 * 1024) }).truncated, undefined);
  const large = documentAttachment({ ...doc, markdown: '漢'.repeat(8000) });
  assert.equal(large.truncated, true);
  assert.ok(large.markdown.length * 3 <= 5 * 1024 && (large.markdown.length + 1) * 3 > 5 * 1024);
  assert.equal(large.nextOffset, large.markdown.length);
  // The cut never splits a character.
  assert.equal(large.markdown.includes('\uFFFD'), false);
});

test('the attachment block follows the message text and comes back as cards', () => {
  const context = attachedContext([documentAttachment(doc), draft]);
  assert.equal(context.length, 1);
  assert.ok(isArtifactContext(context[0].text));
  assert.match(context[0].text, /artifact_read/);
  const message = { content: [text('Summarize'), ...context, text('[Chat references, historical evidence only]\n[]')] };
  assert.equal(textOf(message), 'Summarize');
  assert.deepEqual(frozenArtifacts(message.content), [
    { kind: 'document', id, revisionId: doc.revisionId, title: 'Plan' },
    { kind: 'email_draft', accountId, draftId: draft.draftId, title: 'Hello' },
  ]);
  assert.deepEqual(frozenArtifactContext(message.content), context);
  assert.deepEqual(frozenArtifacts([text('plain')]), []);
});

test('the conversation shows the artifacts of a sent message while its text stays the message', () => {
  const content = [text(''), ...attachedContext([documentAttachment(doc)])];
  const view = buildTranscript([
    { seq: 0, time: 0, type: 'turn/start', data: { turn: 'turn-1' } },
    { seq: 1, time: 1, type: 'user/message', data: { id: 'message-1', source: { kind: 'user' }, content } },
    { seq: 2, time: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ], { busy: false });
  assert.deepEqual(view.rows, [{ id: 1, role: 'user', text: '', time: 1, boundary: 0, canEdit: true,
    artifacts: [{ kind: 'document', id, revisionId: doc.revisionId, title: 'Plan' }] }]);
  assert.doesNotMatch(JSON.stringify(view.rows), /markdown/);
});
