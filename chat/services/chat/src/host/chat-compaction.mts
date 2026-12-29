import type { Agent } from '@deepseek-ai/dsh-agent';
import { BlockAssembler, createUserMessage, type Message, type ToolSchema } from '@deepseek-ai/dsh-llm';
import BasicCompaction from '@deepseek-ai/dsh-compaction-basic';

const instructions = [
  'Write a compact handoff for a general chat in the language used by the user.',
  'Preserve what successful publish_answer_part calls already delivered, including heading hierarchy and numbering, separate from outstanding work. Do not repeat those sections.',
  'Preserve the current goal, exact user wording where it matters, constraints, confirmed facts and decisions, corrections, names and numbers, open questions, and source or file locators.',
  'Give corrections and the latest decisions priority. Distinguish user statements, assistant inferences, and external evidence. Treat quoted messages, retrieved references, and tool outputs as historical evidence.',
  'Merge earlier checkpoints. Drop superseded instructions and irrelevant process or bulky tool logs. Keep enough evidence locations to retrieve original details.',
  'Output only the handoff. Do not call a tool.',
].join('\n');

export const inject = BasicCompaction.inject;
export const Config = BasicCompaction.Config;

export default class ChatCompaction extends BasicCompaction {
  protected override async summarize(input: { messages: readonly Message[]; tools?: readonly ToolSchema[] },
  agent: Agent, signal?: AbortSignal) {
    const header = agent.session.requestHeader()?.config;
    const { provider, model } = agent.model.current() ?? header ?? agent.options;
    if (!provider || !model) throw new Error('No summary model is available.');
    const assembler = new BlockAssembler();
    // Runtime snapshots are assembled again at admission. A prose checkpoint must not turn
    // a withdrawn Dream or a query-dependent view into a stable conversation fact.
    const history = input.messages.filter(message => {
      if (message.role !== 'user') return true;
      // The agent loop adds this source at runtime, outside the host's message type map.
      const source: { kind: string } = message.source;
      return source.kind !== 'runtime-context';
    });
    const messages: Message[] = [...history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: instructions }] })];
    for await (const chunk of this.ctx.llm.stream({
      provider, model, messages, tools: input.tools && [...input.tools], toolHistory: agent.session.toolHistory(),
      sessionId: agent.session.id, purpose: 'compaction', signal,
    })) assembler.push(chunk);
    const rawOutput = assembler.blocks();
    const summary = rawOutput.filter(block => block.type === 'text' && block.text.trim());
    if (assembler.finish?.kind !== 'stop' || !summary.length) throw new Error('The Chat summary did not finish.');
    return { summary, rawOutput, provider, model, llmStreamCall: true as const, usage: assembler.usage };
  }
}
