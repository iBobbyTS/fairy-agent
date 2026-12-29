import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAssignments } from './assignments.mjs';
import { codexMonitor } from './codex.mjs';
import { modelServer } from './http.mjs';
import { codexAccount, loadApiKeys, privateHome } from './credentials.mjs';
import { createModelProviders, goProfile } from './providers.mjs';
import { projectionWriter } from './projections.mjs';
import { openSearchState } from './search.mjs';

async function start() {
  const home = await privateHome();
  const account = codexAccount(home);
  const providers = createModelProviders(await loadApiKeys(home, process.env));
  const provider = process.env.MODEL_DEFAULT_PROVIDER || 'opencode-go';
  const model = process.env.MODEL_DEFAULT_MODEL ||
    (provider === 'deepseek-official' ? 'deepseek-flash' : 'deepseek-v4.1-flash');
  const assignments = openAssignments(join(home, 'model-assignments.json'), {
    provider, model, memoryModel: process.env.MODEL_DEFAULT_MEMORY_MODEL,
    piProfiles: { 'opencode-go': goProfile },
    seedMemoryFromChat: process.env.MODEL_SEED_MEMORY_FROM_CHAT === '1',
  });
  const searchState = openSearchState(join(home, 'search-provider-state.json'));
  const publish = projectionWriter({ providers, assignments, directories: {
    chat: process.env.MODEL_CHAT_OUTPUT_DIR || '/projections/chat',
    ambient: process.env.MODEL_AMBIENT_OUTPUT_DIR || '/projections/ambient',
    memory: process.env.MODEL_MEMORY_OUTPUT_DIR || '/projections/memory',
  } });
  const { server, initialize } = modelServer({
    providers, assignments, searchState, publish, checkCodex: codexMonitor(account),
    watchCodex: account.watch,
    adminToken: process.env.MODEL_ADMIN_TOKEN,
    serviceToken: process.env.MODEL_SERVICE_TOKEN,
    panelPath: process.env.MODEL_PANEL || fileURLToPath(new URL('../web/dist/panel.js', import.meta.url)),
    retryMs: Number(process.env.MODEL_CATALOG_RETRY_MS ?? 30_000),
    reportError: () => console.error('Model management request failed.'),
  });
  const port = Number(process.env.MODEL_PORT ?? 8782);
  const host = process.env.MODEL_BIND || '0.0.0.0';
  server.listen(port, host, () => {
    initialize().catch(() => console.error('Could not initialize published model configuration.'));
  });
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

start().catch(() => {
  console.error('Model management startup failed. Check FAIRY_HOME, credentials, assignments and service tokens.');
  process.exitCode = 1;
});
