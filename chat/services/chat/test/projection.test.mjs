import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildForkSeed } from '../../../packages/runtime/session.mjs';
import { branchPoints, CONTINUE_SOURCE, STEER_SOURCE, lastAnswerEndAt, project } from '../dist/host/projection.mjs';
import { questionAnswer } from '../dist/host/interactions.mjs';

const text = value => ({ type: 'text', text: value });
const event = (seq, type, data) => ({ seq, time: seq, type, data });
const prompt = (seq, value, kind = 'user') => event(seq, 'user/message', {
  source: { kind }, content: [text(value)],
});
const answer = (seq, value) => event(seq, 'assistant/message', {
  stream: [{ hidden: 'PRIVATE_STREAM' }],
  message: { content: [{ type: 'reasoning', text: 'PRIVATE_THINKING' }, text(value)] },
});
const finish = seq => event(seq, 'turn/end', { reason: { kind: 'completed' } });
const start = seq => event(seq, 'turn/start', { turn: 'turn-' + seq });
const history = [
  start(0), prompt(1, 'original prompt'), answer(2, 'original answer'), finish(3),
  event(4, 'agent/inbox/spliced', { laterPrompt: 'second prompt' }),
  start(5), prompt(6, 'second prompt'), answer(7, 'second answer'), finish(8),
];

test('Python delivery metadata pins only declared files alongside a table', () => {
  const id = 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';
  const resourceId = 'c7c7c7c7-c7c7-47c7-87c7-c7c7c7c7c7c7';
  const meta = { kind: 'chat-python-deliveries', tableId: id, fileIds: [id], resourceByRevision: { [id]: resourceId } };
  const view = project([start(0), prompt(1, 'export'), event(2, 'tool/call', { callId: 'py', name: 'run_python', arguments: '{}' }),
    event(3, 'tool/result', { meta, message: { source: { callId: 'py' },
      content: [text('Chat deliverable: b6b6b6b6-b6b6-46b6-86b6-b6b6b6b6b6b6')] } }), finish(4)], { busy: false });
  assert.deepEqual(view.rows.filter(row => row.role === 'delivery').map(row => row.fileIds), [[id]]);
  assert.equal(view.rows.find(row => row.role === 'tables').tableId, id);
});

test('stdout alone cannot establish a file delivery', () => {
  const view = project([start(0), prompt(1, 'export'), event(2, 'tool/call', { callId: 'py', name: 'run_python', arguments: '{}' }),
    event(3, 'tool/result', { message: { source: { callId: 'py' },
      content: [text('Chat deliverable: b6b6b6b6-b6b6-46b6-86b6-b6b6b6b6b6b6')] } }), finish(4)], { busy: false });
  assert.equal(view.rows.some(row => row.role === 'delivery'), false);
});

test('Python table metadata replays only for successful Python calls', () => {
  const tableId = 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';
  const meta = { kind: 'chat-python-deliveries', fileIds: [], tableId };
  const timeline = [start(0), prompt(1, 'display a table'),
    event(2, 'tool/call', { callId: 'first', name: 'run_python', arguments: '{}' }),
    event(3, 'tool/result', { meta, message: { source: { callId: 'first' }, content: [text('Private stdout')] } }),
    event(4, 'tool/call', { callId: 'other', name: 'web_search', arguments: '{}' }),
    event(5, 'tool/result', { meta, message: { source: { callId: 'other' }, content: [] } }),
    event(6, 'tool/call', { callId: 'failed', name: 'run_python', arguments: '{}' }),
    event(7, 'tool/result', { meta, message: { source: { callId: 'failed' }, content: [], isError: true } }),
    answer(8, 'Done'), finish(9)];
  const view = project(timeline, { busy: false, canStop: false, interactions: [], draft: null });
  assert.deepEqual(view.rows.filter(row => row.role === 'tables'), [{ id: 3, role: 'tables', tableId }]);
  assert.doesNotMatch(JSON.stringify(view), /Private stdout/);
});

