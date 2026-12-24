import type {Device, DeviceSummary} from './types.ts';

export type ConnectionMode = 'auto' | 'direct' | 'cloud';
const modeKey = 'fairy.code.connection';

export function readConnectionMode(): ConnectionMode {
  try {
    const value = localStorage.getItem(modeKey);
    if (value === 'direct' || value === 'cloud') return value;
  } catch {}
  return 'auto';
}

export function saveConnectionMode(mode: ConnectionMode) {
  try { localStorage.setItem(modeKey, mode); } catch {}
}

class ChallengeUnreachable extends Error {}

async function json(response: Response) {
  if (!response.ok) throw Error('HTTP ' + response.status);
  return response.json();
}

function post(data: object): RequestInit {
  return {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(data)};
}

// One in-memory session per target. Never transfer a ticket to a URL from a status response.
function directSession(target: string, origin: string, signal: AbortSignal) {
  const url = new URL(origin);
  const local = url.protocol === 'http:' && url.hostname === '127.0.0.1'
    && location.protocol === 'http:' && location.hostname === url.hostname;
  if (url.origin !== origin || origin === location.origin || (!local && (url.protocol !== 'https:' || url.hostname === location.hostname))) {
    throw Error('Invalid direct origin');
  }
  let expiresAt = 0;
  let pending: Promise<void> | undefined;

  function send(path: string, options: RequestInit = {}, timeout = 10000) {
    return fetch(origin + path, {
      ...options, credentials: 'include', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([signal, options.signal ?? AbortSignal.timeout(timeout)]),
    });
  }

  async function authenticate() {
    let challenge: Response;
    try {
      challenge = await send('/direct/challenge', {}, 2000);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError')) {
        throw new ChallengeUnreachable();
      }
      throw error;
    }
    const {nonce} = await json(challenge);
    if (typeof nonce !== 'string' || !nonce) throw Error('Invalid direct challenge');
    const {ticket} = await json(await fetch('/api/direct/ticket', {
      ...post({target, nonce}), credentials: 'same-origin', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    }));
    if (typeof ticket !== 'string' || !ticket) throw Error('Invalid direct ticket');
    const session = await json(await send('/direct/session', post({ticket})));
    if (!Number.isFinite(session.expiresAt) || session.expiresAt <= Date.now()) throw Error('Invalid direct session');
    expiresAt = session.expiresAt;
  }

  function connect() {
    if (expiresAt > Date.now() + 60_000) return;
    return pending ??= authenticate().finally(() => { pending = undefined; });
  }

  async function request(path: string, options?: RequestInit) {
    const expiry = expiresAt;
    const response = await send(path, options).catch(error => {
      // Never fall back on an API failure. Let the next refresh probe the route again.
      if (expiresAt === expiry) expiresAt = 0;
      throw error;
    });
    if (response.status !== 401) return response;
    if (expiresAt === expiry) expiresAt = 0;
    await connect();
    return send(path, options);
  }
  return {connect, request};
}

// The initial Portal payload owns both origins for the entire lifetime of a policy.
export function createCodeClient(initial: DeviceSummary[], mode: ConnectionMode) {
  const controller = new AbortController();
  const {signal} = controller;
  const sessions = new Map<string, ReturnType<typeof directSession>>();
  function session(id: string, origin: string) {
    let client = sessions.get(id);
    if (!client) {
      client = directSession('code:' + id, origin, signal);
      sessions.set(id, client);
    }
    return client;
  }

  function cloud(path: string, options: RequestInit) {
    signal.throwIfAborted();
    if (mode === 'direct') throw Error('Cloud disabled');
    return fetch(path, {...options, credentials: 'same-origin', signal: AbortSignal.any([signal, options.signal ?? AbortSignal.timeout(10000)])});
  }

  async function status(id: string, pinned?: Device['route']): Promise<Device> {
    const device = initial.find(item => item.id === id)!;
    const {directOrigin} = device;
    const path = '/api/devices/' + id + '/status';
    let route: Device['route'] = mode === 'auto' ? pinned ?? (directOrigin ? 'direct' : 'cloud') : mode;
    const unavailable = (state: string) => ({...device, state, route, ui: null});
    try {
      if (route === 'direct') {
        if (!directOrigin) return unavailable('not_configured');
        try {
          await session(id, directOrigin).connect();
        } catch (error) {
          if (!(error instanceof ChallengeUnreachable) || pinned || mode !== 'auto' || !device.ui) throw error;
          route = 'cloud';
        }
      }
      if (route === 'cloud' && !device.ui) return unavailable('not_configured');
      const ui = route === 'direct' ? directOrigin + '/devices/' + id + '/' : device.ui;
      const response = route === 'direct' ? await sessions.get(id)!.request(path) : await cloud(path, {});
      const value: DeviceSummary = await json(response);
      if (value.id !== id || value.ui !== ui || typeof value.state !== 'string') throw Error('Invalid device status');
      return {...device, route, ui, state: value.state, restartStatus: value.restartStatus ?? null};
    } catch (error) {
      return unavailable(route === 'direct' && !(error instanceof ChallengeUnreachable) ? 'direct_error' : 'connector_offline');
    }
  }

  async function request(device: Device, path: string, options: RequestInit) {
    if (device.route === 'cloud') return cloud(path, options);
    const client = sessions.get(device.id);
    if (!client || device.route !== 'direct') throw Error('No direct connection');
    await client.connect();
    return client.request(path, options);
  }

  return {status, request, cancel: () => controller.abort()};
}
