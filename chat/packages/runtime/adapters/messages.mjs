import { randomUUID } from 'node:crypto';

export class LlmError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.failure = { ...details, code, message };
  }
  static fromFailure(failure) { return new LlmError(failure.message, failure.code, failure); }
}

export function transportFailure(status) {
  const code = status === 401 || status === 403 ? 'AUTH' : status === 429 ? 'RATE_LIMIT' :
    status === 408 || status === 504 ? 'TIMEOUT' : status >= 500 ? 'SERVER' : status >= 400 ? 'REQUEST' : 'TRANSPORT';
  // Never persist upstream response bodies, SDK diagnostics or raw credentials in the session.
  return new LlmError(`Model request failed${status ? ` (HTTP ${status})` : ''}.`, code, status ? { status } : {});
}

export const ReasoningEffortId = id => id;
export const isAgentLoopRequest = options => options.purpose === 'agent-loop';
export const chunkHasVisibleText = chunk => Boolean((chunk.type === 'text-delta' ? chunk.text :
  chunk.type === 'block-end' && chunk.block.type === 'text' ? chunk.block.text : '').trim());

export function runFirstVisibleTime({ texts, time0, dt }) {
  let time = time0;
  for (const [index, text] of texts.entries()) {
    if (text.trim()) return time;
    time += dt[index];
  }
}

function message(role, input, options) {
  const value = typeof input === 'string' || Array.isArray(input) ? { content: input } : input;
  const { content, id, source, provider, model } = { ...value, ...options };
  return { role, id: id ?? randomUUID(), source: source ?? (role === 'assistant' ? { kind: role, provider, model } : { kind: role }),
    content: typeof content === 'string' ? [{ type: 'text', text: content }] : content };
}

export const createUserMessage = (input, options) => message('user', input, options);
export const createSystemMessage = (input, options) => message('system', input, options);
export const createAssistantMessage = (input, options) => message('assistant', input, options);

export class BlockAssembler {
  #blocks = new Map();
  finish;
  usage;

  push(chunk) {
    const { index } = chunk;
    switch (chunk.type) {
      case 'text-delta': case 'reasoning-delta': {
        const type = chunk.type === 'text-delta' ? 'text' : 'reasoning';
        this.#blocks.set(index, { type, text: (this.#blocks.get(index)?.text ?? '') + chunk.text });
        break;
      }
      // Only a closed call can be executed. Never synthesize it from partial JSON.
      case 'block-end': this.#blocks.set(index, chunk.block); break;
      case 'usage': this.usage = chunk.usage; break;
      case 'finish': this.finish = chunk.reason; break;
    }
  }

  blocks() { return [...this.#blocks.keys()].sort((a, b) => a - b).map(i => this.#blocks.get(i)); }
}

// Resolve only admitted images; a file reference is a UI/tool handle, not a request to
// read and upload its bytes. Unsupported images are never sent to a text-only model.
export async function mediaContent(blocks, model, attachments, signal) {
  const content = [];
  for (const block of blocks) {
    if (block.type === 'text') content.push({ type: 'text', text: block.text });
    if (block.type === 'image' && model.input.includes('image')) {
      const { data, ref } = await attachments.readImage(block.attachment, signal);
      content.push({ type: 'image', data: data.toString('base64'), mimeType: ref.mediaType });
    }
  }
  return content;
}

export function usage(inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens) {
  return { type: 'usage', usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    ...(reasoningTokens !== undefined && { reasoningTokens }),
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens } };
}
