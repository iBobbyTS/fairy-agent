import type { IncomingMessage } from 'node:http';

export type ScopeInput = { id: string; alias: string; bytes: number };
export type WorkspaceScope = { generation: string | null; state: 'none' | 'active' | 'destroyed'; inputs: ScopeInput[]; files?: string[]; reason?: string };
export type ExecutionOutput = { name: string; bytes: number; sha256: string };
export type DeclaredOutput = ExecutionOutput & { id: string; open: () => Promise<AsyncIterable<Buffer>> };
export type ExecutionResult = {
  generation: string;
  status: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  outputs: ExecutionOutput[];
};
export type RunOptions = {
  scope: string;
  operationId: string;
  command: string;
  timeoutSeconds: number;
  recreate?: boolean;
  expectedGeneration?: string | null;
  inputs: { id: string; alias: string; bytes: number; open: () => Promise<AsyncIterable<Buffer>> }[];
  outputs: string[];
  signal: AbortSignal;
  prepareTimeoutMs?: number;
  leaseRenewMs?: number;
  authorize: (signal: AbortSignal) => Promise<void>;
  // The workspace the broker admitted, once it has.
  onAdmitted?: (generation: string) => Promise<void>;
  // The authorization lease could not be confirmed, so the product stops what it tracks.
  onLeaseLost?: () => Promise<void>;
};
// done() ends the lease once the outputs have been published. Until it is called the lease keeps being renewed.
export type RunOutcome = { result: ExecutionResult; outputs: DeclaredOutput[]; generation: string; done: () => Promise<void> };
export type ExecutorReadiness = { network: 'public-ipv4' | 'offline'; turnWorkspace: boolean };

export class BrokerError extends Error {
  constructor(status: number);
  readonly status: number;
}

export function hash(...parts: string[]): string;
export function isWorkspaceGeneration(value: unknown): value is string;
export function isSafeFilename(name: unknown): name is string;
export function isOutputDigest(value: unknown): value is string;
export function isTransferBytes(value: unknown): value is number;
export function parseScope(value: Record<string, unknown>, isValidId: (id: string) => boolean): WorkspaceScope;
export type BrokerResult = ExecutionResult & Record<string, unknown>;
export function executionFailure(error: unknown, state: { runRequested: boolean; finished: boolean; operationAborted: boolean }): Error;

export type BrokerClient = {
  ready(signal: AbortSignal): Promise<ExecutorReadiness | null>;
  json<T extends Record<string, unknown> = Record<string, unknown>>(method: string, path: string, signal: AbortSignal,
    body?: object | AsyncIterable<Buffer>, bytes?: number, timeout?: number): Promise<T>;
  open(path: string, bytes: number, signal: AbortSignal): Promise<AsyncIterable<Buffer> & IncomingMessage>;
};

export function createBrokerClient(env: NodeJS.ProcessEnv): BrokerClient;
export const scopePath: (scope: string) => string;
export const opPath: (operation: string) => string;
export function deliveryId(operationId: string, outputName: string): string;
export function readScope(client: BrokerClient, scope: string, signal: AbortSignal, isValidId: (id: string) => boolean, filesGeneration?: string): Promise<WorkspaceScope>;
export function collectOutputs(client: BrokerClient, operation: string, outputs: string[], result: ExecutionResult,
  signal: AbortSignal): DeclaredOutput[];
export function runInWorkspace(client: BrokerClient, options: RunOptions): Promise<RunOutcome>;
