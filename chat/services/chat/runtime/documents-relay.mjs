import { chmod, lstat, rm } from 'node:fs/promises';
import { createServer, request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { executorBrokerTarget } from '../executor/broker-target.mjs';

const socket = '/run/chat-documents/documents.sock';
const mib = 1024 * 1024;
const maxInput = 64 * mib;
const maxOutput = 32 * mib;
const readyPath = '/v1/documents/readyz';
// The pool may stop reading the upload while it boots the VM. Leave 2s beyond the guest parser deadline.
const documentTimeout = 240_000 + 55_000 + 2000;

async function guestRequest(options) {
  const target = await executorBrokerTarget({ ...process.env, CHAT_EXEC_BACKEND: 'vmm' });
  return requestHttps(target.origin, { ...options, ...target.tlsOptions, agent: false });
}

async function ready(request, path, signal) {
  const req = await request({ method: 'GET', path, signal });
  const result = new Promise((resolve, reject) => {
    req.once('error', reject);
    req.once('response', async upstream => {
      try {
        if (upstream.statusCode !== 200) throw new Error('Document parser unavailable');
        let body = '';
        for await (const chunk of upstream) {
          if (Buffer.byteLength(body) + chunk.length > 4096) throw new Error('Invalid document parser readiness');
          body += chunk.toString();
        }
        if (JSON.parse(body)?.ready !== true) throw new Error('Document parser unavailable');
        resolve();
      } catch (error) {
        upstream.destroy();
        reject(error);
      }
    });
  });
  req.end();
  await result;
}

export function createDocumentRelay(request = guestRequest) {
  return createServer({ headersTimeout: 5000, requestTimeout: documentTimeout + 1000 }, async (incoming, response) => {
    const controller = new AbortController();
    response.once('close', () => controller.abort());
    try {
      if (incoming.method === 'GET' && incoming.url === '/readyz') {
        await ready(request, readyPath, AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]));
        response.writeHead(200, { 'content-type': 'application/json' }).end('{"ready":true}');
        return;
      }
      if (incoming.method !== 'POST' || incoming.url !== '/document') {
        incoming.resume();
        response.writeHead(404).end();
        return;
      }
      const length = incoming.headers['content-length'];
      const options = incoming.headers['x-document-options'];
      if (typeof length !== 'string' || !/^\d+$/.test(length) || Number(length) > maxInput) {
        incoming.resume();
        response.writeHead(413).end();
        return;
      }
      if (typeof options !== 'string' || options.length > 3000) {
        incoming.resume();
        response.writeHead(400).end();
        return;
      }
      const headers = { 'content-length': length, 'x-document-options': options };
      for (const name of ['x-document-source', 'x-document-reuse']) {
        if (typeof incoming.headers[name] === 'string') headers[name] = incoming.headers[name];
      }
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(documentTimeout)]);
      const outbound = await request({ method: 'POST', path: '/v1/document', headers, signal });
      const upstream = await new Promise((resolve, reject) => {
        outbound.once('error', reject);
        outbound.once('response', resolve);
        incoming.once('error', error => outbound.destroy(error));
        incoming.pipe(outbound);
      });
      if (upstream.statusCode !== 200) {
        const status = [400, 409, 413, 415, 422, 503].includes(upstream.statusCode) ? upstream.statusCode : 502;
        upstream.destroy();
        incoming.resume();
        response.writeHead(status).end();
        return;
      }
      const type = upstream.headers['content-type']?.split(';')[0];
      const remoteLength = upstream.headers['content-length'];
      if (!['application/json', 'application/pdf'].includes(type) ||
          (remoteLength !== undefined && (!/^\d+$/.test(remoteLength) || Number(remoteLength) > maxOutput))) {
        upstream.destroy();
        response.writeHead(502).end();
        return;
      }
      let bytes = 0;
      response.writeHead(200, { 'content-type': type });
      await pipeline(upstream, new Transform({ transform(chunk, _, done) {
        bytes += chunk.length;
        done(bytes > maxOutput ? new Error('Document response is too large') : null, chunk);
      } }), response, { signal });
    } catch {
      incoming.resume();
      if (!response.headersSent && !response.destroyed) response.writeHead(503).end();
      else if (!response.writableEnded) response.destroy();
    } finally {
      controller.abort();
    }
  });
}

if (import.meta.main) {
  if (['--check', '--check-local'].includes(process.argv[2])) {
    const local = process.argv[2] === '--check-local';
    try {
      await ready(local ? opts => requestHttp({ ...opts, socketPath: socket }) : guestRequest,
        local ? '/readyz' : readyPath, AbortSignal.timeout(5000));
      console.log('VMM document parser is ready.');
    } catch {
      console.error('VMM document parser is unavailable. Check the guest service and the document relay TLS configuration.');
      process.exitCode = 1;
    }
  } else {
    try {
      if (!(await lstat(socket)).isSocket()) throw new Error('Document relay socket path is occupied.');
      await rm(socket);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    process.umask(0o077);
    const server = createDocumentRelay();
    server.listen(socket);
    server.once('listening', () => void chmod(socket, 0o600).catch(error => server.emit('error', error)));
  }
}
