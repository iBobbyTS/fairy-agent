import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { HttpError } from './interop.mjs';
import { parseSearchPolicy } from './search-providers.mjs';

export function createModelSelector(ctx, env = process.env) {
  let activeRevision;
  let hydration;
  async function read() {
    const path = env.AMBIENT_MODEL_PROJECTION;
    if (!path) {
      const { AMBIENT_MODEL_PROVIDER: provider, AMBIENT_MODEL: model } = env;
      if (!provider || !model) throw unavailable();
      return { provider, model };
    }
    let selection;
    try {
      const raw = await readFile(path, 'utf8');
      if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw unavailable();
      const { catalog, providers, revision } = JSON.parse(raw);
      const model = catalog.models.find(item => item.id === catalog.defaultModel);
      if (!model || !Object.hasOwn(providers, model.provider) || !revision) throw unavailable();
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
        if (!ctx.llm.listProviders().some(item => item.id === model.provider)) throw unavailable();
        activeRevision = revision;
      }
      selection = { provider: model.provider, model: model.model, ...(model.defaultEffort ? { reasoningEffort: model.defaultEffort } : {}) };
    } catch {
      // Forget the applied revision when hydration stops halfway, so reverting to the previous
      // projection re-imports it instead of leaving the partially applied revision in place.
      activeRevision = undefined;
      throw unavailable();
    }
    return selection;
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
  const select = () => hydration ??= read().finally(() => { hydration = undefined; });
  select.search = search;
  return select;
}

function unavailable() {
  return new HttpError(503, 'Configure an available Ambient model in Settings.');
}
