import { createSearchProviders, type SearchProviderOptions } from '../../../../packages/runtime/search-providers.mjs';
export { parseSearchPolicy, searchTools, selectSearch, type SearchPolicy, type SearchProvider } from '../../../../packages/runtime/search-providers.mjs';

export function searchProviders(home: string, options: SearchProviderOptions = {}) {
  return createSearchProviders(home, 'chat', { ...options, url: options.url ?? process.env.CHAT_MODEL_MANAGEMENT_URL });
}
