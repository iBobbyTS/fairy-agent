import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';

// Run against a disposable Chat instance with a configured model and broker.
const origin = process.env.CHAT_EXEC_SMOKE_ORIGIN ?? 'http://127.0.0.1:18781';
const turnWorkspace = process.env.CHAT_EXEC_SMOKE_TURN_VM === '1';
const fullSize = process.env.CHAT_EXEC_SMOKE_10GIB === '1';
const size = fullSize ? 10 * 1024 ** 3 : 1 * 1024 ** 2;
const deadline = (fullSize ? 30 : turnWorkspace ? 10 : 5) * 60_000;
const api = origin + '/api/chat';
const hash = createHash('sha256');

async function json(path, input, status = 200) {
  const res = await fetch(api + path, {
    ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }),
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(res.status, status, path + ' ' + (res.status === status ? '' : await res.text()));
  return res.json();
}

async function upload() {
  const start = performance.now();
  const target = new URL(api + '/files?name=executor-fixture.bin&confirmLarge=1');
  const send = target.protocol === 'https:' ? requestHttps : requestHttp;
  const received = Promise.withResolvers();
  const req = send(target, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
    signal: AbortSignal.timeout(deadline),
  }, received.resolve);
  req.on('error', received.reject);
  const uploadBytes = (async () => {
    // A write callback lets the producer reuse one buffer without building up
    // queued chunks on the test machine during a multi-GiB transfer.
    const chunk = randomBytes(1024 ** 2);
    for (let offset = 0; offset < size; offset += chunk.length) {
      chunk.writeBigUInt64LE(BigInt(offset));
      hash.update(chunk);
      await new Promise((resolve, reject) => req.write(chunk, error => error ? reject(error) : resolve()));
    }
    req.end();
  })();
  const reply = received.promise.then(async res => {
    const chunks = [];
    let receivedBytes = 0;
    for await (const part of res) {
      receivedBytes += part.length;
      if (receivedBytes > 64 * 1024) throw new Error('Unexpected upload response size.');
      chunks.push(part);
    }
    const body = Buffer.concat(chunks).toString();
    assert.equal(res.statusCode, 201, res.statusCode === 201 ? '' : body);
    return JSON.parse(body);
  });
  let file;
  try {
    [file] = await Promise.all([reply, uploadBytes]);
  } finally {
    if (!req.writableFinished) req.destroy();
  }
  assert.equal(file.bytes, size);
  console.log('Uploaded attachment bytes and seconds', size, ((performance.now() - start) / 1000).toFixed(2));
  return file;
}

async function turn(path, text, files = []) {
  await json(path + '/messages', { text, files }, 202);
  const until = Date.now() + deadline;
  while (Date.now() < until) {
    const snapshot = await json(path);
    if (!snapshot.busy) {
      assert.equal(snapshot.outcome, 'completed');
      return snapshot;
    }
    await delay(400);
  }
  throw new Error('Timed out waiting for the Chat turn.');
}

async function output(snapshot, name) {
  const row = snapshot.rows.findLast(row => row.role === 'delivery' && row.files?.some(file => file.name === name));
  if (!row) {
    console.error(JSON.stringify(snapshot.rows.map(({ role, text, items, files }) => ({ role, text, items, files }))));
    throw new Error('Chat did not publish the expected file ' + name);
  }
  const file = row.files.find(file => file.name === name);
  const res = await fetch(api + '/files/' + file.id, { signal: AbortSignal.timeout(10_000) });
  assert.equal(res.status, 200);
  return { row, file, text: await res.text() };
}

const attachment = await upload();
const expected = hash.digest('hex');
const thread = await json('/threads', {}, 201);
const path = '/threads/' + thread.id + '/branches/' + thread.branches[0].id;
const started = performance.now();
const first = await turn(path,
  'This is an execution integration test. Use the run_container tool for the attached synthetic binary. ' +
  'Select revision_id ' + attachment.id + ' with alias sample.bin. ' +
  'Use the shell command: sha256sum /input/sample.bin | cut -d " " -f 1 > /work/executor-smoke.digest && cp /work/executor-smoke.digest /out/executor-smoke.txt . ' +
  'The period denotes the end of this sentence and is not part of the command. Set timeout_seconds to 300. ' +
  'Declare executor-smoke.txt as an output. ' + (turnWorkspace
    ? 'Before answering, call run_container a second time in this same turn with: cp /work/executor-smoke.digest /out/executor-reuse.txt . Declare executor-reuse.txt as an output, with no inputs. '
    : '') + 'Answer briefly after the tool returns.', [attachment.id]);
const delivered = await output(first, 'executor-smoke.txt');
assert.equal(delivered.text.trim(), expected);
console.log('Real model tool result and hash checked in seconds', ((performance.now() - started) / 1000).toFixed(2));

const reused = turnWorkspace ? first : await turn(path, 'Use run_container to copy the existing /work/executor-smoke.digest to /out/executor-reuse.txt. ' +
  'Pass no inputs and declare executor-reuse.txt as an output. Reply briefly.');
const reusedFile = await output(reused, 'executor-reuse.txt');
assert.equal(reusedFile.text.trim(), expected);
assert.equal((await output(await json(path), 'executor-reuse.txt')).file.id, reusedFile.file.id);
const reply = reused.rows.findLast(row => row.role === 'assistant');
assert.ok(reply);
const fork = await json(path + '/fork', { operationId: randomBytes(16).toString('hex'), mode: 'fork', messageId: reply.id }, 201);
const forkPath = '/threads/' + fork.thread.id + '/branches/' + fork.branchId;
assert.equal((await output(await json(forkPath), 'executor-reuse.txt')).file.id, reusedFile.file.id);
if (turnWorkspace) {
  const fresh = await turn(path, 'Use run_container with no inputs. Run this exact command: ' +
    'test ! -e /work/executor-smoke.digest && printf clean > /out/executor-fresh.txt . ' +
    'The trailing period ends the sentence. Declare executor-fresh.txt as an output.');
  assert.equal((await output(fresh, 'executor-fresh.txt')).text, 'clean');
}
console.log('Workspace reused and deliverable retained on refresh and fork', JSON.stringify({ threadId: thread.id, forkId: fork.thread.id }));
