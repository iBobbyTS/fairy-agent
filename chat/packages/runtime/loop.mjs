import { randomUUID } from 'node:crypto';
import { BlockAssembler, createAssistantMessage, LlmError } from './llm.mjs';
import { admitPrompt } from './prompt.mjs';

const failure = error => error?.failure ?? { code: 'TRANSPORT', message: 'Model stream unavailable.' };

async function attempt(runtime, agent, step, signal, messages) {
  const { session } = agent;
  const route = agent.model.current();
  const attemptId = randomUUID();
  const assembler = new BlockAssembler();
  const stream = [];
  let completeStream = false;
  const frame = data => {
    const event = { ...data, attemptId, time: Date.now() };
    runtime.emit('agent/assistant-stream', { agent, frame: event });
    if (data.type === 'chunk') stream.push(event);
  };
  frame({ type: 'start' });
  try {
    const request = { ...route, sessionId: agent.id, signal, messages,
      purpose: 'agent-loop', tools: agent.tools.schemas(agent), toolHistory: session.toolHistory() };
    for await (const chunk of runtime.llm.stream(request)) {
      signal.throwIfAborted();
      if (assembler.finish) throw new LlmError('Data after stream end.', 'STREAM_CLOSED');
      frame({ type: 'chunk', chunk });
      assembler.push(chunk);
    }
    signal.throwIfAborted();
    const reason = assembler.finish;
    completeStream = reason?.kind === 'error';
    if (!reason) throw new LlmError('Missing model completion.', 'STREAM_CLOSED');
    if (reason.kind === 'error' || reason.kind === 'aborted') throw LlmError.fromFailure(reason.failure);
    const blocks = assembler.blocks();
    const calls = blocks.filter(block => block.type === 'tool-call');
    if (reason.kind === 'blocked') return { reason };
    if (reason.kind === 'max-tokens') {
      const text = blocks.filter(b => b.type === 'text');
      if (text.length) session.append('assistant/message', { ...step, stream, interrupted: true,
        message: createAssistantMessage(text, route), usage: assembler.usage });
      return { reason };
    }
    if ((reason.kind !== 'stop' && reason.kind !== 'tool-calls') || (reason.kind === 'tool-calls' && !calls.length) ||
        new Set(calls.map(c => c.id)).size !== calls.length || calls.some(call => !call.id || !call.name)) {
      throw new LlmError('Incomplete model response.', 'STREAM_CLOSED');
    }
    if (!calls.length && !blocks.some(b => b.type === 'text' && b.text.trim())) {
      throw new LlmError('Empty model response.', 'EMPTY_RESPONSE');
    }
    session.append('assistant/message', { ...step, stream, message: createAssistantMessage(blocks, route), usage: assembler.usage });
    return { calls };
  } catch (error) {
    const problem = failure(error);
    session.append('assistant/attempt', { ...step, stream, usage: assembler.usage, failure: problem });
    return { problem, completeStream };
  } finally { frame({ type: 'end' }); }
}

// Record intent before executing. Even on cancellation close every announced tool
// call with a result; never replay a write to reconstruct a missing response.
async function dispatch(runtime, agent, calls, step, signal) {
  const { session } = agent;
  for (const call of calls) {
    const { name, id: callId } = call;
    session.append('tool/call', { ...step, name, callId, arguments: call.arguments });
    let result;
    try {
      signal.throwIfAborted();
      const execution = { agent, signal, name, callId };
      result = await agent.tools.execute(call, execution);
      const decision = await runtime.invoke('tools/post-execute', [execution, result], () => ({ kind: 'accept' }));
      if (decision?.kind !== 'accept') throw new Error('Tool output declined');
      if (decision.content) result = { ...result, content: decision.content };
    } catch {
      result = { isError: true, content: [{ type: 'text', text: 'Tool did not return a confirmed result. Verify state before retrying.' }] };
    }
    session.append('tool/result', { ...step, meta: result.meta, message: { role: 'tool',
      source: { kind: 'tool', callId, name }, toolCallId: callId, name, content: result.content, isError: !!result.isError } });
  }
  signal.throwIfAborted();
}

