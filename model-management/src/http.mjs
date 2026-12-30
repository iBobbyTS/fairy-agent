import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { assignmentRevision, memoryDefaultEffort, record } from './assignments.mjs';
import { HttpError } from './http-error.mjs';
import { searchSettings } from './search.mjs';

const hash = value => createHash('sha256').update(value).digest();
const MAX_TIMEOUT = 2_147_483_647;
const AUTH_CHECK_MS = 60_000;
const jsonHeaders = {
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
};

function configuredAuth(token, name) {
  if (!token || !/^[\x21-\x7e]{32,512}$/.test(token)) {
    throw new Error(name + ' must contain at least 32 printable non-space characters.');
  }
  const expected = hash('Bearer ' + token);
  return header => typeof header === 'string' && timingSafeEqual(hash(header), expected);
}

async function readBody(req) {
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'Use application/json.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 65536) {
      req.resume();
      throw new HttpError(413, 'Setting request too large.');
    }
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'Use a valid JSON settings object.'); }
  if (!record(value)) throw new HttpError(400, 'Use a valid JSON settings object.');
  return value;
}

export function modelServer({ providers, assignments, searchState, publish, checkCodex,
  watchCodex, adminToken, serviceToken, panelPath, reportError, retryMs = 30_000, maxRetryMs }) {
  const authorize = configuredAuth(adminToken, 'MODEL_ADMIN_TOKEN');
  const authorizeService = serviceToken && configuredAuth(serviceToken, 'MODEL_SERVICE_TOKEN');
  const retryDelay = Number.isFinite(retryMs) && retryMs > 0 ? retryMs : 30_000;
  const retryLimit = Number.isFinite(maxRetryMs) && maxRetryMs >= retryDelay
    ? maxRetryMs : Math.min(300_000, retryDelay * 16);
  let lastMutation = Promise.resolve();
  let published = false;
  // Whether the published files are known to match the saved settings. A write that saved the settings and then
  // could not publish leaves the settings ahead of the files until a publish succeeds.
  let settled = true;
  let retryTimer;
  let retryAttempt = 0;
  let codexTimer;
  let codexRunning = false;
  let codexAgain = false;
  let watchingCodex = false;
  let stopCodexWatch;
  let stopped = false;

  function mutate(change) {
    const next = lastMutation.then(change);
    lastMutation = next.catch(() => {});
    return next;
  }

  /** Publish again on its own after a failure, and re-read the catalogue while a provider stays unavailable, so
   *  the published files recover without another settings write. Retry delays grow up to retryLimit. */
  function retryLater() {
    if (stopped || retryTimer !== undefined) return;
    const delay = Math.min(retryLimit, retryDelay * 2 ** Math.min(retryAttempt, 16));
    retryAttempt++;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      mutate(async () => {
        providers.invalidate();
        await publishConfiguration();
      }).catch(() => {
        reportError();
        retryLater();
      });
    }, delay);
    retryTimer.unref?.();
  }

  function cancelRetry() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryAttempt = 0;
  }

  async function publishConfiguration(snapshot) {
    try {
      snapshot ??= await providers.current();
      const search = searchState.current(assignments.order(), snapshot);
      await publish(snapshot.entries, { ...snapshot, search });
      published = true;
      settled = true;
      // A complete publication needs no later retry; a provider that could not be enumerated
      // still needs one so its models and credentials recover without another settings write.
      if (snapshot.unavailable?.size > 0) retryLater();
      else cancelRetry();
      return search;
    } catch (error) {
      // The settings may have been saved ahead of the files. They are reconciled by the next publish, and until
      // it succeeds the health check and the settings say that the files are not in effect.
      settled = false;
      retryLater();
      throw error;
    }
  }

  function clearCodexTimer() {
    clearTimeout(codexTimer);
    codexTimer = undefined;
  }

  function scheduleCodex(at) {
    clearCodexTimer();
    if (stopped || !Number.isFinite(at)) return;
    const wait = Math.min(MAX_TIMEOUT, Math.max(0, at - Date.now()));
    codexTimer = setTimeout(() => {
      codexTimer = undefined;
      // A deadline farther away than the largest timer was clamped; keep waiting for it.
      if (Date.now() < at) { scheduleCodex(at); return; }
      monitor().catch(reportError);
    }, wait);
    codexTimer.unref?.();
  }

  function wakeCodex() {
    if (stopped) return;
    if (codexRunning) { codexAgain = true; return; }
    clearCodexTimer();
    monitor().catch(reportError);
  }

  async function monitor(initial = false) {
    if (stopped) return;
    if (codexRunning) { codexAgain = true; return; }
    codexRunning = true;
    codexAgain = false;
    let nextCheckAt;
    try {
      const document = await checkCodex();
      if (stopped) return;
      nextCheckAt = checkCodex.nextCheckAt;
      await mutate(async () => {
        if (providers.updateCodex(document) || initial) {
          settled = false;
          await publishConfiguration();
        }
      });
    } finally {
      codexRunning = false;
      if (!stopped) {
        if (codexAgain) {
          codexAgain = false;
          monitor().catch(reportError);
        } else {
          // Custom checkers can still omit the computed deadline; keep a bounded fallback.
          scheduleCodex(Number.isFinite(nextCheckAt) ? nextCheckAt : Date.now() + AUTH_CHECK_MS);
        }
      }
    }
  }

  async function settings() {
    const snapshot = await providers.current();
    const listed = await providers.list();
    const selection = assignments.current(snapshot.entries);
    const search = searchState.current(assignments.order(), snapshot);
    // applied is false while the saved settings are not what the files hold.
    const catalog = snapshot.entries.map(entry => ({
      ...entry, memorySupported: assignments.supportsMemory(entry), memoryDefaultEffort: memoryDefaultEffort(entry),
    }));
    return { catalog, providers: listed, assignments: selection, assignmentRevision: assignmentRevision(selection),
      searchProviders: searchSettings(search), applied: published && settled };
  }

  async function route(req) {
    const { url, method } = req;
    if (url === '/health' && method === 'GET') {
      if (!published) throw new HttpError(503, 'Model configuration is not ready.');
      if (!settled) throw new HttpError(503, 'Saved model settings are not published yet.');
      return { ok: true };
    }
    if (url === '/v1/search-providers/unavailable' && method === 'POST') {
      if (!authorizeService) throw new HttpError(503, 'Search service authentication is not configured.');
      if (!authorizeService(req.headers.authorization)) throw new HttpError(401, 'Search service authentication required.');
      const input = await readBody(req);
      return mutate(async () => {
        if (searchState.mark(input)) settled = false;
        return { search: await publishConfiguration() };
      });
    }
    if (url === '/v1/settings') {
      if (!authorize(req.headers.authorization)) throw new HttpError(403, 'Model administration requires authentication.');
      if (method === 'GET') return settings();
      if (method === 'PATCH') {
        const input = await readBody(req);
        return mutate(async () => {
          const snapshot = await providers.current();
          if (Object.hasOwn(input, 'assignments') &&
              Object.keys(input).every(key => ['assignments', 'assignmentRevision', 'searchProviders'].includes(key))) {
            assignments.update(snapshot.entries, input.assignments, input.searchProviders, input.assignmentRevision);
          } else if (Object.keys(input).length === 1 && record(input.searchProviders) &&
                     Object.keys(input.searchProviders).length === 1) {
            assignments.updateOrder(snapshot, input.searchProviders.order);
          } else if (Object.keys(input).length !== 1 || input.retryPublish !== true) {
            throw new HttpError(400, 'Use model assignments, search order or a publication retry.');
          }
          // GET and health checks do not wait for the mutation queue. Mark successful
          // saves pending before yielding to the writer, not only after a failure.
          if (input.retryPublish !== true) settled = false;
          await publishConfiguration(snapshot);
          return settings();
        });
      }
    }
    throw new HttpError(404, 'Model management route unavailable.');
  }

  const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, async (req, res) => {
    try {
      if (req.url === '/panel.js' && (req.method === 'GET' || req.method === 'HEAD')) {
        if (!authorize(req.headers.authorization)) throw new HttpError(403, 'Model administration requires authentication.');
        const source = await readFile(panelPath).catch(error => {
          if (error.code === 'ENOENT') throw new HttpError(503, 'The model settings panel is unavailable.');
          throw error;
        });
        res.writeHead(200, { ...jsonHeaders, 'Content-Type': 'text/javascript; charset=utf-8',
          'Content-Length': source.byteLength }).end(req.method === 'HEAD' ? undefined : source);
        return;
      }
      const value = await route(req);
      const encoded = JSON.stringify(value);
      res.writeHead(200, jsonHeaders).end(encoded);
    } catch (error) {
      if (!(error instanceof HttpError)) reportError();
      const code = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : 'Model management failed.';
      res.writeHead(code, jsonHeaders).end(JSON.stringify({ error: message }));
    }
  });
  server.on('close', () => {
    stopped = true;
    clearCodexTimer();
    clearTimeout(retryTimer);
    retryTimer = undefined;
    if (typeof stopCodexWatch === 'function') stopCodexWatch();
    stopCodexWatch = undefined;
    watchingCodex = false;
  });
  return {
    server,
    initialize: () => {
      if (checkCodex && typeof watchCodex === 'function' && !watchingCodex) {
        watchingCodex = true;
        stopCodexWatch = watchCodex(wakeCodex);
      }
      return checkCodex ? monitor(true) : mutate(() => publishConfiguration());
    },
  };
}
