import assert from 'node:assert/strict';
import test from 'node:test';
import { createAiSearchJobs, searchChatSteps } from '../dist/host/ai-search.mjs';

const hit = (message_id, overrides = {}) => ({
  id: `H-${message_id}`, chat_id: 'Permissions', branch_id: 'edited', message_id, title: 'Approval policy',
  project_id: null, role: 'assistant', date: '2026-11-25T21:00:00Z', excerpt: 'Index preview', ...overrides,
});
const approval = 'Chat keeps ask_user_question\n  and disables approval.';
const plan = { terms: ['审批', 'approval', 'ask_user_question'] };
const select = (...quotes) => ({ selections: quotes.map((quote, index) => ({ id: index + 1, quote })) });

function harness(outputs, overrides = {}) {
  const calls = [];
  const searches = [];
  const options = {
    async *stream(options) {
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.tools, undefined);
      assert.equal('maxTokens' in options, false);
      assert.equal(options.messages.length, 1);
      assert.equal(options.messages[0].role, 'user');
      assert.equal(options.reasoningEffort, 'low');
      assert.equal(options.provider, 'deepseek-official');
      const input = JSON.parse(options.messages[0].content[0].text);
      calls.push({ input, system: options.system });
      const step = outputs.shift();
      const next = typeof step === 'function' ? step(input) : step;
      assert.ok(next, 'Unexpected model call');
      if (next instanceof Error) throw next;
      yield { type: 'text-delta', text: typeof next === 'string' ? next : JSON.stringify(next) };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
    route: { provider: 'deepseek-official', model: 'deepseek-flash' },
    query: '帮我找之前讨论审批的会话',
    timeZone: 'America/Edmonton',
    isCurrent: () => true,
    dreams: async () => ['approval means 审批'],
    async search(query, signal, after, before) {
      assert.ok(signal instanceof AbortSignal);
      searches.push({ query, after, before });
      return { hits: [hit(2)], incomplete: false };
    },
    async original(_, signal) {
      assert.ok(signal instanceof AbortSignal);
      return approval;
    },
    ...overrides,
  };
  async function finish() {
    const steps = searchChatSteps(options);
    let state = await steps.next();
    while (!state.done) state = await steps.next();
    return state.value;
  }
  return { options, calls, searches, finish };
}

