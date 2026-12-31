import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pythonTool, pythonStep } from '../dist/host/sandbox.mjs';

test('Python transfers only aliases and declared basenames; revision metadata stays with the host', async t => {
  const home = await mkdtemp(join(tmpdir(), 'py-'));
  const socket = join(home, 'py.sock');
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    requests.push(input);
    res.end(JSON.stringify({ ok: true, stdout: '', stderr: '', files: [
      { name: input.code === 'extra' ? 'undeclared.txt' : input.outputs[0], data: 'Yg==' },
    ] }));
  });
  t.after(async () => { server.close(); await rm(home, { recursive: true, force: true }); });
  await once(server.listen(socket), 'listening');
  const base = randomUUID();
  const declaration = { name: 'out.txt', title: '报表.txt', base_revision_id: base };
  const signal = AbortSignal.timeout(5000);
  const saved = { name: declaration.title, id: randomUUID(), resourceId: randomUUID(), version: 2, bytes: 1 };
  let count = 0;
  const save = async ([{ declaration: output, data: bytes }]) => {
    assert.deepEqual(output, declaration);
    assert.equal(bytes.toString(), 'b');
    count++;
    return [saved];
  };
  const tool = pythonTool(socket, {
    async input(session, ids) { assert.deepEqual(ids, [base]); return [{ name: '旧.txt', data: 'YQ==' }]; },
    validateOutput() {}, exportBatch: save,
  });
  const args = { code: 'generate', inputs: [{ revision_id: base, alias: 'in.txt' }], outputs: [declaration] };
  const exec = { agent: { id: 'chat' }, signal };
  const result = await tool.execute(args, exec);
  assert.deepEqual(requests[0], { code: 'generate', inputs: [{ name: 'in.txt', data: 'YQ==' }], outputs: ['out.txt'] });
  assert.deepEqual(result.artifacts, [{ resource_id: saved.resourceId, revision_id: saved.id, version: 2, title: saved.name, bytes: 1 }]);
  assert.deepEqual(tool.output.presentationMeta(args, result), {
    kind: 'chat-python-deliveries', fileIds: [saved.id], resourceByRevision: { [saved.id]: saved.resourceId },
  });
  await assert.rejects(pythonStep(socket, { code: 'generate', inputs: [], outputs: ['out.txt'] }, signal), { status: 400 });
  assert.equal(requests.length, 1);
  const ambient = await pythonStep(socket, { code: 'generate', inputs: [], outputs: [declaration], validateOutput() {}, exportBatch: save }, signal);
  assert.deepEqual(ambient.artifacts, result.artifacts);
  assert.equal(ambient.text, result.text);
  const step = outputs => pythonStep(socket, { code: 'generate', inputs: [], outputs, validateOutput() {}, exportBatch: save }, signal);
  await assert.rejects(step([declaration, { name: 'missing.txt' }]), /Missing declared output.*No files published/);
  await assert.rejects(step([{ name: 'out.txt', title: 'data.json' }]), /Invalid JSON/);
  await assert.rejects(step([{ name: 'out.txt', min_pages: 1 }]), /Page limits require/);
  await assert.rejects(step([{ name: 'out.txt', allow_empty: 'yes' }]), { status: 400 });
  await assert.rejects(tool.execute({ ...args, code: 'extra' }, exec), /Unexpected Python output/);
  await assert.rejects(tool.execute({ ...args, outputs: [{ name: 'out.txt', title: 'data.json' }] }, exec), /Invalid JSON/);
  assert.equal(count, 2);
});

