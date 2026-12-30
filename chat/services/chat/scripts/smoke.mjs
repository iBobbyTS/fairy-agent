import assert from 'node:assert/strict';
import { get } from 'node:http';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'http://127.0.0.1:18781';
const base = origin + '/api/chat/threads';
const modelTimeout = 90000;

async function request(path, input, status = 200, headers = {}) {
  const response = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }),
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, status, path);
  return response.json();
}

async function wait(path, predicate) {
  const deadline = Date.now() + modelTimeout;
  while (Date.now() < deadline) {
    const snapshot = await request(path);
    if (predicate(snapshot)) return snapshot;
    await delay(150);
  }
  throw new Error('Timed out waiting for ' + path);
}

async function turn(path, text) {
  await request(path + '/messages', { text }, 202);
  const snapshot = await wait(path, state => !state.busy);
  assert.equal(snapshot.outcome, 'completed', JSON.stringify(snapshot));
  return snapshot;
}

function startStream(path) {
  const abort = new AbortController();
  const liveDraft = Promise.withResolvers();
  return {
    draft: liveDraft.promise, abort,
    finished: (async () => {
      try {
        const response = await fetch(path + '/events', { signal: abort.signal });
        assert.equal(response.status, 200);
        let buffer = '';
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
          buffer += chunk;
          let end;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const data = frame.split('\n').find(line => line.startsWith('data: '));
            if (data) {
              const frame = JSON.parse(data.slice(6));
              if (frame.draft && frame.busy) liveDraft.resolve(frame.draft);
            }
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) throw error;
      }
    })(),
  };
}

const thread = await request(base, {}, 201);
const pathFor = branchId => base + '/' + thread.id + '/branches/' + branchId;
const originalId = thread.branches[0].id;
const original = pathFor(originalId);
assert.ok((await request(base)).some(item => item.id === thread.id));
await request(base, {}, 403, { Origin: 'https://invalid.example' });
const badHost = await new Promise((resolve, reject) => {
  get(base, { headers: { Host: 'invalid.example:18781' }, signal: AbortSignal.timeout(10000) }, response => {
    response.resume();
    resolve(response.statusCode);
  }).on('error', reject);
});
assert.equal(badHost, 403);
assert.equal((await fetch(origin + '/api', { method: 'GET' })).status, 404);
assert.equal((await fetch(origin)).status, 200);

const live = startStream(original);
let draft;
try {
  await request(original + '/messages', {
    text: 'Write a 260-word plain English fictional story about a quiet winter forest. PARENT_K67R is a reference marker. Do not use tools.',
  }, 202);
  draft = await Promise.race([
    live.draft,
    live.finished.then(() => { throw new Error('SSE closed before sending a live draft'); }),
    delay(modelTimeout, undefined, { ref: false }).then(() => { throw new Error('No live draft arrived over SSE'); }),
  ]);
} finally {
  live.abort.abort();
  await live.finished;
}
const first = await wait(original, state => !state.busy);
assert.equal(first.outcome, 'completed');
assert.equal(first.rows.length, 2);
assert.equal(first.draft, null);
console.log('SSE draft and completion without SSE client', JSON.stringify({
  draft: draft.slice(0, 90), thread: thread.id, original: originalId,
}));

const old = await turn(original, 'Reply exactly with SECOND_ANSWER_P00T. OLD_Z46X. Do not use tools.');
const full = await turn(original, 'Reply exactly with END_ANSWER_Q14A. SUFFIX_J62S. Do not use tools.');
assert.equal(full.rows.length, 6);
assert.equal(old.rows.length, 4);
const edited = await request(original + '/fork', {
  operationId: randomBytes(16).toString('hex'), mode: 'edit', messageId: old.rows[2].id, text: 'Reply exactly with EDITED_ANSWER_U10Q. EDIT_Q54V. Do not use tools.',
}, 201);
const editHistory = await wait(pathFor(edited.branchId), state => !state.busy);
assert.equal(editHistory.outcome, 'completed');
assert.deepEqual(editHistory.rows.slice(0, 2), first.rows);
assert.equal(editHistory.rows.length, 4);
assert.ok(!JSON.stringify(editHistory).includes('OLD_Z46X') && !JSON.stringify(editHistory).includes('SUFFIX_J62S'));
const regenerated = await request(original + '/fork', { operationId: randomBytes(16).toString('hex'), mode: 'regenerate', messageId: old.rows[3].id }, 201);
const regenHistory = await wait(pathFor(regenerated.branchId), state => !state.busy);
assert.equal(regenHistory.outcome, 'completed');
assert.deepEqual(regenHistory.rows.slice(0, 2), first.rows);
assert.equal(regenHistory.rows.length, 4);
assert.equal(regenHistory.rows[2].text, old.rows[2].text);
assert.ok(!JSON.stringify(regenHistory).includes('SUFFIX_J62S'));
assert.deepEqual(await request(original), full);
console.log('Branch lineage and original intact', JSON.stringify(edited.thread.branches.concat(regenerated.thread.branches.at(-1))));

