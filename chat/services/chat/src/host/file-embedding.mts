import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { dimensions, type Embed } from './semantic-search.mjs';

export function embeddingProvider() {
  const endpoint = process.env.CHAT_PROJECT_EMBEDDING_URL;
  const key = process.env.CHAT_PROJECT_EMBEDDING_KEY;
  const model = process.env.CHAT_PROJECT_EMBEDDING_MODEL || 'qwen3.7-text-embedding';
  const embeddingVersion = createHash('sha256').update(JSON.stringify([endpoint, model])).digest('hex');
  if (!endpoint || !key) return { embeddingVersion, embed: undefined };
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Choose a trusted HTTPS embedding endpoint.');
  async function request(input: string[], signal: AbortSignal) {
    signal.throwIfAborted();
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input, encoding_format: 'float', dimensions }) });
    if (!response.ok) throw Object.assign(new Error('Embedding service returned HTTP ' + response.status + '.'), {
      status: response.status,
    });
    const { data } = await response.json() as { data: { index: number; embedding: unknown }[] };
    if (!Array.isArray(data)) throw new Error('Invalid embedding response.');
    return input.map((_, index) => {
      const values = data.find((item: { index: number }) => item.index === index)?.embedding;
      if (!Array.isArray(values) || values.length !== dimensions || values.some(value => typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error('Invalid embedding response.');
      }
      const norm = Math.hypot(...values);
      if (!norm) throw new Error('Invalid embedding norm.');
      return values.map(value => Number((value / norm).toFixed(6)));
    });
  }

  // Both indexers share one background lane. Interactive searches never queue behind backfill.
  let background = Promise.resolve();
  const embed: Embed = (input, signal, purpose = 'index') => {
    if (purpose === 'query') return request(input, signal);
    const result = background.then(() => request(input, signal));
    background = result.then(() => delay(100), () => delay(100));
    return result;
  };
  return { embeddingVersion, embed };
}
