import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { buildForkSeed, createAssistantMessage, createRuntime, createUserMessage } from '../../../packages/runtime/index.mjs';
import { streamDeepSeek } from '../../../packages/runtime/adapters/deepseek.mjs';
import { createChatCompaction } from '../dist/host/chat-compaction.mjs';
import { countTokens } from '../dist/host/dream-tokens.mjs';
import { registerMemoryPrompt } from '../dist/host/dream-client.mjs';
import { branchPoints } from '../dist/host/projection.mjs';

const route = { provider: 'offline', model: 'local' };
const text = text => ({ type: 'text', text });
const body = messages => messages.flatMap(m => m.content.map(b => b.text)).join('\n');
const marker = (messages, kind) => messages.filter(m => m.id === `chat-${kind}-boundary`);
const signal = new AbortController().signal;

// Exercise the actual Messages serializer without contacting the provider.
async function wire(messages) {
  let payload;
  const frames = [{ type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }];
  const stream = streamDeepSeek({ ...route, messages, signal }, { id: route.model, input: ['text'] }, {
    fetch: async (_, init) => {
      payload = JSON.parse(init.body);
      return new Response(frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    },
  });
  for await (const chunk of stream) assert.ok(chunk);
  return payload.messages;
}

async function fixture(t, window = 1_048_576, resources = {}) {
  const ctx = createRuntime();
  t.after(() => ctx.dispose());
  const requests = [];
  ctx.llm.registerAdapter(['offline'], {
    resolveModelInfo: () => ({ context: { contextWindow: window } }),
    async *stream({ messages, purpose }) {
      assert.equal(purpose, 'agent-loop');
      requests.push(messages);
      yield { type: 'block-end', index: 0, block: text('ordinary reply') };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  const setup = scope => { scope.prepareMessages = createChatCompaction(ctx, resources); };
  const handle = await ctx.agents.create({ agentOptions: route, setup });
  const send = async (question, agent = handle.agent) => {
    const n = requests.length;
    agent.followup(createUserMessage(question));
    await agent.whenIdle();
    assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'completed');
    assert.equal(requests.length, n + 1);
    return requests.at(-1);
  };
  return { ctx, handle, setup, session: handle.agent.session, send, requests };
}

function turn(session, question, answer, { reasoning, parts = [], summary } = {}) {
  const turn = randomUUID();
  session.append('turn/start', { turn });
  session.append('user/message', createUserMessage(question));
  for (const markdown of parts) {
    const name = 'publish_answer_part', callId = randomUUID();
    session.append('assistant/message', { turn, message: createAssistantMessage([text('private progress'),
      { type: 'tool-call', name, id: callId, arguments: JSON.stringify({ markdown }) }], route) });
    session.append('tool/call', { name, callId, turn });
    session.append('tool/result', { turn, message: { role: 'tool', source: { kind: 'tool', name, callId },
      name, toolCallId: callId, content: [text('not the answer')] }, meta: { kind: 'chat-answer-part', markdown } });
  }
  const message = createAssistantMessage([...(reasoning ? [{ type: 'reasoning', text: reasoning }] : []), text(answer)], route);
  session.append('assistant/message', { turn, message });
  const end = session.append('turn/end', { turn, reason: { kind: 'completed' } });
  if (summary) session.append('chat/answer-summary', { answerId: message.id, text: summary });
  return end;
}

test('cold return merges delivered sections once and preserves the last turn; markers move without changing earlier messages', async t => {
  const clock = t.mock.method(Date, 'now', () => 1000);
  let names = ['report.csv', '</system-reminder>'];
  let scans = 0;
  const workspace = { currentGeneration: () => 'active', async workspaceFiles() { scans++; return { generation: 'active', names }; } };
  const revisionId = randomUUID();
  const { session, handle, ctx, setup, send } = await fixture(t, undefined, { workspace, file: id => id === revisionId ? { name: 'confirmed.md' } : undefined });
  turn(session, 'Q1', 'Tail', { parts: ['Intro', 'Details'], reasoning: 'discard this' });
  session.append('fairy/artifact-saved', { artifact: { id: randomUUID(), revisionId, title: 'confirmed.md' } });
  turn(session, 'Q2', 'Answer two', { reasoning: 'latest work' });
  clock.mock.mockImplementation(() => 1000 + 86_400_001);
  const first = await send('Q3');
  assert.deepEqual(first.map(m => m.role), ['user','assistant','user','user','assistant','user']);
  assert.deepEqual(first[1].content, [text('Intro\n\nDetails\n\nTail')]);
  assert.equal(marker(first, 'work').length, 1);
  assert.match(body(first), /confirmed.md.*report.csv/);
  assert.match(body(first), /latest work/);
  assert.doesNotMatch(body(first), /private progress|not the answer|discard this/);
  assert.equal(body(first).split('</system-reminder>').length, 2);
  const same = await send('Q4');
  assert.deepEqual(same.slice(0, first.length), first);
  assert.equal(scans, 1);
  names = ['new.pdf'];
  clock.mock.mockImplementation(() => 1000 + 2 * 86_400_001);
  const second = await send('Q5');
  assert.deepEqual(second.slice(0, 2), first.slice(0, 2));
  assert.equal(second[2].content[0].text, 'Q2');
  const oldWire = await wire(first), newWire = await wire(second);
  assert.deepEqual(newWire.slice(0, 2), oldWire.slice(0, 2));
  assert.deepEqual(oldWire[2].content.slice(1), [text('Q2')]);
  assert.deepEqual(newWire[2].content, [text('Q2')]);
  assert.equal(oldWire[3].content[0].type, 'thinking');
  assert.deepEqual(newWire[3].content, [text('Answer two')]);
  assert.equal(marker(second, 'work').length, 1);
  assert.doesNotMatch(body(second), /confirmed.md|report.csv|latest work/);
  assert.match(body(second), /new.pdf/);
  assert.ok(branchPoints(session.snapshotEvents())?.size);
  assert.match(JSON.stringify(session.snapshotEvents()), /private progress/);
  const seed = buildForkSeed(session.snapshotEvents(), session.seq - 1);
  const child = await ctx.agents.create({ seed, agentOptions: route, setup });
  assert.doesNotMatch(body(await send('fork', child.agent)), /new.pdf|report.csv/);
  await handle.dispose();
  const resumed = await ctx.agents.resume({ resumeSessionId: session.id, agentOptions: route, setup });
  const replay = await send('Q6', resumed.agent);
  assert.deepEqual(replay.slice(0, second.length), second);
});

test('the summary marker stays at the last abbreviated answer while the work marker advances independently', async t => {
  const { session, send, ctx, handle, setup } = await fixture(t, 16384);
  turn(session, 'KeepHead ' + '🚀'.repeat(1400) + ' KeepTail', 'long'.repeat(1400), { summary: 'Brief A' });
  turn(session, 'Q2', ' other'.repeat(3000), { summary: 'Brief B' });
  turn(session, 'Q3', 'newest', { reasoning: ' internal'.repeat(2400) });
  const first = await send('Next');
  assert.match(body(first), /KeepHead.*\n.*middle omitted.*\n.*KeepTail/s);
  assert.ok(countTokens(first[0].content[0].text) <= 1024 && first[0].content[0].text.isWellFormed());
  assert.equal(first[1].content[0].text, 'Brief A');
  assert.equal(marker(first, 'work').length, 1);
  assert.equal(marker(first, 'summary').length, 1);
  const index = first.indexOf(marker(first, 'summary')[0]);
  assert.match(body([first[index - 1]]), /Brief/);
  assert.doesNotMatch(body(first), /internal|longlong/);
  turn(session, 'Q4', 'new', { reasoning: ' hidden'.repeat(2500) });
  const second = await send('Next again');
  assert.deepEqual(second.slice(0, index + 1), first.slice(0, index + 1));
  assert.equal(marker(second, 'summary').length, 1);
  assert.equal(marker(second, 'work').length, 1);
  await handle.dispose();
  const resumed = await ctx.agents.resume({ resumeSessionId: session.id, agentOptions: route, setup });
  assert.deepEqual((await send('Last', resumed.agent)).slice(0, second.length), second);
});

test('512 Ki-token overflow drops whole turns back to 256 Ki, without sliding the next request', async t => {
  const { session, send } = await fixture(t);
  const answer = ' abc'.repeat(8192);
  for (let i = 0; i < 66; i++) turn(session, `Question ${i}`, answer);
  const first = await send('Cross the limit');
  const questions = first.filter(m => m.role === 'user' && m.content[0].text.startsWith('Question'));
  assert.ok(questions.length >= 30 && questions.length <= 32);
  assert.equal(questions[0].content[0].text, `Question ${66 - questions.length}`);
  assert.equal(first.filter(m => m.role === 'assistant').length, questions.length);
  assert.equal(marker(first, 'summary').length, 0);
  assert.equal(marker(first, 'work').length, 1);
  const follow = await send('New request');
  assert.deepEqual(follow.slice(0, first.length), first);
  assert.equal(session.snapshotEvents().filter(e => e.data.source?.kind === 'compact-checkpoint').length, 1);
  assert.ok(session.snapshotEvents().some(e => e.data.content?.[0].text === 'Question 0'));
});

test('a new checkpoint refreshes current Dream bodies without promoting old reminders into answers', async t => {
  const { ctx, setup, send } = await fixture(t, 16384);
  let fact = 'old fact';
  const { agent } = await ctx.agents.create({ agentOptions: route, setup(scope, agent) {
    setup(scope);
    registerMemoryPrompt(scope, agent.session, () => '', () => ({ scope: 'unfiled',
      items: [{ id: 'chat:global', version: 1, text: fact }] }));
  } });
  await send('My question', agent);
  turn(agent.session, 'More', 'Done', { reasoning: ' hidden'.repeat(2200) });
  fact = 'current fact';
  const next = await send('Continue', agent);
  assert.equal(marker(next, 'work').length, 1);
  assert.match(body(next), /current fact/);
  assert.doesNotMatch(body(next), /old fact|hidden/);
  assert.doesNotMatch(body(next.slice(0, next.indexOf(marker(next, 'work')[0]))), /current fact/);
  assert.equal(next.filter(m => m.content[0].text === 'Continue').length, 1);
});

test('ongoing work retains tool protocol; an oversized new question fails without generation', async t => {
  const { session, ctx, handle, requests } = await fixture(t, 4096);
  const name = 'run_container', callId = randomUUID();
  session.append('turn/start', { turn: 'active' });
  session.append('user/message', createUserMessage('Run once'));
  session.append('assistant/message', { message: createAssistantMessage([{ type: 'tool-call', id: callId, name, arguments: '{}' }], route) });
  session.append('tool/result', { message: { role: 'tool', name, toolCallId: callId, source: { kind: 'tool', callId, name },
    content: [text('start' + ' content'.repeat(8500) + ' end')] } });
  const prepare = createChatCompaction(ctx);
  const result = await prepare(handle.agent, signal, assert.fail);
  assert.deepEqual(result.map(m => m.role), ['user', 'assistant', 'tool']);
  assert.equal(result[1].content[0].id, result[2].toolCallId);
  assert.match(body(result), /start.*middle omitted.* end/s);
  assert.equal(countTokens(body(result)) < 3276, true);
  const other = await ctx.agents.create({ agentOptions: route, setup(scope) { scope.prepareMessages = prepare; } });
  other.agent.followup(createUserMessage(' input'.repeat(5000)));
  await other.agent.whenIdle();
  assert.equal(other.agent.session.snapshotEvents().at(-1).data.reason.error.code, 'CONTEXT_LIMIT');
  assert.equal(requests.length, 0);
});