const questionPrompt = 'Call ask_user_question exactly once with id colour and question "Which colour?" and choices Green and Blue. Reply briefly after my answer.';
const pendingQuestion = state => state.interactions.some(item => item.kind === 'question') || !state.busy;

async function answerQuestion(path) {
  const questionState = await wait(path, pendingQuestion);
  const question = questionState.interactions.find(item => item.kind === 'question');
  assert.ok(question, JSON.stringify(questionState));
  await request(path + '/interactions/' + question.id, { answers: [] }, 400);
  await request(path + '/interactions/' + question.id, {
    answers: question.questions.map(item => ({ id: item.id, selected: item.choices.slice(0, 1) })),
  }, 202);
  const settled = await wait(path, state => !state.busy);
  assert.equal(settled.outcome, 'completed');
  assert.deepEqual(settled.interactions, []);
  return settled;
}

await request(original + '/messages', { text: questionPrompt }, 202);
const answered = await answerQuestion(original);
const questionInput = answered.rows.find(row => row.role === 'user' && row.text === questionPrompt);
const questionReply = answered.rows.at(-1);
assert.equal(questionInput.canEdit, true);
assert.equal(questionReply.canRegenerate, true);
assert.ok(answered.rows.some(row => row.role === 'work' && row.items.some(item => item.role === 'tool' && item.status === 'completed')));
assert.equal(answered.rows.find(row => row.id === old.rows[3].id).canRegenerate, true);
const afterQuestion = await turn(original, 'Reply with AFTER_QUESTION only. Do not use tools.');
const forkedQuestion = await request(original + '/fork', { operationId: randomBytes(16).toString('hex'), mode: 'fork', messageId: questionReply.id }, 201);
const forkedPath = base + '/' + forkedQuestion.thread.id + '/branches/' + forkedQuestion.branchId;
const inherited = await request(forkedPath);
assert.equal(inherited.busy, false);
assert.deepEqual(inherited.interactions, []);
assert.deepEqual(inherited.rows, answered.rows);

const retryQuestion = await request(original + '/fork', { operationId: randomBytes(16).toString('hex'), mode: 'regenerate', messageId: questionReply.id }, 201);
const retried = await answerQuestion(pathFor(retryQuestion.branchId));
assert.deepEqual(retried.rows.slice(0, full.rows.length), full.rows);
assert.equal(retried.rows[full.rows.length].text, questionPrompt);
assert.ok(!retried.rows.some(row => row.text?.includes('AFTER_QUESTION')));

const editedQuestion = await request(original + '/fork', {
  operationId: randomBytes(16).toString('hex'), mode: 'edit', messageId: questionInput.id, text: 'Reply with EDITED_QUESTION only. Do not use tools.',
}, 201);
const questionEdit = await wait(pathFor(editedQuestion.branchId), state => !state.busy);
assert.equal(questionEdit.outcome, 'completed');
assert.deepEqual(questionEdit.rows.slice(0, full.rows.length), full.rows);
assert.ok(!questionEdit.rows.some(row => row.role === 'work'));
assert.deepEqual(await request(original), afterQuestion);
console.log('Native question answered. Edit, retry and fork verified for a completed tool turn.');

