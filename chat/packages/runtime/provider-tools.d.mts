import type { FairyRuntime, Agent } from './index.mjs';
import type { ToolDefinition } from './tools.mjs';
import type { createSearchProviders, SearchPolicy } from './search-providers.mjs';

export const providerTools: Set<string>;
export function codexExpiry(ctx: FairyRuntime): Promise<number>;
export type DeliverImage = (name: string, data: Uint8Array, signal: AbortSignal, sessionId: string) => Promise<string>;
export function createProviderScope(ctx: FairyRuntime, cooldowns: ReturnType<typeof createSearchProviders>,
  deliver: DeliverImage, projected: (() => SearchPolicy | undefined) | undefined, options: {
    decorate?(tool: ToolDefinition): ToolDefinition;
    standaloneAvailable?(): boolean | Promise<boolean>;
    destination: string;
    presentationMeta?(args: unknown, id: string): unknown;
  }): {
    active(agent: Agent): object | undefined;
    sample(agent: Agent): Promise<void>;
    refresh(agent: Agent): void;
    include(agentCtx: FairyRuntime): void;
    begin(agent: Agent, options?: { readOnly?: boolean }): Promise<void>;
    clear(agent: Agent): void;
  };
