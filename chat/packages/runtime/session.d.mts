import type { AssistantMessage, LlmFailure, Message, StreamRecord, SystemMessage, ToolHistory, ToolResultMessage, Usage, UserMessage } from './llm.mjs';

export type SessionId = string;
export type SessionSeq = number;
export type SessionLogOffset = number;
export function SessionId(id: string): SessionId;
export function SessionLogOffset(offset: number): SessionLogOffset;

export type TurnEndReason = { kind: 'completed' | 'blocked' | 'aborted' | 'interrupted' | 'max-tokens' | 'forked' } |
  { kind: 'error'; error: LlmFailure };
export interface RequestHeader {
  turn: string;
  step: string;
  config: { provider: string; model: string; reasoningEffort?: string };
}

// The host augments this map with domain events. Their data stay discriminated by type.
export interface SessionEventMap {
  'session/fork': { boundary: SessionSeq };
  'turn/start': { turn: string };
  'turn/end': { turn: string; reason: TurnEndReason };
  'step/start': RequestHeader;
  'step/end': { turn: string; step: string };
  'user/message': UserMessage;
  'system/message': { message: SystemMessage };
  'assistant/message': { message: AssistantMessage; stream?: StreamRecord[]; turn: string; step: string; interrupted?: boolean; usage?: Usage };
  'assistant/attempt': { turn: string; step: string; stream: StreamRecord[]; usage?: Usage; failure: LlmFailure };
  'tool/call': { turn: string; step: string; callId: string; name: string; arguments: string };
  'tool/result': { turn?: string; step?: string; message: ToolResultMessage; meta?: Record<string, unknown> };
  'compaction/start': { compactionId: string };
  'compaction/end': { compactionId: string; reason?: TurnEndReason };
  'compaction/prune': { compactionId: string };
}

type Replacement = { op: 'replace'; startSeq: SessionSeq; endSeq: SessionSeq };
type AppendOptions = { surfaceOp: { op: 'append' } | Replacement; sourceEventSeqs?: readonly SessionSeq[] };
export type SessionEvent<K extends keyof SessionEventMap = keyof SessionEventMap> = {
  [T in K]: {
    readonly seq: SessionSeq;
    readonly time: number;
    readonly type: T;
    readonly data: SessionEventMap[T];
    readonly surfaceOp?: 'append' | Replacement;
    readonly sourceEventSeqs?: readonly SessionSeq[];
  };
}[K];

interface SessionMeta { cwd?: string; parentSession?: SessionId; isSeeded?: boolean; ephemeral?: boolean }
interface ParentSource { sessionId: SessionId; endSeq: SessionLogOffset }
export interface SessionOptions {
  sessionId?: SessionId;
  meta?: SessionMeta;
  seed?: readonly SessionEvent[];
  inheritedEventCount?: SessionLogOffset;
  parentSource?: ParentSource;
}
export interface SessionHeader extends SessionMeta {
  id: SessionId;
  createdAt: number;
  inheritedEventCount: SessionLogOffset;
  parentSource?: ParentSource;
}

export class Session {
  constructor(header: SessionHeader, seed?: readonly SessionEvent[]);
  readonly id: SessionId;
  readonly header: Readonly<SessionHeader>;
  readonly seq: SessionLogOffset;
  readonly surface: { nodes: readonly SessionSeq[] };
  eventAt(seq: SessionSeq): SessionEvent | undefined;
  snapshotEvents(): readonly SessionEvent[];
  append<K extends keyof SessionEventMap>(type: K, data: SessionEventMap[K], options?: AppendOptions): SessionEvent<K>;
  deriveMessages(): Message[];
  requestHeader(): RequestHeader | undefined;
  toolHistory(): ToolHistory;
}

export interface SessionObservation extends Disposable {
  readonly header: Readonly<SessionHeader>;
  readonly events: readonly SessionEvent[];
  readonly cursor: number;
}
export interface Sessions {
  create(options?: SessionOptions): Session;
  resume(id: SessionId): Session;
  get(id: SessionId): Session | undefined;
  observeSession(id: SessionId, options?: { projectionMode?: 'none'; signal?: AbortSignal }): Promise<SessionObservation>;
  listSessions(signal?: AbortSignal): Promise<{ header: SessionHeader }[]>;
  flush(session: Session): Promise<void>;
  release(session: Session): void;
  close(): void;
}

export function createSessions(home?: string, onEvent?: (session: Session, event: SessionEvent) => void): Sessions;
export function buildForkSeed(events: readonly SessionEvent[], boundary: SessionSeq): SessionEvent[];
