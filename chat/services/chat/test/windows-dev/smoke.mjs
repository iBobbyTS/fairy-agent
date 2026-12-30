// Run separately against a disposable local Chat started with model.mjs and FAIRY_DEV_SMOKE=1.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const origin = process.env.CHAT_EXEC_SMOKE_ORIGIN;
assert.ok(/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]+)?\/?$/.test(origin),
  'Set CHAT_EXEC_SMOKE_ORIGIN to the local Chat origin.');
const api = new URL(origin).origin + '/api/chat';
const model = 'deepseek-official:deepseek-flash';

async function request(path, options = {}, status = 200) {
  const response = await fetch(api + path, { ...options, redirect: 'error', signal: AbortSignal.timeout(15_000) });
  assert.equal(response.status, status, `${options.method ?? 'GET'} ${path}: HTTP ${response.status}`);
  return response;
}

async function json(path, body, status = 200, method = 'POST') {
  const options = body === undefined ? {} : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  };
  return (await request(path, options, status)).json();
}

async function turn(path, text, files = []) {
  await json(path + '/messages', { model, text, files }, 202);
  const until = Date.now() + 5 * 60_000;
  while (Date.now() < until) {
    const snapshot = await json(path);
    if (!snapshot.busy) {
      assert.equal(snapshot.outcome, 'completed');
      assert.equal(snapshot.model, model);
      const lastUser = snapshot.rows.findLastIndex(row => row.role === 'user');
      const rows = snapshot.rows.slice(lastUser + 1);
      const reply = rows.findLast(row => row.role === 'assistant');
      assert.ok(lastUser >= 0 && reply?.text, 'Missing reply for this turn.');
      return { rows, reply };
    }
    await delay(300);
  }
  throw new Error('Timed out waiting for Chat.');
}

async function download(rows, name, expected) {
  const files = rows.filter(row => row.role === 'delivery').flatMap(row => row.files ?? [])
    .filter(file => file.name === name);
  if (!files.length) console.error(rows.map(row => [row.role, row.files?.map(f => f.name), row.text?.slice(0, 80)]));
  assert.equal(files.length, 1, `Expected one delivery of ${name}.`);
  const response = await request('/files/' + files[0].id);
  assert.ok(await response.text() === expected + '\n', `Wrong digest in ${name}.`);
  return files[0].id;
}

const catalog = await json('/models');
assert.ok(catalog.models.some(entry => entry.id === model), 'Local deepseek-flash route unavailable.');
const thread = await json('/threads', {}, 201);
const path = `/threads/${thread.id}/branches/${thread.branches[0].id}`;
const ordinary = await turn(path, '如何使用 /demo？');
assert.ok(ordinary.reply.text.includes('本地调试模式') && ordinary.reply.text.includes('模拟回复') &&
  !ordinary.reply.text.includes('```openui-v1'), 'Expected a local fixture notice, not a widget.');
const demo = await turn(path, '/demo');
assert.ok(demo.reply.text.includes('```openui-v1') && demo.reply.text.includes('Slider('), 'Missing OpenUI demo.');
const widget = `${path}/widgets/${demo.reply.id}/1`;
await json(widget, { createOnly: true, values: { tickets: 4 } }, 200, 'PUT');
assert.equal((await json(widget)).tickets, 4);
console.log('模拟模型：普通回复、OpenUI 示例与组件状态读写通过。');

const bytes = randomBytes(1024 * 1024);
const expected = createHash('sha256').update(bytes).digest('hex');
const upload = await request('/files?name=executor-fixture.bin', {
  method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
}, 201);
const attachment = await upload.json();
assert.equal(attachment.bytes, bytes.length);
assert.ok(attachment.id && attachment.id === attachment.revisionId, 'Missing upload revision.');
const first = await turn(path, `fairy-smoke:upload ${attachment.id}`, [attachment.id]);
const firstId = await download(first.rows, 'executor-smoke.txt', expected);
assert.ok(first.reply.text.includes('工具已返回'), 'Missing tool confirmation.');
const reused = await turn(path, `fairy-smoke:reuse ${attachment.id}`);
const reusedId = await download(reused.rows, 'executor-reuse.txt', expected);
assert.ok(reused.reply.text.includes('工具已返回'), 'Missing reuse confirmation.');
assert.notEqual(firstId, reusedId);
console.log('执行器：合成附件上传、两轮 run_container 和下载摘要校验通过。');

async function retained(branch) {
  const { rows } = await json(branch);
  assert.equal(await download(rows, 'executor-smoke.txt', expected), firstId);
  assert.equal(await download(rows, 'executor-reuse.txt', expected), reusedId);
}
await retained(path);
const fork = await json(path + '/fork', { operationId: randomBytes(16).toString('hex'), mode: 'fork', messageId: reused.reply.id }, 201);
assert.notEqual(fork.thread.id, thread.id);
await retained(`/threads/${fork.thread.id}/branches/${fork.branchId}`);
console.log('刷新与 fork：两份交付文件的版本及内容一致。');
