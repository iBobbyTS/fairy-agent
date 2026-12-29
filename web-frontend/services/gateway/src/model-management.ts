import type { WorkerEnv } from './types.ts';
import {isJsonContentType} from './content-type.ts';

const prefix = '/api/platform/models';
const panel = '/__portal/model-settings.js';
const headers = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
};

function error(error: string, status: number) {
  return Response.json({ error }, { status, headers });
}

function localTarget(value: string | undefined, portal: URL) {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
        url.origin !== portal.origin && !url.username && !url.password && url.pathname === '/' &&
        !url.hash && !url.search) return url;
  } catch {
    return;
  }
}

export async function modelManagement(request: Request, portal: URL, env: WorkerEnv, local: boolean) {
  const pathname = portal.pathname;
  const asset = pathname === panel;
  if (!asset && pathname !== prefix && !pathname.startsWith(prefix + '/')) return;

  const method = request.method;
  const allowed = asset ? ['GET', 'HEAD'] : pathname === prefix ? ['GET', 'PATCH'] : undefined;
  if (!allowed || portal.search && !asset) return error('not_found', 404);
  if (!allowed.includes(method)) return error('method_not_allowed', 405);

  const readOnly = method === 'GET' || method === 'HEAD';
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if ((site && site !== 'same-origin' && !(asset && site === 'none')) || (origin && origin !== portal.origin) ||
      (!readOnly && origin !== portal.origin)) return error('origin_rejected', 403);

  if (asset && local && env.PORTAL_ASSETS) {
    const fixture = await env.PORTAL_ASSETS.fetch(new Request(portal, {method}));
    if (fixture.ok) return new Response(fixture.body, {headers: {...headers, 'content-type': 'text/javascript; charset=utf-8'}});
  }
  const binding = portal.protocol === 'https:' && portal.hostname === env.APP_HOST ? env.NAS_MODELS : undefined;
  const target = binding ? new URL('http://model-management:8782') : local ? localTarget(env.PORTAL_MODELS_UPSTREAM_BASE, portal) : undefined;
  if (!target || (binding && !env.MODEL_ADMIN_TOKEN)) return error('not_configured', 503);

  const upstream = new Headers();
  if (env.MODEL_ADMIN_TOKEN) upstream.set('authorization', 'Bearer ' + env.MODEL_ADMIN_TOKEN);
  if (!readOnly) {
    const type = request.headers.get('content-type');
    if (!type || !isJsonContentType(type)) return error('json_required', 415);
    upstream.set('content-type', type);
  }
  target.pathname = asset ? '/panel.js' : '/v1/settings';
  try {
    const options: RequestInit & {duplex: 'half'} = {
      method, headers: upstream, body: readOnly ? undefined : request.body, duplex: 'half', redirect: 'manual',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(12000)]),
    };
    const response = await (binding ? binding.fetch(target, options) : fetch(target, options));
    const type = response.headers.get('content-type') ?? '';
    if (response.status >= 300 && response.status < 400 ||
        (asset ? !response.ok || !type.startsWith('text/javascript') : !isJsonContentType(type))) {
      void response.body?.cancel();
      return error('upstream_unavailable', 502);
    }
    return new Response(response.body, {
      status: response.status, headers: {...headers, 'content-type': type,
        ...(!asset && {'content-security-policy': "default-src 'none'; sandbox"})},
    });
  } catch {
    return error('upstream_unavailable', 502);
  }
}
