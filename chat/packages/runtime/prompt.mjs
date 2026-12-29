import { isDeepStrictEqual } from 'node:util';
import { createUserMessage } from './llm.mjs';

export function createPrompt({ persona, includeRuntimeContext = true }, parent) {
  const fixed = new Map(), snapshots = new Map();
  function add(entries, item) {
    entries.set(item.name, item);
    return () => { if (entries.get(item.name) === item) entries.delete(item.name); };
  }
  if (persona && !parent) add(fixed, { name: 'deployment:persona-prefix', order: 0, text: persona });
  function resolve(entries, inherited, context) {
    const all = new Map(inherited?.map(entry => [entry.name, entry]));
    for (const [key, item] of entries) {
      if (entries === snapshots && !includeRuntimeContext && !item.required) continue;
      const text = typeof item.text === 'function' ? item.text(context) : item.text;
      all.set(key, { ...item, text });
    }
    return [...all.values()].sort((a, b) => a.order - b.order);
  }
  return {
    section: item => add(fixed, item),
    context: item => add(snapshots, item),
    getSectionOrder: name => ({ TOOL_WEB_SEARCH: 2000, TOOL_WEB_FETCH: 2100 })[name],
    assemble(context = {}) {
      const base = parent?.assemble(context);
      return { sections: resolve(fixed, base?.sections, context), contexts: resolve(snapshots, base?.contexts, context) };
    },
  };
}

const append = { surfaceOp: { op: 'append' } };

// Only the current policy is visible. Never concatenate a revoked permission or a former task.
export function admitPrompt(agent, signal) {
  const { session, systemPrompt } = agent;
  const { sections, contexts } = systemPrompt.assemble({ agent, session, signal });
  const active = sections.filter(s => s.text.trim());
  const current = active.map(({ name }, contentIndex) => ({ name, contentIndex }));
  const nodes = session.surface.nodes;
  const previous = nodes.find(n => session.eventAt(n).type === 'system/message');
  const old = previous === undefined ? undefined : session.eventAt(previous).data.message;
  const retired = (old?.source.sections ?? []).filter(s => !current.some(c => c.name === s.name));
  const content = active.map(s => ({ type: 'text', text: s.text }));
  if (!isDeepStrictEqual(old?.source.sections ?? [], current) || !isDeepStrictEqual(old?.content.slice(0, current.length) ?? [], content)) {
    for (const { name } of retired) content.push({ type: 'text', text: `The earlier instructions from ${name} no longer apply.` });
    const message = { role: 'system', source: { kind: 'system', sections: current }, content };
    session.append('system/message', { message }, previous === undefined ? append : {
      surfaceOp: { op: 'replace', startSeq: previous, endSeq: previous }, sourceEventSeqs: [previous],
    });
  }

  // A runtime reminder is appended only on change; older deltas may be bases of later ones.
  const facts = contexts.filter(c => c.text).map(({ name, text }) => ({ name, text }));
  let prior;
  for (const n of session.surface.nodes.toReversed()) {
    const event = session.eventAt(n);
    if (event.type !== 'user/message') continue;
    if (event.data.source.kind === 'compact-checkpoint') break;
    if (event.data.source.kind === 'runtime-context') { prior = event.data.source.sections; break; }
  }
  if (isDeepStrictEqual(prior ?? [], facts)) return;
  const body = facts.map(s => s.text).join('\n\n').replace(/<\/system-reminder\s*>/gi, '<\\/system-reminder>');
  session.append('user/message', createUserMessage({
    source: { kind: 'runtime-context', form: 'snapshot', sections: facts },
    content: [{ type: 'text', text: `<system-reminder>\nCurrent context replaces earlier snapshots, including in summaries.\n${body || 'Previous context cleared.'}\n</system-reminder>` }],
  }), append);
}
