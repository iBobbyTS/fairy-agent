import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAssignments } from './assignments.mjs';
import { codexMonitor } from './codex.mjs';
import { modelServer } from './http.mjs';
import { createModelProviders, seedCredentials } from './providers.mjs';
import { projectionWriter } from './projections.mjs';
import { openSearchState } from './search.mjs';

export const name = 'fairy-model-management';
export const inject = ['llm', 'settings', 'credentials', 'openAICodex'];

export async function apply(ctx) {
  await seedCredentials(ctx.credentials, process.env);
  const checkCodex = codexMonitor(ctx.openAICodex);
  const provider = process.env.MODEL_DEFAULT_PROVIDER || 'opencode-go';
  const model = process.env.MODEL_DEFAULT_MODEL ||
    (provider === 'deepseek-official' ? 'deepseek-flash' : 'deepseek-v4.1-flash');
  const providers = createModelProviders(ctx);
  const assignments = openAssignments(join(process.env.DSH_HOME, 'model-assignments.json'), {
    provider, model, memoryModel: process.env.MODEL_DEFAULT_MEMORY_MODEL,
    seedMemoryFromChat: process.env.MODEL_SEED_MEMORY_FROM_CHAT === '1',
    piProfiles: ctx.settings.describe().find(item => item.ns === 'llm-pi-ai')?.value?.providers,
  });
  const searchState = openSearchState(join(process.env.DSH_HOME, 'search-provider-state.json'));
  const publish = projectionWriter({ providers, assignments, directories: {
    chat: process.env.MODEL_CHAT_OUTPUT_DIR || '/projections/chat',
    ambient: process.env.MODEL_AMBIENT_OUTPUT_DIR || '/projections/ambient',
    memory: process.env.MODEL_MEMORY_OUTPUT_DIR || '/projections/memory',
  } });
  const { server, initialize } = modelServer({
    providers, assignments, searchState, publish, checkCodex,
    // In-process account changes wake the monitor immediately. External deployment login writes
    // the file from another process, so the monitor also keeps its one-minute local auth check.
    watchCodex: listener => ctx.openAICodex.watchUsage?.(listener) ?? (() => {}),
    adminToken: process.env.MODEL_ADMIN_TOKEN,
    serviceToken: process.env.MODEL_SERVICE_TOKEN,
    panelPath: process.env.MODEL_PANEL || fileURLToPath(new URL('../web/dist/panel.js', import.meta.url)),
    retryMs: Number(process.env.MODEL_CATALOG_RETRY_MS ?? 30_000),
    reportError: () => console.error('Model management request failed.'),
  });
  const port = Number(process.env.MODEL_PORT ?? 8782);
  const host = process.env.MODEL_BIND || '0.0.0.0';
  ctx.effect(() => {
    initialize().catch(() => console.error('Could not initialize published model configuration.'));
    server.listen(port, host);
    return () => {
      server.close();
      server.closeAllConnections();
    };
  });
}
