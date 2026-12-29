import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials';
import { isDeepStrictEqual } from 'node:util';
import { defaultEffort, selectableEfforts } from './reasoning-effort.mjs';

const piAiNamespace = 'llm-pi-ai';
const labels = {
  'opencode-go': 'OpenCode Go',
  'deepseek-official': 'DeepSeek Official',
  'openai-codex': 'OpenAI Codex',
};
const officialKey = 'DEEPSEEK_API_KEY';

export async function seedCredentials(credentials, env) {
  for (const name of ['OPENCODE_GO_API_KEY', officialKey]) {
    const key = env[name]?.trim();
    if (key) await credentials.set(credentialRef(name), key);
  }
}

function atPath(value, path) {
  for (const part of path) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return;
    value = value[part];
  }
  return value;
}

export const idFor = (provider, model) =>
  provider === 'opencode-go' && !model.includes(':') ? model : provider + ':' + model;

export function createModelProviders(ctx) {
  let recent;
  let codex;
  const invalidate = () => { recent = undefined; };
  ctx.on('llm/adapters-updated', invalidate);
  ctx.on('llm/models-updated', invalidate);
  ctx.on('credentials/reference-updated', invalidate);

  async function readCatalog() {
    const providers = ctx.llm.listProviders();
    const deepseek = (await ctx.get('credentials')?.resolve(credentialRef(officialKey)))?.value;
    // A provider that cannot be enumerated is reported separately from one that offers no models:
    // the publisher must keep the last good configuration for the former and apply the latter.
    const unavailable = new Set();
    const results = await Promise.all(providers.map(async ({ id: provider }) => {
      if (provider === 'openai-codex' && !codex) return [];
      try {
        const models = await ctx.llm.listModels(provider);
        const entries = await Promise.allSettled(models.map(({ id }) => ctx.llm.resolveModelInfo(provider, id)));
        return entries.flatMap(result => {
          if (result.status === 'rejected') {
            unavailable.add(provider);
            return [];
          }
          const { id: model, name, reasoning, context } = result.value;
          const efforts = selectableEfforts(reasoning?.efforts);
          return [{ id: idFor(provider, model), name, provider, model, contextWindow: context?.contextWindow,
            efforts, defaultEffort: defaultEffort(efforts) ?? null }];
        });
      } catch {
        unavailable.add(provider);
        return [];
      }
    }));
    return { entries: results.flat(), unavailable, deepseek, codex };
  }

  return {
    invalidate,
    updateCodex(document) {
      if (isDeepStrictEqual(document, codex)) return false;
      codex = document;
      invalidate();
      return true;
    },
    current() {
      if (!recent || recent.until <= Date.now()) recent = { until: Date.now() + 10_000, value: readCatalog() };
      return recent.value;
    },
    list() {
      return ctx.llm.listProviders().map(({ id, name }) => ({
        id, name: Object.hasOwn(labels, id) ? labels[id] : (name || id),
      }));
    },
    async project(providers) {
      const active = new Set(ctx.llm.listProviders().map(item => item.id));
      const descriptions = new Map(ctx.get('settings').describe({ redactSecrets: false }).map(item => [item.ns, item.value]));
      const credentials = ctx.get('credentials');
      const profiles = {};
      for (const entry of ctx.llm.listConfigurableProviders()) {
        const id = entry.provider;
        if (!providers.has(id) || !active.has(id) || id === 'openai-codex') continue;
        const profile = atPath(descriptions.get(entry.settingsNs), entry.settingsPath);
        const ref = profile?.apiKeyEnv;
        const reference = typeof ref === 'string' && isCredentialRefName(ref) ? ref
          : id === 'deepseek-official' ? officialKey : id === 'opencode-go' ? 'OPENCODE_GO_API_KEY' : null;
        const credential = reference && credentials ? await credentials.resolve(credentialRef(reference)) : undefined;
        profiles[id] = {
          ...(entry.settingsNs === piAiNamespace && profile ? { profile } : {}),
          ...(credential ? { credentialRef: reference, apiKey: credential.value } : {}),
        };
      }
      if (providers.has('openai-codex')) profiles['openai-codex'] = {};
      return profiles;
    },
  };
}
