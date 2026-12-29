import { LlmError, mediaContent, transportFailure, usage } from './messages.mjs';

async function requestBody(options, model, attachments) {
  const { signal, tools, reasoningEffort: effort } = options;
  const system = [options.system];
  const messages = [];
  // The Messages endpoint expects tool results in a user turn and consecutive turns merged.
  for (const message of options.messages) {
    if (message.role === 'system') {
      system.push(...message.content.filter(b => b.type === 'text').map(b => b.text));
      continue;
    }
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    let content;
    if (role === 'assistant') {
      content = [];
      for (const block of message.content) {
        if (block.type === 'text' && block.text) content.push({ type: 'text', text: block.text });
        if (block.type === 'reasoning' && message.source?.provider === options.provider && message.source.model === model.id) {
          content.push({ type: 'thinking', thinking: block.text, signature: block.signature ?? '' });
        }
        if (block.type === 'tool-call') content.push({ type: 'tool_use', id: block.id, name: block.name, input: JSON.parse(block.arguments) });
      }
    } else {
      content = (await mediaContent(message.content, model, attachments, signal)).map(b => b.type === 'image' ?
        { type: 'image', source: { type: 'base64', media_type: b.mimeType, data: b.data } } : b);
      if (message.role === 'tool') content = [{ type: 'tool_result', tool_use_id: message.toolCallId, is_error: !!message.isError, content }];
    }
    if (!content.length) continue;
    if (messages.at(-1)?.role === role) messages.at(-1).content.push(...content);
    else messages.push({ role, content });
  }
  const thinking = effort && effort !== 'off' && effort !== 'default';
  return { model: model.id, system: system.filter(Boolean).join('\n\n'), messages, stream: true,
    max_tokens: options.maxTokens ?? model.maxTokens, thinking: { type: thinking ? 'enabled' : 'disabled' },
    ...(thinking && { output_config: { effort } }),
    ...(tools?.length && { tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })) }) };
}

async function* frames(body) {
  let pending = '';
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    const parts = pending.split(/\r?\n\r?\n/);
    pending = parts.pop();
    for (const part of parts) {
      const data = part.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
      if (data) yield JSON.parse(data);
    }
  }
}

const incomplete = () => new LlmError('Incomplete DeepSeek stream.', 'STREAM_CLOSED');
const stops = new Map([['end_turn', 'stop'], ['stop_sequence', 'stop'], ['tool_use', 'tool-calls'],
  ['max_tokens', 'max-tokens'], ['refusal', 'blocked']]);

export async function* streamDeepSeek(options, model, { apiKey, fetch, attachments }) {
  const body = await requestBody(options, model, attachments);
  options.signal.throwIfAborted();
  const response = await fetch('https://api.deepseek.com/anthropic/v1/messages', {
    method: 'POST', signal: options.signal, redirect: 'error', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
  });
  if (!response.ok) { await response.body?.cancel(); throw transportFailure(response.status); }
  const tokens = {};
  const active = new Map();
  let kind;
  for await (const event of frames(response.body)) {
    const { index, delta } = event;
    const block = active.get(index);
    switch (event.type) {
      case 'error': throw transportFailure(event.error?.type === 'overloaded_error' ? 503 : undefined);
      case 'message_start': Object.assign(tokens, event.message.usage); break;
      case 'content_block_start': {
        const b = event.content_block;
        const value = b.type === 'tool_use' ? { type: 'tool-call', id: b.id, name: b.name, arguments: '' } :
          b.type === 'thinking' ? { type: 'reasoning', text: b.thinking ?? '', signature: b.signature ?? '' } :
          b.type === 'text' ? { type: 'text', text: b.text ?? '' } : undefined;
        if (!value || block || kind) throw incomplete();
        active.set(index, value);
        yield { type: 'block-start', index, blockType: value.type };
        break;
      }
      case 'content_block_delta':
        if (!block) throw incomplete();
        if (block.type === 'tool-call' && delta.type === 'input_json_delta') {
          block.arguments += delta.partial_json;
          yield { type: 'tool-call-delta', index, id: block.id, argumentsDelta: delta.partial_json };
        } else if (block.type === 'reasoning' && delta.type === 'signature_delta') block.signature += delta.signature;
        else if ((block.type === 'reasoning' && delta.type === 'thinking_delta') || (block.type === 'text' && delta.type === 'text_delta')) {
          const text = delta.thinking ?? delta.text;
          block.text += text;
          yield { type: block.type === 'reasoning' ? 'reasoning-delta' : 'text-delta', index, text };
        } else throw incomplete();
        break;
      case 'content_block_stop':
        if (!block) throw incomplete();
        if (block.type === 'tool-call') {
          block.arguments ||= '{}';
          try { JSON.parse(block.arguments); } catch { throw incomplete(); }
        }
        active.delete(index);
        yield { type: 'block-end', index, block };
        break;
      case 'message_delta':
        Object.assign(tokens, event.usage);
        if (delta.stop_reason) kind = stops.get(delta.stop_reason);
        break;
      case 'message_stop':
        if (!kind || active.size) throw incomplete();
        yield usage(tokens.input_tokens ?? 0, tokens.output_tokens ?? 0, tokens.cache_read_input_tokens ?? 0,
          tokens.cache_creation_input_tokens ?? 0, tokens.reasoning_tokens);
        yield { type: 'finish', reason: { kind } };
        return;
    }
  }
  throw incomplete();
}
