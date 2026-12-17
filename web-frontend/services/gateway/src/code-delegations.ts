import type {DeviceConfig, WorkerEnv} from './types.ts';

const dispatchPath = '/internal/v1/delegations';
const targetsPath = '/internal/v1/code-targets';
const identifier = /^[A-Za-z0-9_-]{1,160}$/;
const states = new Set(['accepted', 'running', 'waiting_input', 'completed', 'failed']);

function json(status: number, body: unknown) {
  return Response.json(body, {status, headers: {'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox"}});
}

async function bearerMatches(header: string | null, token: string | undefined) {
  if (!token || !header || header.length > 1024) return false;
  const bytes = new TextEncoder();
  const [actual, expected] = await Promise.all([header, 'Bearer ' + token].map(value => crypto.subtle.digest('SHA-256', bytes.encode(value))));
  const right = new Uint8Array(expected);
  const difference = new Uint8Array(actual).reduce((value, byte, index) => value | (byte ^ right[index]), 0);
  return difference === 0;
}

async function boundedPayload(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json' || !request.body) throw new Error('invalid payload');
  let size = 0;
  const chunks: Uint8Array[] = [];
  const reader = request.body.getReader();
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 32768) { await reader.cancel(); throw new Error('payload too large'); }
    chunks.push(value);
  }
  const buffer = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { buffer.set(chunk, offset); offset += chunk.length; }
  const decoded = new TextDecoder().decode(buffer);
  return {decoded, payload: JSON.parse(decoded)};
}

export async function codeDelegations(request: Request, url: URL, env: WorkerEnv,
    devices: ReadonlyMap<string, DeviceConfig>) {
  const dispatch = url.pathname === dispatchPath || url.pathname.startsWith(dispatchPath + '/');
  const targets = url.pathname === targetsPath || url.pathname.startsWith(targetsPath + '/');
  if (!dispatch && !targets) return;
  if (request.headers.has('origin') || !(await bearerMatches(request.headers.get('authorization'), env.FAIRY_CODE_TOKEN))) {
    return json(403, {error: 'forbidden'});
  }
  if (targets && request.method === 'GET' && url.pathname === targetsPath) {
    return json(200, {devices: [...devices.values()].filter(device => env[device.binding] && env[device.key])
      .map(({id, label}) => ({id, label}))});
  }
  let deviceId;
  let requestId;
  let body;
  if (dispatch && request.method === 'POST' && url.pathname === dispatchPath) {
    try {
      const {payload, decoded} = await boundedPayload(request);
      if (payload?.target?.module !== 'code' || !['chat', 'ambient'].includes(payload?.source?.module) ||
          typeof payload.requestId !== 'string' || !identifier.test(payload.requestId)) return json(400, {error: 'bad_request'});
      deviceId = payload.target.deviceId;
      requestId = payload.requestId;
      body = decoded;
    } catch { return json(400, {error: 'bad_request'}); }
  } else if (dispatch && request.method === 'GET') {
    requestId = url.pathname.slice(dispatchPath.length + 1);
    if (!identifier.test(requestId)) return json(404, {error: 'not_found'});
    deviceId = url.searchParams.get('deviceId');
  } else if (targets && request.method === 'GET') {
    deviceId = url.pathname.slice(targetsPath.length + 1);
  } else return json(405, {error: 'method_not_allowed'});

  const device = typeof deviceId === 'string' && devices.get(deviceId);
  const bridge = device && env[device.binding];
  const key = device && env[device.key];
  if (!device || !bridge || !key) return json(404, {error: 'device_not_configured'});
  const target = new URL('http://127.0.0.1:39391/bridge/delegations');
  if (requestId && !body) target.searchParams.set('requestId', requestId);
  try {
    const result = await bridge.fetch(target, {method: request.method, body, headers: {
      'x-dsh-bridge-key': key, ...(body && {'content-type': 'application/json'}),
    }, signal: AbortSignal.any([request.signal, AbortSignal.timeout(9000)]), redirect: 'error'});
    if (!result.ok) return json(result.status === 403 ? 503 : result.status, {error: 'device_dispatch_unavailable'});
    const value = await result.json<{requestId?: string; state?: string; sessionId?: string; detail?: string; workspaces?: unknown[]}>();
    if (targets) {
      if (!Array.isArray(value.workspaces)) return json(502, {error: 'invalid_device_receipt'});
      return json(200, {workspaces: value.workspaces});
    }
    if (value.requestId !== requestId || !value.state || !states.has(value.state) || !value.sessionId || !identifier.test(value.sessionId)) {
      return json(502, {error: 'invalid_device_receipt'});
    }
    return json(result.status, {requestId, state: value.state, href: '#code/' + device.id + '/' + value.sessionId,
      ...(typeof value.detail === 'string' && {detail: value.detail.slice(0, 500)})});
  } catch { return json(503, {error: 'device_offline'}); }
}
