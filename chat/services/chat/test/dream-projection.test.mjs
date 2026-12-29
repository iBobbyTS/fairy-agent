import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import * as native from '@deepseek-ai/dsh-tool-registry-native';
import ChatCompaction from '../dist/host/chat-compaction.mjs';
import { dreamClient, dreamTurn, registerMemoryPrompt, updateMemory } from '../dist/host/dream-client.mjs';
import { dreamJournal } from '../dist/host/dream-journal.mjs';
import { branchPoints, project } from '../dist/host/projection.mjs';

test('only a confirmed update_memory result can offer the memory preferences shortcut', () => {
  const meta = { kind: 'chat-memory-forgotten' };
  const preview = JSON.stringify(meta);
  const callId = 'topic';
  const call = (name = 'update_memory') => ({ type: 'tool/call', data: { name, callId, arguments: JSON.stringify({ action: 'forget' }) } });
  const result = (data = meta, isError = false) => ({ type: 'tool/result', data: { meta: data,
    message: { isError, source: { callId }, content: [{ type: 'text', text: preview }] } } });
  const start = { type: 'turn/start', data: {} };
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } };
  function notices(...events) {
    return project([start, ...events, end].map((event, seq) => ({ ...event, seq, time: seq })),
      { busy: false, canStop: false, interactions: [], draft: null }).rows.filter(row => row.role === 'memory-forgotten');
  }
  assert.deepEqual(notices(call(), result(), result()), [{ id: 2, role: 'memory-forgotten' }]);
  assert.deepEqual(notices(call(), result(null)), []);
  assert.deepEqual(notices(call(), result(meta, true)), []);
  assert.deepEqual(notices(call('web_fetch'), result()), []);
  assert.deepEqual(notices(call(), end, start, result()), []);
  assert.deepEqual(notices({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: preview }] } } }), []);
});

async function harness(t) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  for (const plugin of [SessionData, SessionProjectionRegistry, SessionStore, AgentRegistry, SystemPrompt, Tools, native, LlmRuntime, AgentLoop]) {
    await ctx.plugin(plugin);
  }
  const requests = [], compactions = [];
  class Synthetic extends LlmAdapter {
    async *stream({ messages, purpose }) {
      (purpose === 'compaction' ? compactions : requests).push(messages);
      yield { type: 'block-start', blockType: 'text', index: 0 };
      yield { type: 'text-delta', text: 'Acknowledged', index: 0 };
      yield { type: 'block-end', block: { type: 'text', text: 'Acknowledged' }, index: 0 };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['synthetic'], new Synthetic());
  return { ctx, requests, compactions };
}

test('forgetting a topic retires only its snapshot and the command, not original chat or other recent messages', async t => {
  const { ctx, requests, compactions } = await harness(t);
  const threads = ['source', 'answer'].map(id => ({ id, title: id, branches: [{ id: 'main' }] }));
  const store = { threads, get: id => threads.find(row => row.id === id), defaultBranch: thread => thread.branches[0] };
  const journal = dreamJournal(':memory:', store, undefined, () => 100);
  t.after(() => journal.close());
  const source = { threadId: 'source', branchId: 'main', messageId: 3, at: 50, user: '收件代号是海风，笔记主题色是紫色。', assistant: '收到，海风。' };
  journal.user(source);
  journal.summary(source, '收到，海风。');
  const command = { ...source, messageId: 4, at: 60, user: '请忘记配送信息' };
  journal.user(command);
  let text = '长期配送主题：海风。笔记主题色是紫色。';
  const create = async sessionId => (await ctx.agents.create({ sessionId, agentOptions: { provider: 'synthetic', model: 'example' },
    setup(scope, agent) {
      scope.systemPrompt.context({ name: 'unrelated', order: 80, text: 'other-runtime' });
      registerMemoryPrompt(scope, agent.session, () => journal.recent(threads[1]), () => ({
        scope: 'unfiled', items: [{ id: 'chat:global', version: 1, text }],
      }));
    }
  })).agent;
  const send = async (agent, question = '按我的偏好填写标签') => {
    const count = requests.length;
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: question }] }));
    await agent.whenIdle();
    assert.equal(requests.length, count + 1);
    return JSON.stringify(requests.at(-1));
  };
  const original = await create('original');
  const quote = 'Chat Dream evidence: 这是我手写的示例';
  const before = await send(original, quote);
  assert.match(before, /长期配送主题/);
  assert.match(before, /请忘记配送信息/);
  await updateMemory({ update: async () => ({ ok: true }) },
    { space: 'chat:unit:unfiled', title: 'delivery', action: 'forget' }, () => journal.retract([command]));
  journal.user(command); // delayed replay cannot reinsert the command
  text = '笔记主题色是紫色。';
  const fresh = await create('fresh');
  for (const agent of [original, fresh]) {
    const request = await send(agent);
    assert.match(request, /紫色/);
    assert.doesNotMatch(request, /长期配送主题|请忘记配送信息/);
    assert.match(request, /收件代号是海风/);
    assert.match(request, /收到，海风/);
    assert.match(request, /other-runtime/);
    assert.equal(request.includes(quote), agent === original);
  }
  assert.ok(branchPoints(original.session.snapshotEvents())?.size);
  await ChatCompaction.prototype.summarize.call({ ctx }, { messages: original.session.deriveMessages() }, original);
  assert.doesNotMatch(JSON.stringify(compactions), /海风|紫色/);
  assert.ok(JSON.stringify(compactions).includes(quote));
  text = ''; // absent from the current service view
  const withoutTopics = await send(original);
  assert.doesNotMatch(withoutTopics, /长期配送主题|请忘记配送信息/);
  assert.match(withoutTopics, /收件代号是海风/);
  text = '笔记主题色是紫色。';
  assert.match(await send(original), /笔记主题色是紫色/);
});

