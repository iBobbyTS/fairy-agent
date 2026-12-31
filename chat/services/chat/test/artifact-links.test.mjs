import assert from 'node:assert/strict';
import { test } from 'node:test';
import { artifactKey, artifactLinkTarget, artifactLinks, pasteChatArtifacts, withoutArtifactLinks } from '../src/ui/artifact-links.ts';

// The same examples are pinned by the Portal, which writes the links.
const origin = 'http://127.0.0.1:8780';
const accountId = '0b5c5e2a-4b1e-4c84-9e39-1f6f0f9c2a11';
const documentId = 'c849b851-8f44-429b-89b9-4c4644904b9e';
const fileId = '7c53d0e1-2f6a-4b57-9a83-13579bdf2460';

test('a link names its artifact by kind and ID', () => {
  assert.deepEqual(artifactLinkTarget(origin + '/#artifacts/document/' + documentId, origin), { kind: 'document', id: documentId });
  assert.deepEqual(artifactLinkTarget(origin + '/#artifacts/file/' + fileId, origin), { kind: 'file', id: fileId });
  assert.equal(artifactLinkTarget(origin + '/#artifacts/file/' + fileId + '/', origin), undefined);
  assert.equal(artifactLinkTarget('https://fairy.ibobby.app/#artifacts/document/' + documentId, origin), undefined);
  assert.equal(artifactLinkTarget(origin + '/#artifacts/document/not-an-id', origin), undefined);
});

test('an email draft link carries its account and its exact draft ID', () => {
  const draftId = 'AQMkADRiMTA5ZWM3LTZiNjItNDg0ZS05NDg5LWQ5MjBjNGQxZjBmOALTCgA=';
  const target = artifactLinkTarget(origin + '/#artifacts/email_draft/' + accountId + '/' + Buffer.from(draftId).toString('base64url'), origin);
  assert.deepEqual(target, { kind: 'email_draft', accountId, draftId });
  assert.equal(artifactKey(target), 'email_draft:' + accountId + ':' + draftId);
  assert.equal(artifactLinkTarget(origin + '/#artifacts/email_draft/' + accountId + '/not-base64!', origin), undefined);
});

test('only canonical links with a provider draft ID can leave the message text', () => {
  const prefix = origin + '/#artifacts/email_draft/' + accountId + '/';
  const link = id => prefix + Buffer.from(id).toString('base64url');
  for (const id of ['abc+1/2=', 'a'.repeat(1024)]) {
    assert.deepEqual(artifactLinkTarget(link(id), origin), { kind: 'email_draft', accountId, draftId: id });
  }
  for (const href of [link('bad id'), link('非 ASCII'), link('x'.repeat(1025)), prefix + 'YR']) {
    assert.equal(artifactLinkTarget(href, origin), undefined);
    assert.equal(withoutArtifactLinks(href, artifactLinks(href, origin)), href);
  }
});

test('the eighth attachment deduplicates its links without consuming overflow', () => {
  const attached = Array.from({ length: 7 }, (_, i) => ({ kind: 'email_draft', accountId, draftId: `draft-${i}` }));
  const document = { kind: 'document', id: documentId };
  const docLink = origin + '/#artifacts/document/' + documentId;
  const fileLink = origin + '/#artifacts/file/' + fileId;
  const text = `Read (${docLink}), ${docLink} then ${fileLink}.`;
  assert.deepEqual(pasteChatArtifacts(text, attached, origin), {
    targets: [document], rest: `Read (),  then ${fileLink}.`, overflow: true,
  });
  assert.deepEqual(pasteChatArtifacts(text, [...attached, document], origin), {
    targets: [], rest: `Read (),  then ${fileLink}.`, overflow: true,
  });
});

test('pasted text yields its links and leaves the punctuation that follows', () => {
  const text = 'Read http://127.0.0.1:8780/#artifacts/document/' + documentId + '. Then (' + origin + '/#artifacts/file/' + fileId +
    ') and https://example.com/#artifacts/document/' + documentId + ' end.';
  const links = artifactLinks(text, origin);
  assert.deepEqual(links.map(link => artifactKey(link.target)), ['document:' + documentId, 'file:' + fileId]);
  assert.equal(withoutArtifactLinks(text, links), 'Read . Then () and https://example.com/#artifacts/document/' + documentId + ' end.');
  assert.deepEqual(artifactLinks('No address, or only https://example.com/page.', origin), []);
});