test('artifact cards replay pinned document and mailbox draft references without exposing tool payloads', () => {
  const accountId = 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';
  const document = { kind: 'document', id: accountId, revisionId: 'b6b6b6b6-b6b6-46b6-86b6-b6b6b6b6b6b6' };
  const draft = { kind: 'email_draft', accountId, draftId: 'provider/draft+id' };
  const results = (seq, name, artifact, isError = false) => [
    event(seq, 'tool/call', { callId: String(seq), name, arguments: '{}' }),
    event(seq + 1, 'tool/result', { meta: { kind: 'chat-artifact', artifact: { ...artifact, raw: 'PRIVATE_BODY' } },
      message: { source: { callId: String(seq) }, content: [text('PRIVATE_OUTPUT')], isError } }),
  ];
  const view = project([start(0), prompt(1, 'prepare both'),
    ...results(2, 'artifact_edit', document),
    ...results(4, 'connector_read_email_draft', draft),
    ...results(6, 'connector_update_email_draft', draft, true),
    ...results(8, 'web_search', draft), finish(10)], { busy: false, canStop: false, interactions: [], draft: null });
  assert.deepEqual(view.rows.filter(row => row.role === 'artifact'), [
    { id: 3, role: 'artifact', artifact: document },
    { id: 5, role: 'artifact', artifact: draft },
  ]);
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE/);
});

test('a version saved at the end of a turn shows the card of its document, and unsaved changes say so', () => {
  const id = 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';
  const revisionId = 'b6b6b6b6-b6b6-46b6-86b6-b6b6b6b6b6b6';
  const view = project([start(0), prompt(1, 'edit the plan'), finish(2),
    event(3, 'fairy/artifact-saved', { artifact: { id, title: 'Weekly plan', revisionId } }),
    event(4, 'fairy/artifact-saved', { artifact: { id: 'not-an-id', title: 'Dropped', revisionId } }),
    event(5, 'fairy/artifact-unsaved', { title: 'Quarterly plan' })],
  { busy: false, canStop: false, interactions: [], draft: null });
  assert.deepEqual(view.rows.filter(row => row.role === 'artifact'),
    [{ id: 3, role: 'artifact', artifact: { kind: 'document', id, revisionId, title: 'Weekly plan' } }]);
  const notice = view.rows.find(row => row.role === 'save-error');
  assert.equal(notice.title, 'Quarterly plan');
  assert.equal(notice.settledFor, undefined);
  assert.ok(!view.rows.some(row => row.role === 'assistant'));
  assert.doesNotMatch(JSON.stringify(view), /Dropped/);
});

test('settlement and outcome stay with the same answer until a new request', () => {
  const id = 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';
  const events = [start(0), prompt(1, 'edit'), answer(2, 'Updated'), finish(3),
    event(4, 'fairy/artifact-saved', { artifact: { id, title: 'Saved', revisionId: id } }),
    event(5, 'fairy/artifact-unsaved', { title: 'Conflict' })];
  const view = project(events, { busy: false });
  assert.equal(view.answerId, 2);
  assert.deepEqual(view.rows.slice(-2).map(r => [r.role, r.settledFor]), [['artifact', 2], ['save-error', 2]]);
  assert.equal(view.rows.filter(r => r.role === 'assistant').length, 1);
  const next = project([...events, start(6), prompt(7, 'new')], { busy: true });
  assert.equal(next.answerId, undefined);
  assert.equal(next.rows.at(-2).settledFor, 2);
});

test('explicit continuations link only their own prior reply; independent prompts stay separate', () => {
  const limit = seq => event(seq, 'turn/end', { reason: { kind: 'max-tokens' } });
  const events = [start(0), prompt(1, 'write'), answer(2, 'First'), limit(3),
    start(4), prompt(5, 'resume', CONTINUE_SOURCE)];
  const pending = project(events, { busy: true, draft: 'running' });
  assert.equal(pending.answerId, 2);
  assert.equal(pending.draftOwner, undefined);
  const done = project([...events, answer(6, 'Second'), limit(7), start(8), prompt(9, 'resume', CONTINUE_SOURCE),
    answer(10, 'Third'), finish(11), start(12), prompt(13, 'resume'), answer(14, 'Other'), finish(15)], { busy: false });
  assert.deepEqual(done.rows.filter(r => r.role === 'assistant').map(r => [r.id, r.continuationOf]),
    [[2, undefined], [6, 2], [10, 6], [14, undefined]]);
  assert.equal(done.answerId, 14);
});

test('branch points cut before the target was added to the inbox', () => {
  const points = branchPoints(history);
  assert.deepEqual(points.get(6), { boundary: 3, text: 'second prompt', mode: 'edit' });
  assert.deepEqual(points.get(7), { boundary: 3, text: 'second prompt', mode: 'regenerate', forkBoundary: 8 });
  assert.equal(points.get(1).boundary, undefined);
  assert.equal(branchPoints([...history, event(9, 'compaction/start', {})]), null);
  const replaced = { ...prompt(9, 'summary', 'runtime-context'), surfaceOp: { op: 'replace', startSeq: 1, endSeq: 7 } };
  assert.equal(branchPoints([...history, replaced]), null);
});

