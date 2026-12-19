import { createMailDocumentParser } from './mail-read.mjs';
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createConnector } from './connector.mjs';
import { ConnectorError, ProviderError, createGraphClient } from './graph.mjs';
import { openStore } from './store.mjs';
import { createGoogleClient } from './google.mjs';
import { draftId, draftJsonLimit } from './draft-fields.mjs';

function authorized(value, token) {
  const input = Buffer.from(value ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  return input.length === expected.length && timingSafeEqual(input, expected);
}

async function readJson(req, maximum = 65_536) {
  let length = 0;
  const chunks = [];
  for await (const buffer of req) {
    length += buffer.length;
    if (length > maximum) throw new ConnectorError(413, 'Connector request is too large');
    chunks.push(buffer);
  }
  let data;
  try { data = length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
  catch { throw new ConnectorError(400, 'Invalid connector request JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ConnectorError(400, 'Invalid connector request body');
  return data;
}

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

export function createConnectorServer({ connector, token, chatToken, returnUrl = '/#settings/connectors' }) {
  if (!token || token.length < 32) throw new Error('FAIRY_INTEROP_TOKEN must contain at least 32 characters');
  if (chatToken && (chatToken.length < 32 || chatToken === token)) throw new Error('Use a separate private Chat Connector token of at least 32 characters');
  const landing = new URL(returnUrl, 'https://fairy.invalid');
  if (landing.origin !== 'https://fairy.invalid') throw new Error('Connector return path must be a same-origin relative URL');

  return createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');
    try {
      const url = new URL(req.url, 'http://connector.invalid');
      const { pathname } = url;
      const method = req.method;
      if (method === 'GET' && pathname === '/healthz') return json(res, 200, { status: 'ok' });
      const oauth = /^\/api\/connectors\/(?:(outlook|gmail|google-chat)\/(callback|connect)|(google|microsoft)\/(connect))$/.exec(pathname);
      const [, service, serviceEndpoint, group, groupEndpoint] = oauth ?? [];
      const provider = service ?? group;
      const endpoint = serviceEndpoint ?? groupEndpoint;
      if (method === 'GET' && endpoint === 'callback') {
        const target = new URL(landing);
        target.hash = '#connectors/' + (provider === 'outlook' ? 'microsoft' : 'google');
        try {
          const parameters = Object.fromEntries(url.searchParams);
          const account = provider === 'outlook' ? await connector.finishConnect(parameters)
            : await connector.googleAccounts.finishConnect(provider, parameters);
          if (account.reauthorized) target.hash = '#connectors/' + provider + '/' + account.id;
          else if (provider !== 'outlook') target.hash += '/' + account.id;
        } catch (error) {
          const kind = error instanceof ProviderError ? provider : error instanceof ConnectorError ? 'connector' : 'unexpected';
          const code = error instanceof ProviderError && /^[A-Za-z0-9_.-]{1,80}$/.test(error.code) ? error.code : undefined;
          const reason = error instanceof ConnectorError ? error.message : undefined;
          console.warn('Connector authorization callback failed', { kind, status: error?.status, code, reason, networkCode: error?.cause?.code });
          target.searchParams.set('connector', 'error');
        }
        res.writeHead(303, { location: `${target.pathname}${target.search}${target.hash}` });
        res.end();
        return;
      }
      if (pathname.startsWith('/internal/chat/v1/')) {
        if (!chatToken || !authorized(req.headers.authorization, chatToken)) return json(res, 401, { error: 'Chat connector authorization required' });
        if (method === 'GET' && pathname === '/internal/chat/v1/sources') return json(res, 200, { sources: connector.sources('chat') });
        if (method === 'POST' && pathname === '/internal/chat/v1/actions') {
          return json(res, 200, { result: await connector.runAction(await readJson(req, 1024 * 1024), 'chat') });
        }
        return json(res, 404, { error: 'Chat connector route not found' });
      }
      if (!authorized(req.headers.authorization, token)) return json(res, 401, { error: 'Connector authorization required' });
      const draftRoute = /^\/api\/connectors\/accounts\/([a-f0-9-]{36})\/drafts\/([\w-]{1,1366})(\/send)?$/.exec(pathname);
      if (draftRoute) {
        const [, id, key, send] = draftRoute;
        const action = send && method === 'POST' ? 'send' : !send && method === 'GET' ? 'get' : !send && method === 'PATCH' ? 'patch' : undefined;
        if (!action) return json(res, 405, { error: 'Unsupported draft operation' });
        try {
          const fields = action === 'get' ? {} : await readJson(req, action === 'patch' ? draftJsonLimit : 65_536);
          return json(res, 200, await connector.ownerDraft(id, draftId(key), action, fields));
        } catch (error) {
          if (error instanceof ProviderError && error.status === 404) return json(res, 404, { error: 'This draft is no longer available in the mailbox' });
          if (error instanceof ProviderError && error.status === 412) return json(res, 409, { error: 'The draft changed in the mailbox' });
          // A provider that refused the message did not send it: say so, unlike a timeout whose outcome is unknown.
          if (action === 'send' && error instanceof ProviderError && error.status < 500 && error.status !== 408 && error.status !== 429) {
            return json(res, 422, { error: 'The mailbox rejected this send', rejected: true });
          }
          throw error;
        }
      }
      if (method === 'GET' && pathname === '/api/connectors/accounts') return json(res, 200, { accounts: connector.listAccounts() });
      if (method === 'POST' && endpoint === 'connect') {
        const { accountId, calendarWrite, mailWrite, anchorId, consumer } = await readJson(req);
        const url = provider === 'outlook' || provider === 'microsoft' ? connector.startConnect(accountId, calendarWrite, consumer)
          : connector.googleAccounts.startConnect(provider, accountId, mailWrite, anchorId, consumer);
        return json(res, 200, { url });
      }
      const accountId = /^\/api\/connectors\/accounts\/([a-f0-9-]{36})$/.exec(pathname)?.[1];
      if (accountId && method === 'PATCH') return json(res, 200, { account: connector.patchAccount(accountId, await readJson(req)) });
      if (accountId && method === 'DELETE') {
        connector.disconnect(accountId);
        res.writeHead(204).end();
        return;
      }
      if (method === 'GET' && pathname === '/internal/v1/sources') return json(res, 200, { sources: connector.sources() });
      if (method === 'GET' && pathname === '/internal/v1/events/head') return json(res, 200, { cursor: connector.head() });
      if (method === 'GET' && pathname === '/internal/v1/events') {
        const after = Number(url.searchParams.get('after') ?? 0);
        const wait = url.searchParams.get('wait') ?? '0';
        if (!/^\d{1,2}$/.test(wait) || Number(wait) > 25) throw new ConnectorError(400, 'Invalid event wait');
        if (!Number(wait)) return json(res, 200, connector.eventsAfter(after));
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once('close', cancel);
        try {
          const page = await connector.waitForEvents(after, Number(wait), controller.signal);
          if (!res.destroyed) json(res, 200, page);
        } finally {
          res.off('close', cancel);
        }
        return;
      }
      if (method === 'POST' && pathname === '/internal/v1/actions') return json(res, 200, { result: await connector.runAction(await readJson(req, 1024 * 1024)) });
      return json(res, 404, { error: 'Connector route not found' });
    } catch (error) {
      if (error instanceof ConnectorError) return json(res, error.status, { error: error.message });
      if (error instanceof ProviderError) {
        if (error.retryMs) res.setHeader('retry-after', String(Math.ceil(error.retryMs / 1000)));
        return json(res, error.status === 429 ? 429 : 502, { error: error.message });
      }
      return json(res, 500, { error: 'Connector request failed' });
    }
  });
}

function start() {
  process.umask(0o077);
  const env = process.env;
  const store = openStore(env.CONNECTOR_DB_PATH ?? './data/connector.sqlite', env.CONNECTOR_ENCRYPTION_KEY ?? '');
  const graph = createGraphClient({ clientId: env.OUTLOOK_CLIENT_ID, clientSecret: env.OUTLOOK_CLIENT_SECRET,
    redirectUri: env.OUTLOOK_REDIRECT_URI, tenant: env.OUTLOOK_TENANT });
  const google = createGoogleClient({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUris: { gmail: env.GMAIL_REDIRECT_URI, 'google-chat': env.GOOGLE_CHAT_REDIRECT_URI } });
  const connector = createConnector({ store, graph, google, parseAttachment: createMailDocumentParser(process.env.CONNECTOR_DOCUMENT_SOCKET) });
  const server = createConnectorServer({ connector, token: env.FAIRY_INTEROP_TOKEN, chatToken: env.FAIRY_CHAT_CONNECTOR_TOKEN, returnUrl: env.OUTLOOK_RETURN_URL });
  const host = env.CONNECTOR_HOST ?? '127.0.0.1';
  const port = Number(env.CONNECTOR_PORT ?? 8789);
  server.listen(port, host, () => {
    console.log(`Fairy Connector listening on ${host}:${port}`);
    connector.startPolling();
  });
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    const drained = connector.stop();
    server.close(() => void drained.then(() => store.db.close()));
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) start();
