import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachmentMessageTimeoutMs, attachmentPayload, clipboardFiles, confirmUploadBytes, maxAmbientAttachments,
  postAttachmentMessage, remainingAttachmentSlots, uploadedArtifact, uploadedTarget,
} from '../apps/web/src/ambient-upload.ts';
import {requestJson} from '../apps/web/src/ambient-api.ts';

test('an uploaded file is sent by the revision that was uploaded', () => {
  assert.deepEqual(uploadedArtifact({id: 'catalog-id', revisionId: 'uploaded-revision'}),
    {kind: 'file', id: 'uploaded-revision'});
  assert.deepEqual(uploadedArtifact({id: 'legacy-id'}), {kind: 'file', id: 'legacy-id'});
  assert.deepEqual(uploadedTarget({id: 'catalog-id', revisionId: 'uploaded-revision', name: 'report.pdf',
    mediaType: 'application/pdf'}),
  {kind: 'file', id: 'uploaded-revision', title: 'report.pdf', mediaType: 'application/pdf'});
});

test('a message carries only the fields that name an attachment', () => {
  const target = uploadedTarget({id: 'catalog-id', revisionId: 'uploaded-revision', name: 'report.pdf',
    mediaType: 'application/pdf'});
  assert.deepEqual(attachmentPayload(target), {kind: 'file', id: 'uploaded-revision'});
  assert.deepEqual(attachmentPayload({kind: 'document', id: 'doc-1', revisionId: 'rev-2', title: 'Plan'}),
    {kind: 'document', id: 'doc-1'});
  assert.deepEqual(attachmentPayload({kind: 'email_draft', accountId: 'account-1', draftId: 'draft-1', title: 'Inbox'}),
    {kind: 'email_draft', accountId: 'account-1', draftId: 'draft-1'});
});

test('one message carries at most eight files and links, counting uploads still being confirmed', () => {
  assert.equal(maxAmbientAttachments, 8);
  assert.equal(confirmUploadBytes, 100 * 1024 * 1024);
  assert.equal(remainingAttachmentSlots(0, 0, 0), 8);
  assert.equal(remainingAttachmentSlots(7, 1, 0), 0);
  assert.equal(remainingAttachmentSlots(2, 1, 2), 3);
  assert.equal(remainingAttachmentSlots(9, 0, 0), 0);
});

test('a message with attachments uses its own longer send deadline', async () => {
  const originalTimeout = AbortSignal.timeout;
  const originalFetch = globalThis.fetch;
  let deadline;
  let request;
  try {
    AbortSignal.timeout = milliseconds => {
      deadline = milliseconds;
      return new AbortController().signal;
    };
    globalThis.fetch = async (path, options) => {
      request = {path, options};
      return new Response(JSON.stringify({message: {id: 'sent-1'}}), {status: 202, headers: {'content-type': 'application/json'}});
    };
    const body = {text: 'hello', artifacts: [{kind: 'file', id: 'revision-1'}]};
    assert.deepEqual(await postAttachmentMessage('/api/ambient/assistants/a1/messages', body),
      {message: {id: 'sent-1'}});
    assert.equal(attachmentMessageTimeoutMs, 120_000);
    assert.equal(deadline, attachmentMessageTimeoutMs);
    assert.equal(request.path, '/api/ambient/assistants/a1/messages');
    assert.equal(request.options.method, 'POST');
    assert.deepEqual(JSON.parse(request.options.body), body);
    await requestJson('/api/ambient/assistants', 'POST', {});
    assert.equal(deadline, 15_000, 'other Ambient requests keep the 15 second default');
  } finally {
    AbortSignal.timeout = originalTimeout;
    globalThis.fetch = originalFetch;
  }
});

test('a pasted screenshot or copied file is read from the clipboard files or file items', () => {
  const image = new File(['image'], 'image.png', {type: 'image/png'});
  const report = new File(['report'], 'report.pdf', {type: 'application/pdf'});
  assert.deepEqual(clipboardFiles({files: [image], items: []}), [image]);
  assert.deepEqual(clipboardFiles({files: [], items: [
    {kind: 'string', getAsFile: () => null},
    {kind: 'file', getAsFile: () => report},
  ]}), [report]);
  assert.deepEqual(clipboardFiles(null), []);
});
