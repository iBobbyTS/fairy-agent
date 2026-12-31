export type SearchProvider = 'codex' | 'deepseek';
export interface SearchPolicy {
  order: SearchProvider[];
  providers: Record<SearchProvider, { available: boolean; unavailableUntil: number | null }>;
  cooldownMs: 3600000;
}
export interface SearchProviderOptions {
  url?: string; token?: string; request?: typeof fetch; now?: () => number;
}
export const searchTools: Record<SearchProvider, string[]>;
export function parseSearchPolicy(value: unknown): SearchPolicy | undefined;
export function selectSearch(policy: SearchPolicy, marks: Partial<Record<SearchProvider, number>>, now: number): SearchProvider | undefined;
export function createSearchProviders(home: string | undefined, product: 'chat' | 'ambient', options?: SearchProviderOptions): {
  retry(): Promise<unknown>;
  close(): void;
  start(): () => void;
  select(policy: SearchPolicy): SearchProvider | undefined;
  failed(id: SearchProvider, policy: SearchPolicy): SearchProvider | undefined;
};
