import type { AttachmentStore, FileAttachmentRef, ImageAttachmentRef } from './attachments.mjs';

export type LlmAttemptId = string;
export type ToolCallId = string;
export type ReasoningEffortId = string;
export function ReasoningEffortId(id: string): ReasoningEffortId;
export interface LlmReasoningEffortInfo { id: ReasoningEffortId; name: string; description?: string }
export interface ToolSchema { name: string; description: string; parameters: Record<string, unknown> }
export type ToolHistory = ReadonlyMap<ToolCallId, string>;
export interface TextBlock { type: 'text'; text: string; signature?: string }
export interface ToolCallBlock { type: 'tool-call'; id: ToolCallId; name: string; arguments: string; signature?: string }
export type ContentBlock = TextBlock | ToolCallBlock | { type: 'reasoning'; text: string; signature?: string; redacted?: boolean } |
  { type: 'image'; attachment: ImageAttachmentRef } | { type: 'file'; attachment: FileAttachmentRef };
export interface ContextFormed { form: 'snapshot'; sections: { name: string; text: string }[] }
export interface MessageSourceMap {
  user: { kind: 'user' };
  'compact-checkpoint': { kind: 'compact-checkpoint'; compactionId: string };
  'runtime-context': { kind: 'runtime-context' } & ContextFormed;
}
export interface UserMessage { role: 'user'; id: string; source: MessageSourceMap[keyof MessageSourceMap]; content: ContentBlock[] }
export interface SystemMessage { role: 'system'; id?: string; source: { kind: 'system'; sections?: { name: string; contentIndex: number }[] }; content: ContentBlock[] }
export interface AssistantMessage { role: 'assistant'; id: string; source: { kind: 'assistant'; provider: string; model: string }; content: ContentBlock[] }
export interface ToolResultMessage { role: 'tool'; source: { kind: 'tool'; callId: ToolCallId; name: string }; toolCallId: ToolCallId;
  name: string; content: ContentBlock[]; isError: boolean }
export type Message = UserMessage | SystemMessage | AssistantMessage | ToolResultMessage;
type Request<M extends Message> = Omit<M, 'id' | 'source'> & { id?: string; source?: M['source'] };
export type RequestMessage = Request<UserMessage> | Request<SystemMessage> | Request<AssistantMessage> | Request<ToolResultMessage>;
type Content = string | ContentBlock[];
type Input<M extends Message> = { id?: string; source?: M['source']; content: Content };
export function createUserMessage(input: Input<UserMessage> | Content, options?: Omit<Input<UserMessage>, 'content'>): UserMessage;
export function createSystemMessage(input: Input<SystemMessage> | Content, options?: Omit<Input<SystemMessage>, 'content'>): SystemMessage;
export function createAssistantMessage(input: Content, options: { provider: string; model: string; id?: string }): AssistantMessage;
export function createAssistantMessage(input: Input<AssistantMessage> & { source: AssistantMessage['source'] }): AssistantMessage;

export interface GenerateOptions {
  provider: string; model: string; reasoningEffort?: ReasoningEffortId; system?: string; maxTokens?: number;
  messages: readonly RequestMessage[]; tools?: readonly ToolSchema[]; toolHistory?: ToolHistory;
  purpose?: string; signal?: AbortSignal; sessionId?: string;
}
export interface Usage { inputTokens: number; outputTokens: number; totalTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number }
export interface LlmFailure { code: string; message: string; status?: number }
export class LlmError extends Error {
  constructor(message: string, code: string, details?: Partial<LlmFailure>);
  readonly code: string; readonly failure: LlmFailure;
  static fromFailure(failure: LlmFailure): LlmError;
}
export type FinishReason = { kind: 'stop' | 'tool-calls' | 'max-tokens' | 'blocked' } | { kind: 'error' | 'aborted'; failure: LlmFailure };
export type StreamChunk =
  | { type: 'block-start'; index: number; blockType: ContentBlock['type'] }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: ToolCallId; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: ContentBlock }
  | { type: 'usage'; usage: Usage }
  | { type: 'finish'; reason: FinishReason };
export type StreamRecord = { type: 'chunk'; time: number; chunk: StreamChunk } |
  { type: 'text-chunks'; index: number; time0: number; dt: number[]; texts: string[] };
export function chunkHasVisibleText(chunk: StreamChunk): boolean;
export function runFirstVisibleTime(run: Extract<StreamRecord, { type: 'text-chunks' }>): number | undefined;
export function isAgentLoopRequest(options: GenerateOptions): boolean;
export class BlockAssembler {
  readonly usage?: Usage; readonly finish?: FinishReason;
  push(chunk: StreamChunk): void; blocks(): ContentBlock[];
}

export function credentialRef(ref: string): string;
export function isCredentialRefName(ref: unknown): ref is string;
export function normalizeApiKey(input: unknown): { ok: true; value: string } | { ok: false };
export function credentialRefConfigured(ctx: { credentials: Credentials }, ref: string): Promise<boolean>;
export interface Credentials {
  describe(ref: string): Promise<{ configured: boolean; writable: boolean }>;
  resolve(ref: string): Promise<{ value: string } | undefined>;
  set(ref: string, key: string): Promise<void>;
}
export interface SettingsDescriptor { ns: string; revision: number; value: { providers: Record<string, unknown> } }
export interface ModelInfo { id: string; name?: string; context?: { contextWindow: number }; inputModalities?: string[];
  reasoning?: { efforts: LlmReasoningEffortInfo[] } }
export interface ModelProjection {
  catalog: { models: { provider: string; model: string; name?: string; contextWindow?: number; inputModalities?: string[];
    efforts?: LlmReasoningEffortInfo[]; defaultEffort?: string | null }[] };
  providers: Record<string, { profile?: Record<string, unknown>; credentialRef?: string; apiKey?: string }>;
}
export interface ModelAdapter {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
  listModels?(provider: string): { id: string }[] | Promise<{ id: string }[]>;
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): ModelInfo | Promise<ModelInfo>;
}
export interface ModelOptions { home?: string; attachments?: AttachmentStore; emit?: (name: string, ref?: string) => void;
  env?: NodeJS.ProcessEnv; codexAuthPath?: string; fetch?: typeof globalThis.fetch }
export function createModels(options?: ModelOptions): {
  llm: {
    registerAdapter(ids: string[], adapter: ModelAdapter): () => void;
    applyProjection(projection: ModelProjection): void;
    listProviders(): { id: string; name: string }[];
    listConfigurableProviders(): { provider: string; displayName: string; declared: boolean; settingsNs: string;
      settingsPath: string[]; defaultBaseURL?: string; nativeAuth: { env: string[] } }[];
    listModels(provider: string): Promise<{ id: string }[]>;
    resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<ModelInfo>;
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
  };
  credentials: Credentials;
  settings: { readonly writable: boolean; describe(options?: { redactSecrets: boolean }): SettingsDescriptor[];
    mutate(ns: string, operations: { op: 'set'; path: string[]; value: unknown }[], revision: number): Promise<void> };
  openAICodex: { authStatus(): Promise<{ authenticated: boolean; expiresAt?: Date }>;
    credential(): Promise<{ access: string; accountId: string; expires: number }> };
};
