import type {WorkerEnv} from './types.ts';

interface Upstream {
  prefix: string;
  module?: string;
  base?: URL;
  binding?: Fetcher;
  token?: string;
}

export interface PortalUpstreams {
  chat: Upstream;
  memory: Upstream;
  ambient: Upstream;
  connector: Upstream;
}

const definitions = {
  chat: {prefix: '/api/chat', module: '/__portal/chat.js'},
  memory: {prefix: '/api/shared/memory'},
  ambient: {prefix: '/api/ambient'},
  connector: {prefix: '/api/connectors'},
};
const connectorCallback = /^\/api\/connectors\/(outlook|gmail|google-chat)\/callback$/;
const legacyApiPrefixes = ['/api/devices', '/api/notifications', '/api/port-forward', '/api/platform/models'];
const privateMemoryPath = /^\/v1\/(?:memories|retrieve)(?:\/|$)/i;
const safePath = /^(?:\/[A-Za-z0-9._~-]+)*\/?$/;
const chatMethods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
const requestHeaders = ['accept', 'content-type', 'last-event-id', 'range', 'if-range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since'];
export const nasRequestHeaders = [...requestHeaders, 'idempotency-key', 'x-chat-part-sha256'];
const responseHeaders = ['content-type', 'content-language', 'content-disposition', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'retry-after', 'allow'];

function inNamespace(path: string, prefix: string) {
  return path === prefix || path.startsWith(prefix + '/');
}

export function isLegacyApiPath(path: string) {
  return legacyApiPrefixes.some(prefix => inNamespace(path, prefix));
}

function overlaps(one: string, two: string) {
  return inNamespace(one, two) || inNamespace(two, one);
}

function upstreamBase(value: string | undefined, portalOrigin: string) {
  if (!value) return;
  let base;
  try { base = new URL(value); } catch { return; }
  if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)
    || base.origin === portalOrigin || base.username || base.password || base.search || base.hash
    || !safePath.test(base.pathname) || privateMemoryPath.test(base.pathname)) return;
  return base;
}

export function isLocalPortalOrigin(env: WorkerEnv, url: URL, hasDeviceProxy: boolean) {
  // The local business origin never serves same-origin device or Port Forward content.
  return env.PORTAL_LOCAL_PREVIEW === 'true' && env.APP_HOST === '127.0.0.1'
    && url.protocol === 'http:' && !hasDeviceProxy
    && (url.hostname === env.APP_HOST || url.origin === env.PORTAL_LOCAL_LAN_ORIGIN);
}

export function createPortalUpstreams(env: WorkerEnv, url: URL, hasDeviceProxy: boolean): PortalUpstreams {
  const local = isLocalPortalOrigin(env, url, hasDeviceProxy);
  const production = url.protocol === 'https:' && url.hostname === env.APP_HOST;
  const nas = production ? env.NAS_CHAT : undefined;
  const chatPrefix = local && env.PORTAL_CHAT_API_PREFIX || definitions.chat.prefix;
  const memoryPrefix = local && env.PORTAL_MEMORY_API_PREFIX || definitions.memory.prefix;
  const valid = !overlaps(chatPrefix, memoryPrefix) && [chatPrefix, memoryPrefix].every(prefix =>
    /^\/api(?:\/[a-z0-9-]+)+$/.test(prefix) &&
      ![...legacyApiPrefixes, definitions.ambient.prefix, definitions.connector.prefix].some(legacy => overlaps(prefix, legacy)));
  return {
    chat: {
      ...definitions.chat,
      prefix: valid ? chatPrefix : definitions.chat.prefix,
      base: nas ? new URL('http://127.0.0.1:8781/api/chat')
        : local && valid ? upstreamBase(env.PORTAL_CHAT_UPSTREAM_BASE, url.origin) : undefined,
      binding: nas,
    },
    memory: {
      ...definitions.memory,
      prefix: valid ? memoryPrefix : definitions.memory.prefix,
      base: local && valid ? upstreamBase(env.PORTAL_MEMORY_UPSTREAM_BASE, url.origin) : undefined,
    },
    ambient: {
      ...definitions.ambient,
      base: production && env.NAS_AMBIENT ? new URL('http://127.0.0.1:8784/api/ambient')
        : local ? upstreamBase(env.PORTAL_AMBIENT_UPSTREAM_BASE, url.origin) : undefined,
      binding: production ? env.NAS_AMBIENT : undefined,
      token: env.FAIRY_INTEROP_TOKEN,
    },
    connector: {
      ...definitions.connector,
      base: production && env.NAS_CONNECTOR ? new URL('http://127.0.0.1:8789/api/connectors')
        : local ? upstreamBase(env.PORTAL_CONNECTOR_UPSTREAM_BASE, url.origin) : undefined,
      binding: production ? env.NAS_CONNECTOR : undefined,
      token: env.FAIRY_INTEROP_TOKEN,
    },
  };
}

