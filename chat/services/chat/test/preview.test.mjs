import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { inspectWidget } from '../dist/host/preview.mjs';

test('preview accepts a bounded program, transmits no thread data, rejects malformed responses', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'ui-check-'));
  const socket = join(folder, 'socket');
  const received = [];
  const worker = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push([req.url, body]);
    if (received.length === 2) return res.end('{}');
    if (received.length === 3) return res.writeHead(503).end();
    res.end(JSON.stringify({ issues: ['out of range'], samples: [], interactions: 2 }));
  });
  t.after(async () => { worker.close(); await rm(folder, { recursive: true, force: true }); });
  worker.listen(socket);
  await once(worker, 'listening');
  const run = program => inspectWidget(socket, program, new AbortController().signal);
  const program = 'root = Text("测试")';
  assert.match(await run(program), /out of range/);
  assert.deepEqual(received, [['/preview', program]]);
  await assert.rejects(run(program), /Invalid preview/);
  await assert.rejects(run(program), /busy/);
  await assert.rejects(run('```openui-v1'), /without Markdown/);
  await assert.rejects(run('测'.repeat(17000)), /48 KiB/);
  assert.equal(received.length, 3);
});

test('real preview detects invalid control bounds and exercises a reactive slider', { skip: !process.env.CHAT_PREVIEW_SOCKET }, async () => {
  const run = async bound => {
    const program = ['root = Col([s, t])', '$x = 5', `s = Slider($x, 0, ${bound}, 1, "Units")`, 't = Text(@Format($x * 3))'].join('\n');
    const output = await inspectWidget(process.env.CHAT_PREVIEW_SOCKET, program, AbortSignal.timeout(20000));
    return JSON.parse(output.slice(output.indexOf('\n') + 1));
  };
  const result = await run(10);
  assert.deepEqual(result.issues, []);
  assert.ok(result.interactions > 0);
  assert.ok(result.samples.some(s => s.text.includes('30')));
  assert.match((await run(-1)).issues.join(' '), /range/i);
});
