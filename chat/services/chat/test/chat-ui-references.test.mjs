import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatReference, referenceHref, referencePoint, referenceQuery, splitChatReferences } from '../src/ui/chat-references.ts';

const threadId = '3f2a9c41-7d5e-4b8a-9c21-2d4e6f8a0b13';
const branchA = 'aaaaaaaa-1111-4111-8111-111111111111';
const branchB = 'bbbbbbbb-2222-4222-8222-222222222222';

test('a body hit reference carries its branch and message', () => {
  assert.equal(chatReference('Weekly review', threadId, branchA, 42),
    '#[Weekly review](#chat/' + threadId + '/' + branchA + '/42)');
});

test('a title hit names the default branch, not the newest one', () => {
  const original = 'dddddddd-4444-4444-8444-444444444444';
  const edited = 'eeeeeeee-5555-4555-8555-555555555555';
  const regenerated = 'ffffffff-6666-4666-8666-666666666666';
  const branches = [{ id: original }, { id: edited }, { id: regenerated }];
  assert.deepEqual(referencePoint({ branches, visitedBranches: [edited, regenerated] }),
    { branchId: edited, messageId: undefined }, 'the branch the user opened last wins');
  assert.deepEqual(referencePoint({ branches, visitedBranches: ['missing'] }),
    { branchId: original, messageId: undefined }, 'a stale visit falls back to the original branch');
  assert.deepEqual(referencePoint({ branches }), { branchId: original, messageId: undefined });
  assert.deepEqual(referencePoint({ branches, hit: { branchId: regenerated, messageId: 42 } }),
    { branchId: regenerated, messageId: 42 }, 'a body hit keeps its own branch and message');
});

test('a title hit reference carries the chosen branch', () => {
  const text = chatReference('Weekly review', threadId, branchB) + ' please compare';
  assert.equal(text, '#[Weekly review](#chat/' + threadId + '/' + branchB + ') please compare');
  assert.deepEqual(splitChatReferences(text), [
    { text: '' },
    { text: '#Weekly review', threadId, branchId: branchB, messageId: undefined },
    { text: ' please compare' },
  ]);
});

test('both reference shapes render back to their own branch', () => {
  const source = { threadId, branchId: branchA, messageId: 42 };
  assert.equal(referenceHref({ threadId, branchId: branchA, messageId: '42' }, [source]),
    '#chat/' + threadId + '/' + branchA + '/42');
  assert.equal(referenceHref({ threadId, branchId: branchB }, [{ threadId, branchId: branchB, messageId: 7 }]),
    '#chat/' + threadId + '/' + branchB + '/7', 'a branch-only reference opens the branch');
  assert.equal(referenceHref({ threadId }), '#chat/' + threadId);
});

test('hashes in ordinary text and Markdown headings do not start a chat reference', () => {
  for (const text of ['请介绍 C#', 'F# 语言', 'https://example.org/p#title', 'issue#123', '## 标题', '# 标题']) {
    assert.equal(referenceQuery(text, text.length), undefined, text);
  }
  assert.deepEqual(referenceQuery('C#\n#weekly review', 17), { start: 3, end: 17, query: 'weekly review' });
});

test('the reference trigger reads the token being typed', () => {
  assert.deepEqual(referenceQuery('compare #indigo', 15), { start: 8, end: 15, query: 'indigo' });
  assert.equal(referenceQuery('compare indigo', 14), undefined);
  assert.deepEqual(referenceQuery('#', 1), { start: 0, end: 1, query: '' });
});