test('tool turns support editing the input and branching from the final answer', () => {
  const intro = answer(6, 'before the question');
  Object.assign(intro.data, { turn: 'turn-4', step: 'step-4' });
  intro.data.message.content.push({ type: 'tool-call', id: 'call', name: 'ask_user_question' });
  const records = [
    ...history.slice(0, 4),
    start(4), prompt(5, 'ask me'), intro,
    event(7, 'tool/call', { callId: 'call', name: 'ask_user_question' }),
    event(8, 'tool/result', { message: { source: { callId: 'call' } } }),
    answer(9, 'after the question'), finish(10),
    start(11), prompt(12, 'next prompt'), answer(13, 'next answer'), finish(14),
  ];
  const points = branchPoints(records);
  assert.equal(points.get(2).forkBoundary, 3);
  assert.deepEqual(points.get(5), { boundary: 3, mode: 'edit', text: 'ask me' });
  assert.equal(points.has(6), false);
  assert.deepEqual(points.get(9), { boundary: 3, mode: 'regenerate', text: 'ask me', forkBoundary: 10 });
  assert.equal(points.get(12).boundary, 10);
  const partial = buildForkSeed(records, 6);
  assert.equal(partial.at(-2).type, 'tool/result');
  assert.equal(partial.at(-2).data.message.isError, true);
  assert.equal(partial.at(-1).data.reason.kind, 'forked');
  assert.equal(branchPoints(partial).has(6), false);
  const complete = buildForkSeed(records, points.get(9).forkBoundary);
  assert.deepEqual(complete.slice(0, -1), records.slice(0, 11));
});

test('fork markers and streaming leave the message version cut at the preceding turn end', () => {
  const seed = buildForkSeed(history, branchPoints(history).get(6).boundary);
  const options = { busy: true, canStop: true, draft: 'replying', interactions: [] };
  assert.deepEqual(project([...seed, start(5), prompt(6, 'edited')], options).rows.map(row => row.boundary), [0, 0, 4]);
});

test('assistant retry points replay the original prompt only for recoverable ends', () => {
  const prefix = [...history.slice(0, 4), start(4), prompt(5, 'try again'), answer(6, 'partial')];
  const options = { busy: false, canStop: false, draft: null, interactions: [] };
  for (const reason of [{ kind: 'aborted' }, { kind: 'interrupted' }, { kind: 'error', error: { code: 'TIMEOUT' } }]) {
    const events = [...prefix, event(7, 'turn/end', { reason })];
    const stopped = project(events, options);
    assert.equal(stopped.retryTurn, 7);
    assert.equal(stopped.continueTurn, 7);
    assert.deepEqual(stopped.rows.filter(row => row.role === 'user').map(row => row.canEdit), [true, true]);
    assert.equal(project(events, { ...options, busy: true }).retryTurn, null);
    assert.equal(project(events, { ...options, busy: true }).continueTurn, null);
    assert.deepEqual(branchPoints(events).get(7), { boundary: 3, text: 'try again', mode: 'retry', continuation: false });
    const seed = buildForkSeed(events, branchPoints(events).get(7).boundary);
    assert.deepEqual(seed.slice(0, 4), prefix.slice(0, 4));
    assert.ok(!seed.some(e => e.data.content?.some(block => block.text === 'try again')));
  }
  for (const reason of [{ kind: 'blocked' }, { kind: 'error', error: { code: 'AUTH' } }, { kind: 'max-tokens' }]) {
    assert.equal(project([...prefix, event(7, 'turn/end', { reason })], options).retryTurn, null);
  }
  const continued = [...prefix, event(7, 'turn/end', { reason: { kind: 'max-tokens' } }),
    start(8), prompt(9, 'continue', CONTINUE_SOURCE), event(10, 'turn/end', { reason: { kind: 'interrupted' } })];
  assert.deepEqual(branchPoints(continued).get(10), { boundary: 7, text: 'continue', mode: 'retry', continuation: true });
  assert.equal(project(continued, options).continueTurn, 10);
  assert.equal(project(continued.slice(0, 9), options).continueTurn, null);
  assert.equal(project(continued, options).rows.filter(row => row.role === 'user').length, 2);
});

