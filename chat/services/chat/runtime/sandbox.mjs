import { execFile } from 'node:child_process';
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { displayTableFilename, maxDisplayTableBytes, parseDisplayTableRecords } from './display-table.mjs';

const socket = '/run/chat-sandbox/python.sock';
const runtime = '/opt/python-wasi';
const maxCodeBytes = 32 * 1024;
const maxTransfer = 2 * 1024 * 1024;
const maxBodyBytes = 6 * maxCodeBytes + Math.ceil(maxTransfer * 4 / 3) + 8192;
const validName = name => typeof name === 'string' && name.length <= 160 &&
  name !== displayTableFilename && name !== '.' && name !== '..' && /[^.]/.test(name) && !/[/\\\u0000-\u001f]/.test(name);
const slots = ['/tmp/slot-1', '/tmp/slot-2'];
const busy = new Set();

function runPython(code, work, signal) {
  return new Promise(resolve => {
    execFile('/usr/local/bin/wasmtime', [
      'run', '--allow-precompiled', '-C', 'cache=n', '-W', 'timeout=3s', '-W', 'max-memory-size=134217728',
      '-S', 'inherit-network=n', '-S', 'tcp=n', '-S', 'udp=n', '-S', 'allow-ip-name-lookup=n',
      '-S', 'inherit-env=n', '-S', 'inherit-stdin=n',
      '--dir', `${runtime}/lib::/runtime/lib`, '--dir', `${work}::/work`,
      '--env', 'PYTHONHOME=/runtime', join(runtime, 'python.cwasm'), '-B', '-S', '-c', code,
    ], {
      env: {}, signal, timeout: 5000, maxBuffer: 8 * 1024, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return resolve({ ok: false, stdout, stderr, reason: 'Python exceeded the output limit.' });
      }
      if (error?.killed || (error && stderr.includes('wasm trap: interrupt'))) {
        return resolve({ ok: false, stdout, stderr: '', reason: 'Python exceeded the time limit.' });
      }
      if (error && typeof error.code !== 'number') {
        return resolve({ ok: false, stdout: '', stderr: '', reason: 'Python could not start.' });
      }
      resolve({ ok: !error, stdout, stderr, ...(error && { reason: 'Python stopped with an error.' }) });
    });
  });
}

function reply(res, status, value) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

const server = createServer({
  requestTimeout: 5000, headersTimeout: 4000, keepAliveTimeout: 1000, connectionsCheckingInterval: 1000,
}, async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/python') {
    req.resume();
    return reply(res, 404, {});
  }
  const slot = slots.find(path => !busy.has(path));
  if (!slot) {
    req.resume();
    return reply(res, 503, { reason: 'The Python sandbox is busy. Try again shortly.' });
  }
  busy.add(slot);
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  let work;
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > maxBodyBytes) {
        req.resume();
        return reply(res, 413, {});
      }
      chunks.push(chunk);
    }
    let input;
    try {
      input = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      return reply(res, 400, {});
    }
    if (typeof input?.code !== 'string' || !input.code.trim() ||
        input.code.includes('\0') || Buffer.byteLength(input.code) > maxCodeBytes) {
      return reply(res, 400, {});
    }
    work = await mkdtemp(join(slot, 'run-'));
    const inputs = input.inputs ?? [];
    const names = input.outputs ?? [];
    if (!Array.isArray(inputs) || inputs.length > 6 || !Array.isArray(names) || names.length > 6 ||
        !names.every(validName) || new Set(names).size !== names.length ||
        !inputs.every(file => validName(file?.name) && typeof file.data === 'string')) {
      return reply(res, 400, {});
    }
    let bytes = 0;
    for (const file of inputs) {
      const data = Buffer.from(file.data, 'base64');
      bytes += data.length;
      if (bytes > maxTransfer) return reply(res, 413, {});
      await writeFile(join(work, file.name), data, { flag: 'wx' });
    }
    const result = await runPython(input.code, work, abort.signal);
    if (result.ok) {
      const path = join(work, displayTableFilename);
      const entry = await lstat(path).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (entry) {
        const tables = entry.isFile() && entry.size <= maxDisplayTableBytes && parseDisplayTableRecords(await readFile(path));
        if (!tables) {
          result.ok = false;
          result.reason = 'Python produced invalid or oversized displayed tables.';
        } else if (tables.length) result.tables = tables;
      }
    }
    if (result.ok && names.length) {
      result.files = [];
      let outputBytes = 0;
      for (const name of names) {
        const path = join(work, name);
        const entry = await lstat(path).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!entry?.isFile() || (outputBytes += entry.size) > maxTransfer) {
          result.ok = false;
          result.reason = 'Deliverables must be regular files in /work and total at most 2 MiB.';
          delete result.files;
          delete result.tables;
          break;
        }
        result.files.push({ name, data: (await readFile(path)).toString('base64') });
      }
    }
    await rm(work, { recursive: true, force: true });
    work = undefined;
    reply(res, 200, result);
  } catch {
    reply(res, 500, {});
  } finally {
    try {
      if (work) await rm(work, { recursive: true, force: true });
    } catch {
      console.error('[chat-sandbox] Temporary directory cleanup failed.');
    } finally {
      busy.delete(slot);
    }
  }
});

try {
  if (!(await lstat(socket)).isSocket()) throw new Error('Sandbox socket path is occupied.');
  await rm(socket);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
server.maxConnections = 16;
process.umask(0o077);
server.listen(socket);
server.once('listening', () => void chmod(socket, 0o600).catch(error => server.emit('error', error)));
