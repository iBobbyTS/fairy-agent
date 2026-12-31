import type {DeviceConfig, WorkerEnv} from './types.ts';
import {isJsonContentType} from './content-type.ts';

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
  if (!isJsonContentType(request.headers.get('content-type')) || !request.body) throw new Error('invalid payload');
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
  return routeCodeRequest(request, url, env.FAIRY_CODE_TOKEN, () => {
    const configured = new Map<string, CodeEndpoint>();
    for (const {id, label, binding, key} of devices.values()) {
      const bridge = env[binding], secret = env[key];
      if (bridge && secret) configured.set(id, {id, label, bridge, key: secret});
    }
    return configured;
  });
}

interface Choice { id: string; label: string }
interface Workspace extends Choice { sessions?: Choice[] }

// Do not expose provider metadata, paths or any session contents in the catalog.
function choice({id, label}: Choice) {
  if (typeof id !== 'string' || !identifier.test(id) || typeof label !== 'string') throw Error('Invalid Code target');
  return {id, label};
}

interface CodeEndpoint {
  id: string;
  label: string;
  bridge: Pick<Fetcher, 'fetch'>;
  key: string;
}

// Both the Access-protected Worker and the loopback service use the same private protocol.
export async function routeCodeRequest(request: Request, url: URL, token: string | undefined,
    configured: () => ReadonlyMap<string, CodeEndpoint>) {
  const dispatch = url.pathname === dispatchPath || url.pathname.startsWith(dispatchPath + '/');
  const targets = url.pathname === targetsPath || url.pathname.startsWith(targetsPath + '/');
  if (!dispatch && !targets) return;
  if (request.headers.has('origin') || !(await bearerMatches(request.headers.get('authorization'), token))) {
    return json(403, {error: 'forbidden'});
  }
  const devices = configured();
  if (targets && request.method === 'GET' && url.pathname === targetsPath) {
    return json(200, {devices: [...devices.values()].map(({id, label}) => ({id, label}))});
  }
  let deviceId;
  let requestId;
  let expectedSession;
  let body;
  let resume = false;
  if (dispatch && request.method === 'POST' && url.pathname === dispatchPath) {
    try {
      const {payload, decoded} = await boundedPayload(request);
      if (payload?.target?.module !== 'code' || !['chat', 'ambient'].includes(payload?.source?.module) ||
          typeof payload.requestId !== 'string' || !identifier.test(payload.requestId)) return json(400, {error: 'bad_request'});
      resume = payload.replyMode === 'resume' && payload.source.module === 'ambient';
      if (!resume && payload.replyMode !== undefined && !['none', 'status'].includes(payload.replyMode)) {
        return json(400, {error: 'bad_request'});
      }
      deviceId = payload.target.deviceId;
      expectedSession = payload.target.sessionId;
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
  if (!device) return json(404, {error: 'device_not_configured'});
  const {bridge, key} = device;
  const target = new URL('http://127.0.0.1:39391/bridge/delegations');
  if (requestId && !body) target.searchParams.set('requestId', requestId);
  try {
    const result = await bridge.fetch(target, {method: request.method, body, headers: {
      'x-dsh-bridge-key': key, ...(body && {'content-type': 'application/json'}),
    }, signal: AbortSignal.any([request.signal, AbortSignal.timeout(9000)]), redirect: 'error'});
    if (!result.ok) return json(result.status === 403 ? 503 : result.status, {error: 'device_dispatch_unavailable'});
    const value = await result.json<{requestId?: string; state?: string; sessionId?: string; detail?: string;
      replyMode?: string; finalAnswer?: string; workspaces?: Workspace[]}>();
    if (targets) {
      if (!Array.isArray(value.workspaces)) return json(502, {error: 'invalid_device_receipt'});
      return json(200, {workspaces: value.workspaces.map(workspace => ({...choice(workspace),
        ...(Array.isArray(workspace.sessions) && {sessions: workspace.sessions.map(choice)})}))});
    }
    if (value.requestId !== requestId || !value.state || !states.has(value.state) ||
        typeof value.sessionId !== 'string' || !identifier.test(value.sessionId) ||
        (expectedSession !== undefined && value.sessionId !== expectedSession)) {
      return json(502, {error: 'invalid_device_receipt'});
    }
    return json(result.status, {requestId, state: value.state, href: '#code/' + device.id + '/' + value.sessionId,
      ...(value.state === 'completed' && value.replyMode === 'resume' && (!body || resume) &&
        typeof value.finalAnswer === 'string' && {finalAnswer: value.finalAnswer}),
      ...(typeof value.detail === 'string' && {detail: value.detail.slice(0, 500)})});
  } catch { return json(503, {error: 'device_offline'}); }
}
