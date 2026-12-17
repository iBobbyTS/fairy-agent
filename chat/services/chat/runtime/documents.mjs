import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { chmod, lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const maxInput = 64 * 1024 * 1024;
const cacheLifetime = 45_000;
const socket = '/run/chat-documents/documents.sock';

async function hasPdfHeader(file) {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(1024);
    const { bytesRead } = await handle.read(header);
    return header.subarray(0, bytesRead).includes('%PDF-');
  } finally {
    await handle.close();
  }
}

export function createDocumentServer({
  python = '/opt/parser/bin/python', parser = '/app/documents.py', tempRoot = '/tmp',
} = {}) {
  let busy = false;
  let cached;
  let timer;
  let disposal;

  async function discardCache() {
    clearTimeout(timer);
    if (!cached) return;
    await rm(cached.work, { recursive: true, force: true });
    cached = undefined;
  }

  function scheduleDiscard() {
    if (!cached) return;
    timer = setTimeout(() => {
      disposal = discardCache()
        .catch(() => console.error('[chat-documents] Could not remove a temporary document.'))
        .finally(() => { disposal = undefined; });
    }, cacheLifetime);
    timer.unref();
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 5_000 }, async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/document' || busy) {
      req.resume();
      res.writeHead(busy ? 503 : 404).end();
      return;
    }
    busy = true;
    clearTimeout(timer);
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    let work;
    let retain;
    let output;
    try {
      await disposal;
      const encoded = req.headers['x-document-options'];
      if (typeof encoded !== 'string' || encoded.length > 3000) throw Error();
      const options = Buffer.from(encoded, 'base64url').toString();
      if (options.length > 2048) throw Error();
      const input = JSON.parse(options);

      const length = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(length) || length < 0 || length > maxInput) {
        req.resume();
        res.writeHead(413).end();
        return;
      }
      const key = req.headers['x-document-source'];
      const cacheable = input.action === 'index' && typeof key === 'string' && /^[a-f0-9-]{36}:\d+$/.test(key);
      if (req.headers['x-document-reuse'] === '1') {
        if (!cacheable || length !== 0 || cached?.key !== key) {
          req.resume();
          res.writeHead(409).end();
          return;
        }
        work = cached.work;
        retain = true;
      } else {
        await discardCache();
        work = await mkdtemp(join(tempRoot, 'document-'));
        const file = join(work, 'input');
        let bytes = 0;
        await pipeline(req, new Transform({ transform(data, _, done) {
          bytes += data.length;
          done(bytes > length ? new Error('Document exceeds its input budget.') : null, data);
        } }), createWriteStream(file), { signal: abort.signal });
        if (bytes !== length) throw new Error('Incomplete document.');
        if (cacheable && key.endsWith(':' + length) && await hasPdfHeader(file)) {
          cached = { key, work };
          retain = true;
        }
      }
      output = await new Promise((resolve, reject) => execFile(python, [parser, join(work, 'input'), options], {
        signal: abort.signal, timeout: 26_000, maxBuffer: 34 * 1024 * 1024, encoding: 'buffer', killSignal: 'SIGKILL',
        env: { PATH: '/usr/bin:/bin', HOME: work, TMPDIR: work, OMP_THREAD_LIMIT: '1', OPENBLAS_NUM_THREADS: '1', PYTHONUTF8: '1' },
      }, (error, stdout) => error ? reject(error) : resolve(stdout)));
    } catch {
      output = undefined;
    } finally {
      if (work && !retain) await rm(work, { recursive: true, force: true })
        .catch(() => console.error('[chat-documents] Could not remove a temporary document.'));
      busy = false;
      scheduleDiscard();
    }
    // A client may request the next page or sample immediately after receiving the response.
    if (res.destroyed) return;
    if (!output) return res.writeHead(422).end();
    const pdf = output.subarray(0, 4).equals(Buffer.from('PDF\n'));
    res.writeHead(200, { 'Content-Type': pdf ? 'application/pdf' : 'application/json' }).end(pdf ? output.subarray(4) : output);
  });
  server.maxConnections = 12;
  server.once('close', () => { void discardCache().catch(() => console.error('[chat-documents] Could not remove a temporary document.')); });
  return server;
}

if (import.meta.main) {
  try {
    if (!(await lstat(socket)).isSocket()) throw new Error('Service socket path is occupied.');
    await rm(socket);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  process.umask(0o077);
  const server = createDocumentServer();
  server.listen(socket);
  server.once('listening', () => void chmod(socket, 0o600).catch(error => server.emit('error', error)));
}
