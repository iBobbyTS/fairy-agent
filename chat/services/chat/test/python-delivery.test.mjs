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
  const save = async (output, bytes) => {
    assert.deepEqual(output, declaration);
    assert.equal(bytes.toString(), 'b');
    count++;
    return saved;
  };
  const tool = pythonTool(socket, {
    async input(session, ids) { assert.deepEqual(ids, [base]); return [{ name: '旧.txt', data: 'YQ==' }]; },
    validateOutput() {}, export: save,
  });
  const args = { code: 'generate', inputs: [{ revision_id: base, alias: 'in.txt' }], outputs: [declaration] };
  const exec = { agent: { id: 'chat' }, signal };
  const result = await tool.execute(args, exec);
  assert.deepEqual(requests[0], { code: 'generate', inputs: [{ name: 'in.txt', data: 'YQ==' }], outputs: ['out.txt'] });
  assert.deepEqual(result.artifacts, [{ resource_id: saved.resourceId, revision_id: saved.id, version: 2, title: saved.name, bytes: 1 }]);
  assert.deepEqual(tool.output.presentationMeta(args, result).fileIds, [saved.id]);
  const ambient = await pythonStep(socket, { code: 'generate', inputs: [], outputs: [declaration], validateOutput() {}, exportFile: save }, signal);
  assert.deepEqual(ambient.artifacts, result.artifacts);
  await assert.rejects(tool.execute({ ...args, code: 'extra' }, exec), /Unexpected Python output/);
  assert.equal(count, 2);
});
