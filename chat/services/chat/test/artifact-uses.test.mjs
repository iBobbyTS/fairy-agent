import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lastUses, newest } from '../dist/host/artifact-uses.mjs';
import { project } from '../dist/host/projection.mjs';

const text = value => ({ type: 'text', text: value });
const event = (seq, type, data) => ({ seq, time: Date.UTC(2026, 11, 10, 0, 0, seq), type, data });
const start = seq => event(seq, 'turn/start', { turn: 'turn-' + seq });
const finish = seq => event(seq, 'turn/end', { reason: { kind: 'completed' } });
const answer = (seq, value) => event(seq, 'assistant/message', { message: { content: [text(value)] } });
// A message that carries files names them in its blocks, and the file store says which files a message carries.
const upload = (seq, files) => event(seq, 'user/message', { id: 'message-' + seq, source: { kind: 'user' },
  content: [text('see attached'), ...files.map(id => ({ type: 'file', id }))] });
const attached = (...artifacts) => [text('[Artifacts the user attached to this message]\n' + artifacts.map(item => JSON.stringify(item)).join('\n'))];
const delivered = (seq, artifact) => [
  event(seq, 'tool/call', { callId: 'call-' + seq, name: 'artifact_edit', arguments: '{}' }),
  event(seq + 1, 'tool/result', { meta: { kind: 'chat-artifact', artifact },
    message: { source: { callId: 'call-' + seq }, content: [] } }),
];
const transcript = (events, filesOf) => project(events, { busy: false, canStop: false, interactions: [], draft: null,
  filesForMessage: id => filesOf[id] });

test('each file and document is found at the message that carries it last', () => {
  const documentId = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1';
  const document = { kind: 'document', id: documentId, revisionId: 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1', title: 'Plan' };
  const events = [start(0), upload(1, ['f1']), finish(2), start(3),
    event(4, 'user/message', { id: 'message-4', source: { kind: 'user' }, content: attached(document) }),
    ...delivered(5, document), finish(7),
    start(8), upload(9, ['f1', 'f2']), answer(10, 'done'), finish(11)];
  const { rows } = transcript(events, { 'message-1': ['f1'], 'message-9': ['f1', 'f2'] });
  const times = new Map(events.map(item => [item.seq, item.time]));
  // The file is carried by the message that carries it last, the document by the card the answer delivered after the
  // message it was attached to.
  assert.deepEqual([...lastUses(rows, id => times.get(id))], [
    ['file:f1', { messageId: 9, at: times.get(9) }],
    ['document:' + documentId, { messageId: 6, at: times.get(6) }],
    ['file:f2', { messageId: 9, at: times.get(9) }],
  ]);
  // A file that is no longer carried, as one whose message was removed, is not found.
  assert.deepEqual([...lastUses(rows, () => undefined).values()], [
    { messageId: 9, at: 0 }, { messageId: 6, at: 0 }, { messageId: 9, at: 0 }]);
});

test('a file an answer delivers is shown with that answer and is no use of its own', () => {
  const exported = 'f9f9f9f9-f9f9-4f9f-8f9f-f9f9f9f9f9f9';
  const { rows } = transcript([start(0), upload(1, ['f1']),
    event(2, 'tool/call', { callId: 'call', name: 'run_python', arguments: '{}' }),
    event(3, 'tool/result', { meta: { kind: 'chat-python-deliveries', fileIds: [exported] },
      message: { source: { callId: 'call' }, content: [text('Done')] } }),
    answer(4, 'here'), finish(5)], { 'message-1': ['f1'] });
  assert.equal(rows.filter(row => row.role === 'delivery').length, 1);
  assert.deepEqual([...lastUses(rows, () => 0).keys()], ['file:f1']);
});

test('of uses at one time, as a message that branches of a chat inherited, the one given last is taken', () => {
  const early = { messageId: 1, at: 10 };
  const late = { messageId: 2, at: 20 };
  assert.equal(newest([early, undefined, late]), late);
  assert.equal(newest([late, early]), late);
  assert.equal(newest([early, { messageId: 3, at: 10 }]).messageId, 3);
  assert.equal(newest([undefined]), undefined);
  assert.equal(newest([]), undefined);
});