if (process.env.CHAT_PROBE === '1') {
  const marker = 'MEMORY_FACT_W62L';
  const management = origin + '/api/chat/memory';
  assert.ok((await request(management)).enabled, 'Use an isolated Dream service for this probe');
  await turn(original, `Remember my preferred name ${marker} in the main entry. Use update_memory, with the exact title main.`);
  const scope = (await request(base)).find(row => row.id === thread.id)?.collectionId ?? 'unfiled';
  const params = new URLSearchParams({ space: 'chat:unit:' + scope, q: marker });
  const entries = () => request(management + '?' + params);
  const saved = (await entries()).items.find(item => item.title === 'main' && item.content.includes(marker));
  assert.ok(saved, 'The main page must contain the requested name');
  assert.deepEqual(Object.keys(saved).sort(), ['content', 'id', 'title', 'updatedAt']);
  const recalled = await turn(original, 'MEMORY_QUERY_B17V. Reply exactly "Lookup checked". Do not repeat any references or use tools.');
  assert.ok(!recalled.rows.at(-1)?.text.includes(marker));
  const deleted = await fetch(management, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ space: params.get('space'), id: saved.id, action: 'forget' }) });
  assert.ok(deleted.ok);
  assert.equal((await entries()).items.length, 0);
  console.log('Model-driven main page write, recall and deletion verified.');
}
const initialFork = await request(pathFor(edited.branchId) + '/fork', {
  operationId: randomBytes(16).toString('hex'), mode: 'edit', messageId: editHistory.rows[0].id, text: 'Respond with the word reset. Do not use tools.',
}, 201);
const initialHistory = await wait(pathFor(initialFork.branchId), state => !state.busy);
assert.equal(initialHistory.outcome, 'completed');
assert.deepEqual(initialHistory.rows.map(row => row.role), ['user', 'assistant']);
console.log('First-turn edit starts a fresh child with no inherited messages.');

const stopThread = await request(base, {}, 201);
const stopPath = base + '/' + stopThread.id + '/branches/' + stopThread.branches[0].id;
const activeThread = await request(base, {}, 201);
const activePath = base + '/' + activeThread.id + '/branches/' + activeThread.branches[0].id;
await Promise.all([stopPath, activePath].map(path => request(path + '/messages', { text: questionPrompt }, 202)));
const [stopSnapshot, activeSnapshot] = await Promise.all([stopPath, activePath].map(path => wait(path, pendingQuestion)));
const stopQuestion = stopSnapshot.interactions.find(item => item.kind === 'question');
const activeQuestion = activeSnapshot.interactions.find(item => item.kind === 'question');
assert.ok(stopQuestion, JSON.stringify(stopSnapshot));
assert.ok(activeQuestion, JSON.stringify(activeSnapshot));
assert.notEqual(stopQuestion.id, activeQuestion.id);
await request(stopPath + '/interactions/' + activeQuestion.id, { answers: [] }, 409);
await request(base + '/' + stopThread.id + '/branches/' + activeThread.branches[0].id, undefined, 404);
await request(activePath + '/attachments', undefined, 404);
await request(stopPath + '/stop', {}, 202);
const stopped = await wait(stopPath, state => !state.busy);
assert.equal(stopped.outcome, 'stopped');
assert.deepEqual(stopped.interactions, []);
assert.deepEqual((await request(activePath)).interactions, [activeQuestion]);
await answerQuestion(activePath);
console.log('Concurrent turns kept questions and cancellation isolated across conversations.');

if (process.env.CHAT_SANDBOX_PROBE === '1') {
  const pythonThread = await request(base, {}, 201);
  const pythonPath = base + '/' + pythonThread.id + '/branches/' + pythonThread.branches[0].id;
  const result = await turn(pythonPath,
    "Call run_python exactly once with code: import math; print('PYTHON_OK_' + str(math.factorial(8))). Report its exact stdout.");
  assert.ok(result.rows.some(row => row.role === 'work' && row.items.some(item => item.role === 'tool' && item.status === 'completed')));
  assert.ok(result.rows.some(row => row.role === 'assistant' && row.text.includes('PYTHON_OK_40320')));
  assert.deepEqual(result.interactions, []);
  const completed = result.rows.filter(row => row.role === 'assistant').at(-1);
  assert.equal(completed.canRegenerate, true);
  const forked = await request(pythonPath + '/fork', { operationId: randomBytes(16).toString('hex'), mode: 'fork', messageId: completed.id }, 201);
  const inherited = await request(base + '/' + forked.thread.id + '/branches/' + forked.branchId);
  assert.deepEqual(inherited.rows, result.rows);
  assert.deepEqual(inherited.interactions, []);
  assert.equal(inherited.busy, false);
  console.log('Fairy ran Python without approval. Fork retained the result without rerunning it.');
}
console.log('Restore endpoint', original.replace(origin, ''));
