import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { HttpError } from './interop.mjs';
import { parseSearchPolicy } from './search-providers.mjs';

function projection(raw) {
  if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw unavailable();
  const { catalog, providers, revision } = JSON.parse(raw);
  if (!revision || !Array.isArray(catalog?.models) || !providers || typeof providers !== 'object' || Array.isArray(providers)) throw unavailable();
  const models = catalog.models.filter(item => [item?.id, item?.provider, item?.model]
    .every(value => typeof value === 'string' && value.trim()) && Object.hasOwn(providers, item.provider));
  const defaultModel = models.find(item => item.id === catalog.defaultModel)?.id ?? null;
  return { models, defaultModel, providers, revision };
}

function standalone(env) {
  const { AMBIENT_MODEL_PROVIDER: provider, AMBIENT_MODEL: model } = env;
  if (!provider || !model) throw unavailable();
  const id = provider + ':' + model;
  return { models: [{ id, name: model, provider, model }], defaultModel: id };
}

export function createModelSelector(ctx, env = process.env) {
  let activeRevision;
  let hydration;
  async function read() {
    const path = env.AMBIENT_MODEL_PROJECTION;
    if (!path) return standalone(env);
    try {
      const catalog = projection(await readFile(path, 'utf8'));
      const { providers, revision } = catalog;
      if (activeRevision !== revision) {
        const settings = ctx.get('settings');
        const credentials = ctx.get('credentials');
        const piAi = settings?.describe({ redactSecrets: true }).find(entry => entry.ns === 'llm-pi-ai');
        const updates = [];
        for (const [provider, entry] of Object.entries(providers)) {
          if (!/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(provider)) throw unavailable();
          // The projection may carry providers Ambient does not use. dsh-codex reads its own
          // credential document, so its empty provider entry needs no local settings or key.
          if (provider === 'openai-codex') continue;
          const { profile, credentialRef: ref, apiKey } = entry ?? {};
          if (profile && (!piAi || !settings?.writable || (ref && profile.apiKeyEnv !== ref))) throw unavailable();
          if (ref && apiKey) {
            if (!credentials) throw unavailable();
            const key = credentialRef(ref);
            if ((await credentials.resolve(key))?.value !== apiKey) await credentials.set(key, apiKey);
          }
          if (profile && !isDeepStrictEqual(piAi.value?.providers?.[provider], profile)) {
            updates.push({ op: 'set', path: ['providers', provider], value: profile });
          }
        }
        if (updates.length) await settings.mutate('llm-pi-ai', updates, piAi.revision);
        activeRevision = revision;
      }
      return catalog;
    } catch {
      // Forget the applied revision when hydration stops halfway, so reverting to the previous
      // projection re-imports it instead of leaving the partially applied revision in place.
      activeRevision = undefined;
      throw unavailable();
    }
  }
  // Only hydration is shared: a classifier and a main turn can request different models concurrently.
  async function select(id) {
    const catalog = await (hydration ??= read().finally(() => { hydration = undefined; }));
    const choice = catalog.models.find(item => item.id === (id ?? catalog.defaultModel));
    if (!choice || (catalog.providers && !ctx.llm.listProviders().some(item => item.id === choice.provider))) throw unavailable();
    return { provider: choice.provider, model: choice.model, ...(choice.defaultEffort ? { reasoningEffort: choice.defaultEffort } : {}) };
  }
  function models() {
    try {
      const path = env.AMBIENT_MODEL_PROJECTION;
      const catalog = path ? projection(readFileSync(path, 'utf8')) : standalone(env);
      return { defaultModel: catalog.defaultModel, models: catalog.models.map(({ id, name }) =>
        ({ id, name: typeof name === 'string' && name.trim() ? name : id })) };
    } catch { return { models: [], defaultModel: null }; }
  }
  // Session boundaries are synchronous. Read the search policy at each model step so a
  // cooldown reported by Chat or a reordered preference takes effect without a model reload.
  function search() {
    const path = env.AMBIENT_MODEL_PROJECTION;
    if (!path) return undefined;
    try {
      const raw = readFileSync(path, 'utf8');
      if (Buffer.byteLength(raw) > 4 * 1024 * 1024) return undefined;
      return parseSearchPolicy(JSON.parse(raw).search);
    } catch { return undefined; }
  }
  select.models = models;
  select.search = search;
  return select;
}

function unavailable() {
  return new HttpError(503, 'Configure an available Ambient model in Settings.');
}
