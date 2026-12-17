import { request } from 'node:http';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

type SidecarBody = Buffer | { stream: Readable; bytes: number };

export class SidecarError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function sidecar(socketPath: string, path: string, body: SidecarBody, signal: AbortSignal,
  options: { limit: number; headers?: Record<string, string> }) {
  return new Promise<Buffer>((resolve, reject) => {
    const req = request({ socketPath, path, method: 'POST', signal, headers: {
      'content-length': Buffer.isBuffer(body) ? body.length : body.bytes, ...options.headers,
    } }, res => {
      const chunks: Buffer[] = [];
      let received = 0;
      res.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > options.limit) {
          req.destroy(new Error('The response exceeded its size limit.'));
        } else chunks.push(chunk);
      });
      res.once('error', reject);
      res.once('end', () => {
        const result = Buffer.concat(chunks);
        if (res.statusCode === 200) resolve(result);
        else if (res.statusCode === 503) reject(new SidecarError('The service is busy. Try again shortly.', 503));
        else {
          let error: unknown;
          try { error = JSON.parse(result.toString()).error; } catch { /* empty response */ }
          reject(new SidecarError(typeof error === 'string' ? error : 'The service could not complete this request.',
            res.statusCode ?? 500));
        }
      });
    });
    req.once('error', reject);
    if (Buffer.isBuffer(body)) req.end(body);
    else void pipeline(body.stream, req, { signal }).catch(reject);
  });
}
