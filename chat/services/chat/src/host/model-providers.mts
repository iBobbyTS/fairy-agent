import type { Context } from '@deepseek-ai/cordis';
import { credentialRef, isCredentialRefName, normalizeApiKey } from '@deepseek-ai/dsh-credentials';
import type { SettingsDescriptor } from '@deepseek-ai/dsh-settings';
import { HttpError, type RequestBody } from './http.mjs';
import type { ModelEntry } from './model-settings.mjs';
import { defaultEffort, selectableEfforts } from './reasoning-effort.mjs';

const piAiNamespace = 'llm-pi-ai';
const labels: Record<string, string> = {
  'opencode-go': 'OpenCode Go',
  'deepseek-official': 'DeepSeek Official',
};
const credentialFor = (provider: string) => 'FAIRY_MODEL_' + Buffer.from(provider).toString('hex').toUpperCase();

function atPath(value: unknown, path: readonly string[]): unknown {
  for (const part of path) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

export function createModelProviders(ctx: Context) {
  const idFor = (provider: string, model: string) =>
    provider === 'opencode-go' && !model.includes(':') ? model : provider + ':' + model;
  let recent: { until: number; entries: Promise<ModelEntry[]> } | undefined;
  const invalidate = () => { recent = undefined; };
  ctx.on('llm/adapters-updated', invalidate);
  ctx.on('llm/models-updated', invalidate);
  ctx.on('credentials/reference-updated', invalidate);

  async function readCatalog(): Promise<ModelEntry[]> {
    const providers = ctx.llm.listProviders();
    const results = await Promise.all(providers.map(async ({ id: provider }) => {
      try {
        const models = await ctx.llm.listModels(provider);
        const entries = await Promise.allSettled(models.map(({ id }) => ctx.llm.resolveModelInfo(provider, id)));
        return entries.flatMap(result => {
          if (result.status === 'rejected') return [];
          const { id: model, name, reasoning } = result.value;
          const efforts = selectableEfforts(reasoning?.efforts);
          return [{ id: idFor(provider, model), name, provider, model, efforts, defaultEffort: defaultEffort(efforts) ?? null }];
        });
      } catch {
        return [];
      }
    }));
    return results.flat();
  }

  function catalog() {
    if (recent && recent.until > Date.now()) return recent.entries;
    recent = { until: Date.now() + 10_000, entries: readCatalog() };
    return recent.entries;
  }

  function directory() {
    const active = new Map(ctx.llm.listProviders().map(item => [item.id, item]));
    const settings = ctx.get('settings');
    const descriptions = new Map<string, SettingsDescriptor>(settings?.describe({ redactSecrets: true }).map(item => [item.ns, item]));
    const credentials = ctx.get('credentials');
    return ctx.llm.listConfigurableProviders().flatMap(entry => {
      const id = entry.provider;
      const provider = active.get(id);
      const settingsEntry = descriptions.get(entry.settingsNs);
      const profile = atPath(settingsEntry?.value, entry.settingsPath);
      const ref = atPath(profile, ['apiKeyEnv']);
      const configuredRef = typeof ref === 'string' && isCredentialRefName(ref) ? ref
        : id === 'deepseek-official' ? 'DEEPSEEK_API_KEY' : id === 'opencode-go' ? 'OPENCODE_GO_API_KEY' : null;
      const canEnable = entry.settingsNs === piAiNamespace && !entry.declared
        && entry.defaultBaseURL?.startsWith('https://') && Boolean(entry.nativeAuth?.env.length);
      const canEditProfile = Boolean(canEnable && settings?.writable && settingsEntry);
      if (!provider && !canEditProfile) return [];
      return [{
        id, name: Object.hasOwn(labels, id) ? labels[id] : (entry.displayName || id), configured: Boolean(provider),
        reference: configuredRef ?? (canEditProfile ? credentialFor(id) : null),
        canEditProfile, configuredRef, settings, settingsEntry, settingsPath: entry.settingsPath, profile, credentials,
      }];
    });
  }

  return {
    catalog,
    idFor,
    async list() {
      return Promise.all(directory().map(async ({ id, name, configured, reference, credentials }) => {
        const info = reference && credentials ? await credentials.describe(credentialRef(reference)) : undefined;
        return {
          id, name, configured, keyConfigured: info?.configured ?? false, canSetKey: info?.writable ?? false,
        };
      }));
    },
    async setKey({ provider, apiKey }: RequestBody) {
      const descriptor = directory().find(item => item.id === provider);
      if (!descriptor?.credentials || !descriptor.reference) {
        throw new HttpError(400, 'Choose a provider that accepts an API key.');
      }
      if (typeof apiKey !== 'string' || !apiKey || apiKey.length > 4096 || /[\r\n\x00]/.test(apiKey)) {
        throw new HttpError(400, 'Enter a valid API key.');
      }
      const reference = credentialRef(descriptor.reference);
      const key = normalizeApiKey(apiKey);
      if (!key.ok) throw new HttpError(400, 'Enter a valid API key.');
      if (!(await descriptor.credentials.describe(reference)).writable) {
        throw new HttpError(409, 'The provider credential store is read-only.');
      }
      if (!descriptor.configuredRef) {
        if (!descriptor.canEditProfile || !descriptor.settings || !descriptor.settingsEntry) {
          throw new HttpError(409, 'Configure this provider in the DSH profile first.');
        }
        try {
          await descriptor.settings.mutate(piAiNamespace, [{
            op: 'set',
            ...(descriptor.profile
              ? { path: [...descriptor.settingsPath, 'apiKeyEnv'], value: reference }
              : { path: descriptor.settingsPath, value: { apiKeyEnv: reference } }),
          }], descriptor.settingsEntry.revision);
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'SETTINGS_CONFLICT') {
            throw new HttpError(409, 'Provider settings changed. Reload and try again.');
          }
          throw new HttpError(409, 'DSH could not enable this provider.');
        }
      }
      await descriptor.credentials.set(reference, key.value);
      invalidate();
    },
  };
}
