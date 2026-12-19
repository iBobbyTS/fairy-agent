import assert from 'node:assert/strict';
import { test } from 'node:test';
import { project } from '../dist/host/projection.mjs';
import { publishAnswerPart, PUBLISH_PART } from '../dist/host/published-answer.mjs';
import { searchableMessages } from '../dist/host/search.mjs';
import { captureTurn } from '../dist/host/memory-turn.mjs';

function turn() {
  const events = [];
  const add = (type, data) => events.push({ seq: events.length, time: events.length * 100, type, data });
  const text = text => ({ type: 'text', text });
  const start = () => {
    add('turn/start', {});
    add('user/message', { id: 'prompt', source: { kind: 'user' }, content: [text('question')] });
  };
  const call = (callId, name = PUBLISH_PART) => add('tool/call', { callId, name, arguments: '{}' });
  const result = (callId, markdown, isError = false) => add('tool/result', {
    message: { source: { callId }, content: [text('private receipt')], isError },
    meta: { kind: 'chat-answer-part', markdown },
  });
  const answer = (value, working = false) => add('assistant/message', { message: {
    content: [text(value), ...(working ? [{ type: 'tool-call' }] : [])],
  } });
  const end = (kind = 'completed') => add('turn/end', { reason: { kind } });
  const snapshot = (busy = true) => project(events, { busy, canStop: busy, interactions: [], draft: null });
  const replies = () => snapshot(false).rows.filter(row => row.role === 'assistant');
  const memory = () => {
    const captured = [];
    events.forEach(captureTurn({ ingest: input => captured.push(input), user() {} }, 'thread', 'branch', 'prompt', false));
    return captured[0].assistant;
  };
  start();
  return { events, start, call, result, answer, end, snapshot, replies, memory };
}

test('publication is durable through tool work and joins the final reply exactly once', () => {
  const t = turn();
  t.call('a');
  assert.equal(t.replies().length, 0);
  t.result('a', 'First');
  t.result('a', 'duplicate');
  t.answer('Looking up details', true);
  t.call('lookup', 'web_search');
  const partial = t.snapshot().rows.at(-1);
  assert.equal(partial.text, 'First');
  assert.equal(t.snapshot().answerId, partial.id);
  assert.equal(t.snapshot().draftOwner, partial.id);
  assert.ok(partial.partial && !partial.canRegenerate);
  assert.deepEqual(t.snapshot().rows.at(-1), partial);
  t.result('lookup', 'untrusted');
  t.call('b');
  t.result('b', 'Second');
  t.answer('Last');
  t.end();
  const rows = t.replies();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].publishedParts, [5, 6]);
  assert.ok(rows[0].canRegenerate && !rows[0].partial);
  assert.equal(rows[0].text, 'First\n\nSecond\n\nLast');
  assert.equal(t.memory(), rows[0].text);
  assert.equal(searchableMessages(t.events).at(-1).text, rows[0].text);
  assert.doesNotMatch(JSON.stringify(t.snapshot()), /duplicate|private receipt|untrusted/);
});

test('interruption keeps only confirmed parts and cannot leak them into the next turn', () => {
  const t = turn();
  t.call('bad'); t.result('bad', 'discarded', true);
  t.call('good'); t.result('good', 'Kept');
  t.call('incomplete'); t.end('aborted');
  assert.equal(t.snapshot(false).outcome, 'stopped');
  assert.equal(t.memory(), '');
  assert.equal(searchableMessages(t.events).at(-1).text, 'Kept');
  t.start(); t.result('incomplete', 'stale'); t.answer('Next'); t.end();
  assert.deepEqual(t.replies().map(r => r.text), ['Kept', 'Next']);
  assert.equal(t.replies()[0].partial, true);
});

test('literal repeated prefix is not displayed twice; unrelated similar text survives', () => {
  const t = turn();
  t.call('a'); t.result('a', 'Intro');
  t.call('retry'); t.result('retry', 'Intro');
  t.answer('Intro\n\nIntroduction'); t.end();
  assert.equal(t.replies()[0].text, 'Intro\n\nIntroduction');
});

test('publish tool accepts markdown but not blank or interactive output', async () => {
  const run = markdown => publishAnswerPart.execute({ markdown }, { signal: new AbortController().signal });
  for (const input of [' ', '```openui-v1\nroot = Col([])\n```', 'x'.repeat(12001)]) await assert.rejects(run(input));
  await run('**Useful** $x = 1$');
});
