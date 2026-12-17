import type {WorkerEnv} from './types.ts';

const hostname = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

function validHostname(host?: string): host is string {
  return Boolean(host && hostname.test(host));
}

export function deviceOrigins(env: WorkerEnv) {
  const portal = env.APP_HOST;
  const code = env.DSH_DEVICE_HOST;
  const forward = env.DSH_FORWARD_HOST;
  if (!validHostname(portal) || !validHostname(code) || !validHostname(forward) ||
      new Set([portal, code, forward]).size !== 3) return {};
  return {code: 'https://' + code, forward: 'https://' + forward};
}

export function portalOriginRejected(request: Request, url: URL) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  return (origin !== null && origin !== url.origin) ||
    (site !== null && site !== 'same-origin' && site !== 'none');
}
