import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRuntime } from '../../chat/packages/runtime/index.mjs';
import { createStore } from './store.mjs';
import { createAmbient } from './service.mjs';
import { startHttp } from './http.mjs';
import { createChatInput, createPeers } from './interop.mjs';
import { createAmbientDriver } from './driver.mjs';
import { createDreamClient } from './dream.mjs';

const { FAIRY_HOME: home, FAIRY_INTEROP_TOKEN: token } = process.env;
if (!home || !token || token.length < 16) throw new Error('Set FAIRY_HOME and FAIRY_INTEROP_TOKEN for Ambient.');
const port = Number(process.env.AMBIENT_PORT ?? 8784);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid AMBIENT_PORT.');
mkdirSync(home, { recursive: true, mode: 0o700 });

await using resources = new AsyncDisposableStack();
// A shell launching both services can export both projections. Never use Chat’s subscription here.
const ctx = createRuntime({ home, providerTools: true, env: { ...process.env, CHAT_MODEL_PROJECTION: undefined } });
resources.defer(() => ctx.dispose());
const store = createStore(join(home, 'ambient.sqlite'));
resources.defer(() => store.close());
const driver = createAmbientDriver(ctx);
resources.defer(() => driver.close());
const service = createAmbient({ store, driver, ...createPeers(), attachments: ctx.attachments,
  chatInput: createChatInput(), dream: createDreamClient(), logger: ctx.logger });
resources.defer(() => service.stop());
const server = startHttp(service, { token, logger: ctx.logger, port, host: process.env.AMBIENT_HOST ?? '127.0.0.1' });
resources.defer(() => new Promise(resolve => server.close(resolve)));
await once(server, 'listening');
service.start();
await new Promise((resolve, reject) => {
  process.once('SIGINT', resolve);
  process.once('SIGTERM', resolve);
  server.once('error', reject);
});
