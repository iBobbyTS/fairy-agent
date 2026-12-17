import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anchoredBranch, parseChatLocation, recordsLanding } from '../src/ui/chat-location.ts';

const threadId = '3f2a9c41-7d5e-4b8a-9c21-2d4e6f8a0b13';
const branchA = 'aaaaaaaa-1111-4111-8111-111111111111';
const branchB = 'bbbbbbbb-2222-4222-8222-222222222222';
const branchC = 'cccccccc-3333-4333-8333-333333333333';
const thread = { id: threadId, branches: [{ id: branchA }, { id: branchB }] };

test('a delegation result opens a branch even without a message', () => {
  assert.deepEqual(parseChatLocation('#chat/' + threadId + '/' + branchB),
    { kind: 'thread', threadId, branchId: branchB });
  assert.deepEqual(anchoredBranch(thread, [branchA], parseChatLocation('#chat/' + threadId + '/' + branchB)),
    { branchId: branchB, order: [branchB, branchA], record: true });
});

test('a memory or source link keeps its branch and message', () => {
  const location = parseChatLocation('#chat/' + threadId + '/' + branchA + '/42');
  assert.deepEqual(location, { kind: 'thread', threadId, branchId: branchA, messageId: 42 });
  assert.deepEqual(anchoredBranch(thread, [branchB], location),
    { branchId: branchA, messageId: 42, order: [branchA, branchB], record: true });
});

test('an already default branch is opened without recording it again', () => {
  assert.deepEqual(anchoredBranch(thread, [branchB, branchA], { threadId, branchId: branchB }),
    { branchId: branchB, order: [branchB, branchA], record: false });
  assert.equal(anchoredBranch(thread, [], { threadId, branchId: branchA }).record, false,
    'restoring a chat without a preference already recorded its first branch');
});

test('an anchor to another chat or a missing branch is ignored', () => {
  assert.equal(anchoredBranch(thread, [branchA], { threadId: branchC, branchId: branchB }), undefined);
  assert.equal(anchoredBranch(thread, [branchA], { threadId, branchId: branchC }), undefined);
  assert.equal(anchoredBranch(thread, [branchA], { threadId }), undefined);
  // An invalid branch neither opens nor records another branch; the restored branch stays what the user sees.
  assert.equal(recordsLanding([branchA], undefined), false);
});

test('one preference write records the branch the navigation landed on', () => {
  const first = anchoredBranch(thread, [], { threadId, branchId: branchB });
  assert.equal(first.record, true);
  assert.equal(recordsLanding([], first), true, 'a chat without a stored preference records its landing branch once');
  assert.equal(recordsLanding([], anchoredBranch(thread, [], { threadId, branchId: branchA })), true,
    'even when the landing branch is the original one, the deferred default has not been written yet');
  assert.equal(recordsLanding([branchA], anchoredBranch(thread, [branchA], { threadId, branchId: branchB })), true);
  assert.equal(recordsLanding([branchB, branchA], anchoredBranch(thread, [branchB, branchA], { threadId, branchId: branchB })), false,
    'the stored preference already names the landing branch');
  assert.equal(recordsLanding([], undefined), true, 'a plain chat link records the branch restoreSelection chose');
});

test('the list, project, plain thread and unknown forms stay distinct', () => {
  assert.deepEqual(parseChatLocation('#chat'), { kind: 'threads' });
  assert.deepEqual(parseChatLocation('#chat/project/' + threadId), { kind: 'project', projectId: threadId });
  assert.deepEqual(parseChatLocation('#chat/' + threadId), { kind: 'thread', threadId });
  assert.equal(parseChatLocation('#chat/not-a-thread'), undefined);
  assert.equal(parseChatLocation('#code/' + threadId), undefined);
  assert.deepEqual(parseChatLocation('#chat/' + threadId + '/' + branchA + '/99999999999999999999'),
    { kind: 'thread', threadId, branchId: branchA }, 'an unrepresentable message number does not become a message');
});
