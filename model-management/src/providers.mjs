import { isDeepStrictEqual } from 'node:util';
import { codexHeaders } from './codex.mjs';
import { defaultEffort, selectableEfforts } from './reasoning-effort.mjs';

export const idFor = (provider, model) =>
  provider === 'opencode-go' && !model.includes(':') ? model : provider + ':' + model;

export const goProfile = {
  apiKeyEnv: 'OPENCODE_GO_API_KEY',
  api: 'openai-completions',
  baseURL: 'https://opencode.ai/inference/go/openai/v1',
  models: [
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', input: ['text', 'image'] },
    { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', input: ['text'] },
  ].map(model => ({ ...model, contextWindow: 1_000_000, compat: { supportsReasoningEffort: true },
    reasoningEfforts: { low: 'low', high: 'high', max: 'max' } })),
};

async function discover(url, headers) {
  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error('Provider catalogue unavailable.');
  return response.json();
}

async function deepSeekModels(key) {
  const { data } = await discover('https://api.deepseek.com/models', { 'x-api-key': key });
  if (!Array.isArray(data)) throw new Error('Invalid DeepSeek catalogue.');
  return data.filter(row => !row.api_capabilities || row.api_capabilities.anthropic_messages).map(row => ({
    id: row.id, name: row.display_name ?? row.id, contextWindow: row.context_window ?? 1_048_576,
    input: row.input_modalities ?? (row.id === 'deepseek-flash' ? ['text', 'image'] : ['text']),
    levels: ['off', 'high', 'max'],
  }));
}

async function codexModels(credential) {
  const { models } = await discover('https://chatgpt.com/backend-api/codex/models?client_version=0.123.0',
    { ...codexHeaders(credential), originator: 'codex_cli_rs' });
  if (!Array.isArray(models)) throw new Error('Invalid Codex catalogue.');
  return models.filter(row => !row.visibility || row.visibility === 'list').map(row => {
    const limit = row.slug?.endsWith('-terra') ? 500_000 : row.slug?.endsWith('-luna') ? 300_000 : 1_000_000;
    return { id: row.slug, name: row.display_name ?? row.slug, input: row.input_modalities ?? ['text'],
      contextWindow: Math.min(limit, row.max_context_window ?? row.context_window ?? limit),
      levels: row.supported_reasoning_levels?.map(level => level.effort) ?? [],
    };
  });
}

function providerSources(keys) {
  return {
    'opencode-go': { name: 'OpenCode Go', profile: goProfile, credentialRef: goProfile.apiKeyEnv,
      models: () => keys.OPENCODE_GO_API_KEY ? goProfile.models.map(model => ({
        ...model, levels: Object.keys(model.reasoningEfforts),
      })) : [] },
    'deepseek-official': { name: 'DeepSeek Official', credentialRef: 'DEEPSEEK_API_KEY',
      models: () => keys.DEEPSEEK_API_KEY ? deepSeekModels(keys.DEEPSEEK_API_KEY) : [] },
    'openai-codex': { name: 'OpenAI Codex', models: codexModels },
  };
}

function catalogueEntry(provider, { id: model, name, contextWindow, input = ['text'], levels = [] }) {
  if (typeof model !== 'string' || !model.trim() || idFor(provider, model).length > 512) throw new Error('Invalid model metadata.');
  const efforts = selectableEfforts([...new Set(levels)]
    .filter(id => typeof id === 'string' && /^[a-z0-9_-]{1,64}$/i.test(id))
    .map(id => ({ id, name: id[0].toUpperCase() + id.slice(1) })));
  return { id: idFor(provider, model), name: typeof name === 'string' ? name : model, provider, model,
    contextWindow: Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : undefined,
    inputModalities: input.filter(type => ['text', 'image', 'audio', 'video'].includes(type)),
    efforts, defaultEffort: defaultEffort(efforts) ?? null };
}

export function createModelProviders(keys, sources = providerSources(keys)) {
  let recent;
  let codex;
  const invalidate = () => { recent = undefined; };

  async function readCatalog(document) {
    // A failed or partial enumeration retains published selections. A genuine removal does not.
    const unavailable = new Set();
    const results = await Promise.all(Object.entries(sources).map(async ([provider, source]) => {
      if (provider === 'openai-codex' && !document) return [];
      const entries = new Map();
      try {
        for (const model of await source.models(provider === 'openai-codex' ? document.credential : undefined)) {
          try {
            const entry = catalogueEntry(provider, model);
            entries.set(entry.id, entry);
          } catch { unavailable.add(provider); }
        }
      } catch { unavailable.add(provider); }
      return [...entries.values()];
    }));
    return { entries: results.flat(), unavailable, deepseek: keys.DEEPSEEK_API_KEY, codex: document };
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
      if (!recent || recent.until <= Date.now()) recent = { until: Date.now() + 10_000, value: readCatalog(codex) };
      return recent.value;
    },
    list: () => Object.entries(sources).map(([id, source]) => ({ id, name: source.name ?? id })),
    project(providers) {
      const profiles = {};
      for (const [id, { profile, credentialRef }] of Object.entries(sources)) {
        if (!providers.has(id)) continue;
        const apiKey = keys[credentialRef];
        profiles[id] = { ...(profile && { profile }), ...(apiKey && { credentialRef, apiKey }) };
      }
      return profiles;
    },
  };
}
