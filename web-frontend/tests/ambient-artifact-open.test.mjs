import test from 'node:test';
import assert from 'node:assert/strict';
import {artifactCardKey, newOpenArtifacts} from '../apps/web/src/ambient-api.ts';

const accountId = '0b5c5e2a-4b1e-4c84-9e39-1f6f0f9c2a11';
const document = (id, extra = {}) => ({kind: 'document', id, ...extra});
const draft = (draftId, extra = {}) => ({kind: 'email_draft', accountId, draftId, ...extra});
const message = (...artifacts) => ({id: 'message-1', role: 'assistant', text: '', createdAt: '2026-12-08T00:00:00Z', artifacts});

test('only cards that appeared with open are reported', () => {
  const previous = new Set([artifactCardKey(document('seen'))]);
  const next = [message(document('seen'), document('fresh', {open: true}), document('quiet'),
    draft('draft-1', {open: true}))];
  assert.deepEqual(newOpenArtifacts(next, previous).map(artifactCardKey),
    ['document:fresh', 'email_draft:' + accountId + ':draft-1']);
});

test('a card seen in an earlier poll is not reported again', () => {
  const previous = new Set(['document:fresh']);
  assert.deepEqual(newOpenArtifacts([message(document('fresh', {open: true}))], previous), []);
});

test('the same target appears once per poll', () => {
  const cards = newOpenArtifacts([message(document('a', {open: true}), document('a', {open: true}))], new Set());
  assert.equal(cards.length, 1);
  assert.equal(artifactCardKey(cards[0]), 'document:a');
});

test('messages without artifacts report nothing', () => {
  assert.deepEqual(newOpenArtifacts([message(), {id: 'm2', role: 'assistant', text: '', createdAt: '2026-12-08T00:00:00Z'}], new Set()), []);
  assert.equal(artifactCardKey(draft('draft-1')), 'email_draft:' + accountId + ':draft-1');
});