test('a stopped steered turn can continue in place or branch from the original prompt', () => {
  const records = [
    start(0), prompt(1, 'original'), prompt(2, 'inserted instruction', STEER_SOURCE), answer(3, 'partial response'),
    event(4, 'turn/end', { reason: { kind: 'aborted' } }),
  ];
  const view = project(records, { busy: false, canStop: false, draft: null, interactions: [] });
  assert.equal(view.continueTurn, 4);
  assert.equal(view.retryTurn, 4);
  assert.deepEqual(view.rows.filter(row => row.role === 'user').map(row => row.canEdit), [true, false]);
  assert.equal(branchPoints(records).get(4).text, 'original');
  assert.equal(project([start(0), event(1, 'turn/end', { reason: { kind: 'aborted' } })],
    { busy: false, canStop: false, draft: null, interactions: [] }).continueTurn, null);
});

test('answer time comes from the end of the last successful turn with a textual reply', () => {
  const completed = [start(0), prompt(1, 'first'), answer(2, 'reply'), { ...finish(3), time: 100 }];
  const unsuccessful = [
    start(4), answer(5, 'partial'),
    { ...event(6, 'turn/end', { reason: { kind: 'aborted' } }), time: 200 },
    start(7), { ...finish(8), time: 300 },
    start(9), answer(10, 'streaming'),
  ];
  assert.equal(lastAnswerEndAt([]), null);
  assert.equal(lastAnswerEndAt([...completed, ...unsuccessful]), 100);
  assert.equal(lastAnswerEndAt([...completed, ...unsuccessful, { ...finish(11), time: 400 }]), 400);
});

test('only the final answer for a confirmed memory save carries the card through a fork', () => {
  const user = prompt(1, '请记住：偏好简短回复');
  user.data.id = 'memory-message';
  const events = [start(0), user, answer(2, 'First segment'), answer(3, 'Saved'), finish(4)];
  const options = {
    busy: false, canStop: false, draft: null, interactions: [],
    memoryForMessage: id => id === 'memory-message' ? '偏好简短回复' : undefined,
  };
  const cards = (records, config = options) => project(records, config).rows
    .filter(row => row.savedMemory).map(row => [row.id, row.savedMemory]);
  assert.deepEqual(cards(events), [[3, '偏好简短回复']]);
  assert.deepEqual(cards(buildForkSeed(events, 4)), [[3, '偏好简短回复']]);
  assert.deepEqual(cards(events.slice(0, -1)), []);
  assert.deepEqual(cards(events, { ...options, memoryForMessage: () => undefined }), []);
});

test('projection hides legacy approval and raw tool data, and displays question status', () => {
  const records = [
    ...history, prompt(9, 'PRIVATE_INJECTION', 'runtime-context'),
    event(10, 'tool/call', { callId: 'legacy', name: 'chat_sample', arguments: 'PRIVATE_LEGACY' }),
    event(11, 'tool/call', { callId: 'internal-call-id', name: 'ask_user_question', arguments: '{"private":"PRIVATE_ARG","description":"  Ask which colour to use  "}' }),
    event(12, 'tool/result', {
      meta: { privateLog: 'PRIVATE_LOG' },
      message: { source: { callId: 'internal-call-id' }, content: [text('PRIVATE_RESULT')] },
    }),
    event(13, 'tool/call', { callId: 'python', name: 'run_python', arguments: '{"code":"PRIVATE_CODE"}' }),
    event(14, 'tool/result', { message: { isError: true, source: { callId: 'python' }, content: [text('PRIVATE_OUTPUT')] } }),
    event(15, 'tool/call', { callId: 'search', name: 'web_search', arguments: '{"queries":["PRIVATE_QUERY"]}' }),
    event(16, 'tool/result', { message: { source: { callId: 'search' }, content: [text('PRIVATE_SEARCH_RESULTS')] } }),
  ];
  const snapshot = project(records, { busy: false, draft: null, interactions: [] });
  assert.ok(!JSON.stringify(snapshot).includes('PRIVATE_'));
  assert.ok(!JSON.stringify(snapshot).includes('internal-call-id'));
  const items = snapshot.rows.at(-1).items;
  assert.equal(items.some(row => row.id === 10), false);
  assert.deepEqual(items.find(row => row.id === 11), {
    id: 11, role: 'tool', activity: 'ask', description: 'Ask which colour to use', status: 'completed',
  });
  assert.deepEqual(items.find(row => row.id === 13), {
    id: 13, role: 'tool', activity: 'calculate', description: 'Run Python', status: 'failed',
  });
  assert.deepEqual(items.find(row => row.id === 15), {
    id: 15, role: 'tool', activity: 'lookup', description: 'Search the web', status: 'completed',
  });
});

