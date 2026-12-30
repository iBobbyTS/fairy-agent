import type {PrivateOrigins, Route} from './types.ts';
export type {PrivateOrigins, Route} from './types.ts';
export type ConnectionMode = 'auto' | Route;

const modeKey = 'fairy.code.connection';

export class InvalidConnectionMode extends Error {}

export function readConnectionMode(): ConnectionMode {
  const value = localStorage.getItem(modeKey);
  if (value === null) return 'auto';
  if (value === 'auto' || value === 'lan' || value === 'vpn' || value === 'cloud') return value;
  throw new InvalidConnectionMode('Select a connection mode');
}

export function saveConnectionMode(mode: ConnectionMode) {
  try {
    localStorage.setItem(modeKey, mode);
    return localStorage.getItem(modeKey) === mode;
  } catch {
    return false;
  }
}

class ChallengeUnreachable extends Error {}

export class RouteFailure extends Error {
  route: Route;
  state: 'connector_offline' | 'direct_error' | 'not_configured';
  constructor(route: Route, cause?: unknown) {
    super('Private connection failed', {cause});
    this.route = route;
    this.state = cause instanceof ChallengeUnreachable ? 'connector_offline' : cause ? 'direct_error' : 'not_configured';
  }
}

export async function json(response: Response) {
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

export function routes(device: PrivateOrigins, mode: ConnectionMode, cloud = true): Route[] {
  if (mode === 'lan' || mode === 'vpn' || mode === 'cloud') return [mode];
  if (mode !== 'auto') throw new InvalidConnectionMode();
  const result: Route[] = [];
  if (device.lanOrigin) result.push('lan');
  if (device.vpnOrigin) result.push('vpn');
  if (cloud) result.push('cloud');
  return result;
}

// The directory is trusted bootstrap data. Never learn an endpoint from a response.
export function connection(target: string, origins: PrivateOrigins, mode: ConnectionMode, signal: AbortSignal, cloud = true) {
  const sessions = new Map<Route, ReturnType<typeof directSession>>();
  const candidates = routes(origins, mode, cloud);
  async function select(pinned?: Route) {
    for (const route of pinned ? [pinned] : candidates) {
      signal.throwIfAborted();
      if (!candidates.includes(route)) throw Error('No connection');
      if (route === 'cloud') return {route, origin: '', session: undefined};
      const origin = origins[`${route}Origin`];
      if (!origin) throw new RouteFailure(route);
      let session = sessions.get(route);
      try {
        if (!session) {
          session = directSession(target + ':' + route, origin, signal);
          sessions.set(route, session);
        }
        await session.connect();
        return {route, origin, session};
      } catch (error) {
        if (error instanceof ChallengeUnreachable && !signal.aborted && !pinned && route !== candidates.at(-1)) continue;
        throw new RouteFailure(route, error);
      }
    }
    throw Error('No connection');
  }
  return {select, first: candidates[0]};
}
