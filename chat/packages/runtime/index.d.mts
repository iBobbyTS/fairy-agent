import type { Sessions, Session, SessionEvent, SessionOptions } from './session.mjs';
import type { StreamChunk, UserMessage, GenerateOptions, Message, ToolSchema, ContentBlock, createModels } from './llm.mjs';
import type { Tools } from './tools.mjs';
import type { LocalAttachmentStore } from './attachments.mjs';
export * from './llm.mjs';
export * from './session.mjs';
export * from './attachments.mjs';
export * from './tools.mjs';

export type JsonValue = string | boolean | number | null | JsonValue[] | { [key: string]: JsonValue };
export interface ModelSelection { provider: string; model: string; reasoningEffort?: string }
export interface AskUserQuestionItem { id: string; question: string; options?: { label: string; description?: string }[]; multiSelect?: boolean }
export interface AskUserQuestionAnswer { answers: { id: string; selected: string[]; custom?: string }[] }
type Cleanup = () => void | Promise<void>;
export interface Agent {
  readonly id: string; readonly status: 'idle' | 'running'; readonly session: Session; readonly options: ModelSelection;
  model: { current(): ModelSelection; select(selection: ModelSelection): void };
  inbox: { nextStep: UserMessage[]; nextTurn: UserMessage[]; remove(id: string): boolean };
  followup(message: UserMessage): void; steer(message: UserMessage): void; whenIdle(): Promise<void>; cancel(reason?: {kind:string}): void;
  tools: Tools; systemPrompt: Prompt;
}
export interface AgentHandle { agent: Agent; dispose(): Promise<void> }
export interface CreateAgentOptions extends SessionOptions { agentOptions: ModelSelection; setup?(scope: FairyRuntime, agent: Agent): void; signal?: AbortSignal }
interface Assembly { agent?: Agent; session?: Session; signal?: AbortSignal }
export interface PromptContext { name: string; order: number; text: string | ((context: Assembly) => string); interpolate?: boolean; required?: boolean }
interface Prompt {
  section(entry: PromptContext): Cleanup; context(entry: PromptContext): Cleanup; getSectionOrder(name: string): number;
}
type Frame = { attemptId: string; time: number } & ({ type: 'start' | 'end' } | { type: 'chunk'; chunk: StreamChunk });
type Step = { agent: Agent; signal: AbortSignal; messages: UserMessage[]; modelSelection: ModelSelection };
type Decision = { kind: 'enter'; messages: UserMessage[] } | { kind: 'reject' };
interface Events {
  'session/event': (session: Session, event: SessionEvent) => void;
  'agent/pre-step': (input: Step, next: () => Promise<Decision>) => Promise<Decision>;
  'agent/request-error': (args: { agent: Agent; signal: AbortSignal; failure: { code: string } }, next: () => Promise<unknown>) => Promise<unknown>;
  'agent/assistant-stream': (args: { agent: Agent; frame: Frame }) => void;
  'agent/status': (args: { agent: Agent }) => void;
  'tools/post-execute': (args: { agent: Agent; signal: AbortSignal; name: string }, result: Awaited<ReturnType<Tools['execute']>>, next: () => Promise<{kind: 'accept'}>) => Promise<unknown>;
  'user-questions/request': (request: { agent: Agent; questions: AskUserQuestionItem[]; signal: AbortSignal }, next: () => Promise<AskUserQuestionAnswer>) => Promise<AskUserQuestionAnswer>;
  'llm/stream': (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => AsyncIterable<StreamChunk>;
  'llm/adapters-updated': () => void; 'llm/models-updated': () => void; 'credentials/reference-updated': () => void;
}
type Models = ReturnType<typeof createModels>;
export type FairyRuntime = Models & {
  home?: string; logger: Pick<Console, "warn" | "error" | "info">; sessions: Sessions; attachments: LocalAttachmentStore;
  tools: Tools; systemPrompt: Prompt; agents: { create(options: CreateAgentOptions): Promise<AgentHandle>;
    resume(options: CreateAgentOptions & {resumeSessionId: string}): Promise<AgentHandle>; get(id: string): Agent | undefined };
  prepareMessages?(agent: Agent, signal: AbortSignal, refresh: () => void): Promise<Message[]>;
  effect(setup: () => Cleanup | void): void; dispose(): Promise<void>;
  on<K extends keyof Events>(name: K, handler: Events[K], options?: { prepend?: boolean }): Cleanup;
};
export interface RuntimeOptions {
  home?: string; env?: NodeJS.ProcessEnv; persona?: string; includeRuntimeContext?: boolean; providerTools?: boolean;
  countTokens?(text: string): number;
  summarize?(input: {messages: readonly Message[]; tools: readonly ToolSchema[]}, agent: Agent, signal: AbortSignal): Promise<{summary: ContentBlock[]}>;
}
export function createRuntime(options?: RuntimeOptions): FairyRuntime;
export function registerQuestions(runtime: FairyRuntime): void;