function jsonError(status: number, code: string, headers?: Record<string, string>) {
  return Response.json({error: code}, {status, headers: {'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers}});
}

function memoryMethods(path: string) {
  if (path === '/memories') return ['GET'];
  if (/^\/memories\/[A-Za-z0-9_-]+\/disable$/.test(path)) return ['POST'];
  if (/^\/memories\/[A-Za-z0-9_-]+$/.test(path)) return ['DELETE'];
  return [];
}

function ambientMethods(path: string) {
  if (path === '/models' || path === '/sources' || path === '/sources/conversations') return ['GET'];
  if (path === '/schedules/preview') return ['POST'];
  if (path === '/assistants') return ['GET', 'POST'];
  if (/^\/assistants\/[\w-]+$/.test(path)) return ['GET', 'PATCH', 'DELETE'];
  if (/^\/assistants\/[\w-]+\/delegations$/.test(path)) return ['GET'];
  if (/^\/assistants\/[\w-]+\/(?:messages|rules)$/.test(path)) return ['GET', 'POST'];
  if (/^\/assistants\/[\w-]+\/rules\/[\w-]+$/.test(path)) return ['PATCH', 'DELETE'];
  if (/^\/assistants\/[\w-]+\/rules\/[\w-]+\/run$/.test(path)) return ['POST'];
  if (/^\/assistants\/[\w-]+\/rules\/[\w-]+\/runs$/.test(path)) return ['GET'];
  return [];
}

function connectorMethods(path: string) {
  if (path === '/accounts' || /^\/(?:outlook|gmail|google-chat)\/callback$/.test(path)) return ['GET'];
  if (/^\/(?:microsoft|google|outlook|gmail|google-chat)\/connect$/.test(path)) return ['POST'];
  if (/^\/accounts\/[\w-]+$/.test(path)) return ['PATCH', 'DELETE'];
  if (/^\/accounts\/[a-f0-9-]{36}\/drafts\/[\w-]{1,1366}$/.test(path)) return ['GET', 'PATCH'];
  if (/^\/accounts\/[a-f0-9-]{36}\/drafts\/[\w-]{1,1366}\/send$/.test(path)) return ['POST'];
  return [];
}

export function isConnectorCallbackNavigation(request: Request, url: URL) {
  return request.method === 'GET' && connectorCallback.test(url.pathname)
    && !request.headers.has('origin') && request.headers.get('sec-fetch-mode') === 'navigate'
    && request.headers.get('sec-fetch-dest') === 'document';
}

function connectorRedirect(location: string, target: URL, provider: string) {
  const result = redirectLocation(location, target, '', '');
  if (!result) return;
  if (provider === 'outlook' && /^\/(?:\?connector=(?:connected|error))?#settings\/connectors$/.test(result)) {
    return result.replace('#settings/connectors', '#connectors/outlook');
  }
  const group = provider === 'outlook' ? 'microsoft' : 'google';
  const allowed = new RegExp('^/(?:[?]connector=(?:connected|error))?#connectors/(?:' + provider + '|' + group + ')' +
    '(?:/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$');
  if (allowed.test(result)) return result;
}

function selectHeaders(source: Headers, allowed: string[]) {
  const selected = new Headers();
  for (const name of allowed) {
    const value = source.get(name);
    if (value !== null) selected.set(name, value);
  }
  return selected;
}

function redirectLocation(location: string, target: URL, prefix: string, basePath: string) {
  let redirect;
  try { redirect = new URL(location, target); } catch { return; }
  if (redirect.origin !== target.origin || redirect.username || redirect.password
    || (basePath && !inNamespace(redirect.pathname, basePath)) || privateMemoryPath.test(redirect.pathname)) return;
  return prefix + redirect.pathname.slice(basePath.length) + redirect.search + redirect.hash;
}

export async function portalApi(request: Request, url: URL, upstreams: PortalUpstreams) {
  const entry = Object.entries(upstreams).find(([, service]) => inNamespace(url.pathname, service.prefix));
  if (!entry) return;
  const [name, {prefix, base, binding, token}] = entry;
  const interop = name === 'ambient' || name === 'connector';
  const path = url.pathname.slice(prefix.length);
  const allowed = name === 'memory' ? memoryMethods(path) : name === 'ambient' ? ambientMethods(path)
    : name === 'connector' ? connectorMethods(path) : chatMethods;
  if (!allowed.length || !safePath.test(path)) return jsonError(404, 'not_found');
  if (!allowed.includes(request.method)) return jsonError(405, 'method_not_allowed', {allow: allowed.join(', ')});
  if (!base || (interop && !token)) return jsonError(503, 'not_configured');

  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  const readOnly = request.method === 'GET' || request.method === 'HEAD';
  const callback = name === 'connector' && isConnectorCallbackNavigation(request, url);
  if (!callback && ((site && site !== 'same-origin') || (origin && origin !== url.origin) || (!readOnly && origin !== url.origin))) {
    return jsonError(403, 'origin_rejected');
  }
  const basePath = base.pathname.replace(/\/$/, '');
  const target = new URL(base);
  target.pathname = basePath + path;
  target.search = url.search;
  if (privateMemoryPath.test(target.pathname)) return jsonError(404, 'not_found');

  const headers = selectHeaders(request.headers, requestHeaders);
  if (interop) headers.set('authorization', 'Bearer ' + token);
  // Only the Access-protected Worker can call this NAS binding.
  const assertion = name === 'chat' && binding && request.headers.get('cf-access-jwt-assertion');
  if (assertion) headers.set('cf-access-jwt-assertion', assertion);
  headers.set('accept-encoding', 'identity');
  // Shared validates the management Origin against the Host that fetch supplies.
  if (name === 'memory' && !readOnly) headers.set('origin', target.origin);
  const connection = new AbortController();
  const upload = name === 'chat' && request.method === 'POST' &&
    (path === '/files' || /^\/collections\/[0-9a-f-]+\/sources$/.test(path));
  const uploadPart = name === 'chat' && request.method === 'PUT' &&
    /^\/resources\/uploads\/[a-f0-9-]+\/parts\/\d+$/.test(path);
  if (uploadPart) {
    const digest = request.headers.get('x-chat-part-sha256');
    if (digest) headers.set('x-chat-part-sha256', digest);
  }
  if (name === 'chat' && path === '/resources/uploads' && request.method === 'POST') {
    const key = request.headers.get('idempotency-key');
    if (key) headers.set('idempotency-key', key);
  }
  const aiSearch = name === 'chat' && path === '/ai-search' && request.method === 'POST';
  const length = request.headers.get('content-length');
  if ((upload || uploadPart) && length !== null) headers.set('content-length', length);
  const draftAction = name === 'connector' && /^\/accounts\/[a-f0-9-]{36}\/drafts\//.test(path);
  const timeout = upload || uploadPart ? undefined : setTimeout(() => connection.abort(), aiSearch || draftAction ? 65000 : 10000);
  try {
    // Node-based regressions also use this path with streamed request bodies.
    const options: RequestInit & {duplex: "half"} = {
      method: request.method, headers, body: readOnly ? undefined : request.body,
      duplex: 'half', redirect: 'manual', signal: AbortSignal.any([request.signal, connection.signal]),
    };
    const response = await (binding ? binding.fetch(target, options) : fetch(target, options));
    const out = selectHeaders(response.headers, responseHeaders);
    out.set('cache-control', 'no-store');
    out.set('x-content-type-options', 'nosniff');
    out.set('cross-origin-resource-policy', 'same-origin');
    if (callback) out.set('referrer-policy', 'no-referrer');
    const isMapWorker = name === 'chat' && path === '/openui/map-worker.js' && response.ok
      && out.get('content-type')?.startsWith('text/javascript');
    const isPdfPreview = name === 'chat' &&
      (/^\/(?:files|collections\/[0-9a-f-]+\/sources)\/[0-9a-f-]+$/.test(path) ||
        /^\/resource-revisions\/[0-9a-f-]+\/content$/.test(path)) && url.searchParams.has('preview')
      && response.ok && out.get('content-type') === 'application/pdf';
    out.set('content-security-policy', isMapWorker
      ? "default-src 'none'; connect-src https://tiles.openfreemap.org https://*.tile.openfreemap.org https://server.arcgisonline.com"
      : isPdfPreview ? "default-src 'none'; frame-ancestors 'self'"
      : "default-src 'none'; sandbox");
    const redirect = response.headers.get('location');
    if ([301, 302, 303, 307, 308].includes(response.status) && redirect !== null) {
      const location = callback ? connectorRedirect(redirect, target, connectorCallback.exec(url.pathname)![1]) : redirectLocation(redirect, target, prefix, basePath);
      if (!location) {
        void response.body?.cancel().catch(() => {});
        return jsonError(502, 'upstream_redirect_rejected');
      }
      out.set('location', location);
    }
    return new Response(response.body, {status: response.status, statusText: response.statusText, headers: out});
  } catch {
    return jsonError(502, 'upstream_unavailable');
  } finally {
    // The deadline covers response headers. The stream can stay open for the turn.
    if (timeout !== undefined) clearTimeout(timeout);
  }
}
