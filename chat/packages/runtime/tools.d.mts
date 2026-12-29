import type { Agent, JsonValue as Json } from './index.mjs';
import type { ContentBlock, ToolSchema } from './llm.mjs';

export class ToolArgsError extends Error {
  readonly code: 'INVALID_ARGS';
  constructor(issues: string | string[]);
}
export class ToolContextUnavailableError extends Error {
  readonly code: 'TOOL_CONTEXT_UNAVAILABLE';
}
export function isJsonSchemaRecord(value: unknown): value is Record<string, unknown>;

type Field = { type: string; [key: string]: unknown };
type Fields = Record<string, Field>;
type ArgumentsOf<P extends Fields> = {
  -readonly [K in keyof P as P[K] extends { required: true } ? K : never]: ValueOf<P[K]>;
} & {
  -readonly [K in keyof P as P[K] extends { required: true } ? never : K]?: ValueOf<P[K]>;
};
type ValueOf<F> = F extends { enum: readonly (infer E)[] } ? E
  : F extends { type: 'string' } ? string
  : F extends { type: 'number' | 'integer' } ? number
  : F extends { type: 'boolean' } ? boolean
  : F extends { type: 'array'; items: infer Item } ? ValueOf<Item>[]
  : F extends { type: 'object'; properties: infer Props extends Fields } ? ArgumentsOf<Props>
  : F extends { type: 'object' } ? Record<string, Json> : Json;

export interface ToolExecution {
  name: string;
  callId: string;
  agent?: Agent;
  signal: AbortSignal;
  parent?: unknown;
}
interface ToolOutput<Args, Value, Schema> {
  schema: Schema;
  render?(args: Args, value: Value): ContentBlock[];
  presentationMeta?(args: Args, value: Value): unknown;
}
interface Implementation<Args, Value> {
  timeoutMs?: number;
  execute(args: Args, execution: ToolExecution): Value | Promise<Value>;
  isConcurrencySafe?(args: Args): boolean;
  presentationMeta?(args: Args, value: Value): unknown;
}
export interface ToolDefinition<Args = unknown, Value = unknown> extends ToolSchema, Implementation<Args, Value> {
  output?: ToolOutput<Args, Value, Record<string, unknown>>;
}
export function defineTool<const P extends Fields, const S extends Field>(definition:
  Implementation<ArgumentsOf<P>, ValueOf<S>> & {
    name: string;
    description: string;
    parameters: P;
    output?: ToolOutput<ArgumentsOf<P>, ValueOf<S>, S>;
  }): ToolDefinition<ArgumentsOf<P>, ValueOf<S>>;

type Dispose = () => void;
export class AgentToolRegistry {
  register(tool: ToolDefinition): Dispose;
  get(name: string, agent?: Agent): ToolDefinition | undefined;
  set(agent: Agent, names: Iterable<string>): void;
  names(): IterableIterator<string>;
}
export interface Tools {
  bind(agent: Agent): void;
  register(tool: ToolDefinition): Dispose;
  get(name: string, agent?: Agent): ToolDefinition | undefined;
  getAll(agent?: Agent): ToolDefinition[];
  include(registry: AgentToolRegistry): Dispose;
  restrict(options: { allow: Iterable<string> }): Dispose;
  guard(check: (execution: ToolExecution) => string | void | Promise<string | void>): Dispose;
  schemas(agent?: Agent): ToolSchema[];
  execute(call: { id: string; name: string; arguments: unknown }, context?: Partial<ToolExecution>):
    Promise<{ content: ContentBlock[]; value?: unknown; meta?: unknown; isError: boolean }>;
}
export function createTools(parent?: Tools, agent?: Agent): Tools;