async function runStep(runtime, agent, step, messages, signal) {
  const config = agent.model.current();
  agent.session.append('step/start', { ...step, config });
  try {
    const decision = await runtime.invoke('agent/pre-step', [{ agent, signal, messages, modelSelection: config }],
      () => ({ kind: 'enter', messages }));
    signal.throwIfAborted();
    if (decision.kind !== 'enter') return { kind: 'blocked' };
    for (let index = 0; ; index++) {
      signal.throwIfAborted();
      admitPrompt(agent, signal);
      if (!index) for (const item of decision.messages) agent.session.append('user/message', item);
      const refresh = () => admitPrompt(agent, signal);
      let prepared;
      if (runtime.prepareMessages) prepared = await runtime.prepareMessages(agent, signal, refresh);
      else if (await runtime.compact(agent, [], signal)) {
        refresh();
        await runtime.compact.check(agent, signal);
      }
      signal.throwIfAborted();
      const { problem, reason, calls, completeStream } = await attempt(runtime, agent, step, signal, prepared ?? agent.session.deriveMessages());
      if (!calls?.length) signal.throwIfAborted();
      if (problem) {
        const action = completeStream && await runtime.invoke('agent/request-error', [{ agent, signal, failure: problem }], () => undefined);
        if (index === 0 && action?.kind === 'retry') continue;
        return { kind: 'error', error: problem };
      }
      if (reason) return reason;
      if (calls.length) await dispatch(runtime, agent, calls, step, signal);
      return calls.length ? undefined : { kind: 'completed' };
    }
  } finally { agent.session.append('step/end', step); }
}

async function turn(runtime, agent, message, signal) {
  const turn = randomUUID();
  agent.session.append('turn/start', { turn });
  let reason;
  try {
    let incoming = [message];
    do {
      const step = { turn, step: randomUUID() };
      reason = await runStep(runtime, agent, step, incoming, signal);
      if (reason && reason.kind !== 'completed') break;
      incoming = agent.inbox.nextStep.splice(0);
    } while (!reason || incoming.length);
  } catch (error) {
    reason = signal.aborted ? { kind: 'aborted' } : { kind: 'error', error: failure(error) };
  }
  agent.inbox.nextStep.length = 0;
  agent.session.append('turn/end', { turn, reason });
}

export function createAgent(runtime, session, options) {
  let selection = { ...options };
  let running, controller, closed = false;
  const nextTurn = [], nextStep = [];
  const add = (queue, item) => {
    if (closed) throw new Error('Agent has been disposed.');
    queue.push(item);
  };
  const agent = {
    id: session.id, session, options, tools: runtime.tools, systemPrompt: runtime.systemPrompt,
    get status() { return running ? 'running' : 'idle'; },
    model: { current: () => selection, select(route) { selection = { ...route }; } },
    inbox: { nextStep, nextTurn, remove(id) {
      for (const queue of [nextStep, nextTurn]) {
        const i = queue.findIndex(item => item.id === id);
        if (i >= 0) { queue.splice(i, 1); return true; }
      }
      return false;
    } },
    followup(message) {
      add(nextTurn, message);
      if (running) return;
      controller = new AbortController();
      running = Promise.resolve().then(async () => {
        while (nextTurn.length && !closed) {
          await turn(runtime, agent, nextTurn.shift(), controller.signal);
          controller = new AbortController();
        }
      }).finally(() => {
        running = controller = undefined;
        runtime.emit('agent/status', { agent });
      });
      runtime.emit('agent/status', { agent });
    },
    steer(message) {
      if (!running || controller.signal.aborted) throw new Error('No active turn.');
      add(nextStep, message);
    },
    cancel() { controller?.abort(); },
    async whenIdle() { await running; },
    async close() { closed = true; controller?.abort(); await running; },
  };
  runtime.tools.bind(agent);
  return agent;
}
