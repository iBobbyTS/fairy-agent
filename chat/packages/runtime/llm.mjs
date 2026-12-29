import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { modelConfig } from './adapters/config.mjs';
import { streamDeepSeek } from './adapters/deepseek.mjs';
import { pi, streamPi } from './adapters/pi.mjs';
import { LlmError, transportFailure } from './adapters/messages.mjs';

export { BlockAssembler, createUserMessage, createSystemMessage, createAssistantMessage, LlmError,
  ReasoningEffortId, chunkHasVisibleText, runFirstVisibleTime, isAgentLoopRequest } from './adapters/messages.mjs';
export { credentialRef, credentialRefConfigured, isCredentialRefName, normalizeApiKey } from './adapters/config.mjs';

const official = 'deepseek-official', go = 'opencode-go', codex = 'openai-codex';
const piProvider = id => id === official ? 'deepseek' : id;
const defaultRef = id => id === official ? 'DEEPSEEK_API_KEY' : `${id.toUpperCase().replaceAll('-', '_')}_API_KEY`;
const effortInfo = id => ({ id, name: id[0].toUpperCase() + id.slice(1) });
const unavailable = () => new LlmError('This model is not configured.', 'MODEL_UNAVAILABLE');
const providers = new Map(pi.getProviders().filter(p => p.auth.apiKey && p.getModels().length &&
  !['amazon-bedrock', 'azure', 'cloudflare-ai-gateway', 'cloudflare-workers-ai', 'google-vertex', 'github-copilot', 'radius'].includes(p.id))
  .map(p => [p.id, p.name]));
providers.set(official, 'DeepSeek Official');
providers.set(codex, 'OpenAI Codex');

export function createModels(options = {}) {
  const adapters = new Map();
  const supported = id => providers.has(id) || adapters.has(id);
  const config = modelConfig(options, supported);
  const { credentials, settings, openAICodex, applyProjection } = config;
  const keyFor = id => config.value(config.profiles.get(id)?.apiKeyEnv ?? defaultRef(id));

  function authorize(provider, id) {
    const projected = config.catalog?.find(item => item.provider === provider && item.model === id);
    if (!supported(provider) || (config.catalog && !projected)) throw unavailable();
    return projected;
  }

  function resolve(provider, id) {
    const projected = authorize(provider, id);
    const profile = config.profiles.get(provider)?.models?.find(m => m.id === id);
    const builtin = pi.getModel(piProvider(provider), id);
    // Newly published subscription models may precede a static SDK catalog release. Use the
    // provider's known protocol, never a URL or implementation taken from the model name.
    const base = builtin ?? (provider === codex ? pi.getModels(codex)[0] : provider === official ?
      pi.getModels('deepseek')[0] : provider === go ? pi.getModel(go, 'deepseek-v4.1-flash') : undefined);
    if (!base || (!builtin && !profile && !projected)) throw unavailable();
    const model = { ...base, id, name: projected?.name ?? profile?.name ?? builtin?.name ?? id,
      contextWindow: projected?.contextWindow ?? profile?.contextWindow ?? base.contextWindow,
      maxTokens: profile?.maxTokens ?? base.maxTokens, input: projected?.inputModalities ?? profile?.input ?? builtin?.input ?? ['text'] };
    if (profile?.reasoningEfforts) model.thinkingLevelMap = { ...base.thinkingLevelMap, ...profile.reasoningEfforts };
    const levels = profile?.reasoningEfforts ? Object.keys(profile.reasoningEfforts) :
      provider === official ? ['off', 'high', 'max'] : model.reasoning ? getSupportedThinkingLevels(model) : [];
    const efforts = projected?.efforts ?? levels.map(effortInfo);
    return { model, info: { id, name: model.name, context: { contextWindow: model.contextWindow },
      inputModalities: [...model.input], reasoning: { efforts: structuredClone(efforts) } } };
  }

  const llm = {
    applyProjection,
    registerAdapter(ids, adapter) {
      for (const id of ids) adapters.set(id, adapter);
      options.emit?.('llm/adapters-updated');
      return () => {
        for (const id of ids) if (adapters.get(id) === adapter) adapters.delete(id);
        options.emit?.('llm/adapters-updated');
      };
    },
    listProviders() {
      const ids = config.catalog ? new Set(config.profiles.keys()) : new Set([go, official, codex, ...config.profiles.keys(), ...adapters.keys()]);
      return [...ids].filter(supported).map(id => ({ id, name: providers.get(id) ?? id }));
    },
    listConfigurableProviders() {
      return Array.from(providers, ([provider, displayName]) => ({ provider, displayName, settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', provider], declared: [official, go, codex].includes(provider) || config.profiles.has(provider),
        defaultBaseURL: pi.getModels(piProvider(provider))[0]?.baseUrl, nativeAuth: { env: provider === codex ? [] : [defaultRef(provider)] } }));
    },
    async listModels(provider) {
      const adapter = adapters.get(provider);
      if (config.catalog) return config.catalog.filter(m => m.provider === provider).map(m => ({ id: m.model }));
      if (adapter?.listModels) return adapter.listModels(provider);
      if (provider === codex ? !(await openAICodex.authStatus()).authenticated : !keyFor(provider)) return [];
      const configured = config.profiles.get(provider)?.models;
      if (configured) return configured.map(({ id }) => ({ id }));
      if (provider === go) return [{ id: 'deepseek-v4.1-flash' }, { id: 'deepseek-v4-pro' }];
      return pi.getModels(piProvider(provider)).map(({ id }) => ({ id }));
    },
    async resolveModelInfo(provider, model, signal) {
      signal?.throwIfAborted();
      const adapter = adapters.get(provider);
      if (adapter) {
        const entry = authorize(provider, model);
        return adapter.resolveModelInfo?.(provider, model, signal) ?? { id: model, name: entry?.name ?? model,
          inputModalities: entry?.inputModalities ?? ['text'], context: entry && { contextWindow: entry.contextWindow } };
      }
      return resolve(provider, model).info;
    },
    async *stream(request) {
      const { provider, model: id } = request;
      const adapter = adapters.get(provider);
      if (adapter) { authorize(provider, id); yield* adapter.stream(request); return; }
      const controller = new AbortController();
      const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
      try {
        signal.throwIfAborted();
        const admitted = config.catalog;
        const { model } = resolve(provider, id);
        const oauth = provider === codex ? await openAICodex.credential() : undefined;
        const apiKey = oauth?.access ?? keyFor(provider);
        if (!apiKey) throw new LlmError('Configure a provider credential.', 'AUTH');
        const stream = provider === official ? streamDeepSeek : streamPi;
        yield* stream({ ...request, signal }, model, { apiKey, accountId: oauth?.accountId,
          attachments: options.attachments, fetch(url, init) {
            // Recheck after asynchronous media reads, OAuth file access and SDK initialization.
            if (admitted !== config.catalog) throw unavailable();
            return (options.fetch ?? globalThis.fetch)(url, init);
          } });
      } catch (error) {
        const aborted = signal.aborted;
        const failure = aborted ? new LlmError('Model request cancelled.', signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED') :
          error instanceof LlmError ? error : transportFailure();
        yield { type: 'finish', reason: { kind: aborted ? 'aborted' : 'error', failure: failure.failure } };
      } finally { controller.abort(); }
    },
  };
  return { llm, credentials, settings, openAICodex };
}
