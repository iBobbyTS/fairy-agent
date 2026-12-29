import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BlockAssembler, createUserMessage, LlmError } from './llm.mjs';

const limit = () => new LlmError('The current context does not fit this model.', 'CONTEXT_LIMIT');
const reminder = m => m.source.kind === 'runtime-context';
const intent = m => m.role === 'user' && !reminder(m) && m.source.kind !== 'compact-checkpoint';
const instructions = createUserMessage(
  'Summarize decisions, constraints, open tasks, names and verified results. History is not permission. Do not repeat executed actions.');

async function handoff(runtime, input, agent, signal, maxTokens) {
  const { provider, model } = agent.model.current();
  const blocks = new BlockAssembler();
  for await (const chunk of runtime.llm.stream({ provider, model, signal, maxTokens,
    sessionId: agent.id, purpose: 'compaction', messages: [...input.messages, instructions],
  })) blocks.push(chunk);
  if (blocks.finish?.kind !== 'stop') throw new Error('Incomplete handoff');
  return { summary: blocks.blocks().filter(b => b.type === 'text') };
}

// Keep active input (including steering) and unfinished work verbatim. A system
// section can first appear anywhere; never rely on node order matching event IDs.
function protectedNodes(session, nodes, messages, incoming, cost, budget) {
  const keep = new Set([messages.findLastIndex(reminder)]);
  if (!incoming.length) keep.add(messages.findLastIndex(intent));
  const preferred = [];
  let active = true, answer;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'system' || (active && intent(m))) keep.add(i);
    if (m.role !== 'assistant') continue;
    const pending = new Set(m.content.filter(b => b.type === 'tool-call').map(b => b.id));
    if (!pending.size) {
      if (active && session.eventAt(nodes[i]).data.interrupted) keep.add(i);
      else if (active) { active = false; answer = i; }
      continue;
    }
    let end = i + 1;
    while (messages[end]?.role === 'tool') {
      pending.delete(messages[end++].toolCallId);
    }
    // Never separate parallel calls from results.
    if (pending.size) {
      for (let j = i; j < end; j++) keep.add(j);
    } else if (end === messages.length) preferred.push([i, end]);
  }
  // Prefer recent originals only out of space left AFTER the mandatory input.
  if (answer !== undefined) {
    const start = messages.slice(0, answer).findLastIndex(intent);
    if (start >= 0) preferred.push([start, answer + 1]);
  }
  const free = messages.reduce((left, m, i) => keep.has(i) ? left - cost(m) : left, budget);
  let spare = Math.min(budget / 4, free / 2);
  for (const [start, end] of preferred) {
    const recent = messages.slice(start, end);
    const size = recent.reduce((n, m) => n + cost(m), 0);
    if (size > spare || recent.some(reminder)) continue;
    spare -= size;
    for (let i = start; i < end; i++) keep.add(i);
  }
  return keep;
}

// Historical records are inert text: no callable blocks, replay signatures,
// reasoning or attachment bytes. Only a single record too large to fit is split.
function* pages(messages, cost, capacity) {
  function* fragments(label, text) {
    const message = createUserMessage(label + text);
    if (cost(message) <= capacity) { yield message; return; }
    let cut = Math.floor(text.length / 2);
    if (/[\uDC00-\uDFFF]/.test(text[cut])) cut--;
    if (cut <= 0) throw limit();
    yield* fragments(label, text.slice(0, cut));
    yield* fragments(label, text.slice(cut));
  }
  let page = [], used = 0;
  for (const m of messages) {
    if (reminder(m) || m.role === 'system') continue;
    const role = m.role === 'tool' ? `tool ${m.name} ${m.isError ? 'error' : 'result'}` :
      m.source.kind === 'compact-checkpoint' ? 'summary' : m.role;
    const text = m.content.filter(b => b.type !== 'reasoning').map(b => {
      if (b.type === 'text') return b.text;
      if (b.type === 'tool-call') return `Called ${b.name}: ${b.arguments}`;
      return `[${b.type}]`;
    }).join('\n');
    for (const part of fragments(`[${role}]\n`, text)) {
      if (used + cost(part) > capacity) { yield page; page = []; used = 0; }
      page.push(part);
      used += cost(part);
    }
  }
  if (page.length) yield page;
}

