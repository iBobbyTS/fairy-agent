import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from './http.mjs';

export const searchTypes = ['exact_text', 'semantic'] as const;
export type SearchType = typeof searchTypes[number];
export function searchType(value: unknown): SearchType {
  if (value === undefined || value === 'exact_text') return 'exact_text';
  if (value === 'semantic') return value;
  throw new HttpError(400, 'Use search_type exact_text or semantic.');
}

export type Embed = (input: string[], signal: AbortSignal, purpose?: 'query' | 'index') => Promise<number[][]>;
export type VectorOptions = {
  embed?: Embed;
  embeddingVersion?: string;
  loadVectorExtension?: (db: DatabaseSync) => void;
};

export const dimensions = 256;
export const vectorBytes = dimensions * Float32Array.BYTES_PER_ELEMENT;
const chunkSize = 1600;
const overlap = 128;
export const embeddingBatch = 8;
export const maxCosineDistance = 0.55;
export const retryDelays = [1_000, 5_000, 30_000, 120_000];
const temporaryTransportErrors = new Set([
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'EPIPE', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

export function retryable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { name, status, code, syscall, cause } = error as Error & { status?: number; code?: string; syscall?: string };
  return name === 'TimeoutError' || status === 408 || status === 429 || (status !== undefined && status >= 500) ||
    (code === 'ENOENT' && syscall === 'connect') || (code !== undefined && temporaryTransportErrors.has(code)) ||
    (cause !== error && retryable(cause));
}

export function vectorBlob(values: number[]) {
  if (!Array.isArray(values) || values.length !== dimensions || values.some(value => !Number.isFinite(value))) {
    throw new Error('Invalid embedding.');
  }
  const norm = Math.hypot(...values);
  if (!norm || !Number.isFinite(norm)) throw new Error('Invalid embedding norm.');
  return new Uint8Array(Float32Array.from(values, value => value / norm).buffer);
}

export function enableVectors(db: DatabaseSync, load?: VectorOptions['loadVectorExtension']) {
  if (!load) return false;
  try {
    load(db);
    const probe = vectorBlob([1, ...Array<number>(dimensions - 1).fill(0)]);
    return db.prepare('SELECT vec_distance_cosine(?, ?) AS distance').get(probe, probe)?.distance === 0;
  } catch {
    console.warn('[agent-chat] SQLite vector extension is unavailable. Semantic search is disabled.');
    return false;
  } finally {
    db.enableLoadExtension(false);
  }
}

export async function queryVector(embed: Embed | undefined, query: string, signal: AbortSignal) {
  if (!embed) throw new HttpError(503, 'Semantic search is not enabled. Use exact_text.');
  signal.throwIfAborted();
  try {
    const [values] = await embed([query], signal, 'query');
    signal.throwIfAborted();
    return vectorBlob(values);
  } catch {
    if (signal.aborted && signal.reason?.name !== 'TimeoutError') signal.throwIfAborted();
    throw new HttpError(503, 'Semantic search is temporarily unavailable. Retry or use exact_text.');
  }
}

export function splitText(text: string): string[] {
  const chars = Array.from(text.trim());
  const chunks: string[] = [];
  for (let offset = 0; offset < chars.length;) {
    let end = Math.min(offset + chunkSize, chars.length);
    if (end < chars.length) {
      // Avoid breaking paragraphs when a boundary is near the end of this window.
      for (let i = end - 1; i >= offset + chunkSize * 0.75; i--) {
        if (chars[i] === '\n') { end = i + 1; break; }
      }
    }
    const part = chars.slice(offset, end).join('');
    if (part.trim()) chunks.push(part);
    if (end === chars.length) break;
    offset = end - overlap;
  }
  return chunks;
}