test('Python checks the batch including PDF page limits before exporting even the first file', async t => {
  const home = await mkdtemp(join(tmpdir(), 'py-'));
  const socket = join(home, 'py.sock');
  const previous = process.env.CHAT_DOCUMENT_SOCKET;
  process.env.CHAT_DOCUMENT_SOCKET = socket;
  let exports = 0;
  let inspected;
  let alternate = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === '/document') {
      inspected = Buffer.concat(chunks);
      if (alternate) return res.end(JSON.stringify({ kind: 'docx', pageCount: 1,
        structure: { fontProbe: { pageCount: 2 } }, renderedPages: [1], errors: [] }));
      return res.end(JSON.stringify({ kind: 'pdf', pageCount: 1, structure: { firstPagePoints: [612, 792] },
        renderedPages: [1], errors: [] }));
    }
    res.end(JSON.stringify({ ok: true, stdout: '', stderr: '', files: [
      { name: 'a.txt', data: 'YQ==' }, { name: alternate ? 'b.docx' : 'b.pdf', data: 'Yg==' },
    ] }));
  });
  t.after(async () => {
    if (previous === undefined) delete process.env.CHAT_DOCUMENT_SOCKET;
    else process.env.CHAT_DOCUMENT_SOCKET = previous;
    server.close();
    await rm(home, { recursive: true, force: true });
  });
  await once(server.listen(socket), 'listening');
  const tool = pythonTool(socket, { validateOutput() {}, async exportBatch() { exports++; } });
  const args = { code: 'generate', outputs: [{ name: 'a.txt' }, { name: 'b.pdf', min_pages: 2 }] };
  await assert.rejects(tool.execute(args, { signal: AbortSignal.timeout(5000) }), /Rendered page count: 1; expected 2–1000/);
  const step = outputs => pythonStep(socket, { code: 'generate', inputs: [], outputs, validateOutput() {},
    async exportBatch() { exports++; } }, AbortSignal.timeout(5000));
  await assert.rejects(step(args.outputs), /Rendered page count: 1; expected 2–1000/);
  assert.deepEqual(inspected, Buffer.from('b'));
  alternate = true;
  const outputs = [args.outputs[0], { name: 'b.docx', max_pages: 1 }];
  await assert.rejects(tool.execute({ ...args, outputs }, { signal: AbortSignal.timeout(5000) }), /Font substitution produced 2 pages/);
  await assert.rejects(step(outputs), /Font substitution produced 2 pages/);
  assert.equal(exports, 0);
});

test('Chat and Ambient Python accept only explicitly empty text lists', async t => {
  const home = await mkdtemp(join(tmpdir(), 'py-'));
  const socket = join(home, 'py.sock');
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { code, outputs } = JSON.parse(Buffer.concat(chunks));
    const files = outputs.map(name => ({ name, data: code === 'corrupt' ? '!' : '' }));
    res.end(JSON.stringify({ ok: true, stdout: '', stderr: '', files }));
  });
  t.after(async () => { server.close(); await rm(home, { recursive: true, force: true }); });
  await once(server.listen(socket), 'listening');
  const saved = [];
  const publisher = {
    validateOutput() {},
    async exportBatch(outputs) {
      return outputs.map(({ declaration: { name }, data }) => {
        saved.push(name);
        return { id: randomUUID(), resourceId: randomUUID(), version: 1, name, bytes: data.length };
      });
    },
  };
  const tool = pythonTool(socket, publisher);
  const signal = AbortSignal.timeout(5000);
  const outputs = ['errors.txt', 'issues.log', 'failures.jsonl'].map(name => ({ name, allow_empty: true }));
  const args = { code: 'generate', outputs };
  await assert.rejects(tool.execute({ ...args, outputs: [...outputs, { name: 'blank.txt' }] }, { signal }), /Empty file/);
  await assert.rejects(tool.execute({ ...args, code: 'corrupt' }, { signal }), /Invalid Python output/);
  const step = outputs => pythonStep(socket, { ...args, ...publisher, inputs: [], outputs }, signal);
  await assert.rejects(step([...outputs, { name: 'blank.txt' }]), /Empty file/);
  await assert.rejects(step([{ name: 'blank.txt', title: 'export.json', allow_empty: true }]), /Empty file/);
  assert.deepEqual(saved, []);
  const result = await tool.execute(args, { signal });
  assert.deepEqual(result.artifacts.map(a => a.bytes), [0, 0, 0]);
  assert.deepEqual((await step(outputs)).artifacts.map(a => a.bytes), [0, 0, 0]);
  assert.deepEqual(saved, [...outputs, ...outputs].map(o => o.name));
});
