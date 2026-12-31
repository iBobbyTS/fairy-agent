import type { IncomingMessage, ServerResponse } from 'node:http';

type Cleanup = () => void | Promise<void>;
type SessionId = string;

export interface Session {
  id: SessionId;
  header?: { cwd?: string; origin?: string; delegationDepth?: number };
  firstLiveSeq?: number;
}

export interface TurnEndReason {
  kind?: string;
  reason?: { kind?: string };
}

export interface SessionEvent {
  type: string;
  seq: number;
  surfaceOp?: unknown;
  sourceEventSeqs?: readonly number[];
  data?: {
    id?: string; source?: { kind?: string }; turn?: number; reason?: TurnEndReason;
    interrupted?: boolean;
    message?: { role?: string; source?: { kind?: string }; content?: { type: string; text?: string }[] };
    stream?: { chunk?: { type?: string; reason?: { kind?: string } } }[];
  };
}

interface InteractionRequest {
  agent?: { session?: Session };
  questions?: { intent?: { kind?: string } }[];
  signal?: AbortSignal;
}

interface WebServer {
  port: number;
  register?(route: {
    kind: 'exact';
    path: string;
    handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  }): Cleanup;
}

interface EffectContext {
  inject?(names: string[], setup: (context: any) => void): void;
  effect(setup: () => Cleanup | undefined, label: string): void;
}

export interface NotificationContext extends EffectContext {
  webServer?: WebServer;
  sessions: { get(id: SessionId): Session | undefined };
  agents: { get(id: SessionId): { status?: string; inbox?: {
    nextTurn?: InboxItem[];
    nextStep?: InboxItem[];
  } } | undefined };
  get?(name: 'sessionTitle'): { get?(session: Session): { title?: string } | undefined } | undefined;
  on(name: 'session/event', callback: (session: Session, event: SessionEvent) => void): void;
  on(name: 'api-session/error', callback: (id: SessionId) => void): void;
  on(
    name: 'approval/request' | 'user-questions/request',
    callback: (request: InteractionRequest, next: () => Promise<unknown>) => Promise<unknown>,
    options: { prepend: boolean },
  ): void;
}

interface InboxItem {
  source?: { kind?: string };
}

export interface RegistryContext extends NotificationContext {
  webServer: WebServer;
  connection: { authenticatedUrl?(origin: string): string };
  emit(subject: WebServer, event: 'webserver/entry-url', origin: string,
    entries: {label: string; url: string; open: boolean}[]): void;
}