test('question answer validates choices and forwards only the allowed fields', () => {
  const questions = [{ id: 'colour', choices: ['Blue'], multiple: false }];
  assert.equal(questionAnswer(questions, [{ id: 'colour', selected: ['Red'] }]), null);
  assert.equal(questionAnswer(questions, [{ id: 'colour', selected: ['Blue'], custom: 'Green' }]), null);
  assert.deepEqual(questionAnswer(questions, [{ id: 'colour', selected: ['Blue'], unapproved: true }]),
    { answers: [{ id: 'colour', selected: ['Blue'] }] });
});

test('work stays open while tools run and collapses when the answer starts streaming', () => {
  const intro = answer(2, 'I will look up the docs.');
  intro.data.message.content.push({ type: 'tool-call', id: 'call', name: 'web_search' });
  const call = event(3, 'tool/call', {
    name: 'web_search', callId: 'call', arguments: '{"description":"Find the official docs","queries":["PRIVATE_QUERY"]}',
  });
  const result = event(4, 'tool/result', { message: { source: { callId: 'call' } } });
  const initial = [start(0), prompt(1, 'Find the docs')];
  const live = { busy: true, canStop: true, draft: null, interactions: [] };
  const inProgress = project(initial, { ...live, draft: 'I will look', draftCallsTools: true });
  assert.equal(inProgress.draft, null);
  assert.deepEqual(inProgress.rows.at(-1), { id: 0, role: 'work', items: [], draft: 'I will look', active: true, durationMs: null });
  const running = project([...initial, intro, call], live);
  assert.deepEqual(running.rows.at(-1), {
    id: 0, role: 'work', draft: null, active: true, durationMs: null, items: [
      { id: 2, role: 'progress', text: 'I will look up the docs.' },
      { id: 3, role: 'tool', activity: 'lookup', description: 'Find the official docs', status: 'running' },
    ],
  });
  assert.equal(project([...initial, intro, call, result], live).rows.at(-1).active, true);
  const streaming = project([...initial, intro, call, result], { ...live, draft: 'Here are the', draftStartedAt: 43000 });
  assert.equal(streaming.rows.at(-1).active, false);
  assert.equal(streaming.rows.at(-1).durationMs, 43000);
  assert.equal(streaming.draft, 'Here are the');
  const final = { ...answer(5, 'Here are the docs.'), time: 56000 };
  final.data.stream = [
    { type: 'reasoning-chunks', index: 0, time0: 40000, dt: [], texts: ['Hidden reasoning'] },
    { type: 'text-chunks', index: 1, time0: 42800, dt: [100, 100, 13000], texts: [' ', '\n', 'Here are', ' the docs.'] },
  ];
  const completed = project([...initial, intro, call, result, final, { ...finish(6), time: 57000 }],
    { ...live, busy: false, canStop: false });
  assert.deepEqual(completed.rows.map(row => row.role), ['user', 'work', 'assistant']);
  assert.equal(completed.rows[1].active, false);
  assert.equal(completed.rows[1].durationMs, 43000);
  assert.equal(completed.rows[1].items[1].status, 'completed');
  assert.equal(completed.rows[0].time, initial[1].time);
  assert.deepEqual(completed.rows[2], { id: 5, role: 'assistant', text: 'Here are the docs.', time: final.time, boundary: 0, canRegenerate: true });
  assert.equal(lastAnswerEndAt([...initial, intro, call, result, finish(5)]), null);
  const stopped = project([...initial, intro, call, result,
    { ...event(5, 'turn/end', { reason: { kind: 'aborted' } }), time: 42000 }], { ...live, busy: false });
  assert.equal(stopped.rows[1].durationMs, 42000);
});

test('output limits record the end time even before any visible text', () => {
  const reasoningOnly = event(2, 'assistant/message', {
    message: { content: [{ type: 'reasoning', text: 'PRIVATE_THINKING' }] },
  });
  const limited = { ...event(3, 'turn/end', { reason: { kind: 'max-tokens' } }), time: 1000 };
  const records = [start(0), prompt(1, 'request'), reasoningOnly, limited];
  assert.equal(lastAnswerEndAt(records), 1000);
  const snapshot = project(records, { busy: false, canStop: false, draft: null, interactions: [] });
  assert.equal(snapshot.outcome, 'limited');
  assert.equal(snapshot.limitedTurn, 3);
  assert.deepEqual(snapshot.rows.map(row => row.role), ['user']);
});

