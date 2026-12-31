import { createSearchProviders } from '../../chat/packages/runtime/search-providers.mjs';
export { parseSearchPolicy, searchTools, selectSearch } from '../../chat/packages/runtime/search-providers.mjs';

export function searchProviders(home, options = {}) {
  return createSearchProviders(home, 'ambient', { ...options, url: options.url ?? process.env.AMBIENT_MODEL_MANAGEMENT_URL });
}