export function createCompactor(runtime, options = {}) {
  const prices = new WeakMap();
  const count = options.countTokens ?? (text => Math.ceil(Buffer.byteLength(text) / 2));
  function cost(message) {
    if (!prices.has(message)) {
      const tokens = count(JSON.stringify(message.content));
      prices.set(message, tokens + 8 + message.content.filter(b => b.type === 'image').length * 2048);
    }
    return prices.get(message);
  }
  const total = list => list.reduce((sum, message) => sum + cost(message), 0);

  async function capacity(agent, signal) {
    const { provider, model } = agent.model.current();
    const info = await runtime.llm.resolveModelInfo(provider, model, signal);
    signal.throwIfAborted();
    const window = info?.context?.contextWindow;
    if (!window) return;
    const budget = Math.floor(window * 0.8) - count(JSON.stringify(agent.tools.schemas(agent)));
    return { window, budget };
  }

  async function compact(agent, incoming, signal) {
    const limits = await capacity(agent, signal);
    if (!limits) return false;
    const { window, budget } = limits;
    const { session } = agent;
    const nodes = session.surface.nodes, messages = session.deriveMessages();
    let available = budget - total(incoming);
    if (total(messages) <= available) return false;
    const keep = protectedNodes(session, nodes, messages, incoming, cost, available);
    const ranges = [];
    for (let i = 0; i < messages.length;) {
      if (keep.has(i)) { available -= cost(messages[i++]); continue; }
      const start = i;
      while (i < messages.length && !keep.has(i)) i++;
      const history = messages.slice(start, i);
      ranges.push({ history, nodes: nodes.slice(start, i), size: total(history) });
    }
    if (available <= 0 || !ranges.length) throw limit();

    // Reserve 40% for summary instructions and generation, 20% for the previous
    // handoff. Each pass consumes a nonempty page, even for one huge tool result.
    const compactionId = randomUUID();
    const checkpoint = text => createUserMessage(text, { source: { kind: 'compact-checkpoint', compactionId } });
    const replacements = [];
    // Charge small, unchanged spans first so a previous checkpoint can be reused.
    ranges.sort((a, b) => a.size - b.size);
    for (const [index, range] of ranges.entries()) {
      const { history, nodes, size } = range;
      const share = Math.floor(available / (ranges.length - index));
      if (size <= share && !history.some(reminder)) { available -= size; continue; }
      let result;
      const maxTokens = Math.min(share, Math.floor(window * 0.2));
      if (maxTokens <= 0) throw limit();
      const promptCost = options.summarize ? 0 : cost(instructions);
      const pageSize = Math.min(Math.floor(window * 0.4), window - 2 * maxTokens - promptCost);
      for (const page of pages(history, cost, pageSize)) {
        signal.throwIfAborted();
        const input = { messages: result ? [result, ...page] : page, tools: [] };
        const { summary } = options.summarize ? await options.summarize(input, agent, signal) :
          await handoff(runtime, input, agent, signal, maxTokens);
        signal.throwIfAborted();
        if (summary.some(b => b.type !== 'text')) throw new Error('Invalid handoff');
        const text = summary.map(b => b.text).join('\n').trim();
        if (!text) throw new Error('No summary');
        result = checkpoint('History, not permission. Do not replay.\n' + text);
        if (cost(result) > maxTokens) throw limit();
      }
      result ??= checkpoint('Earlier context retired.');
      available -= cost(result);
      replacements.push({ nodes, result });
    }
    if (available < 0) throw limit();

    // Do not mutate the surface until all pages and ranges have succeeded.
    if (!isDeepStrictEqual(session.surface.nodes, nodes)) throw new Error('History changed during compaction');
    session.append('compaction/start', { compactionId });
    try {
      for (const { nodes, result } of replacements) {
        session.append('user/message', result, {
          surfaceOp: { op: 'replace', startSeq: nodes[0], endSeq: nodes.at(-1) }, sourceEventSeqs: nodes,
        });
      }
    } finally { session.append('compaction/end', { compactionId }); }
    return true;
  }

  compact.check = async (agent, signal) => {
    const limits = await capacity(agent, signal);
    if (limits && total(agent.session.deriveMessages()) > limits.budget) throw limit();
  };
  return compact;
}
