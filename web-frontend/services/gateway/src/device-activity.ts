import type {DeviceConfig, WorkerEnv} from './types.ts';
import {isJsonContentType} from './content-type.ts';

const route = /^\/api\/devices\/([a-z0-9-]+)\/activity\/(list|events)$/;

function reply(status: number, body?: ReadableStream) {
  return new Response(body ?? JSON.stringify({error: 'device_activity_unavailable'}), {status, headers: {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
  }});
}

export async function deviceActivity(request: Request, url: URL, env: WorkerEnv, codeOrigin: string | undefined,
    devices: ReadonlyMap<string, DeviceConfig>) {
  const match = route.exec(url.pathname);
  if (!match) return;
  const [, id, action] = match;
  const device = devices.get(id);
  const bridge = device && env[device.binding], key = device && env[device.key];
  if (request.method !== 'GET' || !device || !bridge || !key || !codeOrigin) return reply(404);

  let args: unknown = {_request: {}};
  if (action === 'events') {
    const sessionId = url.searchParams.get('sessionId');
    const before = url.searchParams.get('beforeSeq');
    const beforeSeq = before === null ? undefined : Number(before);
    if (!sessionId || !/^[A-Za-z0-9_-]{1,200}$/.test(sessionId) ||
        (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1))) return reply(400);
    args = {request: {address: {kind: 'session', sessionId}, maxMessages: 1, beforeSeq}};
  }
  const method = 'session/' + action;
  try {
    const response = await bridge.fetch(new URL('/api/' + method, codeOrigin.replace('https:', 'http:')), {
      method: 'POST',
      headers: {
        'x-dsh-bridge-key': key,
        host: new URL(codeOrigin).host,
        origin: codeOrigin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({type: 'client-request', rpcId: 'portal-' + crypto.randomUUID(), method, payload: {args}}),
      redirect: 'manual',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(10000)]),
    });
    if (!response.ok || !isJsonContentType(response.headers.get('content-type'))) {
      void response.body?.cancel().catch(() => {});
      return reply(502);
    }
    return reply(200, response.body ?? undefined);
  } catch {
    return reply(502);
  }
}
