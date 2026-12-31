import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { HttpError, id } from './interop.mjs';
import { occurrences } from './schedule.mjs';
import { schedulePath } from '../../chat/packages/runtime/schedule-tools.mjs';

const maxBody = 64 * 1024;
const checksum = value => createHash('sha256').update(value).digest();

async function json(req) {
  if (Number(req.headers['content-length']) > maxBody) throw new HttpError(413, 'Request is too large.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) throw new HttpError(413, 'Request is too large.');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new HttpError(400, 'Expected a JSON object.'); }
}

const method = () => { throw new HttpError(405, 'Method not allowed.'); };
const missing = () => { throw new HttpError(404, 'Not found.'); };

export function createHttpHandler(service, { token, logger = console, now = Date.now }) {
  if (typeof token !== 'string' || token.length < 16) throw new Error('Set FAIRY_INTEROP_TOKEN to a secret of at least 16 characters.');
  const wanted = checksum('Bearer ' + token);
  return async (req, res) => {
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    try {
      const url = new URL(req.url, 'http://ambient.local');
      if (url.pathname === '/healthz' && req.method === 'GET') return res.end(JSON.stringify({ ok: true }));
      if (!timingSafeEqual(wanted, checksum(req.headers.authorization ?? ''))) throw new HttpError(401, 'Authentication required.');
      const parts = url.pathname.split('/').slice(1);
      const key = parts.slice(0, 3).join('/');
      let value;
      if (url.pathname === schedulePath) {
        if (req.headers.origin) throw new HttpError(403, 'Service requests only.');
        if (req.method !== 'POST') method();
        value = service.scheduleManagement.perform(await json(req));
      } else if (key === 'internal/v1/delegations') {
        if (req.method === 'POST' && parts.length === 3) {
          const args = await json(req);
          value = service.delegated(id(args.target?.assistantId, 'Assistant'), args);
          res.statusCode = 202;
        } else if (req.method === 'GET' && parts.length === 4) {
          value = service.receipt(id(parts[3], 'request ID'));
        } else method();
      } else if (key === 'api/ambient/models' && parts.length === 3) {
        if (req.method !== 'GET') method();
        value = service.models();
      } else if (key === 'api/ambient/sources' && parts.length === 3) {
        if (req.method !== 'GET') method();
        value = { sources: await service.sources() };
      } else if (key === 'internal/v1/messages' && ['search', 'excerpt'].includes(parts[3]) && parts.length === 4) {
        // The message history of the Assistants, for a peer such as Chat that searches it for the user.
        if (req.method !== 'POST') method();
        const args = await json(req);
        value = parts[3] === 'search' ? await service.searchMessages(args) : await service.readAmbientExcerpt(args);
      } else if (key === 'api/ambient/sources' && parts[3] === 'conversations' && parts.length === 4) {
        if (req.method !== 'GET') method();
        value = await service.conversations(url.searchParams.get('source'), url.searchParams.get('cursor') ?? undefined, url.searchParams.get('participant') ?? undefined);
      } else if (key === 'api/ambient/schedules' && parts[3] === 'preview' && parts.length === 4) {
        if (req.method !== 'POST') method();
        const { schedule } = await json(req);
        try { value = { occurrences: occurrences(schedule, now(), 5).map(when => new Date(when).toISOString()) }; }
        catch (error) { throw new HttpError(400, error.message); }
      } else if (key === 'api/ambient/schedules') {
        value = await service.scheduleManagement.http(req.method, parts.slice(3).join('/'), () => json(req));
      } else if (key === 'api/ambient/assistants') {
        const [, , , assistantId, action, ruleId, operation] = parts;
        if (parts.length === 3) {
          if (req.method === 'GET') value = { assistants: service.assistants() };
          else if (req.method === 'POST') {
            value = { assistant: service.createAssistant(await json(req)) };
            res.statusCode = 201;
          } else method();
        } else {
          const owner = id(assistantId, 'Assistant');
          if (parts.length === 4) {
            if (req.method === 'GET') value = { assistant: service.assistant(owner) };
            else if (req.method === 'PATCH') value = { assistant: service.editAssistant(owner, await json(req)) };
            else if (req.method === 'DELETE') value = (await service.removeAssistant(owner), { ok: true });
            else method();
          } else if (action === 'messages' && parts.length === 5) {
            if (req.method === 'GET') value = { messages: service.messages(owner) };
            else if (req.method === 'POST') {
              value = { message: await service.enqueueUser(owner, await json(req)) };
              res.statusCode = 202;
            } else method();
          } else if (action === 'delegations' && parts.length === 5) {
            if (req.method !== 'GET') method();
            value = { delegations: service.deliveries(owner) };
          } else if (action === 'rules' && parts.length === 5) {
            if (req.method === 'GET') value = { rules: service.rules(owner) };
            else if (req.method === 'POST') {
              value = { rule: await service.createRule(owner, await json(req)) };
              res.statusCode = 201;
            } else method();
          } else if (action === 'rules' && ruleId) {
            const trigger = id(ruleId, 'trigger');
            if (parts.length === 6) {
              if (req.method === 'PATCH') value = { rule: await service.editRule(owner, trigger, await json(req)) };
              else if (req.method === 'DELETE') value = (service.removeRule(owner, trigger), { ok: true });
              else method();
            } else if (operation === 'run' && parts.length === 7) {
              if (req.method !== 'POST') method();
              value = { run: service.manualRun(owner, trigger) };
              res.statusCode = 202;
            } else if (operation === 'runs' && parts.length === 7) {
              if (req.method !== 'GET') method();
              value = { runs: service.runs(owner, trigger) };
            } else missing();
          } else missing();
        }
      } else missing();
      res.end(JSON.stringify(value));
    } catch (error) {
      res.statusCode = error instanceof HttpError ? error.status : 500;
      if (res.statusCode === 500) logger.warn('Ambient request failed (' + error?.name + ')');
      res.end(JSON.stringify({ error: error instanceof HttpError ? error.message : 'Ambient request failed.' }));
    }
  };
}

export function startHttp(service, options) {
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, createHttpHandler(service, options));
  return server.listen(options.port, options.host);
}
