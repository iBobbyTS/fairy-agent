import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { memoryDefaultEffort, surfaces } from './assignments.mjs';
import { idFor } from './providers.mjs';

async function readProjection(path) {
  try {
    const value = await readFile(path, 'utf8');
    return { value, content: JSON.parse(value), mode: (await stat(path)).mode & 0o777 };
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
}

async function stage(staged, directory, path, value, previous, mode = 0o600) {
  if (previous?.value === value && previous.mode === mode) return;
  const temporary = join(directory, '.models.' + randomUUID());
  staged.push({ path, temporary });
  const file = await open(temporary, 'wx', mode);
  try {
    await file.writeFile(value);
    // A restrictive process umask must not strip the Memory group read bit.
    await file.chmod(mode);
    await file.sync();
  } finally {
    await file.close();
  }
}

function versioned(payload, codex) {
  // A token rotation also changes the runtime revision, even with identical model choices.
  const revision = createHash('sha256').update(JSON.stringify({ ...payload, codex })).digest('hex');
  return JSON.stringify({ revision, ...payload }) + '\n';
}

export function projectionWriter({ providers, assignments, directories }) {
  if (new Set(Object.values(directories)).size !== surfaces.length) {
    throw new Error('Each runtime needs a separate projection directory.');
  }

  const emptyMemory = JSON.stringify({ revision: '', url: '', model: '', apiKey: '' }) + '\n';

  async function memoryConfiguration(catalog, missing, previous, codex) {
    const { defaultModel, reasoningEffort: selected } = assignments.current(catalog).memory;
    let entry = catalog.find(item => item.id === defaultModel);
    if (!entry && previous?.model) {
      for (const provider of missing) {
        if ((provider === 'openai-codex') !== (previous.provider === 'openai-codex')) continue;
        // Different completions providers can share both the upstream model name and URL.
        if (provider !== 'openai-codex' && previous.modelId !== defaultModel) continue;
        if (idFor(provider, previous.model) === defaultModel) {
          entry = { provider, model: previous.model, contextWindow: previous.contextWindow, defaultEffort: previous.reasoningEffort };
        }
      }
    }
    if (!entry || !assignments.supportsMemory(entry)) return emptyMemory;
    const { model, contextWindow } = entry;
    if (selected && entry.efforts && !entry.efforts.some(({ id }) => id === selected)) return emptyMemory;
    const reasoningEffort = selected ?? memoryDefaultEffort(entry);
    if (entry.provider === 'openai-codex') {
      // Never copy a previous token or pass the private OAuth document through.
      const { type, access, expires, accountId } = codex?.credential ?? {};
      if (type !== 'oauth' || typeof access !== 'string' || !access.trim() ||
          typeof accountId !== 'string' || !accountId.trim() || !Number.isFinite(expires) || expires <= Date.now()) {
        return emptyMemory;
      }
      return versioned({ provider: entry.provider, model, contextWindow, reasoningEffort: reasoningEffort ?? 'high',
        credential: { type, access, expires, accountId } });
    }
    const url = assignments.memoryUrl(entry);
    if (!url) return emptyMemory;
    const profiles = await providers.project(new Set([entry.provider]));
    const apiKey = profiles[entry.provider]?.apiKey ?? '';
    return versioned({ url, modelId: defaultModel, model, contextWindow, apiKey, reasoningEffort });
  }

  return async function publish(catalog, { unavailable = new Set(), codex, deepseek, search } = {}) {
    const missing = new Set(unavailable);
    const liveIds = new Set(catalog.map(entry => entry.id));
    const staged = [];
    try {
      for (const surface of surfaces) {
        const directory = directories[surface];
        const path = join(directory, 'models.json');
        const previous = await readProjection(path);
        if (surface === 'memory') {
          const value = await memoryConfiguration(catalog, missing, previous?.content, codex);
          await stage(staged, directory, path, value, previous, 0o640);
          continue;
        }
        const authPath = join(directory, 'codex-auth.json');
        if (codex) {
          await stage(staged, directory, authPath, JSON.stringify(codex) + '\n', await readProjection(authPath));
        } else {
          staged.push({ path: authPath });
        }
        const previousModels = previous?.content?.catalog?.models;
        // Keep the entries of a provider that could not be enumerated: its absence is unknown,
        // not a removal. A reachable provider that drops a model removes it, at startup as on any later publish.
        const retained = Array.isArray(previousModels)
          ? previousModels.filter(model => model && typeof model.provider === 'string' &&
            missing.has(model.provider) && !liveIds.has(model.id))
          : [];
        // The retained entries extend the live catalogue, so the stored assignment and the
        // automatic initial assignment of Chat can still resolve the provider that is missing.
        const reachable = retained.length ? catalog.concat(retained) : catalog;
        const allowed = assignments.select(reachable, surface);
        const profiles = await providers.project(new Set(allowed.models.map(model => model.provider)));
        // Only providers still selected by this surface receive a profile, so a model the user
        // removed is not republished with its credentials while its provider is unavailable.
        for (const { provider } of allowed.models) {
          if (missing.has(provider) && !Object.hasOwn(profiles, provider) && Object.hasOwn(previous?.content?.providers ?? {}, provider)) {
            profiles[provider] = previous.content.providers[provider];
          }
        }
        // DeepSeek Search uses the official key even on a surface with no assigned DeepSeek models.
        if (deepseek) profiles['deepseek-official'] = { credentialRef: 'DEEPSEEK_API_KEY', apiKey: deepseek };
        const value = versioned({ catalog: allowed, providers: profiles, search }, codex);
        await stage(staged, directory, path, value, previous);
      }
      for (const { path, temporary } of staged) {
        if (temporary) await rename(temporary, path);
        else await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    } finally {
      await Promise.allSettled(staged.filter(item => item.temporary).map(({ temporary }) => unlink(temporary)));
    }
  };
}
