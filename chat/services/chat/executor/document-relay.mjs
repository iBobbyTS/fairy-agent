import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { request } from 'node:http';
import { connect } from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const mib = 1024 * 1024;
export const documentSocket = '/var/lib/chat-executor/docker/volumes/chat-executor-documents-ipc/_data/documents.sock';

function failure(status, code) {
  return Object.assign(new Error(code), { status, code });
}

async function withSocket(path, use) {
  // Only the final component lives in the parser's writable tmpfs. Pin the
  // socket inode so the parser cannot redirect a root client to another socket.
  if (process.platform !== 'linux') return use(path); // Local integration tests. The broker requires Linux.
  const O_PATH = 0o10000000;
  const handle = await open(path, O_PATH | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isSocket()) throw new Error('Not a document service socket.');
    return await use('/proc/self/fd/' + handle.fd);
  } finally {
    await handle.close();
  }
}

export async function documentReady(path) {
  try {
    if (typeof path !== 'string') return await path.ready();
    return await withSocket(path, socketPath => new Promise(resolve => {
      const socket = connect(socketPath);
      const done = value => { socket.destroy(); resolve(value); };
      socket.setTimeout(1500, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    }));
  } catch {
    return false;
  }
}

// The guest connects only to its pinned Unix socket. The pool connects to a
// fixed mTLS endpoint, after validation and for the duration of one lease.
function withRequest(target, signal, use) {
  if (typeof target !== 'string') return target.withRequest(signal, use);
  return withSocket(target, socketPath => use((options, callback) =>
    request({ ...options, socketPath, path: '/document' }, callback)));
}

export async function relayDocument(path, req, res) {
  const rawLength = req.headers['content-length'];
  if (typeof rawLength !== 'string' || !/^\d{1,11}$/.test(rawLength)) throw failure(411, 'content_length_required');
  if (Number(rawLength) > 64 * mib) throw failure(413, 'document_too_large');
  const options = req.headers['x-document-options'];
  if (typeof options !== 'string' || !/^[A-Za-z0-9_-]{1,3000}$/.test(options)) throw failure(400, 'invalid_document_options');
  let action;
  try { action = JSON.parse(Buffer.from(options, 'base64url').toString('utf8')).action; } catch { /* rejected below */ }
  if (!['index', 'preview', 'read', 'image', 'region', 'media', 'verify'].includes(action)) throw failure(400, 'invalid_document_options');
  const headers = { 'content-length': rawLength, 'x-document-options': options };
  const source = req.headers['x-document-source'];
  if (source !== undefined) {
    if (typeof source !== 'string' || !/^[a-f0-9-]{36}:\d{1,8}$/.test(source)) throw failure(400, 'invalid_document_source');
    headers['x-document-source'] = source;
  }
  const reuse = req.headers['x-document-reuse'];
  if (reuse !== undefined) {
    if (reuse !== '1' || !source || rawLength !== '0' || action !== 'index') throw failure(400, 'invalid_document_reuse');
    headers['x-document-reuse'] = reuse;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once('close', abort);
  req.once('aborted', abort);
  try {
    await withRequest(path, controller.signal, async send => {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(55_000)]);
      let upstream;
      try {
        const reply = await new Promise((resolve, reject) => {
          upstream = send({ method: 'POST', headers, signal, agent: false }, resolve);
          upstream.once('error', reject);
          req.pipe(upstream);
        });
        if (reply.statusCode !== 200) {
          const status = [400, 409, 413, 422, 503].includes(reply.statusCode) ? reply.statusCode : 502;
          reply.destroy();
          throw failure(status, 'document_request_failed');
        }
        const type = action === 'preview' ? 'application/pdf' : 'application/json';
        if (reply.headers['content-type'] !== type) throw failure(502, 'invalid_document_response');
        const limit = (action === 'preview' ? 32 : 12) * mib;
        const bytes = reply.headers['content-length'];
        if (bytes !== undefined && (!/^\d{1,9}$/.test(bytes) || Number(bytes) > limit)) {
          throw failure(502, 'document_response_too_large');
        }
        let received = 0;
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff', ...(bytes !== undefined && { 'Content-Length': bytes }) });
        await pipeline(reply, new Transform({ transform(chunk, _, done) {
          received += chunk.length;
          done(received > limit ? new Error('Oversize document response.') : null, chunk);
        } }), res, { signal });
      } finally {
        if (upstream) { req.unpipe(upstream); upstream.destroy(); }
        req.resume();
      }
    });
  } catch (error) {
    if (error?.status) throw error;
    throw failure(503, 'documents_unavailable');
  } finally {
    req.off('aborted', abort);
    res.off('close', abort);
  }
}
