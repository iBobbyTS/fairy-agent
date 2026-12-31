import test from 'node:test';
import assert from 'node:assert/strict';
import {
  artifactHash, artifactHref, artifactLinkTarget, artifactLinks, chatMessageHash, pasteArtifactLinks, withoutArtifactLinks,
} from '../apps/web/src/artifact-links.ts';
import {remainingAttachmentSlots} from '../apps/web/src/ambient-upload.ts';

const origin = 'http://127.0.0.1:8780';
const accountId = '0b5c5e2a-4b1e-4c84-9e39-1f6f0f9c2a11';
const documentId = 'c849b851-8f44-429b-89b9-4c4644904b9e';
const fileId = '7c53d0e1-2f6a-4b57-9a83-13579bdf2460';
const document = {kind: 'document', id: documentId};
const file = {kind: 'file', id: fileId};
const draft = {kind: 'email_draft', accountId, draftId: 'AQMkADRiMTA5ZWM3LTZiNjItNDg0ZS05NDg5LWQ5MjBjNGQxZjBmOALTCgA='};

test('a link carries the kind and the ID of its artifact', () => {
  assert.equal(artifactHash(document), '#artifacts/document/' + documentId);
  assert.equal(artifactHash(file), '#artifacts/file/' + fileId);
  assert.equal(artifactHref(document, origin + '/?from=notification#chat'), origin + '/' + artifactHash(document));
  assert.deepEqual(artifactLinkTarget(origin + '/#artifacts/document/' + documentId, origin), document);
  assert.deepEqual(artifactLinkTarget(origin + '/#artifacts/file/' + fileId + '/', origin), undefined);
});

test('an email draft link carries its account and the exact draft ID', () => {
  const href = artifactHref(draft, origin + '/');
  assert.equal(href, origin + '/#artifacts/email_draft/' + accountId + '/' + Buffer.from(draft.draftId).toString('base64url'));
  assert.deepEqual(artifactLinkTarget(href, origin), draft);
  assert.equal(artifactLinkTarget(origin + '/#artifacts/email_draft/' + accountId + '/not-base64!', origin), undefined);
  assert.equal(artifactLinkTarget(origin + '/#artifacts/email_draft/account/' + Buffer.from('d').toString('base64url'), origin), undefined);
});

test('invalid provider draft IDs stay in text alongside valid links', () => {
  const invalid = artifactHref({...draft, draftId: 'bad id'}, origin);
  const valid = artifactHref({...draft, draftId: 'abc+1/2='}, origin);
  const text = `(${invalid}) ${valid}。`;
  const links = artifactLinks(text, origin);
  assert.deepEqual(links.map(link => link.target), [{...draft, draftId: 'abc+1/2='}]);
  assert.equal(withoutArtifactLinks(text, links), `(${invalid}) 。`);
});

test('a chat is opened at the message that carries an artifact last, by what has the shape Chat gives them', () => {
  const branchId = '3f2a9c41-7d5e-4b8a-9c21-2d4e6f8a0b13';
  const use = {threadId: documentId, branchId, messageId: 42};
  assert.equal(chatMessageHash(use), '#chat/' + documentId + '/' + branchId + '/42');
  assert.equal(chatMessageHash({...use, messageId: 0}), '#chat/' + documentId + '/' + branchId + '/0');
  // What the service did not name in full opens no conversation, rather than another one.
  for (const broken of [{...use, threadId: 'thread-fixture'}, {...use, branchId: ''}, {...use, messageId: -1},
    {...use, messageId: 1.5}, {...use, messageId: '42'}, {...use, messageId: undefined}]) {
    assert.equal(chatMessageHash(broken), undefined, JSON.stringify(broken));
  }
});

test('Ambient reserves slots for uploads and confirmations before consuming pasted links', () => {
  const existing = artifactHref(document, origin);
  const foreign = artifactHref(file, 'https://example.com/');
  const next = artifactHref(file, origin);
  const extra = artifactHref(draft, origin);
  const text = `${existing} ${foreign} ${next}。 ${extra}`;
  const slots = remainingAttachmentSlots(1, 4, 2);
  assert.deepEqual(pasteArtifactLinks(text, origin, [document], slots), {
    targets: [file], rest: ` ${foreign} 。 ${extra}`, overflow: true,
  });
  assert.deepEqual(pasteArtifactLinks(`Again ${existing}`, origin, [document], 0), {
    targets: [], rest: 'Again ', overflow: false,
  });
  assert.deepEqual(pasteArtifactLinks(extra, origin, [document], remainingAttachmentSlots(1, 5, 2)),
    {targets: [], rest: extra, overflow: true});
});

test('the address of another site is not an internal link', () => {
  const path = '/#artifacts/document/' + documentId;
  assert.equal(artifactLinkTarget('https://fairy.ibobby.app' + path, origin), undefined);
  assert.equal(artifactLinkTarget('http://127.0.0.1:8781' + path, origin), undefined);
  assert.equal(artifactLinkTarget('See ' + origin + path, origin), undefined);
});

test('pasted text yields its internal links without the punctuation that follows them', () => {
  const links = artifactLinks('Read http://127.0.0.1:8780/#artifacts/document/' + documentId + '. Then this one: (' +
    origin + '/#artifacts/file/' + fileId + ') and https://example.com/#artifacts/document/' + documentId + ' end.', origin);
  assert.deepEqual(links.map(link => link.target), [document, file]);
  assert.equal(withoutArtifactLinks('Read http://127.0.0.1:8780/#artifacts/document/' + documentId + '. Then this one: (' +
    origin + '/#artifacts/file/' + fileId + ') and https://example.com/#artifacts/document/' + documentId + ' end.', links),
  'Read . Then this one: () and https://example.com/#artifacts/document/' + documentId + ' end.');
  assert.deepEqual(artifactLinks('No address here, or only https://example.com/page.', origin), []);
});
