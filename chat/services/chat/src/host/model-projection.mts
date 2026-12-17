import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials';
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { z } from 'zod';
import { HttpError } from './http.mjs';
import type { ModelCatalog } from './model-settings.mjs';
import { searchPolicy } from './search-providers.mjs';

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
  search: searchPolicy.optional(),
});
type Projection = z.infer<typeof runtime>;
const unavailable = () => new HttpError(503, 'The model configuration is unavailable.');

export function readModelProjection(ctx: Context, notify: () => void, path = process.env.CHAT_MODEL_PROJECTION) {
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

  async function apply(providers: Projection['providers']) {
    const credentials = ctx.get('credentials');
    const forms = ctx.get('settings');
    const piAi = forms?.describe({ redactSecrets: true }).find(entry => entry.ns === 'llm-pi-ai');
    const value = piAi?.value as { providers?: Record<string, unknown> } | undefined;
    const updates: { op: 'set'; path: string[]; value: unknown }[] = [];

    for (const [provider, { profile, credentialRef: ref, apiKey }] of Object.entries(providers)) {
      // The Codex plugin reads its own short-lived, external OAuth document.
      if (provider === 'openai-codex') continue;
      if (profile && (!piAi || !forms?.writable ||
          (ref !== undefined && profile.apiKeyEnv !== ref))) throw unavailable();
      if (apiKey && ref) {
        if (!credentials) throw unavailable();
        const key = credentialRef(ref);
        if ((await credentials.resolve(key))?.value !== apiKey) await credentials.set(key, apiKey);
      }
      if (profile && !isDeepStrictEqual(value?.providers?.[provider], profile)) {
        updates.push({ op: 'set', path: ['providers', provider], value: profile });
      }
    }
    if (updates.length && forms && piAi) await forms.mutate('llm-pi-ai', updates, piAi.revision);

    const registered = new Set(ctx.llm.listProviders().map(({ id }) => id));
    if (Object.keys(providers).some(provider => !registered.has(provider))) throw unavailable();
  }

  async function refresh(): Promise<ModelCatalog> {
    const projection = await read();
    const changed = appliedRevision !== projection.revision;
    if (changed) {
      try { await apply(projection.providers); }
      catch {
        // A partly applied revision must not be remembered as settled: rollback to the previous
        // revision has to re-import its local dependencies, not only its catalogue.
        appliedRevision = undefined;
        throw unavailable();
      }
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

  // Session boundaries are synchronous. Pick up peer cooldowns before DSH freezes
  // the next tool step, without applying model or credential changes mid-request.
  function search() {
    try {
      const text = readFileSync(filename, 'utf8');
      if (Buffer.byteLength(text) <= 4 * 1024 * 1024) return searchPolicy.safeParse(JSON.parse(text).search).data;
    } catch { /* Missing or malformed projection: expose no search tools. */ }
  }

  return { catalog, search };
}
