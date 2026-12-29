import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAssistantMessage, createRuntime, createSystemMessage, createUserMessage, defineTool } from '../index.mjs';

const route = { provider: 'fixture', model: 'small' };
const text = text => ({ type: 'text', text });
const call = id => ({ type: 'tool-call', name: 'publish', id, arguments: '{}' });
const summary = value => ({ summary: [text(value)] });
const signal = new AbortController().signal;
const tokens = messages => messages.reduce((sum, m) => sum + JSON.stringify(m.content).length + 8, 0);
const over = { failure: { code: 'CONTEXT_LIMIT', message: 'The current context does not fit this model.' } };

async function setup(t, summarize, reply = () => text('done')) {
  const ctx = createRuntime({ countTokens: s => s.length, summarize });
  t.after(() => ctx.dispose());
  const requests = [];
  ctx.llm.registerAdapter(['fixture'], {
    async resolveModelInfo(_, model) {
      if (model === 'revoked') throw new Error('Model revoked');
      return { context: { contextWindow: model === 'small' ? 1024 : 65536 } };
    },
    async *stream(request) {
      requests.push(request);
      const block = reply(request);
      yield { type: 'block-end', index: 0, block };
      yield { type: 'finish', reason: { kind: block.type === 'tool-call' ? 'tool-calls' : 'stop' } };
    },
  });
  const { agent } = await ctx.agents.create({ agentOptions: route });
  return { ctx, agent, session: agent.session, requests };
}

test('switching to a small window pages old history without carrying system, reminders or replay metadata', async t => {
  const pages = [];
  const { ctx, agent, session, requests } = await setup(t, input => {
    pages.push(input);
    return summary('prior outcome');
  });
  agent.model.select({ ...route, model: 'large' });
  session.append('user/message', createUserMessage('earlier question'));
  const old = session.append('assistant/message', { message: createAssistantMessage([
    { type: 'reasoning', text: 'private thought' }, { ...text('long answer '.repeat(330)), signature: 'private signature' },
  ], route) });
  // The first dynamic system section was installed in the middle of a conversation.
  session.append('system/message', { message: createSystemMessage('revoked access') });
  session.append('user/message', createUserMessage('expired reminder', { source: { kind: 'runtime-context', sections: [] } }));
  session.append('user/message', createUserMessage('second question'));
  session.append('assistant/message', { message: createAssistantMessage('another reply '.repeat(140), route) });
  assert.equal(await ctx.compact(agent, [], signal), false);
  agent.systemPrompt.section({ name: 'policy', text: 'current policy' });
  agent.systemPrompt.context({ name: 'state', text: 'current state' });
  agent.model.select(route);
  const latest = createUserMessage('answer this exactly');
  agent.followup(latest);
  await agent.whenIdle();
  assert.equal(requests.length, 1);
  assert.ok(pages.length > 2);
  for (const page of pages) {
    assert.ok(tokens(page.messages) <= 614);
    assert.deepEqual(page.tools, []);
    assert.doesNotMatch(JSON.stringify(page), /revoked|expired|current policy|current state|private|answer this exactly/);
  }
  assert.match(JSON.stringify(pages), /second question/);
  assert.match(JSON.stringify(pages[1]), /prior outcome/);
  const sent = requests[0].messages;
  assert.ok(tokens(sent) < 820);
  assert.doesNotMatch(JSON.stringify(sent), /revoked|expired|long answer|private/);
  assert.match(JSON.stringify(sent), /current policy/);
  assert.match(JSON.stringify(sent), /current state/);
  assert.deepEqual(sent.filter(m => m.id === latest.id), [latest]);
  assert.equal(session.eventAt(old.seq), old);
  assert.ok(session.snapshotEvents().some(e => e.sourceEventSeqs?.includes(old.seq)));
});

test('one oversized tool result is folded once without replaying the write or losing intent', async t => {
  let writes = 0;
  const { agent, session, requests } = await setup(t, undefined, request => {
    if (request.purpose === 'compaction') return text('Published once. Finish the response.');
    return writes ? text('all done') : call('private-call-id');
  });
  const receipt = 'start' + '🧭'.repeat(2300) + 'end';
  agent.tools.register(defineTool({ name: 'publish', description: 'publish once', execute() { writes++; return receipt; } }));
  const goal = createUserMessage('Publish once only.');
  agent.followup(goal);
  await agent.whenIdle();
  const pages = requests.filter(r => r.purpose === 'compaction');
  assert.ok(pages.length > 1);
  for (const page of pages) {
    assert.ok(tokens(page.messages) + page.maxTokens <= 1024);
    assert.equal(page.tools, undefined);
    assert.doesNotMatch(JSON.stringify(page.messages), /private-call-id/);
    assert.ok(page.messages.every(m => m.role === 'user' && m.content.every(b => b.type === 'text' && b.text.isWellFormed())));
  }
  assert.equal(pages.flatMap(p => p.messages).map(m => m.content[0].text.split('\n')[1]).filter(s => s?.includes('🧭')).join(''), receipt);
  const turns = requests.filter(r => r.purpose === 'agent-loop');
  assert.equal(turns.length, 2);
  assert.equal(writes, 1);
  assert.deepEqual(turns[1].messages[0], goal);
  assert.match(JSON.stringify(turns[1].messages), /Published once/);
  assert.equal(session.snapshotEvents().find(e => e.type === 'tool/result').data.message.content[0].text, receipt);
  assert.equal(session.toolHistory().size, 0);
});

