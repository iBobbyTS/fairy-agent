import assert from 'node:assert/strict';
import { request } from 'node:http';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

function run(code, signal, files = {}, expectedStatus = 200) {
  const body = JSON.stringify({ code, ...files });
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: '/run/chat-sandbox/python.sock', path: '/python', method: 'POST',
      headers: { 'Content-Length': Buffer.byteLength(body) },
      signal: signal ?? AbortSignal.timeout(7000),
    }, async res => {
      try {
        assert.equal(res.statusCode, expectedStatus);
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve(JSON.parse(Buffer.concat(chunks).toString()));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(body);
  });
}

const start = performance.now();
const calculation = await run("import csv, statistics; print(statistics.mean(map(int, next(csv.reader(['2,4,6'])))))");
assert.ok(calculation.ok, JSON.stringify(calculation));
assert.equal(calculation.stdout.trim(), '4');
console.log('Python calculation took %d ms.', Math.round(performance.now() - start));

const delivered = await run(`
from pathlib import Path
incoming = Path('/work/input.txt')
Path('/work/output.txt').write_text(incoming.read_text().upper())
`, undefined, {
  inputs: [{ name: 'input.txt', data: Buffer.from('my data').toString('base64') }],
  outputs: ['output.txt'],
});
assert.ok(delivered.ok, JSON.stringify(delivered));
assert.deepEqual(delivered.files, [{ name: 'output.txt', data: Buffer.from('MY DATA').toString('base64') }]);
const missing = await run("print('no file')", undefined, { outputs: ['missing.txt'] });
assert.equal(missing.ok, false);
assert.equal(missing.files, undefined);

const displayed = await run(`
from fairy_display import display_dataframe, display_table
from pathlib import Path

class ExampleFrame:
    columns = ['Day', 'Active']
    def itertuples(self, *, index, name):
        assert index is False and name is None
        return iter([('Tuesday', True)])

display_table([{'Category': '销售', 'Amount': 1234.5}, {'Category': '成本', 'Amount': None}], title='Summary')
display_dataframe(ExampleFrame())
Path('/work/summary.txt').write_text('two tables')
`, undefined, { outputs: ['summary.txt'] });
assert.ok(displayed.ok, JSON.stringify(displayed));
assert.equal(displayed.stdout.trim(), '');
assert.deepEqual(displayed.tables, [
  { title: 'Summary', columns: ['Category', 'Amount'], rows: [['销售', 1234.5], ['成本', null]] },
  { columns: ['Day', 'Active'], rows: [['Tuesday', true]] },
]);
assert.deepEqual(displayed.files, [{ name: 'summary.txt', data: Buffer.from('two tables').toString('base64') }]);
const reserved = '.fairy-display-tables.jsonl';
await run("print('never executed')", undefined, { outputs: [reserved] }, 400);
await run("print('never executed')", undefined, { inputs: [{ name: reserved, data: '' }] }, 400);
const malformed = await run(`open('/work/${reserved}', 'w').write('{"columns":["item"],"rows":[[{"nested":1}]]}')`);
assert.equal(malformed.ok, false);
assert.match(malformed.reason, /invalid or oversized displayed tables/);
const badEntry = await run(`from pathlib import Path; Path('/work/${reserved}').mkdir()`);
assert.equal(badEntry.ok, false);
assert.match(badEntry.reason, /invalid or oversized displayed tables/);
const oversizedTable = await run(`open('/work/${reserved}', 'w').write('x' * (256 * 1024 + 1))`);
assert.equal(oversizedTable.ok, false);
assert.match(oversizedTable.reason, /invalid or oversized displayed tables/);
const failedTable = await run("from fairy_display import display_table; display_table([[1]]); raise ValueError('failed')");
assert.equal(failedTable.ok, false);
assert.equal(failedTable.tables, undefined);
console.log('Isolated dataframe output, deliverable coexistence, and table payload validation passed.');

const writeNote = token => `
from pathlib import Path
import time
note = Path('/work/note')
assert not note.exists()
note.write_text('${token}')
time.sleep(0.2)
print(note.read_text())
`;
const parallel = await Promise.all([run(writeNote('alpha')), run(writeNote('beta'))]);
assert.deepEqual(parallel.map(result => [result.ok, result.stdout.trim()]), [[true, 'alpha'], [true, 'beta']]);
const next = await run("from pathlib import Path; print(list(Path('/work').iterdir()))");
assert.equal(next.stdout.trim(), '[]');
assert.equal(next.tables, undefined);

const [diskBudget, neighbor] = await Promise.all([
  run(`
import errno
try:
    with open('/work/large', 'wb') as handle:
        for _ in range(20):
            handle.write(b'x' * (1024 * 1024))
except OSError as error:
    assert error.errno == errno.ENOSPC, error
    print('storage limit')
else:
    raise AssertionError('Temporary storage was unbounded')
`),
  run(writeNote('neighbor')),
]);
assert.ok(diskBudget.ok, JSON.stringify(diskBudget));
assert.equal(diskBudget.stdout.trim(), 'storage limit');
assert.equal(neighbor.stdout.trim(), 'neighbor');

const guards = await run(`
import os
for path in ('/etc/passwd', '/data/chat-threads.json', '/run/chat-sandbox/python.sock',
             '/work/../../etc/passwd', '/runtime/lib/../../../etc/passwd'):
    try:
        open(path).close()
    except OSError:
        pass
    else:
        raise AssertionError(path)
try:
    open('/runtime/lib/guest-probe', 'w').close()
except OSError:
    pass
else:
    raise AssertionError('Runtime files were writable')
assert not any(name.endswith('_TOKEN') for name in os.environ)
try:
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as client:
        client.connect(('127.0.0.1', 8781))
except (AttributeError, ImportError, OSError):
    pass
else:
    raise AssertionError('Network is reachable')
assert not hasattr(os, 'fork')
print('isolated')
`);
assert.ok(guards.ok, JSON.stringify(guards));
assert.equal(guards.stdout.trim(), 'isolated');

const excessive = await run("print('x' * 20000)");
assert.equal(excessive.ok, false);
assert.match(excessive.reason, /output limit/);
assert.ok(Buffer.byteLength(excessive.stdout) <= 8192);
const memory = await run('a = bytearray(192 * 1024 * 1024)');
assert.equal(memory.ok, false);
assert.match(memory.stderr, /MemoryError/);
const timeout = await run('while True: pass');
assert.equal(timeout.ok, false);
assert.match(timeout.reason, /time limit/);

const cancelled = new AbortController();
const pending = run('while True: pass', cancelled.signal);
await delay(200);
cancelled.abort();
await assert.rejects(pending, { name: 'AbortError' });
// If the cancelled guest kept its slot, one of these simultaneous calls would be refused.
await delay(200);
const recovered = await Promise.all([run("print('ready')"), run("print('ready')")]);
assert.ok(recovered.every(result => result.ok && result.stdout.trim() === 'ready'));
console.log('Isolated work files, filesystem and network denial, output and memory limits, timeout, and cancellation passed.');
