import { AgentToolRegistry, isJsonSchemaRecord } from './tools.mjs';
import { searchTools } from './search-providers.mjs';

export const providerTools = new Set([...searchTools.codex, ...searchTools.deepseek, 'imagegen']);

export async function codexExpiry(ctx) {
  const codex = ctx.openAICodex;
  try {
    const status = await codex?.authStatus();
    return status?.authenticated ? status.expiresAt?.getTime() ?? Infinity : 0;
  } catch { return 0; }
}

// Per-agent copies never expose a deselected global tool. The registry only
// exposes the search tools of the provider selected for the step, plus imagegen while
// the Codex sign-in is valid. The wrappers stay out of the global tool list.
export function createProviderScope(ctx, cooldowns, deliver, projected, {
  decorate = tool => tool, standaloneAvailable = () => true, destination, presentationMeta,
}) {
  const registry = new AgentToolRegistry();
  const turns = new WeakMap();

  function policy(agent, expiry) {
    const turn = turns.get(agent);
    if (!turn) return;
    const current = projected ? projected() : turn.standalone;
    if (!current || expiry > Date.now()) return current;
    return { ...current, providers: { ...current.providers, codex: { ...current.providers.codex, available: false } } };
  }

  function searchTool(tool, id) {
    // The runtime otherwise aborts exec.signal at the tool deadline and replaces our
    // retry hint. Give the provider the same budget, distinct from user cancellation.
    const { timeoutMs, ...definition } = tool;
    return {
      ...definition,
      async execute(args, exec) {
        const turn = exec.agent && turns.get(exec.agent);
        if (!turn || !registry.get(tool.name, exec.agent)) throw new Error('This tool is unavailable.');
        const deadline = timeoutMs && AbortSignal.timeout(timeoutMs);
        const signal = deadline ? AbortSignal.any([exec.signal, deadline]) : exec.signal;
        try { return await tool.execute(args, { ...exec, signal }); }
        catch (error) {
          if (exec.signal.aborted || !exec.agent) throw error;
          // Local errors before dispatch do not indicate a provider outage.
          if (error && typeof error === 'object' && 'code' in error &&
              (error.code === 'INVALID_ARGS' || error.code === 'TOOL_CONTEXT_UNAVAILABLE')) throw error;
          const current = policy(exec.agent, await codexExpiry(ctx));
          if (exec.signal.aborted || !current || turns.get(exec.agent) !== turn) throw error;
          const next = cooldowns.failed(id, current);
          if (!next) throw error;
          const message = deadline && deadline.aborted ? `${tool.name} timed out after ${timeoutMs}ms`
            : error instanceof Error ? error.message : String(error);
          throw new Error(`${message}\nTry again with ${searchTools[next][0]}`, { cause: error });
        }
      },
    };
  }

  function imageTool(tool) {
    // Neither product has a host workspace. Only conversation images are valid references.
    const properties = isJsonSchemaRecord(tool.parameters.properties) ? tool.parameters.properties : {};
    const { output_path, referenced_image_paths, ...options } = properties;
    return {
      ...tool,
      description: `Generate or edit an image with GPT Image. Use num_last_images_to_include for conversation images. The result is automatically delivered as a downloadable file in ${destination}.`,
      parameters: { ...tool.parameters, properties: options, additionalProperties: false },
      async execute(args, exec) {
        const turn = exec.agent && turns.get(exec.agent);
        if (!turn || !registry.get('imagegen', exec.agent)) throw new Error('This tool is unavailable.');
        if (!isJsonSchemaRecord(args) || 'output_path' in args || 'referenced_image_paths' in args) {
          throw new Error('Use conversation images, not workspace paths.');
        }
        const value = await tool.execute(args, exec);
        const { ref, data } = await ctx.attachments.readImage(value.image, exec.signal);
        const extension = { 'image/png': 'png', 'image/gif': 'gif', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[ref.mediaType];
        if (typeof extension !== 'string') throw new Error('The generated image has an unsupported media type.');
        exec.signal.throwIfAborted();
        if (turns.get(exec.agent) !== turn) throw new Error('This tool is unavailable.');
        return deliver(`generated.${extension}`, data, exec.signal, exec.agent.id);
      },
      output: {
        schema: { type: 'string' },
        render: (_args, id) => [{ type: 'text', text: `Image delivered to ${destination}. File revision ID: ${id}` }],
        ...(presentationMeta && { presentationMeta }),
      },
    };
  }

  // Chat samples credentials after a tool call and publishes synchronously at the step
  // boundary. Ambient awaits both in its pre-step hook. Never revive a cleared turn.
  async function sample(agent) {
    const turn = turns.get(agent);
    if (turn) turn.expiry = await codexExpiry(ctx);
  }

  function refresh(agent) {
    const turn = turns.get(agent);
    if (!turn) return;
    const { expiry } = turn;
    const current = policy(agent, expiry);
    const selected = current && cooldowns.select(current);
    const names = selected ? [...searchTools[selected]] : [];
    if (!turn.readOnly && expiry > Date.now()) names.push('imagegen');
    registry.set(agent, names.filter(name => registry.get(name)));
  }

  return {
    active: agent => turns.get(agent),
    sample, refresh,
    include(agentCtx) {
      for (const name of providerTools) {
        if (registry.get(name)) continue;
        const tool = ctx.tools?.get?.(name);
        if (!tool) continue;
        const wrapped = name === 'imagegen' ? imageTool(tool)
          : searchTool(tool, name === 'web_run' ? 'codex' : 'deepseek');
        registry.register(decorate(wrapped));
      }
      agentCtx.tools.include(registry);
    },
    async begin(agent, { readOnly = false } = {}) {
      const turn = { readOnly, expiry: 0 };
      registry.set(agent, []);
      turns.set(agent, turn);
      if (!projected) {
        turn.standalone = {
          order: ['deepseek'], cooldownMs: 3_600_000,
          providers: {
            codex: { available: false, unavailableUntil: null },
            deepseek: { available: await standaloneAvailable(), unavailableUntil: null },
          },
        };
      }
      await sample(agent);
      refresh(agent);
    },
    clear(agent) {
      turns.delete(agent);
      registry.set(agent, []);
    },
  };
}
