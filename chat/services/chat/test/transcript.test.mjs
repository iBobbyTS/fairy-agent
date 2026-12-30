import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTranscript, CONTINUE_SOURCE, STEER_SOURCE } from '../dist/host/projection.mjs';
import { searchableMessages } from '../dist/host/search.mjs';
import { transcriptPage } from '../dist/host/transcript.mjs';

function fixture(turnCount) {
  const events = [];
  function event(type, data) {
    const seq = events.length;
    events.push({ type, seq, time: seq, data });
  }
  function prompt(text, kind = 'user') {
    event('user/message', { source: { kind }, content: [{ type: 'text', text }] });
  }
  function answer(text) {
    event('assistant/message', { message: { content: [{ type: 'text', text }] } });
  }
  for (let index = 0; index < turnCount; index++) {
    event('turn/start', { turn: index });
    prompt('Prompt ' + index);
    if (index === 24) {
      event('tool/call', { name: 'web_search', callId: 'test-call', arguments: '{}' });
      event('tool/result', { message: { source: { callId: 'test-call' } } });
      prompt('Insert specific instructions', STEER_SOURCE);
    }
    answer('Answer ' + index);
    event('turn/end', { reason: { kind: index === 23 ? 'max-tokens' : 'completed' } });
    if (index === 23) {
      event('turn/start', { turn: index });
      prompt('continue', CONTINUE_SOURCE);
      answer('Answer 23 continued');
      event('turn/end', { reason: { kind: 'completed' } });
    }
  }
  return events;
}

test('history pages preserve whole visible turns and support seeking an old message', () => {
  const events = fixture(60);
  const { rows, starts } = buildTranscript(events, { busy: false });
  const latest = transcriptPage(rows, starts);
  assert.equal(latest.rows.find(row => row.role === 'user').text, 'Prompt 36');
  assert.equal(latest.after, null);
  const previous = transcriptPage(rows, starts, { before: latest.before });
  assert.equal(previous.after, latest.before);
  assert.equal(previous.rows.find(row => row.role === 'user').text, 'Prompt 12');
  assert.ok(previous.rows.some(row => row.text === 'Answer 23 continued'));
  assert.ok(previous.rows.some(row => row.role === 'work'));
  assert.ok(previous.rows.some(row => row.steering && row.text === 'Insert specific instructions'));
  assert.equal(previous.rows.find(row => row.text === 'Prompt 24').canEdit, true);
  assert.equal(previous.rows.find(row => row.text === 'Answer 24').canFork, true);
  assert.equal(previous.rows.find(row => row.text === 'Answer 24').canRegenerate, false);
  assert.ok(searchableMessages(events).some(row => row.text === 'Insert specific instructions'));
  const old = transcriptPage(rows, starts, { before: previous.before });
  assert.equal(old.before, null);
  assert.deepEqual([...old.rows, ...previous.rows, ...latest.rows], rows);
  const sought = transcriptPage(rows, starts, { message: old.rows[1].id });
  assert.equal(sought.before, null);
  assert.ok(sought.rows.some(row => row.id === old.rows[1].id));
  const next = transcriptPage(rows, starts, { after: sought.after });
  assert.equal(next.rows.at(0)?.text, 'Prompt 24');
  assert.ok(next.rows.every(row => row.id >= sought.after));
  const last = transcriptPage(rows, starts, { after: next.after });
  assert.equal(last.rows.at(0)?.text, 'Prompt 48');
  assert.equal(last.after, null);
  assert.deepEqual([...sought.rows, ...next.rows, ...last.rows], rows);
  assert.equal(transcriptPage(rows, starts, { after: Number.MAX_SAFE_INTEGER }).rows.length, 0);
});

test('streaming drafts reuse the cached completed history and only decorate the active tool row', () => {
  const events = fixture(30);
  const id = events.length;
  events.push(
    { seq: id, time: 100, type: 'turn/start', data: { turn: 31 } },
    { seq: id + 1, time: 110, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Next' }] } },
    { seq: id + 2, time: 140, type: 'tool/call', data: { name: 'web_search', callId: 'last-call', arguments: '{}' } },
  );
  const view = buildTranscript(events, { busy: true });
  const window = transcriptPage(view.rows, view.starts);
  const working = view.live({ canStop: true, interactions: [], draft: 'Working', draftCallsTools: true }, window.rows);
  const answering = view.live({ canStop: true, interactions: [], draft: 'Answering', draftStartedAt: 170 }, window.rows);
  assert.equal(working.rows[0], answering.rows[0]);
  assert.equal(working.rows.at(-1).draft, 'Working');
  assert.equal(answering.rows.at(-1).active, false);
  assert.equal(answering.rows.at(-1).durationMs, 70);
  assert.equal(answering.draft, 'Answering');
});