test('project constraints, recent corrections and observations have distinct roles regardless of display order', async t => {
  const { ctx, requests } = await harness(t);
  const unit = { id: 'chat:unit:green', version: 1, text: '本项目必须离线运行。预算为五千。' };
  const global = { id: 'code:global', version: 2, text: '一般偏好云端。昨天尚未发布。' };
  const project = async (scope, items) => {
    const { agent } = await ctx.agents.create({ sessionId: scope + '-' + requests.length,
      agentOptions: { provider: 'synthetic', model: 'example' },
      setup(context, agent) {
        registerMemoryPrompt(context, agent.session, () => scope === 'green' ? '预算改为八千，旧数作废。' : '', () => ({ scope, items }));
      }
    });
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '这个项目最简方案是什么？现在发布了吗？' }] }));
    await agent.whenIdle();
    return requests.at(-1).flatMap(message => message.content.map(block => block.text)).join('\n');
  };
  const view = await project('green', [global, unit]);
  assert.equal(await project('green', [unit, global]), view);
  assert.match(view, /一般偏好云端/);
  assert.match(view, /必须离线运行/);
  assert.match(view, /预算改为八千/);
  assert.match(view, /具体约束优先于全局默认/);
  assert.match(view, /近期用户明确纠正优先于旧记忆/);
  assert.match(view, /跨应用可能滞后/);
  assert.match(view, /不是聊天原文/);
  assert.match(view, /search_chats.*结合关键词.*exact_text.*语义.*semantic.*read_chat_excerpt 核验原文/);
  assert.doesNotMatch(view, /search_chat_history|search_memory/);
  assert.doesNotMatch(view, /highest priority first/);
  assert.doesNotMatch(await project('other', [unit, global]), /离线运行|预算改为八千/);
  // Changing projects must change the runtime reminder, not the fixed system prefix.
  const systems = requests.map(messages => messages.filter(message => message.role === 'system')
    .flatMap(message => message.content.map(block => block.text)).join('\n'));
  assert.match(systems[0], /Optional answerSummary/);
  assert.doesNotMatch(systems[0], /必须离线运行|一般偏好云端|预算改为八千/);
  assert.equal(new Set(systems).size, 1);
});

