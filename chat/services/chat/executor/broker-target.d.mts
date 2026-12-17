import type { RequestOptions } from 'node:https';

export type ExecutorBrokerTarget =
  | { backend: 'container'; socketPath: string }
  | { backend: 'vmm'; origin: URL; tlsOptions: RequestOptions };

export function selectExecutorBackend(env?: NodeJS.ProcessEnv): ExecutorBrokerTarget['backend'];
export function executorBrokerTarget(env?: NodeJS.ProcessEnv): Promise<ExecutorBrokerTarget>;
export function checkExecutorBroker(env?: NodeJS.ProcessEnv): Promise<ExecutorBrokerTarget['backend']>;