test('truncated text replays and continuation stays after it without exposing the hidden prompt', () => {
  const prefix = [
    start(0), prompt(1, 'request'), answer(2, 'First part.'),
    event(3, 'turn/end', { reason: { kind: 'max-tokens' } }),
  ];
  const idle = { busy: false, canStop: false, draft: null, interactions: [] };
  assert.equal(project(prefix, idle).rows.at(-1).text, 'First part.');
  const continued = [...prefix, start(4), prompt(5, 'continue', CONTINUE_SOURCE)];
  const streamed = project(continued, { ...idle, draft: 'Second', busy: true });
  assert.equal(streamed.limitedTurn, null);
  assert.equal(streamed.rows.at(-1).text, 'First part.');
  assert.equal(streamed.draft, 'Second');
  const records = [
    ...continued, answer(6, 'Second part.'), finish(7),
    start(8), prompt(9, 'continue'), answer(10, 'User-visible request answered.'), finish(11),
  ];
  const completed = project(records, idle);
  assert.equal(completed.outcome, 'completed');
  assert.equal(completed.limitedTurn, null);
  assert.deepEqual(completed.rows.map(({ role, text }) => [role, text]), [
    ['user', 'request'], ['assistant', 'First part.'], ['assistant', 'Second part.'],
    ['user', 'continue'], ['assistant', 'User-visible request answered.'],
  ]);
});

test('history citations use only evidenced source IDs from the same turn', () => {
  const callId = 'history-tool-call';
  const source = { id: 'H-a1b2c3d4', title: 'Original conversation',
    threadId: '55555555-5555-4555-8555-555555555555', branchId: '77777777-7777-4777-8777-777777777777', messageId: 42 };
  for (const name of ['search_chats', 'read_chat_excerpt', 'search_chat_history', 'update_memory']) {
    const row = project([
      start(0), prompt(1, 'Find the original message'),
      event(2, 'tool/call', { name, callId, arguments: '{}' }),
      event(3, 'tool/result', { message: { source: { callId }, content: [text('Fixture')] },
        meta: { kind: 'chat-history-sources', sources: [source, source, { ...source, id: 'H-abcd1234', branchId: 'invalid' }] } }),
      answer(4, 'Found it [H-a1b2c3d4]. Unknown [H-01010101] and invalid [H-abcd1234].'), finish(5),
      start(6), prompt(7, 'Unrelated turn'), answer(8, 'Old reference [H-a1b2c3d4].'), finish(9),
    ], { busy: false, canStop: false, interactions: [], draft: null }).rows;
    assert.deepEqual(row.find(item => item.id === 4).historySources, name === 'update_memory' ? undefined : [source]);
    assert.equal(row.find(item => item.id === 8).historySources, undefined);
    if (name === 'search_chat_history') assert.equal(row.some(item => item.role === 'work'), false);
  }
});

test('original transcript and branch boundaries survive standalone and in-turn summaries', () => {
  const compact = (offset, id, turn) => [
    event(offset, 'compaction/start', { compactionId: id, turn }),
    event(offset + 1, 'compaction/summary', { compactionId: id }),
    { ...prompt(offset + 2, 'private checkpoint', 'compact-checkpoint'), surfaceOp: { startSeq: 1, endSeq: 2 } },
    event(offset + 3, 'compaction/end', { compactionId: id, turn }),
  ];
  const timeline = [start(0), prompt(1, 'original'), answer(2, 'original reply'), finish(3),
    ...compact(4, 'standalone', null), start(8), ...compact(9, 'within-turn', 2),
    prompt(13, 'new prompt'), answer(14, 'new reply'), finish(15)];
  const points = branchPoints(timeline);
  assert.equal(points.get(1).boundary, undefined);
  assert.equal(points.get(13).boundary, 7);
  assert.equal(points.get(14).forkBoundary, 15);
  const view = project(timeline, { busy: false, canStop: false, interactions: [], draft: null });
  assert.deepEqual(view.rows.map(row => row.text), ['original', 'original reply', 'new prompt', 'new reply']);
  assert.equal(view.rows[0].canEdit, true);
  assert.equal(view.rows.at(-1).canRegenerate, true);
});