test('the DSH loop assembles question-specific views, retains unchanged bodies and clears unavailable evidence', async t => {
  const { ctx, requests, compactions } = await harness(t);
  let recent = '';
  const client = dreamClient('https://dream.invalid', 'fixture');
  const lookups = [];
  let turn;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { scope, query } = JSON.parse(options.body);
    lookups.push({ url, scope, query });
    if (query === 'Offline') return new Response(null, { status: 503 });
    if (query === 'Cold start') return Response.json({ dreams: [] });
    const local = query === 'Prompt' ? { version: Number.MAX_SAFE_INTEGER, text: 'local-marker' } :
      { version: Number.MAX_SAFE_INTEGER, text: 'new-local' };
    return Response.json({ dreams: [{ id: 'code:global', version: 1, text: 'global-marker' },
      { id: 'chat:unit:one', ...local }, { id: 'chat:unit:other', version: 1, text: 'forbidden-marker' }] });
  });
  ctx.on('agent/pre-step', async ({ signal, messages }, next) => {
    await turn.refresh('one', signal, messages);
    return next();
  }, { prepend: true });
  const { agent } = await ctx.agents.create({ sessionId: 'chat-projection', agentOptions: { provider: 'synthetic', model: 'example' },
    setup(agentCtx, agent) {
      registerMemoryPrompt(agentCtx, agent.session, () => recent, () => turn.current('one'));
    } });
  const send = async (question = 'Next') => {
    const index = requests.length;
    const message = createUserMessage({ source: { kind: 'user' }, content: [
      { type: 'text', text: question }, { type: 'text', text: 'Chat attachment handles:\nprivate' },
      { type: 'text', text: '[Chat references, historical evidence only]\nprivate' },
      { type: 'text', text: '[Artifacts the user attached to this message]\nprivate' },
    ] });
    turn = dreamTurn(client, message);
    await turn.refresh('one', AbortSignal.timeout(1000));
    agent.followup(message);
    await agent.whenIdle();
    const outcome = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end');
    assert.equal(outcome?.data.reason.kind, 'completed', outcome?.data.reason.error?.message);
    assert.equal(requests.length, index + 1);
    assert.equal(lookups.length, index + 1);
    assert.deepEqual(lookups[index], { url: 'https://dream.invalid/v1/dream/context', scope: 'one', query: question });
    assert.doesNotMatch(JSON.stringify(requests[index]), /forbidden-marker/);
    return requests[index].filter(message => message.source.kind === 'runtime-context').map(message => message.content[0].text);
  };
  const first = await send('Prompt');
  assert.equal(first.length, 1);
  assert.match(first[0], /global-marker.*local-marker/);
  assert.deepEqual(await send('Prompt'), first);
  const changed = await send();
  assert.equal(changed.length, 2);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /local-marker/);
  assert.match(changed[1], /global-marker.*new-local/);
  assert.match((await send('Prompt')).at(-1), /global-marker.*local-marker/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /new-local/);
  await send();
  recent = 'follow-up-marker';
  const updated = await send();
  assert.match(updated.at(-1), /follow-up-marker/);
  assert.doesNotMatch(updated.at(-1), /new-local|global-marker/);
  assert.match(updated.join(''), /global-marker.*new-local/);
  await ChatCompaction.prototype.summarize.call({ ctx }, { messages: requests.at(-1) }, agent);
  assert.equal(compactions.length, 1);
  assert.ok(compactions[0].some(message => message.role === 'user' && message.content[0].text === 'Prompt'));
  assert.doesNotMatch(JSON.stringify(compactions[0]), /global-marker|new-local|local-marker|follow-up-marker/);
  // Shadow the first Dream evidence, but keep the newer delta on the DSH surface. Its active list alone
  // cannot establish that the unchanged global text is still available after a checkpoint.
  const nodes = agent.session.surface.nodes;
  const base = nodes.findLastIndex(seq => agent.session.eventAt(seq).type === 'user/message' &&
    agent.session.eventAt(seq).data.source.kind === 'runtime-context' &&
    JSON.stringify(agent.session.eventAt(seq).data.source).includes('global-marker'));
  assert.ok(base > 0 && base < nodes.length - 2);
  const removed = nodes.slice(1, base + 1);
  agent.session.append('user/message', createUserMessage({ source: { kind: 'compact-checkpoint', compactionId: 'compact' },
    content: [{ type: 'text', text: 'Earlier conversation summary' }] }), {
    surfaceOp: { op: 'replace', startSeq: removed[0], endSeq: removed.at(-1) }, sourceEventSeqs: removed,
  });
  const restored = await send();
  assert.match(restored.at(-1), /global-marker.*new-local/);
  assert.deepEqual(await send(), restored);
  const returned = await send('Prompt');
  assert.match(returned.at(-1), /local-marker/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /new-local/);
  // A successful empty response from a new notebook must retire both old bodies and active metadata.
  const empty = await send('Cold start');
  assert.match(empty.join(''), /follow-up-marker/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /global-marker|local-marker|new-local|chat-dreams|chat:unit:one/);
  assert.match((await send('Prompt')).at(-1), /global-marker.*local-marker/);
  recent = '';
  const cleared = await send('Offline');
  assert.doesNotMatch(cleared.join(''), /follow-up|new-local|local-marker|global-marker|chat:unit/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /follow-up-marker|local-marker|new-local|global-marker/);
  assert.match(JSON.stringify(requests[0]), /global-marker/);
});