test('keep steering, partial answers and parallel calls with outstanding results intact', async t => {
  const { ctx, agent, session } = await setup(t, () => summary('previous work'));
  session.append('user/message', createUserMessage('current task'));
  session.append('assistant/message', { message: createAssistantMessage([call('finished')], route) });
  const result = (id, value) => session.append('tool/result', { message: { role: 'tool', name: 'publish',
    source: { kind: 'tool', callId: id, name: 'publish' }, toolCallId: id, content: [text(value)] } });
  result('finished', 'payload'.repeat(400));
  session.append('user/message', createUserMessage('urgent correction', { source: { kind: 'steering' } }));
  session.append('assistant/message', { interrupted: true, message: createAssistantMessage('partial answer', route) });
  session.append('assistant/message', { message: createAssistantMessage([call('a'), call('b')], route) });
  result('a', 'ok');
  const before = session.deriveMessages();
  assert.equal(await ctx.compact(agent, [], signal), true);
  assert.deepEqual(session.deriveMessages().filter(m => m.source.kind !== 'compact-checkpoint'), [before[0], ...before.slice(3)]);
  assert.deepEqual([...session.toolHistory().keys()], ['a', 'b']);
  assert.equal(await ctx.compact(agent, [], signal), false);
});

test('failure or cancellation after a page leaves every original visible and retryable', async t => {
  let attempt = 0;
  const controller = new AbortController();
  const { ctx, agent, session } = await setup(t, () => {
    if (++attempt === 2) throw new Error('summary failed');
    if (attempt === 3) controller.abort();
    if (attempt === 4) return summary(' '.repeat(20));
    if (attempt === 5) return summary('oversized'.repeat(100));
    return summary('verified');
  });
  session.append('user/message', createUserMessage('first'));
  session.append('assistant/message', { message: createAssistantMessage('history'.repeat(500), route) });
  const before = session.snapshotEvents();
  const incoming = [createUserMessage('latest')];
  await assert.rejects(ctx.compact(agent, incoming, signal), /summary failed/);
  await assert.rejects(ctx.compact(agent, incoming, controller.signal), { name: 'AbortError' });
  await assert.rejects(ctx.compact(agent, incoming, signal), /No summary/);
  await assert.rejects(ctx.compact(agent, incoming, signal), over);
  assert.deepEqual(session.snapshotEvents(), before);
  assert.equal(await ctx.compact(agent, incoming, signal), true);
  assert.deepEqual(session.snapshotEvents().slice(-3).map(e => e.type), ['compaction/start', 'user/message', 'compaction/end']);
});

test('oversized new intent and revoked model never reach the provider', async t => {
  const { ctx, agent, session, requests } = await setup(t);
  const latest = createUserMessage('large'.repeat(200));
  await assert.rejects(ctx.compact(agent, [latest], signal), over);
  agent.followup(latest);
  await agent.whenIdle();
  assert.deepEqual(session.deriveMessages(), [latest]);
  assert.equal(session.snapshotEvents().at(-1).data.reason.error.code, 'CONTEXT_LIMIT');
  await assert.rejects(ctx.compact.check(agent, signal), over);
  agent.model.select({ ...route, model: 'revoked' });
  await assert.rejects(ctx.compact(agent, [], signal), /Model revoked/);
  assert.deepEqual(requests, []);
});

test('recent complete exchanges survive while older history is folded', async t => {
  const { ctx, agent, session } = await setup(t, () => summary('old decisions'));
  session.append('user/message', createUserMessage('old question'));
  session.append('assistant/message', { message: createAssistantMessage('history'.repeat(300), route) });
  session.append('user/message', createUserMessage('actual wording?'));
  session.append('assistant/message', { message: createAssistantMessage('exact answer', route) });
  const recent = session.deriveMessages().slice(-2);
  const incoming = [createUserMessage('new question')];
  assert.equal(await ctx.compact(agent, incoming, signal), true);
  assert.deepEqual(session.deriveMessages().slice(1), recent);
  assert.equal(await ctx.compact(agent, incoming, signal), false);
});

test('a large context restored after compaction is checked before the main request', async t => {
  const { agent, session, requests } = await setup(t, () => summary('old decisions'));
  session.append('user/message', createUserMessage('old question'));
  session.append('assistant/message', { message: createAssistantMessage('history'.repeat(300), route) });
  agent.systemPrompt.context({ name: 'context', text: () => session.deriveMessages().some(m =>
    m.source.kind === 'compact-checkpoint') ? 'full'.repeat(300) : 'delta' });
  agent.followup(createUserMessage('new question'));
  await agent.whenIdle();
  assert.equal(session.snapshotEvents().at(-1).data.reason.error.code, 'CONTEXT_LIMIT');
  assert.deepEqual(requests, []);
});

test('a large current input takes priority over keeping optional recent originals', async t => {
  const { ctx, agent, session } = await setup(t, () => summary('decisions'));
  session.append('user/message', createUserMessage('earlier question'.repeat(3)));
  session.append('assistant/message', { message: createAssistantMessage('recent answer'.repeat(4), route) });
  const latest = createUserMessage('x'.repeat(640));
  session.append('user/message', latest);
  assert.equal(await ctx.compact(agent, [], signal), true);
  assert.deepEqual(session.deriveMessages().at(-1), latest);
  await ctx.compact.check(agent, signal);
});
