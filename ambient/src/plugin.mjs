import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createStore } from './store.mjs';
import { createAmbient } from './service.mjs';
import { startHttp } from './http.mjs';
import { createChatInput, createPeers } from './interop.mjs';
import { createDshDriver } from './dsh.mjs';
import { createDreamClient } from './dream.mjs';

export const name = 'fairy-ambient';
export const inject = ['agentLoop', 'agents', 'sessions', 'sessionQuery', 'systemPrompt', 'tools', 'llm', 'attachments'];

export function apply(ctx) {
  const { DSH_HOME: home, FAIRY_INTEROP_TOKEN: token } = process.env;
  if (!home || !token || token.length < 16) throw new Error('Set DSH_HOME and FAIRY_INTEROP_TOKEN for Ambient.');
  const port = Number(process.env.AMBIENT_PORT ?? 8784);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid AMBIENT_PORT.');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const logger = ctx.logger;
  ctx.effect(() => {
    const store = createStore(join(home, 'ambient.sqlite'));
    const driver = createDshDriver(ctx);
    const service = createAmbient({ store, driver, ...createPeers(), attachments: ctx.attachments,
      chatInput: createChatInput(), dream: createDreamClient(), logger });
    const server = startHttp(service, { token, logger, port, host: process.env.AMBIENT_HOST ?? '127.0.0.1' });
    server.on('error', error => {
      logger.error('Ambient HTTP failed to listen: ' + error?.code);
      void service.stop();
      process.exitCode = 1;
    });
    server.once('listening', () => service.start());
    return async () => {
      server.close();
      await service.stop();
      await driver.close();
      store.close();
    };
  });
}
