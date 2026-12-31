import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { HttpError } from '../src/interop.mjs';
import { buildRunInstruction } from '../src/driver.mjs';
import { fixture, testModel, artifactDriver, brief } from './service-fixture.mjs';

test('a failed message run reports the error on its run message and creates one without cards', async t => {
  const f = fixture({ async run(turn) {
    if (turn.assistant.name === 'With card') {
      await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
      throw new HttpError(400, 'The artifact is no longer available.');
    }
    throw new HttpError(400, 'The model stopped.');
  } }, [], {
    async chat() { return { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-1' }; },
  });
  t.after(() => f.close());
  const withCard = f.service.createAssistant({ name: 'With card' });
  const plain = f.service.createAssistant({ name: 'Plain' });
  f.service.enqueueUser(withCard.id, { text: 'Open the report' });
  f.service.enqueueUser(plain.id, { text: 'Answer me' });
  await setImmediate();
  const cardMessages = f.service.messages(withCard.id).filter(message => message.role === 'assistant');
  assert.equal(cardMessages.length, 2);
  assert.equal('error' in cardMessages[0], false);
  assert.equal(cardMessages[0].artifacts.length, 1);
  assert.equal(cardMessages[1].text, 'The artifact is no longer available.');
  assert.equal(cardMessages[1].error, true);
  assert.equal('pending' in cardMessages[1], false);
  assert.equal('artifacts' in cardMessages[1], false);
  const plainMessages = f.service.messages(plain.id).filter(message => message.role === 'assistant');
  assert.equal(plainMessages.length, 1);
  assert.equal(plainMessages[0].text, 'The model stopped.');
  assert.equal(plainMessages[0].error, true);
  assert.equal('pending' in plainMessages[0], false);
  assert.equal('artifacts' in plainMessages[0], false);
});

test('a failed background run closes its in-progress artifact message without error text', async t => {
  const f = fixture({ async run(turn) {
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    throw new HttpError(400, 'The artifact is no longer available.');
  } }, [], {
    async chat() { return { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-1' }; },
  });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  const rule = await f.service.createRule(owner.id, { type: 'schedule', task: 'Check the report',
    schedule: { unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  f.service.manualRun(owner.id, rule.id);
  await setImmediate();
  const messages = f.service.messages(owner.id).filter(message => message.role === 'assistant');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, '');
  assert.equal('pending' in messages[0], false);
  assert.equal('error' in messages[0], false);
  assert.equal(messages[0].artifacts.length, 1);
  assert.equal(f.service.runs(owner.id, rule.id)[0].status, 'failed');
});

test('a conversation turn posts each message tool reply as its own message and keeps its final answer private', async t => {
  const snapshots = [];
  let f;
  f = fixture({ async run(turn) {
    snapshots.push(brief(f.service.messages(turn.assistant.id)));
    turn.notify('I will check the calendar first.', false);
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    turn.notify('Found a free slot. Booking it now.', false);
    snapshots.push(brief(f.service.messages(turn.assistant.id)));
    turn.notify('Booked the 10:00 slot.', true);
    return 'Done';
  } }, [], {
    async chat() { return { id: 'doc-1', kind: 'document', title: 'Calendar', revisionId: 'revision-1' }; },
  });
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Book a meeting' });
  await setImmediate();
  assert.deepEqual(snapshots[0], [['user', 'Book a meeting', false], ['assistant', '', true]]);
  assert.deepEqual(snapshots[1], [
    ['user', 'Book a meeting', false],
    ['assistant', 'I will check the calendar first.', false],
    ['assistant', '', false],
    ['assistant', 'Found a free slot. Booking it now.', false],
    ['assistant', '', true],
  ]);
  const messages = f.service.messages(assistant.id);
  assert.deepEqual(brief(messages), [
    ['user', 'Book a meeting', false],
    ['assistant', 'I will check the calendar first.', false],
    ['assistant', '', false],
    ['assistant', 'Found a free slot. Booking it now.', false],
    ['assistant', 'Booked the 10:00 slot.', false],
  ]);
  // An opened artifact is a message of its own between the notes that surround it.
  assert.deepEqual(messages[2].artifacts, [
    { kind: 'document', id: 'doc-1', revisionId: 'revision-1', title: 'Calendar', open: true },
  ]);
  assert.ok(messages.filter(message => message !== messages[2]).every(message => !('artifacts' in message)));
  assert.ok(messages.every(message => !('error' in message)));
});

test('a conversation turn that skips the message tool still shows its answer, and a bare Done shows a notice', async t => {
  const f = fixture({ async run(turn) { return turn.assistant.name === 'Answer' ? 'Here is the summary.' : turn.assistant.name === 'Quiet' ? undefined : 'Done'; } });
  t.after(() => f.close());
  const { service } = f;
  const answer = service.createAssistant({ name: 'Answer' });
  const bare = service.createAssistant({ name: 'Done' });
  const quiet = service.createAssistant({ name: 'Quiet' });
  service.enqueueUser(answer.id, { text: 'Summarize' });
  service.enqueueUser(bare.id, { text: 'Summarize' });
  service.enqueueUser(quiet.id, { text: 'Summarize' });
  await setImmediate();
  assert.deepEqual(brief(service.messages(answer.id)).slice(1), [['assistant', 'Here is the summary.', false]]);
  const notice = service.messages(bare.id).at(-1);
  assert.equal(notice.text, 'The Assistant finished without sending a reply. Ask again if you still need one.');
  assert.equal(notice.error, true);
  assert.equal('pending' in notice, false);
  assert.equal(service.messages(quiet.id).at(-1).text, notice.text);
});

test('progress without a final message closes the working message, and a later failure is reported after it', async t => {
  const f = fixture({ async run(turn) {
    turn.notify('Still checking.', false);
    if (turn.assistant.name === 'Fails') throw new HttpError(400, 'The model stopped.');
    return 'Done';
  } });
  t.after(() => f.close());
  const { service } = f;
  const quiet = service.createAssistant({ name: 'Quiet' });
  const fails = service.createAssistant({ name: 'Fails' });
  service.enqueueUser(quiet.id, { text: 'Check' });
  service.enqueueUser(fails.id, { text: 'Check' });
  await setImmediate();
  assert.deepEqual(brief(service.messages(quiet.id)), [
    ['user', 'Check', false], ['assistant', 'Still checking.', false],
  ]);
  assert.deepEqual(brief(service.messages(fails.id)), [
    ['user', 'Check', false], ['assistant', 'Still checking.', false], ['assistant', 'The model stopped.', false],
  ]);
  assert.equal(service.messages(fails.id).at(-1).error, true);
});

test('a conversation turn that only opens a card keeps the card and shows no notice', async t => {
  const f = fixture({ async run(turn) {
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    return 'Done';
  } }, [], {
    async chat() { return { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-1' }; },
  });
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Open the report' });
  await setImmediate();
  const messages = f.service.messages(assistant.id);
  assert.deepEqual(brief(messages), [['user', 'Open the report', false], ['assistant', '', false]]);
  assert.equal(messages[1].artifacts.length, 1);
  assert.equal('error' in messages[1], false);
});

test('a message sent while a conversation turn runs joins that turn instead of starting another', async t => {
  const steered = [];
  const runs = [];
  let release = () => {};
  let f;
  f = fixture({ async run(turn) {
    runs.push(turn.instruction);
    turn.attachSteer(value => { steered.push(value); return true; });
    turn.notify('Working on it.', false);
    await new Promise(resolve => { release = resolve; });
    turn.notify('All set.', true);
    return 'Done';
  } });
  t.after(() => f.close());
  const { service } = f;
  const owner = service.createAssistant({ name: 'Work' });
  service.enqueueUser(owner.id, { text: 'First' });
  await setImmediate();
  assert.deepEqual(brief(service.messages(owner.id)), [['user', 'First', false], ['assistant', 'Working on it.', false], ['assistant', '', true]]);
  service.enqueueUser(owner.id, { text: 'How is it going?' });
  assert.deepEqual(steered, ['How is it going?']);
  release();
  await setImmediate();
  await setImmediate();
  assert.deepEqual(runs, ['First']);
  assert.deepEqual(brief(service.messages(owner.id)), [
    ['user', 'First', false], ['assistant', 'Working on it.', false],
    ['user', 'How is it going?', false], ['assistant', 'All set.', false],
  ]);
  // The steering handle ends with its turn, so a later message starts a new run.
  service.enqueueUser(owner.id, { text: 'Thanks' });
  await setImmediate();
  assert.deepEqual(runs, ['First', 'Thanks']);
  assert.deepEqual(steered, ['How is it going?']);
  release();
  await setImmediate();
});

test('a message sent during a background run waits for it as a separate turn', async t => {
  const kinds = [];
  let release = () => {};
  const f = fixture({ async run(turn) {
    kinds.push(turn.run.kind);
    if (turn.run.kind === 'schedule') await new Promise(resolve => { release = resolve; });
    if (turn.run.kind === 'message') turn.notify('Hello.', false);
    return 'Done';
  } });
  t.after(() => f.close());
  const { service } = f;
  const owner = service.createAssistant({ name: 'Work' });
  const rule = await service.createRule(owner.id, { type: 'schedule', task: 'Daily work',
    schedule: { unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  service.manualRun(owner.id, rule.id);
  await setImmediate();
  service.enqueueUser(owner.id, { text: 'While you work' });
  await setImmediate();
  assert.deepEqual(kinds, ['schedule']);
  release();
  await setImmediate();
  await setImmediate();
  assert.deepEqual(kinds, ['schedule', 'message']);
  assert.deepEqual(brief(service.messages(owner.id)).slice(0, 2), [['user', 'While you work', false], ['assistant', 'Hello.', false]]);
});

test('the message tool is the reply route of a conversation turn and steering reaches the running agent', async t => {
  testModel(t);
  const { driver, registered, available, agent, steered } = artifactDriver(async () => {
    const message = registered.find(item => item.name === 'message');
    assert.equal(registered.some(item => item.name === 'notify_user'), false, 'notify_user is part of message');
    assert.match(message.description, /The user sees only these messages/);
    assert.match(message.description, /set final to false/i);
    assert.match(message.description, /set final to true/i);
    assert.match(message.description, /A scheduled or event run shows one message/);
    assert.deepEqual(message.parameters, { type: 'object', additionalProperties: false,
      properties: { text: { type: 'string' }, final: { type: 'boolean' } }, required: ['text'] });
    assert.equal(available(message.name), true);
    const exec = { agent, signal: new AbortController().signal };
    assert.equal(await message.execute({ text: 'Starting now.', final: false }, exec), '{"delivered":true}');
    assert.equal(await message.execute({ text: 'Here is the plan.' }, exec), '{"delivered":true}');
    assert.equal(await message.execute({ text: 'All set.', final: true }, exec), '{"delivered":true}');
    assert.equal(typeof steering, 'function');
    assert.equal(steering('How is it going?'), true);
    agent.status = 'idle';
    assert.equal(steering('Too late'), false);
    agent.status = 'running';
  });
  t.after(() => driver.close());
  let steering;
  const calls = [];
  const result = await driver.run({
    assistant: { id: 'assistant-1', name: 'Work' },
    run: { id: 'run-1', kind: 'message' },
    instruction: 'Book a meeting',
    availableSources: [],
    signal: new AbortController().signal,
    attachSteer(handle) { steering = handle; },
    detachSteer() { steering = undefined; },
    notify(value, final) { calls.push([value, final]); return { delivered: true }; },
  });
  assert.equal(result, 'Opened.');
  assert.deepEqual(calls, [['Starting now.', false], ['Here is the plan.', false], ['All set.', true]]);
  assert.equal(steered.length, 1);
  assert.equal(steered[0].source.kind, 'user');
  assert.equal(steered[0].content[0].text, 'How is it going?');
  assert.equal(steering, undefined);
});

test('the conversation prompt makes the message tool the only visible output', () => {
  const base = { assistant: { name: 'Work' }, instruction: 'Book a meeting', availableSources: [] };
  const conversation = buildRunInstruction({ ...base, run: { kind: 'message' } });
  assert.doesNotMatch(conversation, /connector_list_chat_spaces|read_gmail_mail|read_outlook_mail|search_gmail_mail|search_outlook_mail/);
  assert.match(conversation, /intermediate text between tool calls and your final answer are not shown to the user/);
  assert.match(conversation, /Answer a question or status request that arrives while you are still working with message \(final=false\), then continue the task/);
  assert.match(conversation, /Send the result with message \(final=true\)/);
  assert.match(conversation, /end the turn with exactly Done as your final answer/);
  assert.match(buildRunInstruction({ ...base, run: { kind: 'delegation' } }), /Your final answer appears in this Assistant conversation/);
  assert.match(buildRunInstruction({ ...base, run: { kind: 'schedule' } }), /Decide whether to notify the user/);
  assert.doesNotMatch(buildRunInstruction({ ...base, run: { kind: 'schedule' } }), /notify_user/);
});

test('the prompt tells the model when a scheduled task of Chat started the turn', () => {
  const base = { assistant: {id: 'assistant-1', name: 'Work'}, availableSources: [], instruction: 'Daily brief'};
  const source = {module: 'chat', kind: 'schedule', taskId: 'task-1', taskName: 'Briefing'};
  assert.match(buildRunInstruction({...base, run: {kind: 'message', source}}), /started by the scheduled task "Briefing"/);
  assert.doesNotMatch(buildRunInstruction({...base, run: {kind: 'message'}}), /started by the scheduled task/);
});

test('the model asks without waiting, keeps working, and the answer arrives as a new user message', async t => {
  const seen = [];
  let release;
  let asked;
  let later;
  const fixtureRun = fixture({ async run(turn) {
    seen.push({ id: turn.run.id, kind: turn.run.kind, instruction: turn.run.instruction, steered: [] });
    turn.attachSteer(input => { seen.at(-1).steered.push(input); return true; });
    if (turn.run.instruction === 'Second task') later = await turn.ask({ question: 'What budget?' }, 'call-2');
    if (turn.run.instruction === 'Plan the trip') {
      // The model asks and goes on with the work that does not depend on the answer.
      asked = await turn.ask({ question: 'Which city?', choices: ['Paris', 'Rome'] }, 'call-1');
      assert.equal((await turn.ask({ question: 'Which city?', choices: ['Paris', 'Rome'] }, 'call-1')).questionId, asked.questionId);
      await new Promise(resolve => { release = resolve; });
    }
    return 'Done';
  }});
  t.after(async () => { release?.(); await fixtureRun.close(); });
  const {service} = fixtureRun;
  const work = service.createAssistant({name: 'Travel'});
  assert.throws(() => service.enqueueUser(work.id, {text: 'Paris', replyTo: 'missing'}), {status: 409});
  service.enqueueUser(work.id, {text: 'Plan the trip'});
  for (let i = 0; i < 20 && !release; i++) await setImmediate();
  assert.deepEqual(asked, {accepted: true, questionId: asked.questionId,
    note: 'The answer arrives later as a new user message. Continue the work that does not depend on it.'});
  // The question is in the conversation and takes an answer. Nothing waits for it: the run is still working.
  const question = service.messages(work.id).find(message => message.id === asked.questionId);
  assert.deepEqual([question.kind, question.text, question.choices, question.needsReply], ['question', 'Which city?', ['Paris', 'Rome'], true]);
  // The answer reaches the run that asked as an inserted message, and the conversation history is only appended to.
  service.enqueueUser(work.id, {text: 'Paris', replyTo: asked.questionId});
  assert.deepEqual(seen[0].steered, [{text: 'Paris', note: 'This is the answer of the user to your question "Which city?". Use it now and do not ask the same question again.'}]);
  assert.equal(service.messages(work.id).filter(message => message.kind === 'question').length, 1);
  assert.equal(service.messages(work.id).find(message => message.id === asked.questionId).needsReply, false);
  assert.throws(() => service.enqueueUser(work.id, {text: 'Rome', replyTo: asked.questionId}), {status: 409});
  release();
  for (let i = 0; i < 20; i++) await setImmediate();
  service.enqueueUser(work.id, {text: 'Second task'});
  for (let i = 0; i < 20 && !later; i++) await setImmediate();
  assert.equal(service.messages(work.id).find(message => message.id === later.questionId).needsReply, true);
  assert.deepEqual(seen[1].steered, []);
  // When the answer arrives after the run that asked has ended, it starts a new turn and the history only grows.
  const before = service.messages(work.id).length;
  service.enqueueUser(work.id, {text: 'About 2000', replyTo: later.questionId});
  for (let i = 0; i < 20 && seen.length < 3; i++) await setImmediate();
  assert.equal(seen[2].instruction, 'About 2000');
  assert.equal(seen[2].steered.length, 0);
  assert.equal(service.messages(work.id).find(message => message.id === later.questionId).needsReply, false);
  assert.equal(service.messages(work.id).filter(message => message.role === 'user').map(message => message.text).join('|'),
    'Plan the trip|Paris|Second task|About 2000');
  assert.ok(service.messages(work.id).length >= before + 2);
});

test('a scheduled message from Chat retains its origin without inheriting a running conversation', async t => {
  const sources = [];
  const steered = [];
  let release;
  const fixtureRun = fixture({ async run(turn) {
    sources.push(turn.run.source ?? null);
    if (turn.run.instruction === 'First') {
      turn.attachSteer(input => { steered.push(input); return true; });
      await new Promise(resolve => { release = resolve; });
    }
    return 'Done';
  }});
  t.after(() => fixtureRun.close());
  const {service} = fixtureRun;
  const work = service.createAssistant({name: 'Work'});
  const origin = {module: 'chat', kind: 'schedule', taskId: 'task-1', taskName: 'Briefing'};
  assert.throws(() => service.enqueueUser(work.id, {text: 'x', source: {module: 'chat', kind: 'delegation'}}), {status: 400});
  assert.throws(() => service.enqueueUser(work.id, {text: 'x', source: {module: 'chat', kind: 'schedule', taskName: 'Briefing'}}), {status: 400});
  service.enqueueUser(work.id, {text: 'First'});
  for (let i = 0; i < 20 && !release; i++) await setImmediate();
  assert.ok(release, 'the first turn is running');
  service.enqueueUser(work.id, {text: 'Daily brief', source: origin});
  assert.deepEqual(steered, []);
  assert.deepEqual(sources, [null]);
  release();
  for (let i = 0; i < 20; i++) await setImmediate();
  service.enqueueUser(work.id, {text: 'Later brief', source: origin});
  for (let i = 0; i < 20 && sources.length < 3; i++) await setImmediate();
  assert.deepEqual(sources, [null, origin, origin]);
  assert.deepEqual(service.messages(work.id).filter(message => message.role === 'user').map(message =>
    [message.text, message.source?.taskName]), [['First', undefined], ['Daily brief', 'Briefing'], ['Later brief', 'Briefing']]);
});

test('the message tool serves a scheduled or event run with one message, and stays out of a delegation', async t => {
  testModel(t);
  const calls = [];
  const allowed = [];
  const { driver, registered, available, agent } = artifactDriver(async () => {
    const message = registered.find(item => item.name === 'message');
    const open = available(message.name);
    allowed.push(open);
    if (open) await message.execute({ text: 'The report is ready.' }, { agent });
  });
  t.after(() => driver.close());
  const turn = { instruction: 'Check the report', availableSources: [], signal: new AbortController().signal,
    notify(value, final) { calls.push([value, final]); return { delivered: true }; } };
  await driver.run({ ...turn, assistant: { id: 'assistant-1', name: 'Work' }, run: { id: 'run-1', kind: 'schedule' } });
  await driver.run({ ...turn, assistant: { id: 'assistant-2', name: 'Work' }, run: { id: 'run-2', kind: 'connector' } });
  await driver.run({ ...turn, assistant: { id: 'assistant-3', name: 'Work' }, run: { id: 'run-3', kind: 'delegation' } });
  assert.deepEqual(allowed, [true, true, false]);
  assert.deepEqual(calls, [['The report is ready.', false], ['The report is ready.', false]]);
});

test('a background run shows one message and tells the model that a second one was not sent', async t => {
  const notes = [];
  const f = fixture({ async run(turn) {
    notes.push(turn.notify('The report is ready.', true));
    notes.push(turn.notify('A second note.'));
    return 'Done';
  } });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  const rule = await f.service.createRule(owner.id, { type: 'schedule', task: 'Check the report',
    schedule: { unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  f.service.manualRun(owner.id, rule.id);
  await setImmediate();
  assert.deepEqual(notes, [{ delivered: true }, { delivered: false, note: 'This run already sent its message.' }]);
  assert.deepEqual(brief(f.service.messages(owner.id)), [['assistant', 'The report is ready.', false]]);
  assert.equal(f.service.runs(owner.id, rule.id)[0].status, 'completed');
});
