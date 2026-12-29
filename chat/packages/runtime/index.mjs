import { createAgent } from './loop.mjs';
import { createCompactor } from './compact.mjs';
import { createModels } from './llm.mjs';
import { createPrompt } from './prompt.mjs';
import { createSessions } from './session.mjs';
import { createTools, defineTool } from './tools.mjs';
import { LocalAttachmentStore } from './attachments.mjs';
import { registerProviderTools } from './providers.mjs';

export * from './llm.mjs';
export * from './tools.mjs';
export * from './session.mjs';
export * from './attachments.mjs';

// Notifications are synchronous. Admission, tool results and stream transforms
// use an explicit continuation so a rejected step can never reach a provider.
function hooks(parent) {
  const listeners = new Map();
  function chain(name) {
    const own = listeners.get(name) ?? [];
    return parent ? own.concat(parent.chain(name)) : own;
  }
  return { chain,
    on(name, fn, { prepend } = {}) {
      const list = listeners.get(name) ?? [];
      listeners.set(name, list);
      if (prepend) list.unshift(fn); else list.push(fn);
      return () => { const i = list.indexOf(fn); if (i !== -1) list.splice(i, 1); };
    },
    emit(name, ...args) { for (const fn of chain(name)) fn(...args); },
    invoke(name, args, end) {
      const handlers = chain(name);
      const run = i => i === handlers.length ? end() : handlers[i](...args, () => run(i+1));
      return run(0);
    },
  };
}

export function createRuntime(options = {}) {
  const { home } = options;
  const active = new Map(), cleanup = new AsyncDisposableStack();
  const root = hooks();
  const attachments = new LocalAttachmentStore({ home });
  const models = createModels({ ...options, attachments, emit: root.emit });
  const stream = models.llm.stream.bind(models.llm);
  models.llm.stream = request => root.invoke('llm/stream', [request], () => stream(request));
  const sessions = createSessions(home, (session, event) => {
    (active.get(session.id)?.scope ?? root).emit('session/event', session, event);
  });
  let closing = false;
  const ctx = { ...root, ...models, home, sessions, attachments, logger: console,
    tools: createTools(), systemPrompt: createPrompt(options),
    effect(start) { const stop = start(); if (stop) cleanup.defer(stop); },
    agents: {
      create: config => open(config, false), resume: config => open(config, true),
      get: id => active.get(id)?.agent,
    },
    async dispose() {
      if (closing) return;
      closing = true;
      try {
        await Promise.all([...active.values()].map(handle => handle.dispose()));
      } finally {
        try { await cleanup.disposeAsync(); } finally { sessions.close(); }
      }
    },
  };
  ctx.compact = createCompactor(ctx, options);
  if (options.providerTools) registerProviderTools(ctx);
  return ctx;

  async function open(config, resume) {
    config.signal?.throwIfAborted();
    if (closing) throw new Error('Runtime stopped.');
    if (resume && active.has(config.resumeSessionId)) throw new Error('Session already active.');
    const session = resume ? sessions.resume(config.resumeSessionId) : sessions.create(config);
    const scope = { ...ctx, ...hooks(root), tools: createTools(ctx.tools), systemPrompt: createPrompt(options, ctx.systemPrompt) };
    const agent = createAgent(scope, session, config.agentOptions);
    const handle = { agent, scope, async dispose() {
      if (active.get(agent.id) !== handle) return;
      try { await agent.close(); }
      finally { active.delete(agent.id); sessions.release(session); }
    } };
    active.set(agent.id, handle);
    try {
      await config.setup?.(scope, agent);
      config.signal?.throwIfAborted();
      return handle;
    } catch (error) { await handle.dispose(); throw error; }
  }
}

export function registerQuestions(runtime) {
  runtime.tools.register(defineTool({
    name: 'ask_user_question', description: 'Ask a short question when an essential choice or missing detail requires the user.',
    parameters: { questions: { type: 'array', required: true, minItems: 1, maxItems: 8, items: { type: 'object', properties: {
      id: { type: 'string', required: true }, question: { type: 'string', required: true }, header: { type: 'string' },
      options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string', required: true }, description: { type: 'string' } } } },
      multi_select: { type: 'boolean' },
    } } } },
    output: { schema: { type: 'string' } },
    async execute({ questions }, { agent, signal }) {
      if (new Set(questions.map(q => q.id)).size !== questions.length) throw new Error('Question IDs must be distinct.');
      const items = questions.map(({ multi_select, ...q }) => ({ ...q, multiSelect: multi_select }));
      const answer = await runtime.invoke('user-questions/request', [{ agent, signal, questions: items }],
        () => ({ answers: items.map(({ id }) => ({ id, selected: [] })) }));
      return JSON.stringify(answer);
    },
  }));
}
