import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { FairyRuntime } from '../../../../packages/runtime/index.mjs';
import { isCredentialRefName, ReasoningEffortId } from '../../../../packages/runtime/llm.mjs';
import { z } from 'zod';
import { HttpError } from './http.mjs';
import type { ModelCatalog } from './model-settings.mjs';
import { parseSearchPolicy } from './search-providers.mjs';

const providerId = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,127}$/i);
const modelId = z.string().min(1).max(512);
const effort = z.object({
  id: z.string().min(1).max(64).transform(ReasoningEffortId),
  name: z.string(),
  description: z.string().optional(),
});
const model = z.object({
  id: modelId,
  provider: providerId,
  model: modelId,
  contextWindow: z.number().int().positive().optional(),
  inputModalities: z.array(z.string()).optional(),
  name: z.string().optional(),
  efforts: z.array(effort),
  defaultEffort: z.string().nullable(),
});
const runtimeProvider = z.object({
  profile: z.record(z.string(), z.unknown()).optional(),
  credentialRef: z.string().refine(isCredentialRefName).optional(),
  apiKey: z.string().min(1).max(4096).regex(/^[^\r\n\x00]+$/).optional(),
}).refine(entry => entry.apiKey === undefined || entry.credentialRef !== undefined);
const runtime = z.object({
  revision: z.string().min(1).max(128),
  catalog: z.object({ defaultModel: z.string(), models: z.array(model) }),
  providers: z.record(providerId, runtimeProvider),
});
type Projection = z.infer<typeof runtime>;
const unavailable = () => new HttpError(503, 'The model configuration is unavailable.');

export function readModelProjection(ctx: FairyRuntime, notify: () => void, path = process.env.CHAT_MODEL_PROJECTION) {
  if (path === undefined) return;
  if (!isAbsolute(path)) throw new Error('Set CHAT_MODEL_PROJECTION to the absolute path of the Chat model configuration.');
  const filename = path;

  async function read(): Promise<Projection> {
    try {
      const text = await readFile(filename, 'utf8');
      if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw new Error();
      const result = runtime.safeParse(JSON.parse(text));
      if (!result.success) throw new Error();
      const { catalog, providers } = result.data;
      const selected = new Set(catalog.models.map(item => item.provider));
      const ids = new Set(catalog.models.map(item => item.id));
      if (ids.size !== catalog.models.length ||
          (ids.size ? !ids.has(catalog.defaultModel) : catalog.defaultModel !== '') ||
          [...selected].some(provider => !Object.hasOwn(providers, provider))) throw new Error();
      return result.data;
    } catch { throw unavailable(); }
  }

  let appliedRevision: string | undefined;
  let pending: Promise<ModelCatalog> | undefined;
  let failed = false;

  async function refresh(): Promise<ModelCatalog> {
    const projection = await read();
    const changed = appliedRevision !== projection.revision;
    if (changed) {
      try { ctx.llm.applyProjection(projection); }
      catch { throw unavailable(); }
    }
    const hadRevision = appliedRevision !== undefined;
    appliedRevision = projection.revision;
    if ((changed && hadRevision) || failed) queueMicrotask(notify);
    failed = false;
    return projection.catalog;
  }

  function catalog() {
    return pending ??= refresh().catch(error => {
      failed = true;
      throw error;
    }).finally(() => { pending = undefined; });
  }

  // Session boundaries are synchronous. Pick up peer cooldowns before admitting
  // the next tool step, without applying model or credential changes mid-request.
  function search() {
    try {
      const text = readFileSync(filename, 'utf8');
      if (Buffer.byteLength(text) <= 4 * 1024 * 1024) return parseSearchPolicy(JSON.parse(text).search);
    } catch { /* Missing or malformed projection: expose no search tools. */ }
  }

  return { catalog, search };
}
