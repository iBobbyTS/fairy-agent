import assert from 'node:assert/strict';
import test from 'node:test';
import { createAiSearchJobs, searchChatSteps } from '../dist/host/ai-search.mjs';

const message = (id, text, time = '2026-11-25T21:00:00Z') => ({ id, text, time: Date.parse(time) });
const branch = (threadId, branchId, messages) => ({ threadId, branchId, title: threadId, messages });
const approval = message(2, 'Chat keeps ask_user_question and disables approval.');
const later = message(4, 'Use read for this workspace only.', '2026-11-26T05:30:00Z');
const history = [
  branch('Permissions', 'edited', [approval, later, message(9, 'Dinner plans.')]),
  branch('Permissions', 'original', [approval]),
  branch('Sandbox', 'root', [message(3, 'The sandbox isolates sessions.')]),
];

function harness(outputs, corpus = history, overrides = {}) {
  const calls = [];
  let passes = 0;
  const steps = searchChatSteps({
    async *stream(options) {
      assert.equal(options.tools, undefined);
      assert.equal(options.reasoningEffort, 'low');
      assert.equal(options.provider, 'deepseek-official');
      calls.push(JSON.parse(options.messages[0].content[0].text));
      const step = outputs.shift();
      const next = typeof step === 'function' ? step(calls.at(-1)) : step;
      assert.ok(next, 'Unexpected model call');
      if (next instanceof Error) throw next;
      yield { type: 'text-delta', text: JSON.stringify(next) };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
    async *branches() {
      passes++;
      yield* corpus;
    },
    route: { provider: 'deepseek-official', model: 'deepseek-flash' },
    query: '帮我找之前讨论审批的会话',
    timeZone: 'America/Edmonton',
    isCurrent: () => true,
    signal: new AbortController().signal,
    ...overrides,
  });
  async function finish() {
    let state = await steps.next();
    while (!state.done) state = await steps.next();
    return state.value;
  }
  return { result: finish(), calls, passes: () => passes };
}

test('locates Chinese search intent in English messages and deduplicates inherited branch messages', async () => {
  const run = harness([{ mode: 'find', terms: ['审批', 'approval', 'ask_user_question'], alternatives: ['sandbox'] }]);
  const result = await run.result;
  assert.equal(run.calls.length, 1);
  assert.equal(run.passes(), 1);
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].branchId, 'edited');
  assert.equal(result.sources[0].messageId, 2);
  assert.equal(result.sources[0].excerpt.find(part => part.match).text, 'ask_user_question');
  assert.deepEqual(result.claims, []);
});

test('applies explicit dates in the browser time zone and uses alternate phrases on a miss', async () => {
  const run = harness([{ mode: 'find', terms: ['读取权限'], alternatives: ['workspace'], from: '2026-11-25', to: '2026-11-25' }]);
  const result = await run.result;
  assert.equal(run.passes(), 2);
  assert.equal(run.calls.length, 1);
  assert.equal(result.sources[0].messageId, 4);
});

test('answers from selected excerpts and drops claims with invented or removed citations', async () => {
  let deleted = false;
  let approvedId;
  const run = harness([
    { mode: 'answer', terms: ['approval', 'sandbox'], alternatives: ['权限'] },
    ({ evidence }) => {
      approvedId = evidence.find(source => source.title === 'Permissions').id;
      const sandboxId = evidence.find(source => source.title === 'Sandbox').id;
      deleted = true;
      return { claims: [
        { text: 'Chat 关闭审批。', citations: [approvedId] },
        { text: '沙箱隔离会话。', citations: [sandboxId] },
        { text: '无效引用。', citations: [approvedId, 99] },
      ] };
    },
  ], history, { isCurrent: source => source.threadId !== 'Sandbox' || !deleted });
  const result = await run.result;
  assert.equal(run.calls.length, 2);
  assert.equal(run.calls[1].evidence.length, 2);
  assert.ok(!JSON.stringify(run.calls[1]).includes('Dinner plans.'));
  assert.deepEqual(result.claims, [{ text: 'Chat 关闭审批。', citations: [approvedId] }]);
  assert.deepEqual(result.sources.map(source => source.threadId), ['Permissions']);
});

test('searches once more for insufficient evidence and preserves matches if synthesis is unavailable', async () => {
  const run = harness([
    { mode: 'answer', terms: ['approval'], alternatives: ['workspace'] },
    { claims: [] },
    new Error('Model unavailable'),
  ]);
  const result = await run.result;
  assert.equal(run.passes(), 2);
  assert.equal(run.calls.length, 3);
  assert.equal(result.answerStatus, 'unavailable');
  assert.equal(result.sources.length, 2);
});

test('search advances only on demand, shares an in-flight step and replays a completed query', async () => {
  let revision = 11;
  let modelCalls = 0;
  const gate = Promise.withResolvers();
  const result = { sources: [], claims: [] };
  const advance = createAiSearchJobs(() => revision, async function* (query) {
    modelCalls++;
    if (query === 'ab' && revision === 11) await gate.promise;
    yield;
    modelCalls++;
    return result;
  }, () => true);
  const first = advance('ab', 'UTC', revision, 0);
  const concurrent = advance('ab', 'UTC', revision, 0);
  gate.resolve();
  const waiting = { kind: 'pending', step: 1 };
  assert.deepEqual(await first, waiting);
  assert.deepEqual(await concurrent, waiting);
  assert.equal(modelCalls, 1);
  assert.deepEqual(await advance('abc', 'UTC', revision, 0), waiting);
  assert.deepEqual(await advance('ab', 'UTC', revision, 0), waiting);
  assert.equal(modelCalls, 2);
  const finished = { kind: 'done', result };
  assert.deepEqual(await advance('ab', 'UTC', revision, 1), finished);
  assert.deepEqual(await advance('ab', 'UTC', revision, 0), finished);
  assert.equal(modelCalls, 3);
  revision++;
  assert.deepEqual(await advance('ab', 'UTC', revision - 1, 1), { kind: 'changed', revision });
  assert.deepEqual(await advance('ab', 'UTC', revision, 0), waiting);
  assert.equal(modelCalls, 4);
});

test('a new conversation supersedes a running step without stopping it or advancing it again', async () => {
  let revision = 1;
  const gate = Promise.withResolvers();
  let firstStepFinished = false;
  const advance = createAiSearchJobs(() => revision, async function* () {
    await gate.promise;
    firstStepFinished = true;
    yield;
    assert.fail('A superseded job must stay paused');
  }, () => true);
  const running = advance('question', 'UTC', revision, 0);
  revision++;
  gate.resolve();
  assert.deepEqual(await running, { kind: 'changed', revision });
  assert.equal(firstStepFinished, true);
});