test('plans a single semantic query and selects only exact original text with refreshed Dream hints', async () => {
  let reads = 0;
  const run = harness([plan, select(approval)], {
    async dreams(signal) {
      assert.ok(signal instanceof AbortSignal);
      return [`long-term ${++reads}`];
    },
    recent: ['private recent turn'],
    timeZone: 'Asia/Kathmandu',
  });
  const steps = searchChatSteps(run.options);
  assert.equal((await steps.next()).done, false);
  assert.deepEqual(run.searches, [{ query: '审批 approval ask_user_question', after: undefined, before: undefined }]);
  assert.equal(run.calls.length, 1);
  const state = await steps.next();
  assert.equal(state.done, true);
  assert.equal(run.calls.length, 2);
  const [first, second] = run.calls;
  for (const [i, call] of run.calls.entries()) {
    assert.equal(call.input.query, run.options.query);
    assert.deepEqual(call.input.dreams, [`long-term ${i + 1}`]);
    assert.match(call.system, /search keywords.*fuzzy matching/);
    assert.match(call.system, /not evidence/);
    assert.doesNotMatch(JSON.stringify(call), /private recent turn|Index preview/);
  }
  assert.deepEqual(Object.keys(first.input).sort(), ['dreams', 'query', 'today']);
  assert.match(first.input.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(second.input.candidates, [{ id: 1, title: hit(2).title, role: 'assistant', date: '2026-11-26 02:45', text: approval }]);
  assert.deepEqual(state.value, { incomplete: false, sources: [{
    id: 1, threadId: 'Permissions', branchId: 'edited', messageId: 2, title: hit(2).title, excerpt: [{ text: approval }],
  }] });
});

test('candidate dates restart at each local day boundary and after missing timestamps', async () => {
  const run = harness([plan, select('text 1')], {
    timeZone: 'Asia/Kathmandu',
    async search() {
      const times = ['18:14', '18:15', '18:16', '', '18:17'];
      return { hits: times.map((time, i) => hit(i + 1, { date: time && `2026-11-25T${time}:30Z` })), incomplete: false };
    },
    async original(hit) { return `text ${hit.message_id}`; },
  });
  await run.finish();
  assert.deepEqual(run.calls[1].input.candidates.map(item => item.date),
    ['2026-11-25 23:59', '2026-11-26 00:00', '00:01', '', '2026-11-26 00:02']);
});

test('passes inclusive local dates as a half-open instant range even across DST', async () => {
  const run = harness([{ ...plan, from: '2026-03-08', to: '2026-03-08' }, select(approval)]);
  await run.finish();
  assert.equal(run.searches[0].after, '2026-03-08T07:00:00.000Z');
  assert.equal(run.searches[0].before, '2026-03-09T06:00:00.000Z');
});

test('invalid plans retry only planning before invoking semantic search', async () => {
  for (const invalid of ['{', { terms: [] }, { terms: ['x', 3] }, { terms: ['x'.repeat(181)] },
    { ...plan, from: '2026-02-30' }, { ...plan, from: '2026-03-09', to: '2026-03-08' }]) {
    const run = harness([invalid, plan, select()]);
    assert.deepEqual((await run.finish()).sources, []);
    assert.equal(run.calls.length, 3);
    assert.equal(run.searches.length, 1);
  }
});

test('rejects a whole selection containing a fabricated, cross-message, memory, title or normalized quote', async () => {
  const other = 'The sandbox isolates sessions.';
  const valid = { id: 2, quote: 'isolates sessions.' };
  for (const invalid of [
    { id: 1, quote: 'approval means 审批' }, { id: 1, quote: 'Index preview' }, { id: 1, quote: hit(2).title },
    { id: 1, quote: 'ask_user_question and disables' }, { id: 1, quote: other }, { id: 2, quote: approval },
    { id: '2', quote: other }, { id: 99, quote: other }, { id: 1, quote: '  ' }, { id: 2, quote: other },
  ]) {
    const run = harness([plan, { selections: [valid, invalid] }, { selections: [valid] }], {
      search: async () => ({ hits: [hit(2), hit(2, { branch_id: 'fork' }), hit(9)], incomplete: true }),
      original: async hit => hit.message_id === 2 ? approval : other,
    });
    const result = await run.finish();
    assert.equal(run.calls.length, 3);
    assert.equal(run.calls[1].input.candidates.length, 2);
    assert.deepEqual(result, { incomplete: true, sources: [{
      id: 2, threadId: 'Permissions', branchId: 'edited', messageId: 9, title: hit(9).title,
      excerpt: [{ text: valid.quote }],
    }] });
  }
});

test('uses a bounded original window near a summary hit, never unseen text or a stitched summary', async () => {
  const first = '保留  空白。';
  const summary = first + ' 另一句。';
  const text = 'Hidden from selection.' + '前'.repeat(6000) + first + '未被摘要选中。另一句。' + '后'.repeat(5000);
  const run = harness([plan, select(summary), select(first)], {
    search: async () => ({ hits: [hit(2, { excerpt: summary })], incomplete: false }),
    original: async () => text,
  });
  const result = await run.finish();
  const [candidate] = run.calls[1].input.candidates;
  assert.ok(candidate.text.length <= 2000 && text.includes(candidate.text));
  assert.ok(candidate.text.includes(first + '未被摘要选中。'));
  assert.ok(!candidate.text.includes('Hidden from selection.'));
  assert.deepEqual(result.sources[0].excerpt, [{ text: first }]);
});

test('does not truncate authorized Dream layers or impose a model output cap', async () => {
  const layers = ['记'.repeat(5000), 'Chat layer'];
  const run = harness([' '.repeat(9000) + JSON.stringify(plan), select(approval)], { dreams: async () => layers });
  await run.finish();
  for (const { input } of run.calls) assert.deepEqual(input.dreams, layers);
});

test('does not ask for selections on a miss, and never guesses when the original is missing', async () => {
  for (const hits of [[], [hit(2)]]) {
    let searches = 0, reads = 0;
    const run = harness([plan], {
      async search() { searches++; return { hits, incomplete: true }; },
      async original() { reads++; return undefined; },
    });
    assert.deepEqual(await run.finish(), { sources: [], incomplete: true });
    assert.equal(run.calls.length, 1);
    assert.equal(searches, 1);
    assert.equal(reads, hits.length);
  }
});

test('rechecks visibility before model dispatch and again after asynchronous selection', async () => {
  const removed = new Set();
  let edited = false;
  const run = harness([plan, ({ candidates }) => {
    assert.deepEqual(candidates.map(item => item.text), ['text 2', 'text 3', 'text 4']);
    removed.add('branch-2');
    edited = true;
    return select(...candidates.map(item => item.text));
  }], {
    search: async () => ({ hits: [1, 2, 3, 4].map(id => hit(id, { branch_id: `branch-${id}` })), incomplete: false }),
    isCurrent: ({ branchId }) => !removed.has(branchId),
    async original({ message_id }) {
      if (message_id === 4) removed.add('branch-1');
      if (message_id === 3 && edited) return 'new text';
      return `text ${message_id}`;
    },
  });
  assert.deepEqual((await run.finish()).sources.map(s => s.messageId), [4]);
});

test('bounds candidate reads, quotes and returned sources', async () => {
  const hits = Array.from({ length: 20 }, (_, i) => hit(i + 1));
  const run = harness([plan, select('a'.repeat(481)), ({ candidates }) => {
    assert.equal(candidates.length, 12);
    return { selections: candidates.slice(1, 9).map(c => ({ id: c.id, quote: c.text })) };
  }], {
    search: async () => ({ hits, incomplete: false }),
    original: async hit => hit.message_id === 1 ? 'a'.repeat(481) : `match ${hit.message_id}`,
  });
  assert.deepEqual((await run.finish()).sources.map(s => s.messageId), [2, 3, 4, 5, 6, 7, 8, 9]);
});

test('retries only the failed step, refreshing memory and filtering revoked candidates on redispatch', async () => {
  let searches = 0, reads = 0, hints = 0, removed = false;
  const failure = new Error('private failure');
  const run = harness([failure, plan, () => { removed = true; return failure; }, select(approval)], {
    async dreams() {
      if (!hints++) throw failure;
      return [`hint ${hints}`];
    },
    async search() {
      if (!searches++) throw failure;
      return { hits: [hit(1, { branch_id: 'old' }), hit(2)], incomplete: false };
    },
    isCurrent: ({ branchId }) => !removed || branchId !== 'old',
    async original(hit) {
      if (hit.message_id === 1) return 'withdrawn';
      if (++reads % 2) throw failure;
      return approval;
    },
  });
  assert.deepEqual((await run.finish()).sources.map(s => s.messageId), [2]);
  assert.equal(searches, 2);
  assert.equal(reads, 4);
  assert.deepEqual(run.calls.map(c => c.input.dreams[0]), ['hint 2', 'hint 3', 'hint 4', 'hint 5']);
  assert.deepEqual(run.calls.map(c => c.input.candidates?.length), [undefined, undefined, 2, 1]);
});

test('withdrawal during a failed read and cancellation never replay the affected call', async () => {
  let reads = 0;
  const run = harness([plan], {
    isCurrent: () => reads === 0,
    async original() { reads++; throw new Error('withdrawn'); },
  });
  assert.deepEqual((await run.finish()).sources, []);
  assert.equal(reads, 1);
  assert.equal(run.calls.length, 1);
  let searches = 0, streams = 0;
  await assert.rejects(harness([plan], {
    async search() { searches++; throw new DOMException('cancelled', 'AbortError'); },
  }).finish());
  assert.equal(searches, 1);
  await assert.rejects(harness([], {
    async *stream() { streams++; yield { type: 'finish', reason: { kind: 'aborted' } }; },
  }).finish(), { name: 'AbortError' });
  assert.equal(streams, 1);
});

async function submit(run) {
  const advance = createAiSearchJobs(() => 1, () => searchChatSteps(run.options), () => true);
  const start = await advance('query', 'UTC', 1, 0);
  return start.kind === 'pending' ? advance('query', 'UTC', 1, start.step) : start;
}

test('exhausted retries return failed, not empty results or private provider errors', async () => {
  const failure = new Error('private failure');
  for (const outputs of [[failure, failure], [{ terms: [] }, {}],
    [plan, failure, { selections: 'private' }], [plan, select('private'), select('private')]]) {
    const expected = outputs.length;
    const run = harness(outputs);
    const state = await submit(run);
    assert.equal(state.kind, 'failed');
    assert.doesNotMatch(state.error, /private/);
    assert.equal(run.calls.length, expected);
    assert.equal(run.searches.length, expected - 2);
  }
  for (const tool of ['route', 'dreams', 'search', 'original', 'revalidation']) {
    let attempts = 0;
    const revalidate = tool === 'revalidation';
    const run = harness([plan, select(approval)], {
      async [revalidate ? 'original' : tool]() {
        if (++attempts === 1 && revalidate) return approval;
        throw failure;
      },
    });
    const state = await submit(run);
    assert.equal(state.kind, 'failed', tool);
    assert.doesNotMatch(state.error, /private/);
    if (tool === 'search') assert.match(state.error, /semantic search/);
    assert.equal(attempts, revalidate ? 3 : 2, tool);
    assert.equal(run.calls.length, revalidate ? 2 : ['route', 'dreams'].includes(tool) ? 0 : 1, tool);
  }
});

test('search advances only on demand, shares an in-flight step and refreshes a completed query', async () => {
  let revision = 11;
  let modelCalls = 0;
  const gate = Promise.withResolvers();
  const result = { sources: [], incomplete: false };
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
  assert.deepEqual(await advance('ab', 'UTC', revision, 0), waiting);
  assert.equal(modelCalls, 4);
  revision++;
  assert.deepEqual(await advance('ab', 'UTC', revision - 1, 1), { kind: 'changed', revision });
  assert.deepEqual(await advance('ab', 'UTC', revision, 0), waiting);
  assert.equal(modelCalls, 5);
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
