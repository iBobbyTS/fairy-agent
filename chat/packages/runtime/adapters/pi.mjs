import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { LlmError, mediaContent, transportFailure, usage } from './messages.mjs';

// Keys are resolved by Fairy. Never let SDK discovery substitute process credentials.
export const pi = builtinModels({ authContext: { env: async () => undefined, fileExists: async () => false } });

async function transcript(options, model, attachments) {
  const messages = [];
  const system = [options.system];
  for (const message of options.messages) {
    const timestamp = message.timestamp ?? Date.now();
    if (message.role === 'system') {
      system.push(...message.content.filter(block => block.type === 'text').map(block => block.text));
    } else if (message.role === 'assistant') {
      const same = message.source?.provider === options.provider && message.source.model === model.id;
      const content = [];
      for (const b of message.content) {
        // Never convert hidden reasoning into ordinary assistant prose after a model switch.
        if (b.type === 'reasoning' && same) content.push({ type: 'thinking', thinking: b.text,
          thinkingSignature: b.signature, redacted: b.redacted });
        if (b.type === 'text') content.push({ type: 'text', text: b.text, textSignature: same ? b.signature : undefined });
        if (b.type === 'tool-call') content.push({ type: 'toolCall', id: b.id, name: b.name,
          arguments: JSON.parse(b.arguments), thoughtSignature: same ? b.signature : undefined });
      }
      if (content.length) messages.push({ role: 'assistant', timestamp, content, provider: message.source?.provider,
        model: message.source?.model, api: same ? model.api : undefined,
        // Usage belongs to the persisted attempt, not its replay. The SDK requires a neutral tally for replay.
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: content.some(b => b.type === 'toolCall') ? 'toolUse' : 'stop' });
    } else {
      const content = await mediaContent(message.content, model, attachments, options.signal);
      if (message.role === 'tool') {
        messages.push({ role: 'toolResult', timestamp, content, toolCallId: message.toolCallId,
          toolName: message.name ?? options.toolHistory?.get(message.toolCallId), isError: !!message.isError });
      } else if (content.length) messages.push({ role: 'user', timestamp, content });
    }
  }
  return { systemPrompt: system.filter(Boolean).join('\n\n'), messages, tools: options.tools };
}

function closedBlock(event) {
  const b = event.partial.content[event.contentIndex];
  if (event.type === 'text_end') return { type: 'text', text: event.content, ...(b.textSignature && { signature: b.textSignature }) };
  if (event.type === 'thinking_end') return { type: 'reasoning', text: event.content,
    ...(b.thinkingSignature && { signature: b.thinkingSignature }), ...(b.redacted && { redacted: true }) };
  const call = event.toolCall;
  if (call.argumentsError) throw new LlmError('Invalid model tool arguments.', 'STREAM_CLOSED');
  return { type: 'tool-call', name: call.name, id: call.id, arguments: JSON.stringify(call.arguments),
    ...(call.thoughtSignature && { signature: call.thoughtSignature }) };
}

export async function* streamPi(options, model, { apiKey, fetch, attachments, accountId }) {
  const context = await transcript(options, model, attachments);
  const { signal, sessionId, reasoningEffort } = options;
  let status;
  const params = { signal, sessionId, apiKey, transport: 'sse', maxRetries: 0, maxTokens: options.maxTokens,
    fetch: async (url, init) => {
      const response = await fetch(url, { ...init, redirect: 'error' });
      if (!response.ok) status = response.status;
      return response;
    } };
  const effort = reasoningEffort === 'default' ? undefined : reasoningEffort;
  signal.throwIfAborted();
  let stream;
  if (accountId) {
    // Projection credentials intentionally contain no refresh token. Call the public Responses transport
    // directly rather than registering another OAuth store that might rotate the account independently.
    const codex = await import('@earendil-works/pi-ai/api/openai-codex-responses');
    stream = codex.stream(model, normalizeContext(context), { ...params, headers: { 'chatgpt-account-id': accountId },
      reasoningEffort: effort === 'off' ? 'none' : effort, reasoningSummary: 'auto' });
  } else {
    stream = pi.streamSimple(model, context, { ...params, reasoning: effort === 'off' ? undefined : effort });
  }
  for await (const event of stream) {
    signal.throwIfAborted();
    const index = event.contentIndex;
    switch (event.type) {
      case 'text_start': case 'thinking_start': case 'toolcall_start':
        yield { type: 'block-start', index, blockType: event.type === 'toolcall_start' ? 'tool-call' :
          event.type === 'thinking_start' ? 'reasoning' : 'text' };
        break;
      case 'text_delta': case 'thinking_delta':
        yield { type: event.type === 'text_delta' ? 'text-delta' : 'reasoning-delta', index, text: event.delta };
        break;
      case 'toolcall_delta':
        yield { type: 'tool-call-delta', index, id: event.partial.content[index].id, argumentsDelta: event.delta };
        break;
      case 'text_end': case 'thinking_end': case 'toolcall_end':
        yield { type: 'block-end', index, block: closedBlock(event) };
        break;
      case 'done': case 'error': {
        const tokens = (event.message ?? event.error).usage;
        if (tokens) yield usage(tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite, tokens.reasoning);
        if (event.type === 'error') throw transportFailure(status);
        const kind = { stop: 'stop', toolUse: 'tool-calls', length: 'max-tokens' }[event.reason];
        if (!kind) throw new LlmError('Unexpected model stop reason.', 'STREAM_CLOSED');
        yield { type: 'finish', reason: { kind } };
        return;
      }
    }
  }
  throw new LlmError('The model stream ended without a finish.', 'STREAM_CLOSED');
}
